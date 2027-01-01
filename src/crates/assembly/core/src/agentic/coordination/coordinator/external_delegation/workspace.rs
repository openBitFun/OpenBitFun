//! Workspace tools for a host-admitted external turn. The caller controls tool
//! input only. The host owns the workspace, session, policy and permission UI.
use super::*;
use crate::agentic::execution::edit_constraint_guard::inspect_shell_permission_path;
use crate::agentic::tools::{
    file_permissions::file_permission_intents,
    framework::PermissionIntent,
    implementations::exec_command::{
        background_command_output_capture, owns_active_local_exec_session,
        ReadBackgroundCommandOutputRequest,
    },
    pipeline::BuiltinGuard,
    registry::ToolRegistry,
    tool_context_runtime::build_tool_use_context_for_execution_context,
    ToolPathOperation, ToolPathPolicy,
};
use openbitfun_runtime_ports::{PermissionConstraintLayer, PermissionEffect, PermissionRule};
use serde_json::{json, Value};

const READ_TOOLS: &[&str] = &["LS", "Glob", "Grep", "Read"];
const MUTATING_TOOLS: &[&str] = &["Write", "Edit", "ExecCommand", "WriteStdin", "ExecControl"];

fn tool_names(readonly: bool) -> impl Iterator<Item = &'static str> {
    READ_TOOLS
        .iter()
        .chain(if readonly { &[][..] } else { MUTATING_TOOLS })
        .copied()
}

// Never publish this snapshot to plugin or MCP registration. Its tools retain
// the normal product decorators (including file snapshots).
fn builtins() -> Arc<RwLock<ToolRegistry>> {
    static BUILTINS: OnceLock<Arc<RwLock<ToolRegistry>>> = OnceLock::new();
    BUILTINS
        .get_or_init(|| Arc::new(RwLock::new(ToolRegistry::new())))
        .clone()
}

fn workspace_schema(mut schema: Value) -> Value {
    if let Some(properties) = schema["properties"].as_object_mut() {
        properties.remove("source_artifact");
        if let Some(payload) = properties.get_mut("payload") {
            payload["description"] =
                json!("+++ relative/path followed by a newline and the complete file contents.");
        }
        for key in ["file_path", "path", "workdir"] {
            if let Some(path) = properties.get_mut(key) {
                path["description"] =
                    json!("Path inside the session workspace. Use . for the root.");
            }
        }
    }
    schema
}

async fn check_path(context: &ToolUseContext, path: &str, dispatch: bool) -> OpenBitFunResult<()> {
    if path.trim().is_empty()
        || path.contains("://")
        || path.split(['/', '\\']).any(|part| part == "..")
    {
        return Err(OpenBitFunError::validation(
            "Expected a workspace path".to_string(),
        ));
    }
    let resolved = context.resolve_tool_path(path)?;
    if context.is_remote() {
        if !resolved.uses_remote_workspace_backend() {
            return Err(OpenBitFunError::validation(
                "Expected an SSH workspace target",
            ));
        }
        context.enforce_path_operation(ToolPathOperation::Read, &resolved)?;
        if dispatch && resolved.resolved_path != "/" {
            // Recheck the effective target after approval. Only the SSH
            // filesystem can confirm that its ancestors aren't symlinks.
            inspect_shell_permission_path(context, &resolved.resolved_path)
                .await
                .map_err(OpenBitFunError::validation)?;
        }
        return Ok(());
    }
    // A dangling symlink has no canonical target yet. Treating it like a
    // missing filename would let a write create its target outside the root.
    if resolved.is_runtime_artifact()
        || Path::new(&resolved.resolved_path)
            .ancestors()
            .take_while(|path| !path.exists())
            .any(Path::is_symlink)
    {
        return Err(OpenBitFunError::validation(
            "Invalid workspace target".to_string(),
        ));
    }
    context.enforce_path_operation(ToolPathOperation::Read, &resolved)
}

fn command_id(value: &Value) -> Option<i32> {
    value["session_id"]
        .as_i64()
        .and_then(|v| i32::try_from(v).ok())
}

#[derive(Default)]
pub(super) struct WorkspaceGuard {
    // The remote port accepts bare process IDs. Never expose another turn's
    // process to a caller that guessed an ID or edited a permission request.
    remote_commands: std::sync::Mutex<HashSet<i32>>,
}

impl WorkspaceGuard {
    async fn owns_command(&self, context: &ToolUseContext, args: &Value) -> bool {
        let (Some(id), Some(parent)) = (command_id(args), context.session_id.as_deref()) else {
            return false;
        };
        if !context.is_remote() {
            return context
                .terminal_port()
                .is_some_and(|port| owns_active_local_exec_session(port, id, parent));
        }
        if !self
            .remote_commands
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(&id)
        {
            return false;
        }
        // A finished SSH process ID can be reassigned. Check the current
        // owner without loading any command output.
        background_command_output_capture()
            .read(ReadBackgroundCommandOutputRequest {
                exec_session_id: id,
                remote: true,
                cursor: Some(u64::MAX),
            })
            .await
            .is_some_and(|record| record.metadata.agent_session_id.as_deref() == Some(parent))
    }
}

#[async_trait::async_trait]
impl BuiltinGuard for WorkspaceGuard {
    async fn check(
        &self,
        name: &str,
        args: &Value,
        context: &ToolUseContext,
        dispatch: bool,
    ) -> OpenBitFunResult<Vec<PermissionIntent>> {
        let string = |key: &str| args.get(key).and_then(Value::as_str);
        let path = match name {
            "WriteStdin" | "ExecControl" => {
                if self.owns_command(context, args).await {
                    return Ok(Vec::new());
                }
                return Err(OpenBitFunError::validation(
                    "Expected a running command from this session".to_string(),
                ));
            }
            "Read" | "Edit" => string("file_path"),
            "Write" if args.get("source_artifact").is_none() => string("payload")
                .and_then(|v| v.lines().next())
                .and_then(|line| line.strip_prefix("+++ ")),
            "ExecCommand" => Some(string("workdir").unwrap_or(".")),
            "LS" | "Grep" | "Glob" => Some(string("path").unwrap_or(".")),
            _ => None,
        }
        .ok_or_else(|| OpenBitFunError::validation("A workspace path is required".to_string()))?;
        check_path(context, path, dispatch && name != "Glob").await?;
        if name == "Glob" {
            let pattern = string("pattern").unwrap_or_default();
            if context.workspace_path_is_effectively_absolute(pattern) || pattern.contains('\\') {
                return Err(OpenBitFunError::validation(
                    "Expected a relative glob pattern".to_string(),
                ));
            }
            // Glob can move its walk root to a static prefix of the pattern.
            let joined = if context.is_remote() {
                format!("{path}/{pattern}")
            } else {
                Path::new(path).join(pattern).to_string_lossy().into_owned()
            };
            check_path(context, &joined, dispatch).await?;
        }
        if matches!(name, "Glob" | "Grep" | "LS") {
            return file_permission_intents("read", [path], context);
        }
        Ok(Vec::new())
    }
}

impl ExternalDelegationTurn {
    /// The restricted built-in catalog is independent of active plugin routes.
    pub async fn workspace_tools(readonly: bool) -> OpenBitFunResult<Value> {
        let registry = builtins();
        let registry = registry.read().await;
        let mut tools = Vec::new();
        for name in tool_names(readonly) {
            let Some(tool) = registry.get_tool(name) else {
                continue;
            };
            tools.push(json!({
                "name": name,
                "description": tool.short_description(),
                "inputSchema": workspace_schema(tool.input_schema()),
            }));
        }
        Ok(Value::Array(tools))
    }

    async fn workspace_context(&self, name: &str) -> OpenBitFunResult<ToolExecutionContext> {
        let binding = self.admitted_workspace().await?;
        let remote = binding.is_remote();
        let workspace = Some(binding);
        let workspace_services =
            ConversationCoordinator::build_workspace_services(&workspace).await?;
        Ok(ToolExecutionContext {
            session_id: self.parent.clone(),
            dialog_turn_id: self.turn.clone(),
            round_id: uuid::Uuid::new_v4().to_string(),
            attempt_id: None,
            attempt_index: None,
            agent_type: "external".to_string(),
            workspace,
            model_client: None,
            primary_model_facts: PrimaryModelFacts::default(),
            context_vars: HashMap::new(),
            subagent_parent_info: None,
            permission_delegation: None,
            delegation_policy: DelegationPolicy::top_level(),
            deferred_tools: Vec::new(),
            loaded_deferred_tool_specs: Vec::new(),
            allowed_tools: vec![name.to_owned()],
            runtime_tool_restrictions: ToolRuntimeRestrictions {
                allowed_tool_names: BTreeSet::from([name.to_owned()]),
                path_policy: ToolPathPolicy {
                    read_roots: vec![self.workspace.clone()],
                    write_roots: vec![self.workspace.clone()],
                    edit_roots: vec![self.workspace.clone()],
                    delete_roots: vec![self.workspace.clone()],
                },
                ..Default::default()
            },
            steering_interrupt: None,
            workspace_services,
            terminal_port: if remote {
                None
            } else {
                self.coordinator.terminal_port()
            },
            remote_exec_port: if remote {
                self.coordinator.remote_exec_port()
            } else {
                None
            },
        })
    }

    async fn workspace_options(
        &self,
        context: &ToolUseContext,
    ) -> OpenBitFunResult<ToolExecutionOptions> {
        let global: crate::service::config::types::GlobalConfig =
            GlobalConfigManager::get_service()
                .await?
                .get_config(None)
                .await?;
        let project = if context.is_remote() {
            let fs = context.ws_fs().ok_or_else(|| {
                OpenBitFunError::service("SSH workspace filesystem is unavailable")
            })?;
            load_project_permission_config_remote(fs, &self.workspace).await?
        } else {
            load_project_permission_config_local(Path::new(&self.workspace)).await?
        };
        let manager = &self.coordinator.session_manager;
        let mode = resolve_submission_permission_mode(
            manager.active_turn_permission_mode(&self.parent, &self.turn),
            manager.session_permission_mode(&self.parent),
            PermissionMode::from_config(&global.tool_permissions),
        );
        let scope = PermissionConstraintLayer::new(vec![PermissionRule::new(
            "external_directory",
            "*",
            PermissionEffect::Deny,
        )]);
        Ok(ToolExecutionOptions {
            allow_parallel: false,
            timeout_secs: global.ai.tool_execution_timeout_secs,
            permission_policy: resolve_effective_permission_policy(
                &global,
                Some(mode.mode),
                &project.rules,
                None,
                Some(&scope),
                None,
                &[],
            ),
            parent_cancellation_token: Some(self.cancellation.clone()),
            ..Default::default()
        })
    }

    pub async fn execute_workspace_tool(
        &self,
        name: &str,
        arguments: Value,
        readonly: bool,
    ) -> OpenBitFunResult<String> {
        if self.cancellation.is_cancelled() {
            return Err(OpenBitFunError::Cancelled(
                "External turn has ended".to_string(),
            ));
        }
        if !tool_names(readonly).any(|allowed| allowed == name) {
            return Err(OpenBitFunError::validation(
                "Workspace tool not allowed".to_string(),
            ));
        }
        let registry = builtins();
        let tool =
            registry.read().await.get_tool(name).ok_or_else(|| {
                OpenBitFunError::tool(format!("Workspace tool unavailable: {name}"))
            })?;
        let schema = workspace_schema(tool.input_schema());
        if !arguments
            .as_object()
            .is_some_and(|args| args.keys().all(|k| schema["properties"].get(k).is_some()))
        {
            return Err(OpenBitFunError::validation(format!(
                "Invalid arguments for {name}"
            )));
        }
        let context = self.workspace_context(name).await?;
        let call = ToolCall {
            tool_id: uuid::Uuid::new_v4().to_string(),
            tool_name: name.to_owned(),
            arguments,
            ..Default::default()
        };
        let initial = build_tool_use_context_for_execution_context(
            &context,
            Some(call.tool_id.clone()),
            None,
            self.cancellation.clone(),
            None,
        );
        self.workspace_guard
            .check(name, &call.arguments, &initial, false)
            .await?;
        let options = self.workspace_options(&initial).await?;
        let requested_command = command_id(&call.arguments);
        let pipeline = self
            .coordinator
            .tool_pipeline
            .with_restricted_builtins(registry, self.workspace_guard.clone());
        let result = pipeline
            .execute_tools(vec![call], context, options)
            .await?
            .into_iter()
            .next()
            .ok_or_else(|| OpenBitFunError::tool("No workspace tool result".to_string()))?
            .result;
        let output = result
            .result_for_assistant
            .unwrap_or_else(|| result.result.to_string());
        if result.is_error
            || matches!(
                result.result["category"].as_str(),
                Some("permission_denied" | "user_rejected" | "cancelled")
            )
        {
            return Err(OpenBitFunError::tool(output));
        }
        if self.remote_connection_id.is_some() {
            let mut commands = self
                .workspace_guard
                .remote_commands
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            match (name, command_id(&result.result)) {
                ("ExecCommand", Some(id)) => {
                    commands.insert(id);
                }
                ("WriteStdin" | "ExecControl", None) => {
                    if let Some(id) = requested_command {
                        commands.remove(&id);
                    }
                }
                _ => {}
            }
        }
        Ok(output)
    }
}

#[cfg(test)]
mod tests;
