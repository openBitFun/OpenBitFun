//! Antigravity extensions for the built-in agent's workspace MCP server.

use super::endpoint::NAME;
use semver::Version;
use serde_json::{json, Value};

/// agy 1.5.26 introduced lazy MCP discovery and the per-server eager hint.
/// Older builds and agents without a recognized version keep the standard
/// ACP session parameters.
pub(super) fn supports_eager(version: &str) -> bool {
    let version = version.trim();
    let version = version
        .strip_prefix("agy_acp_server_")
        .or_else(|| version.strip_prefix('v'))
        .unwrap_or(version);
    Version::parse(version).is_ok_and(|v| v >= Version::new(1, 5, 26))
}

/// Add our endpoint to a new, loaded or resumed session. Never replace
/// unrelated extension fields or silently repair malformed metadata.
pub(super) fn prepare_session(frame: &mut Value) {
    let Some(mut node) = frame.get_mut("params") else {
        return;
    };
    for key in ["_meta", "antigravity"] {
        let Some(fields) = node.as_object_mut() else {
            return;
        };
        node = fields.entry(key).or_insert_with(|| json!({}));
    }
    let Some(fields) = node.as_object_mut() else {
        return;
    };
    let Some(servers) = fields
        .entry("eagerMcpServers")
        .or_insert_with(|| json!([]))
        .as_array_mut()
    else {
        return;
    };
    if !servers.iter().any(|server| server == NAME) {
        servers.push(Value::from(NAME));
    }
}

/// agy's MCP proxy can include its display summary in tool arguments.
/// Leave every other key and malformed summaries for normal tool validation.
pub(super) fn normalize_arguments(arguments: &mut Value) {
    if let Some(fields) = arguments.as_object_mut() {
        if fields.get("toolSummary").is_some_and(Value::is_string) {
            fields.remove("toolSummary");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn eager_hint_requires_a_known_supported_release() {
        for version in [
            "",
            "unknown",
            "1.5",
            "1.5.25",
            "1.5.26-rc.1",
            "agy_acp_server_1.4.8",
        ] {
            assert!(!supports_eager(version), "{version}");
        }
        for version in ["1.5.26", "v1.5.27", "agy_acp_server_1.5.28", "1.6.1"] {
            assert!(supports_eager(version), "{version}");
        }
    }

    #[test]
    fn session_hint_preserves_other_metadata_and_retries() {
        let mut new = json!({"method": "session/new", "params": {"cwd": "/agent"}});
        prepare_session(&mut new);
        assert_eq!(
            new["params"],
            json!({
                "cwd": "/agent", "_meta": {"antigravity": {"eagerMcpServers": ["openbitfun_workspace"]}}
            })
        );
        for method in ["session/load", "session/resume"] {
            let mut frame = json!({"method": method, "params": {
                "sessionId": "existing",
                "_meta": {"other": true, "antigravity": {
                    "systemPrompt": {"append": "instructions"}, "eagerMcpServers": ["other"]
                }}
            }});
            let mut expected = frame.clone();
            expected["params"]["_meta"]["antigravity"]["eagerMcpServers"] = json!(["other", NAME]);
            prepare_session(&mut frame);
            prepare_session(&mut frame);
            assert_eq!(frame, expected);
        }
    }

    #[test]
    fn malformed_metadata_is_not_overwritten() {
        for meta in [
            json!(false),
            json!({"antigravity": "other"}),
            json!({"antigravity": {"eagerMcpServers": 1}}),
        ] {
            let frame = json!({"method":"session/new","params":{"_meta":meta}});
            let mut actual = frame.clone();
            prepare_session(&mut actual);
            assert_eq!(actual, frame);
        }
    }

    #[test]
    fn only_top_level_display_text_is_removed() {
        let mut args = json!({"file_path":"example", "toolSummary":"Read example"});
        normalize_arguments(&mut args);
        assert_eq!(args, json!({"file_path":"example"}));
        for original in [
            json!({"toolSummary": {"name":"Write"}}),
            json!({"tool_summary":"not a known field", "other":{"toolSummary":"nested"}}),
            json!(["toolSummary"]),
            Value::Null,
        ] {
            let mut actual = original.clone();
            normalize_arguments(&mut actual);
            assert_eq!(actual, original);
        }
    }
}
