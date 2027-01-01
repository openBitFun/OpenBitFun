//! One stable tool for account-device references. A device id is opaque data:
//! sanitizing it into a tool name could alias another target, break provider
//! length limits and invalidate the manifest every time a device reconnects.
use super::{
    acp_external_agent_tool_input_schema, validate_acp_external_agent_tool_input,
    AcpExternalAgentToolDefinition, ValidationResult,
};
use serde_json::{json, Value};

// Local client names always end in "__prompt", even for a client named "fleet".
pub const FLEET_ACP_TOOL_NAME: &str = "acp__fleet_prompt";

pub fn fleet_acp_tool_definition() -> AcpExternalAgentToolDefinition {
    AcpExternalAgentToolDefinition {
        tool_name: FLEET_ACP_TOOL_NAME.into(),
        client_id: String::new(),
        display_name: "ACP".into(),
        user_facing_name: "ACP".into(),
        description: "Delegate to the ACP agent on another account device identified in the user message or acp__list_models. Copy the exact client field. The agent works on the current session project. Never substitute a local agent or guess a client.".into(),
        short_description: "Delegate to an ACP agent on another device.".into(),
        read_only: false,
    }
}

pub fn fleet_acp_tool_input_schema() -> Value {
    let mut schema = acp_external_agent_tool_input_schema();
    let fields = schema["properties"].as_object_mut().unwrap();
    fields.remove("workspace_path");
    fields.insert(
        "client".into(),
        json!({
            "type": "string",
            "description": "Exact fleet:<device>/<agent> client from acp__list_models or the user’s ACP reference."
        }),
    );
    schema["required"] = json!(["client", "prompt"]);
    schema["x-property-order"] = json!([
        "client",
        "prompt",
        "model_id",
        "thought_level",
        "timeout_seconds"
    ]);
    schema
}

pub fn validate_fleet_acp_tool_input(input: &Value) -> ValidationResult {
    if input.get("workspace_path").is_some()
        || !input["client"]
            .as_str()
            .and_then(|client| client.strip_prefix("fleet:"))
            .and_then(|reference| reference.split_once('/'))
            .is_some_and(|(device, agent)| {
                !device.trim().is_empty()
                    && !agent.trim().is_empty()
                    && !agent.starts_with("fleet:")
            })
    {
        return ValidationResult {
            result: false,
            error_code: Some(400),
            message: Some(
                "Use the full fleet ACP client reference and the current workspace.".into(),
            ),
            meta: None,
        };
    }
    validate_acp_external_agent_tool_input(input)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fleet_reference_keeps_the_full_destination_and_inherits_the_project() {
        assert_ne!(
            FLEET_ACP_TOOL_NAME,
            crate::build_acp_external_agent_tool_name("fleet")
        );
        let schema = fleet_acp_tool_input_schema();
        assert_eq!(schema["required"], json!(["client", "prompt"]));
        assert!(schema["properties"].get("workspace_path").is_none());
        let mut input = json!({"client":"fleet:worker/codex", "prompt":"review"});
        assert!(validate_fleet_acp_tool_input(&input).result);
        input["workspace_path"] = json!("/elsewhere");
        assert!(!validate_fleet_acp_tool_input(&input).result);
        for client in ["codex", "fleet:/demo", "fleet:a/", "fleet:a/fleet:b/demo"] {
            assert!(
                !validate_fleet_acp_tool_input(&json!({"client":client, "prompt":"review"})).result
            );
        }
    }
}
