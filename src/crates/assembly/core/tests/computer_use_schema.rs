#![cfg(all(feature = "agent-runtime", feature = "tools-computer-use"))]

use openbitfun_core::agentic::tools::{
    framework::{Tool, ToolUseContext},
    implementations::ComputerUseTool,
};

#[tokio::test]
async fn compact_mode_describes_conditional_foreground_for_gui_tasks() {
    let tool = ComputerUseTool::new();
    let mut text_only = ToolUseContext::for_tool_listing(None, None);
    text_only.primary_model_facts.supports_image_inputs = false;

    for schema in [
        tool.input_schema_for_model().await,
        tool.input_schema_for_model_with_context(Some(&text_only))
            .await,
    ] {
        let mode = schema["properties"]["mode"]["description"]
            .as_str()
            .expect("compact mode description");
        for clause in [
            "Default background",
            "Use foreground for the requested GUI task",
            "unsupported or verified ineffective",
            "unless the user required background-only/no-disruption",
        ] {
            assert!(mode.contains(clause), "missing {clause:?} in {mode:?}");
        }
        assert!(!mode.contains("user-requested takeover"), "{mode}");
    }
}
