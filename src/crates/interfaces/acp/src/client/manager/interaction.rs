//! Antigravity's native single-choice questions share ACP's permission method.
//! The agent's opaque choice IDs must survive the label-based question mailbox.

use super::*;
use agent_client_protocol::schema::InitializeResponse;
use openbitfun_core::agentic::tools::{
    implementations::AskUserQuestionTool, Tool, ToolResult, ToolUseContext,
};
use serde_json::Value;

pub(super) fn is_antigravity(init: &InitializeResponse) -> bool {
    matches!(
        init.agent_info.as_ref().map(|info| info.name.as_str()),
        Some("Antigravity ACP Server" | "antigravity-acp")
    ) || init
        .agent_capabilities
        .meta
        .as_ref()
        .and_then(|meta| meta.get("antigravity"))
        .is_some_and(Value::is_object)
}

struct Question {
    input: Value,
    ids: HashMap<String, String>,
}

impl Question {
    fn from_request(request: &RequestPermissionRequest) -> Option<Self> {
        let title = request.tool_call.fields.title.as_deref()?.trim();
        let mut ids = HashMap::new();
        let mut seen = std::collections::HashSet::new();
        let mut options = Vec::new();
        for option in &request.options {
            let id = option.option_id.to_string();
            let label = option.name.trim();
            if option.kind != PermissionOptionKind::AllowOnce
                || id.trim().is_empty()
                || label.is_empty()
                || !seen.insert(&option.option_id)
                || ids.insert(label.to_owned(), id).is_some()
            {
                return None;
            }
            options.push(json!({"label":label, "description":label}));
        }
        Some(Self {
            input: json!({"questions":[{
                "header":"Antigravity", "question":title, "options":options, "multiSelect":false
            }]}),
            ids,
        })
    }

    fn answer(&self, data: &Value) -> Option<String> {
        if data["status"] != "answered" {
            return None;
        }
        let label = match &data["answers"]["0"] {
            Value::String(label) => label.as_str(),
            Value::Array(values) if values.len() == 1 => values[0].as_str()?,
            _ => return None,
        };
        self.ids.get(label).cloned()
    }
}

impl AcpClientService {
    pub(super) async fn ask_interaction(
        &self,
        ctx: &AcpRemoteSessionContext,
        turn: &str,
        tool_id: &str,
        request: &RequestPermissionRequest,
    ) -> RequestPermissionResponse {
        let session = &ctx.openbitfun_session_id;
        let active = || {
            !self.executions.is_cancelling(session)
                && self
                    .executions
                    .running_turn(session)
                    .is_some_and(|(owner, id)| owner == ctx.client_id && id == turn)
        };
        let Some(question) = Question::from_request(request).filter(|_| active()) else {
            return permission_response(None);
        };
        // Use the host-generated request ID: unrelated agents can reuse the
        // same toolCallId. The existing tool owns timeout, replay and cleanup.
        let context = ToolUseContext {
            tool_call_id: Some(tool_id.to_owned()),
            agent_type: Some(format!("acp:{}", ctx.client_id)),
            session_id: Some(session.clone()),
            dialog_turn_id: Some(turn.to_owned()),
            workspace: None,
            loaded_deferred_tool_specs: Vec::new(),
            primary_model_facts: Default::default(),
            model_client: None,
            custom_data: Default::default(),
            computer_use_host: None,
            runtime_tool_restrictions: Default::default(),
            runtime_handles: Default::default(),
        };
        let answer = match AskUserQuestionTool::new()
            .call(&question.input, &context)
            .await
        {
            Ok(results) if active() => results.first().and_then(|result| match result {
                ToolResult::Result { data, .. } => question.answer(data),
                _ => None,
            }),
            _ => None,
        };
        permission_response(answer)
    }
}

#[cfg(test)]
mod tests;
