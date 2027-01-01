use crate::client::manager::PromptDirectToolParams;
use std::sync::Arc;

use async_trait::async_trait;
use openbitfun_agent_tools::{
    acp_external_agent_tool_input_schema, acp_external_agent_tool_output_schema,
    build_acp_external_agent_tool_definition, build_acp_external_agent_tool_name,
    build_acp_external_agent_tool_result, fleet_acp_tool_definition, fleet_acp_tool_input_schema,
    render_acp_external_agent_rejected_message, render_acp_external_agent_result_for_assistant,
    render_acp_external_agent_result_message, render_acp_external_agent_use_message,
    validate_acp_external_agent_tool_input, validate_fleet_acp_tool_input,
    AcpExternalAgentToolDefinition, AcpExternalAgentToolDefinitionInput, ToolResult,
    ValidationResult,
};
use openbitfun_core::agentic::coordination::get_global_coordinator;
use openbitfun_core::agentic::tools::framework::{Tool, ToolRenderOptions, ToolUseContext};
use openbitfun_core::util::errors::{OpenBitFunError, OpenBitFunResult};
use serde_json::Value;

use super::config::{AcpClientConfig, AcpClientPermissionMode};
use super::delegation_request::validate_remote_workspace;
use super::manager::{before_direct_deadline, delegation, AcpClientService};

/// A prompt may echo the remote root but cannot redirect the session's tools
/// to another folder, connection or the host running OpenBitFun.
fn remote_tool_connection<'a>(
    context: &'a ToolUseContext,
    requested_path: Option<&str>,
) -> OpenBitFunResult<Option<&'a str>> {
    let Some(workspace) = context.workspace.as_ref().filter(|w| w.is_remote()) else {
        return Ok(None);
    };
    let connection = workspace
        .connection_id()
        .ok_or_else(|| OpenBitFunError::tool("Remote ACP requires an SSH connection ID."))?;
    let root = workspace.root_path().to_str();
    validate_remote_workspace(root, connection).map_err(OpenBitFunError::tool)?;
    if requested_path.is_some() && requested_path != root {
        return Err(OpenBitFunError::tool(
            "Remote ACP tasks inherit the current workspace",
        ));
    }
    Ok(Some(connection))
}

fn direct_tool_deadline(seconds: Option<u64>) -> OpenBitFunResult<Option<tokio::time::Instant>> {
    seconds
        .filter(|seconds| *seconds > 0)
        .map(|seconds| {
            tokio::time::Instant::now()
                .checked_add(std::time::Duration::from_secs(seconds))
                .ok_or_else(|| OpenBitFunError::validation("ACP timeout_seconds is too large"))
        })
        .transpose()
}

pub(super) struct AcpAgentTool {
    delegates: bool,
    remote_only: bool,
    // A fleet call takes the exact destination from the selected reference.
    client_id: Option<String>,
    service: Arc<AcpClientService>,
    definition: AcpExternalAgentToolDefinition,
}

impl AcpAgentTool {
    pub(super) fn new(
        client_id: String,
        config: &AcpClientConfig,
        service: Arc<AcpClientService>,
        delegates: bool,
    ) -> Self {
        let definition = acp_external_agent_definition_for_config(&client_id, config);
        Self {
            delegates,
            remote_only: false,
            client_id: Some(client_id),
            service,
            definition,
        }
    }

    pub(super) fn remote_preset(
        client_id: String,
        config: &AcpClientConfig,
        service: Arc<AcpClientService>,
    ) -> Self {
        Self {
            remote_only: true,
            ..Self::new(client_id, config, service, false)
        }
    }

    pub(super) fn fleet(service: Arc<AcpClientService>) -> Self {
        Self {
            delegates: true,
            remote_only: false,
            client_id: None,
            service,
            definition: fleet_acp_tool_definition(),
        }
    }

    pub(super) fn tool_name_for(client_id: &str) -> String {
        build_acp_external_agent_tool_name(client_id)
    }

    fn display_name(&self) -> &str {
        &self.definition.display_name
    }
}

fn acp_external_agent_definition_for_config(
    client_id: &str,
    config: &AcpClientConfig,
) -> AcpExternalAgentToolDefinition {
    build_acp_external_agent_tool_definition(AcpExternalAgentToolDefinitionInput {
        client_id,
        display_name: config.name.as_deref(),
        subagent_description: config.subagent.description.as_deref(),
        best_for: config.subagent.best_for.as_deref(),
        read_only: config.readonly,
    })
}

#[async_trait]
impl Tool for AcpAgentTool {
    fn name(&self) -> &str {
        &self.definition.tool_name
    }

    async fn description(&self) -> OpenBitFunResult<String> {
        Ok(format!(
            "{} {}",
            self.definition.description,
            openbitfun_agent_tools::ACP_MODEL_HINT
        ))
    }

    fn short_description(&self) -> String {
        format!(
            "{} Supports model_id and thought_level via acp__list_models.",
            self.definition.short_description
        )
    }

    fn input_schema(&self) -> Value {
        if self.client_id.is_some() {
            acp_external_agent_tool_input_schema()
        } else {
            fleet_acp_tool_input_schema()
        }
    }

    fn output_schema(&self) -> Value {
        acp_external_agent_tool_output_schema()
    }

    fn user_facing_name(&self) -> String {
        self.definition.user_facing_name.clone()
    }

    fn is_readonly(&self) -> bool {
        self.definition.read_only
    }

    fn dynamic_provider_id(&self) -> Option<&str> {
        Some("acp")
    }

    fn visible_in_global_catalog(&self) -> bool {
        !self.remote_only
    }

    /// `prompt_agent` applies its own optional `timeout_seconds` contract and
    /// detaches/cancels pending permissions on timeout, so `ToolPipeline` must
    /// not drop the future with a generic fixed deadline.
    fn manages_own_execution_timeout(&self) -> bool {
        true
    }

    async fn is_available_in_context(&self, context: Option<&ToolUseContext>) -> bool {
        if let Some(context) = context.filter(|ctx| ctx.is_remote()) {
            let Ok(Some(connection)) = remote_tool_connection(context, None) else {
                return false;
            };
            if let Some(id) = &self.client_id {
                return self
                    .service
                    .delegation_configs(Some(connection))
                    .await
                    .is_ok_and(|configs| {
                        configs
                            .get(id)
                            .is_some_and(AcpClientConfig::can_query_delegation_models)
                    });
            }
        } else if self.remote_only {
            return false;
        }
        self.client_id.is_some() || self.service.has_online_acp_peer()
    }

    async fn validate_input(
        &self,
        input: &Value,
        _context: Option<&ToolUseContext>,
    ) -> ValidationResult {
        if self.client_id.is_some() {
            validate_acp_external_agent_tool_input(input)
        } else {
            validate_fleet_acp_tool_input(input)
        }
    }

    fn render_tool_use_message(&self, input: &Value, _options: &ToolRenderOptions) -> String {
        render_acp_external_agent_use_message(self.display_name(), input)
    }

    fn render_tool_use_rejected_message(&self) -> String {
        render_acp_external_agent_rejected_message(self.display_name())
    }

    fn render_tool_result_message(&self, output: &Value) -> String {
        render_acp_external_agent_result_message(self.display_name(), output)
    }

    fn render_result_for_assistant(&self, output: &Value) -> String {
        render_acp_external_agent_result_for_assistant(output)
    }

    async fn call_impl(
        &self,
        input: &Value,
        context: &ToolUseContext,
    ) -> OpenBitFunResult<Vec<ToolResult>> {
        let validation = self.validate_input(input, Some(context)).await;
        if !validation.result {
            return Err(OpenBitFunError::tool(
                validation.message.unwrap_or_default(),
            ));
        }
        let client_id = if let Some(id) = &self.client_id {
            id.as_str()
        } else {
            input["client"]
                .as_str()
                .ok_or_else(|| OpenBitFunError::tool("Missing ACP client"))?
        };
        let openbitfun_session_id = context.session_id.clone().ok_or_else(|| {
            OpenBitFunError::tool("ACP tool requires an active OpenBitFun session".to_string())
        })?;
        let prompt = input
            .get("prompt")
            .and_then(|value| value.as_str())
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| OpenBitFunError::tool("prompt is required".to_string()))?
            .to_string();

        let requested_path = input["workspace_path"].as_str();
        let remote_connection = remote_tool_connection(context, requested_path)?;
        if self.remote_only && remote_connection.is_none() {
            return Err(OpenBitFunError::tool(
                "This ACP preset is only available in a remote workspace",
            ));
        }
        let workspace_path = requested_path.map(str::to_owned).or_else(|| {
            context
                .workspace_root()
                .map(|path| path.to_string_lossy().to_string())
        });
        let timeout_seconds = input
            .get("timeout_seconds")
            .and_then(|value| value.as_u64());

        let proposed =
            input["model_id"]
                .as_str()
                .map(|id| openbitfun_agent_tools::AcpModelSelection {
                    model_id: id.to_owned(),
                    thought_level: input["thought_level"].as_str().map(str::to_owned),
                });
        let selection = if let Some(request) = context.turn_user_request() {
            openbitfun_agent_tools::AcpModelChoices::from_request(request)
                .resolve(client_id, proposed)
                .map_err(OpenBitFunError::tool)?
        } else {
            proposed
        };
        // A preset can exist exclusively on the SSH host. Compute the same
        // scheduling policy against the connection's eligible targets.
        let delegates = if let (Some(connection), Some(id)) = (remote_connection, &self.client_id) {
            let configs = self.service.delegation_configs(Some(connection)).await?;
            let config = configs
                .get(id)
                .filter(|c| c.can_query_delegation_models())
                .ok_or_else(|| {
                    OpenBitFunError::tool(format!(
                        "ACP client '{id}' is unavailable in this remote workspace"
                    ))
                })?;
            config.permission_mode != AcpClientPermissionMode::AllowOnce
                && delegation::has_targets(&configs, id)
        } else {
            self.delegates
        };
        let response = if delegates {
            if remote_connection.is_none()
                && workspace_path.as_deref().map(std::path::Path::new) != context.workspace_root()
            {
                return Err(OpenBitFunError::tool(
                    "Delegating ACP tasks inherit the current workspace".to_string(),
                ));
            }
            self.service
                .run_delegating_tool(context, client_id, prompt, timeout_seconds, selection)
                .await?
        } else {
            // Delegated children already hold a scheduler permit. Direct
            // clients (including auto-approved ones) share that same budget.
            // Start the clock before queuing, preserving sub-second remainders.
            let deadline = direct_tool_deadline(timeout_seconds)?;
            let _permit = match get_global_coordinator() {
                Some(coordinator) => Some(
                    before_direct_deadline(
                        deadline,
                        coordinator.acquire_direct_external_slot(context, self.name(), None),
                    )
                    .await?,
                ),
                None => None,
            };
            let wait_cancelled = async {
                match context.cancellation_token() {
                    Some(token) => token.cancelled().await,
                    None => std::future::pending::<()>().await,
                }
            };
            tokio::select! {
                result = self.service.prompt_direct_tool(
                    PromptDirectToolParams { client_id,
                    prompt,
                    workspace_path,
                    remote_connection_id: remote_connection.map(str::to_owned),
                    session_id: openbitfun_session_id,
                    deadline,
                    selection },
                ) => result?,
                _ = wait_cancelled => {
                    return Err(OpenBitFunError::Cancelled(
                        "ACP tool execution cancelled".to_string(),
                    ));
                }
            }
        };

        Ok(vec![build_acp_external_agent_tool_result(
            client_id, response,
        )])
    }
}

/// Discovery is not a subagent launch. Keep it separate from ACP prompt
/// scheduling and never start every configured agent just to enumerate peers.
pub(super) struct AcpModelCatalogTool {
    pub(super) service: Arc<AcpClientService>,
    pub(super) has_local: bool,
}

#[async_trait]
impl Tool for AcpModelCatalogTool {
    fn name(&self) -> &str {
        openbitfun_agent_tools::ACP_LIST_MODELS_TOOL_NAME
    }

    async fn description(&self) -> OpenBitFunResult<String> {
        Ok(concat!(
            "Discover ACP agents, models and reasoning effort for delegation. ",
            "Call with {} to match agent name and device_name (null means the workspace host) and copy client and tool. ",
            "With client, match the requested model by name or ID in available_models. ",
            "With client and model_id, read that model's thought_level.options. ",
            "Match natural language effort by name, then pass its exact value as thought_level together with ",
            "model_id to the listed prompt tool. Never guess a device, model or level."
        ).into())
    }

    fn short_description(&self) -> String {
        "Discover ACP agents by device, their model IDs and per-model reasoning effort values."
            .into()
    }

    fn input_schema(&self) -> Value {
        openbitfun_agent_tools::acp_list_models_input_schema()
    }

    fn dynamic_provider_id(&self) -> Option<&str> {
        Some("acp-catalog")
    }

    fn visible_in_global_catalog(&self) -> bool {
        self.has_local || self.service.has_online_acp_peer()
    }

    async fn is_available_in_context(&self, context: Option<&ToolUseContext>) -> bool {
        if let Some(context) = context.filter(|ctx| ctx.is_remote()) {
            return matches!(remote_tool_connection(context, None), Ok(Some(_)));
        }
        self.visible_in_global_catalog()
    }

    fn render_result_for_assistant(&self, output: &Value) -> String {
        output.to_string()
    }

    async fn validate_input(&self, input: &Value, _: Option<&ToolUseContext>) -> ValidationResult {
        openbitfun_agent_tools::validate_acp_list_models_input(input)
    }

    async fn call_impl(
        &self,
        input: &Value,
        context: &ToolUseContext,
    ) -> OpenBitFunResult<Vec<ToolResult>> {
        let validation = openbitfun_agent_tools::validate_acp_list_models_input(input);
        if !validation.result {
            return Err(OpenBitFunError::tool(
                validation.message.unwrap_or_default(),
            ));
        }
        let remote_connection = remote_tool_connection(context, None)?;
        let data = if let Some(id) = input["client"].as_str() {
            let cwd = context
                .workspace_root()
                .and_then(|p| p.to_str())
                .ok_or_else(|| OpenBitFunError::tool("ACP model discovery requires a workspace"))?;
            let model_id = input["model_id"].as_str();
            let models = self
                .service
                .delegation_models_in_workspace(id, Some(cwd), remote_connection, model_id)
                .await?;
            let mut result = models.tool_catalog(model_id);
            result["client"] = serde_json::json!(id);
            result
        } else {
            self.service.delegation_targets(remote_connection).await?
        };
        Ok(vec![ToolResult::Result {
            result_for_assistant: Some(self.render_result_for_assistant(&data)),
            data,
            image_attachments: None,
        }])
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    #[tokio::test(start_paused = true)]
    async fn direct_tool_time_spent_queued_counts_toward_setup() {
        use tokio::time::{advance, Duration, Instant};

        let deadline = direct_tool_deadline(Some(1)).unwrap();
        let slots = tokio::sync::Semaphore::new(0);
        let permit = before_direct_deadline(deadline, async { Ok(slots.acquire().await.unwrap()) });
        tokio::pin!(permit);
        let release = async {
            advance(Duration::from_millis(900)).await;
            slots.add_permits(1);
        };
        let (permit, ()) = tokio::join!(permit, release);
        let _permit = permit.unwrap();
        let setup = before_direct_deadline(deadline, async {
            tokio::time::sleep(Duration::from_millis(300)).await;
            Ok(())
        });
        assert!(matches!(setup.await, Err(OpenBitFunError::Timeout(_))));
        assert!(Instant::now() < deadline.unwrap() + Duration::from_millis(100));
        let expired = before_direct_deadline(deadline, async { Ok(()) }).await;
        assert!(matches!(expired, Err(OpenBitFunError::Timeout(_))));
    }

    #[test]
    fn direct_tool_timeout_preserves_unbounded_calls_and_rejects_overflow() {
        assert_eq!(direct_tool_deadline(None).unwrap(), None);
        assert_eq!(direct_tool_deadline(Some(0)).unwrap(), None);
        assert!(direct_tool_deadline(Some(u64::MAX)).is_err());
    }

    #[test]
    fn acp_agent_tool_name_preserves_current_prompt_visible_shape() {
        assert_eq!(
            AcpAgentTool::tool_name_for("Claude Code"),
            "acp__Claude_Code__prompt"
        );
    }

    #[test]
    fn acp_agent_definition_for_config_preserves_tool_contract() {
        let config = AcpClientConfig {
            name: Some("Codex".to_string()),
            command: "codex".to_string(),
            args: Vec::new(),
            env: HashMap::new(),
            enabled: true,
            readonly: true,
            subagent: crate::client::config::AcpClientSubagentConfig {
                enabled: true,
                description: Some("Implements complex code changes".to_string()),
                best_for: Some("Cross-file refactors".to_string()),
                ..Default::default()
            },
            permission_mode: AcpClientPermissionMode::Ask,
        };

        let definition = acp_external_agent_definition_for_config("codex", &config);

        assert_eq!(definition.tool_name, "acp__codex__prompt");
        assert_eq!(definition.display_name, "Codex");
        assert_eq!(definition.user_facing_name, "Codex (ACP)");
        assert!(definition
            .description
            .contains("Role: Implements complex code changes."));
        assert!(definition.read_only);
    }
}
