//! Bridge a host-admitted external turn into the normal hidden child lifecycle.
//! No protocol handles, client configuration, or transport decisions live here.
use super::*;
use crate::agentic::execution::FinishReason;
use crate::agentic::tools::framework::ToolUseContext;
use crate::service::remote_ssh::normalize_remote_workspace_path;
use std::collections::HashSet;

mod workspace;

#[async_trait::async_trait]
pub trait ExternalSubagentExecutor: Send + Sync + std::fmt::Debug {
    async fn execute(
        &self,
        child_session: String,
        child_turn: String,
        workspace: String,
        prompt: String,
        cancellation: CancellationToken,
    ) -> OpenBitFunResult<String>;

    /// A local-only executor must never interpret a POSIX path on this host.
    async fn execute_remote(
        &self,
        _child_session: String,
        _child_turn: String,
        _workspace: String,
        _prompt: String,
        _cancellation: CancellationToken,
        _remote_connection_id: String,
    ) -> OpenBitFunResult<String> {
        Err(OpenBitFunError::tool(
            "This external agent cannot run in an SSH workspace",
        ))
    }
}

/// One admitted parent turn. Never construct the parent identity from tool arguments.
pub struct ExternalDelegationTurn {
    coordinator: Arc<ConversationCoordinator>,
    parent: String,
    turn: String,
    workspace: String,
    remote_connection_id: Option<String>,
    workspace_guard: Arc<workspace::WorkspaceGuard>,
    depth: u8,
    cancellation: CancellationToken,
    tasks: std::sync::Mutex<HashSet<String>>,
}

impl Drop for ExternalDelegationTurn {
    fn drop(&mut self) {
        self.cancellation.cancel();
    }
}

impl ConversationCoordinator {
    pub fn external_delegation_turn(
        self: &Arc<Self>,
        parent: String,
        turn: String,
        workspace: String,
        depth: u8,
        cancellation: CancellationToken,
    ) -> OpenBitFunResult<ExternalDelegationTurn> {
        self.external_delegation_turn_for_workspace(
            parent,
            turn,
            workspace,
            None,
            depth,
            cancellation,
        )
    }

    pub fn external_delegation_turn_for_workspace(
        self: &Arc<Self>,
        parent: String,
        turn: String,
        workspace: String,
        remote_connection_id: Option<String>,
        depth: u8,
        cancellation: CancellationToken,
    ) -> OpenBitFunResult<ExternalDelegationTurn> {
        let valid_root = match remote_connection_id.as_deref() {
            Some(id) => {
                !id.trim().is_empty()
                    && workspace.starts_with('/')
                    && !workspace.contains('\\')
                    && !workspace.split('/').any(|s| matches!(s, "." | ".."))
            }
            None => Path::new(&workspace).is_absolute(),
        };
        if parent.is_empty() || turn.is_empty() || !valid_root || depth >= 2 {
            return Err(OpenBitFunError::validation(
                "Invalid external delegation scope".to_string(),
            ));
        }
        if let Some(binding) = self.session_manager.session_workspace_binding(&parent) {
            if binding.remote_connection_id != remote_connection_id
                || (remote_connection_id.is_none() && binding.remote_ssh_host.is_some())
            {
                return Err(OpenBitFunError::validation(
                    "External workspace does not match its session",
                ));
            }
        }
        // An external session can have only a persisted record. Verify its SSH
        // scope asynchronously before every workspace call and child admission.
        if remote_connection_id.is_none() {
            self.ensure_runtime_ownership(Path::new(&workspace), None, None)?;
        }
        Ok(ExternalDelegationTurn {
            coordinator: self.clone(),
            parent,
            turn,
            workspace,
            remote_connection_id,
            workspace_guard: Default::default(),
            depth,
            cancellation,
            tasks: Default::default(),
        })
    }

    /// A direct external tool reuses its own protocol session, so it does
    /// not pass through the hidden-child scheduler that normally takes a slot.
    pub async fn acquire_direct_external_slot(
        &self,
        context: &ToolUseContext,
        agent: &str,
        timeout_seconds: Option<u64>,
    ) -> OpenBitFunResult<impl Drop + Send> {
        let deadline = timeout_seconds
            .filter(|seconds| *seconds > 0)
            .and_then(|seconds| Instant::now().checked_add(Duration::from_secs(seconds)));
        let (permits, _) = if context.delegation_policy().nesting_depth > 0 {
            self.try_nested_external_permit().await?
        } else {
            self.acquire_subagent_concurrency_permit(agent, context.cancellation_token(), deadline)
                .await?
        };
        Ok(SubagentConcurrencyPermitGuard::new(
            permits,
            agent.to_owned(),
        ))
    }

    pub(super) async fn try_nested_external_permit(
        &self,
    ) -> OpenBitFunResult<(
        Vec<(OwnedSemaphorePermit, SubagentConcurrencyLimiter)>,
        u128,
    )> {
        let limiter = self.get_subagent_concurrency_limiter().await;
        let permit = limiter.semaphore.clone().try_acquire_owned().map_err(|_| {
            OpenBitFunError::tool("No free subagent slot for nested delegation".to_string())
        })?;
        Ok((vec![(permit, limiter)], 0))
    }
}

impl ExternalDelegationTurn {
    async fn admitted_workspace(&self) -> OpenBitFunResult<WorkspaceBinding> {
        let manager = &self.coordinator.session_manager;
        let mismatch =
            || OpenBitFunError::validation("External workspace does not match its session");
        // A resumed ACP turn may have only metadata on disk. Check that
        // record even when an older caller supplied no SSH connection ID.
        let Some(binding) = manager
            .resolve_session_workspace_binding(&self.parent)
            .await
        else {
            if self.remote_connection_id.is_some()
                || manager
                    .committed_session_storage_path_for(&self.parent)
                    .is_some()
                || manager.session_workspace_binding(&self.parent).is_some()
            {
                return Err(OpenBitFunError::service(
                    "External session workspace is unavailable",
                ));
            }
            // A standalone, local external client can have no native record.
            return Ok(WorkspaceBinding::new(None, PathBuf::from(&self.workspace)));
        };
        if binding.connection_id() != self.remote_connection_id.as_deref() {
            return Err(mismatch());
        }
        if let Some(connection) = binding.connection_id() {
            if binding.session_identity.logical_workspace_path()
                != normalize_remote_workspace_path(&self.workspace)
            {
                return Err(mismatch());
            }
            self.coordinator
                .ensure_verified_remote_workspace_runtime_ownership(
                    binding.root_path(),
                    connection,
                    Some(&binding.session_identity.hostname),
                )?;
        } else if binding.root_path() != Path::new(&self.workspace) {
            return Err(mismatch());
        }
        Ok(binding)
    }

    async fn request(
        &self,
        agent_id: String,
        agent_type: String,
        prompt: String,
        executor: Arc<dyn ExternalSubagentExecutor>,
        tool_call_id: Option<String>,
    ) -> OpenBitFunResult<HiddenSubagentExecutionRequest> {
        super::super::validate_agent_id(&agent_id)?;
        if prompt.trim().is_empty() || self.cancellation.is_cancelled() {
            return Err(OpenBitFunError::tool(
                "Missing task or expired parent turn".to_string(),
            ));
        }
        let binding = runtime_session_workspace_binding(self.admitted_workspace().await?);
        let config = SessionConfig {
            workspace_path: Some(binding.workspace_path),
            workspace_id: binding.workspace_id,
            workspace_kind: binding.workspace_kind,
            project_workspace_id: binding.project_workspace_id,
            project_workspace_path: binding.project_workspace_path,
            execution_target: binding.execution_target,
            remote_connection_id: binding.remote_connection_id,
            remote_ssh_host: binding.remote_ssh_host,
            continuation_policy: SessionContinuationPolicy::FreshOnly,
            ..Default::default()
        };
        let request = HiddenSubagentExecutionRequest {
            external_executor: Some(executor),
            requested_agent_id: Some(agent_id.clone()),
            target_session_id: None,
            dialog_turn_id: None,
            session_name: format!("Subagent: {agent_id}"),
            agent_type: agent_type.clone(),
            logical_agent_type: agent_type,
            session_config: config,
            initial_messages: vec![Message::user(prompt.clone())],
            user_input_text: prompt,
            created_by: Some(format!("session-{}", self.parent)),
            subagent_parent_info: Some(SubagentParentInfo {
                session_id: self.parent.clone(),
                dialog_turn_id: self.turn.clone(),
                tool_call_id: tool_call_id
                    .unwrap_or_else(|| format!("external-{}-{agent_id}", self.turn)),
            }),
            context: HashMap::new(),
            permission_runtime_ceiling: Some(PermissionRuntimeCeiling::default()),
            delegation_policy: DelegationPolicy {
                nesting_depth: self.depth + 1,
                ..DelegationPolicy::top_level().spawn_child()
            },
            runtime_tool_restrictions: ToolRuntimeRestrictions::default(),
            prompt_cache_source_session_id: None,
            session_kind: SessionKind::Subagent,
            transient: false,
            emit_lifecycle_events: true,
            prepared_session_created: false,
            execution_lease: None,
            external_generation_lease: None,
        };
        Ok(request)
    }

    /// A registered native ACP tool already has an approved call and returns
    /// synchronously. Give it a fresh child and preserve that tool's identity.
    pub async fn run_tool(
        context: &ToolUseContext,
        agent_type: String,
        prompt: String,
        timeout_seconds: Option<u64>,
        executor: Arc<dyn ExternalSubagentExecutor>,
    ) -> OpenBitFunResult<String> {
        if context.delegation_policy() != DelegationPolicy::top_level()
            || context.runtime_tool_restrictions != ToolRuntimeRestrictions::default()
        {
            return Err(OpenBitFunError::tool(
                "ACP delegation is unavailable in this tool context".to_string(),
            ));
        }
        let (Some(parent), Some(turn), Some(call), Some(workspace)) = (
            &context.session_id,
            &context.dialog_turn_id,
            &context.tool_call_id,
            context.workspace_root(),
        ) else {
            return Err(OpenBitFunError::tool(
                "ACP delegation requires an active tool call".to_string(),
            ));
        };
        let coordinator = get_global_coordinator().ok_or_else(|| {
            OpenBitFunError::service("Delegation runtime unavailable".to_string())
        })?;
        let scope = coordinator.external_delegation_turn_for_workspace(
            parent.clone(),
            turn.clone(),
            workspace.to_string_lossy().into_owned(),
            context
                .workspace
                .as_ref()
                .and_then(|w| w.connection_id())
                .map(str::to_owned),
            0,
            context
                .cancellation_token()
                .map(CancellationToken::child_token)
                .unwrap_or_default(),
        )?;
        let id = external_delegation_agent_id(&agent_type, &uuid::Uuid::new_v4());
        let request = scope
            .request(id, agent_type, prompt, executor, Some(call.clone()))
            .await?;
        let result = coordinator
            .execute_hidden_subagent_internal(request, Some(&scope.cancellation), timeout_seconds)
            .await?;
        if result.status != SubagentResultStatus::Completed {
            return Err(OpenBitFunError::tool(
                result
                    .reason
                    .unwrap_or_else(|| "ACP task did not complete".into()),
            ));
        }
        Ok(result.text)
    }

    pub async fn spawn(
        &self,
        agent_id: String,
        agent_type: String,
        prompt: String,
        executor: Arc<dyn ExternalSubagentExecutor>,
    ) -> OpenBitFunResult<BackgroundSubagentStartResult> {
        let request = self
            .request(agent_id, agent_type, prompt, executor, None)
            .await?;
        let started = self
            .coordinator
            .start_hidden_background_task(request, None, Some(self.cancellation.child_token()))
            .await?;
        self.tasks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(started.bg_task_id.clone());
        Ok(started)
    }

    pub async fn wait(
        &self,
        ids: &[String],
        timeout: Duration,
    ) -> OpenBitFunResult<serde_json::Value> {
        {
            let owned = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
            if ids.is_empty() || ids.iter().any(|id| !owned.contains(id)) {
                return Err(OpenBitFunError::tool(
                    "Expected task IDs from this turn".to_string(),
                ));
            }
        }
        let result = self
            .coordinator
            .wait_for_background_subagent_outcomes_with_selection(
                WaitForBackgroundSubagentOutcomesWithSelectionParams {
                    parent_session_id: &self.parent,
                    bg_task_ids: ids,
                    select_all_when_empty: false,
                    wait_mode: BackgroundSubagentWaitMode::All,
                    timeout,
                    delivered_parent_dialog_turn_id: &self.turn,
                    cancellation_token: Some(&self.cancellation),
                    round_injection_preemption_token: None,
                },
            )
            .await?;
        Ok(serde_json::json!({
            "status": result.status.as_str(),
            "results": result.outcomes.iter().map(|o| serde_json::json!({
                "agent_id":o.agent_id,"bg_task_id":o.bg_task_id,"status":o.status.as_str(),
                "content":o.content,"error":o.error
            })).collect::<Vec<_>>(),
            "pending_bg_task_ids":result.pending_bg_task_ids,
            "already_delivered_bg_task_ids":result.already_delivered_bg_task_ids,
            "missing_bg_task_ids":result.missing_bg_task_ids
        }))
    }
}

pub(super) async fn execute(
    executor: Arc<dyn ExternalSubagentExecutor>,
    context: ExecutionContext,
    messages: Vec<Message>,
    cancellation: CancellationToken,
    expected_connection: Option<String>,
) -> OpenBitFunResult<ExecutionResult> {
    let workspace = context.workspace.ok_or_else(|| {
        OpenBitFunError::tool("External delegation requires a workspace".to_string())
    })?;
    if workspace.connection_id() != expected_connection.as_deref() {
        return Err(OpenBitFunError::validation(
            "The external session workspace connection changed before dispatch",
        ));
    }
    let prompt = messages
        .into_iter()
        .filter_map(|message| match message.content {
            MessageContent::Text(text) => Some(text),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n\n");
    let start = Instant::now();
    let text = if let Some(connection) = workspace.connection_id() {
        executor
            .execute_remote(
                context.session_id,
                context.dialog_turn_id,
                workspace.root_path_string(),
                prompt,
                cancellation,
                connection.to_owned(),
            )
            .await?
    } else {
        executor
            .execute(
                context.session_id,
                context.dialog_turn_id,
                workspace.root_path_string(),
                prompt,
                cancellation,
            )
            .await?
    };
    if text.trim().is_empty() {
        return Err(OpenBitFunError::tool(
            "External subagent produced no answer".to_string(),
        ));
    }
    let message = Message::assistant(text);
    Ok(ExecutionResult {
        final_message: message.clone(),
        new_messages: vec![message],
        success: true,
        total_rounds: 1,
        finish_reason: FinishReason::Complete,
        total_tools: 0,
        duration_ms: start.elapsed().as_millis() as u64,
        partial_recovery_reason: None,
        effective_finish_reason: "complete".into(),
        has_final_response: true,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn external_turn_checks_all_ids_before_claiming_and_revokes_on_drop() {
        let coordinator = Arc::new(test_support::test_coordinator().0);
        let cancel = CancellationToken::new();
        let scope = |depth| {
            coordinator.external_delegation_turn(
                "parent".into(),
                "turn".into(),
                std::env::temp_dir().to_string_lossy().into_owned(),
                depth,
                cancel.clone(),
            )
        };
        assert!(scope(2).is_err());
        let turn = scope(1).unwrap();
        turn.tasks.lock().unwrap().insert("owned_bg1".into());
        for ids in [vec![], vec!["owned_bg1".into(), "foreign_bg1".into()]] {
            let error = turn.wait(&ids, Duration::ZERO).await.unwrap_err();
            assert!(error.to_string().contains("task IDs from this turn"));
        }
        let child = cancel.child_token();
        drop(turn);
        assert!(child.is_cancelled());
    }

    #[tokio::test]
    async fn direct_external_tools_share_and_release_the_subagent_limit() {
        let coordinator = test_support::test_coordinator().0;
        let limiter = coordinator.get_subagent_concurrency_limiter().await;
        let slots = limiter.semaphore.available_permits();
        let held = limiter
            .semaphore
            .clone()
            .try_acquire_many_owned(slots as u32)
            .unwrap();
        let context = ToolUseContext::for_direct_execution(None, None, None, None);
        let slot = coordinator.acquire_direct_external_slot(&context, "acp:demo", None);
        tokio::pin!(slot);
        let mut task = std::task::Context::from_waker(std::task::Waker::noop());
        assert!(std::future::Future::poll(slot.as_mut(), &mut task).is_pending());
        drop(held);
        let permit = slot.await.unwrap();
        assert_eq!(limiter.semaphore.available_permits(), slots - 1);
        drop(permit);
        assert_eq!(limiter.semaphore.available_permits(), slots);
    }

    #[tokio::test]
    async fn nested_delegation_never_queues_behind_its_parent() {
        let coordinator = test_support::test_coordinator().0;
        let limiter = coordinator.get_subagent_concurrency_limiter().await;
        let slots = limiter.semaphore.available_permits();
        assert!(slots > 0);
        let held = limiter
            .semaphore
            .clone()
            .try_acquire_many_owned(slots as u32)
            .unwrap();
        assert!(coordinator.try_nested_external_permit().await.is_err());
        drop(held);
        assert!(coordinator.try_nested_external_permit().await.is_ok());
    }
}
