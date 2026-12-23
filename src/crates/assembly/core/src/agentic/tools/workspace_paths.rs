//! Workspace path resolution for agent tools.
//!
//! When OpenBitFun runs on Windows but the open workspace is a **remote SSH** (POSIX) tree,
//! `std::path::Path` treats paths like `/home/user/proj` as non-absolute and joins them
//! incorrectly. Remote sessions must use POSIX path semantics for tool arguments.

use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
pub use openbitfun_agent_tools::{
    build_openbitfun_current_session_uri, is_openbitfun_current_session_uri,
    is_openbitfun_runtime_uri, is_openbitfun_tool_uri, ParsedOpenBitFunCurrentSessionUri,
    ParsedOpenBitFunRuntimeUri, OPENBITFUN_CURRENT_SESSION_URI_PREFIX,
    OPENBITFUN_RUNTIME_URI_PREFIX,
};
use std::path::Path;

// Private read operands for model tools only. Keep persisted references and
// controller paths on the existing contract, including the owning workspace ID.
// Never expand these in arbitrary text, shell commands or file contents.
pub(super) const SESSION_INPUT: &str = "{{session}}/";
const RUNTIME_INPUT: &str = "{{runtime}}/";

pub(crate) fn model_input_reference(path: &str) -> std::borrow::Cow<'_, str> {
    if let Some(rest) = path.strip_prefix(OPENBITFUN_CURRENT_SESSION_URI_PREFIX) {
        return format!("{SESSION_INPUT}{rest}").into();
    }
    if let Some(rest) = path.strip_prefix(OPENBITFUN_RUNTIME_URI_PREFIX) {
        return format!("{RUNTIME_INPUT}{rest}").into();
    }
    path.into()
}

pub(super) fn tool_input_path(path: &str) -> OpenBitFunResult<std::borrow::Cow<'_, str>> {
    let (prefix, rest) = if let Some(rest) = path.trim().strip_prefix(SESSION_INPUT) {
        (OPENBITFUN_CURRENT_SESSION_URI_PREFIX, rest)
    } else if let Some(rest) = path.trim().strip_prefix(RUNTIME_INPUT) {
        (OPENBITFUN_RUNTIME_URI_PREFIX, rest)
    } else {
        return Ok(path.into());
    };
    if rest.contains('\\')
        || rest.split('/').any(|part| {
            matches!(part, "" | "." | "..")
                || matches!(part.as_bytes(), [drive, b':', ..] if drive.is_ascii_alphabetic())
        })
    {
        return Err(OpenBitFunError::validation(
            "Invalid private file reference",
        ));
    }
    Ok(format!("{prefix}{rest}").into())
}

/// Never reinterpret a session destination as a file in a different workspace.
/// The caller must choose the actual destination before permission checks.
pub(crate) fn validate_output_path(path: &str) -> Result<(), String> {
    let path = path.trim();
    if path.starts_with(SESSION_INPUT)
        || path.starts_with(RUNTIME_INPUT)
        || path
            .get(.."openbitfun:".len())
            .is_some_and(|scheme| scheme.eq_ignore_ascii_case("openbitfun:"))
    {
        return Err("Choose a workspace-relative file path or an absolute path on the workspace host. Private input references cannot be used as output paths.".into());
    }
    Ok(())
}

pub fn normalize_path(path: &str) -> String {
    openbitfun_agent_tools::normalize_host_path(path)
}

pub fn resolve_path_with_workspace(
    path: &str,
    workspace_root: Option<&Path>,
) -> OpenBitFunResult<String> {
    openbitfun_agent_tools::resolve_host_path_with_workspace(path, workspace_root)
        .map_err(|error| OpenBitFunError::tool(error.to_string()))
}

pub fn resolve_path(path: &str) -> OpenBitFunResult<String> {
    openbitfun_agent_tools::resolve_host_path(path)
        .map_err(|error| OpenBitFunError::tool(error.to_string()))
}

pub fn normalize_runtime_relative_path(path: &str) -> OpenBitFunResult<String> {
    openbitfun_agent_tools::normalize_runtime_relative_path(path)
        .map_err(|error| OpenBitFunError::tool(error.to_string()))
}

pub fn parse_openbitfun_runtime_uri(path: &str) -> OpenBitFunResult<ParsedOpenBitFunRuntimeUri> {
    openbitfun_agent_tools::parse_openbitfun_runtime_uri(path)
        .map_err(|error| OpenBitFunError::tool(error.to_string()))
}

pub fn build_openbitfun_runtime_uri(
    workspace_scope: &str,
    relative_path: &str,
) -> OpenBitFunResult<String> {
    openbitfun_agent_tools::build_openbitfun_runtime_uri(workspace_scope, relative_path)
        .map_err(|error| OpenBitFunError::tool(error.to_string()))
}

/// POSIX absolute: after normalizing backslashes, path starts with `/`.
pub fn posix_style_path_is_absolute(path: &str) -> bool {
    openbitfun_agent_tools::posix_style_path_is_absolute(path)
}

/// Resolve a path using POSIX rules (for remote SSH workspaces).
pub fn posix_resolve_path_with_workspace(
    path: &str,
    workspace_root: Option<&str>,
) -> OpenBitFunResult<String> {
    openbitfun_agent_tools::posix_resolve_path_with_workspace(path, workspace_root)
        .map_err(|error| OpenBitFunError::tool(error.to_string()))
}

/// Unified resolver: POSIX semantics when the workspace is remote SSH; otherwise host `Path`.
pub fn resolve_workspace_tool_path(
    path: &str,
    workspace_root: Option<&str>,
    workspace_is_remote: bool,
) -> OpenBitFunResult<String> {
    openbitfun_agent_tools::resolve_workspace_tool_path(path, workspace_root, workspace_is_remote)
        .map_err(|error| OpenBitFunError::tool(error.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[tokio::test]
    async fn file_tool_contracts_do_not_advertise_private_urls() {
        use crate::agentic::tools::{implementations::*, Tool};
        let tools: &[&dyn Tool] = &[
            &FileReadTool::new(),
            &FileWriteTool::new(),
            &FileEditTool::new(),
            &DeleteFileTool::new(),
            &LSTool::new(),
            &GlobTool::new(),
            &GrepTool::new(),
            #[cfg(feature = "tools-git")]
            &GetFileDiffTool::new(),
            #[cfg(feature = "tools-image-analysis")]
            &ViewImageTool::new(),
            #[cfg(feature = "tools-office-documents")]
            &GenOfficeFileTool::new(),
        ];
        for tool in tools {
            for text in [
                tool.description().await.unwrap(),
                tool.short_description(),
                tool.input_schema_for_model().await.to_string(),
            ] {
                assert!(!text.contains("openbitfun://"), "{}", tool.name());
            }
        }
    }

    #[tokio::test]
    async fn private_read_operands_are_never_workspace_edit_or_delete_targets() {
        use crate::agentic::tools::{
            implementations::{DeleteFileTool, FileEditTool},
            Tool, ToolUseContext,
        };
        use crate::agentic::WorkspaceBinding;
        use serde_json::json;
        let root = tempfile::tempdir().unwrap();
        let context = ToolUseContext::for_tool_listing(
            Some(WorkspaceBinding::new(None, root.path().to_owned())),
            None,
        );
        let path = "{{session}}/artifacts/report.txt";
        let file = root.path().join(path);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "keep").unwrap();
        let edit = FileEditTool::new();
        let delete = DeleteFileTool::new();
        let operations: [(&dyn Tool, _); 2] = [
            (
                &edit,
                json!({"file_path":path,"old_string":"keep","new_string":"changed"}),
            ),
            (&delete, json!({"path":path})),
        ];
        for (tool, input) in operations {
            assert!(!tool.validate_input(&input, Some(&context)).await.result);
            assert!(tool.permission_intents(&input, &context).is_err());
            assert!(tool.call_impl(&input, &context).await.is_err());
        }
        assert_eq!(std::fs::read_to_string(file).unwrap(), "keep");
    }

    #[test]
    fn resolves_relative_paths_from_workspace_root() {
        let resolved = resolve_path_with_workspace("src/main.rs", Some(Path::new("/repo")))
            .expect("path should resolve");

        assert_eq!(
            PathBuf::from(resolved),
            Path::new("/repo").join("src/main.rs")
        );
    }

    #[test]
    fn posix_absolute_starts_with_slash() {
        let r =
            posix_resolve_path_with_workspace("/home/user/file.txt", Some("/should/not/matter"))
                .unwrap();
        assert_eq!(r, "/home/user/file.txt");
    }

    #[test]
    fn posix_relative_joins_workspace() {
        let r = posix_resolve_path_with_workspace("src/main.rs", Some("/home/proj")).unwrap();
        assert_eq!(r, "/home/proj/src/main.rs");
    }

    #[test]
    fn runtime_uri_round_trips_and_normalizes_separators() {
        let uri = build_openbitfun_runtime_uri("workspace-123", r"plans\demo.plan.md").unwrap();
        assert_eq!(uri, "openbitfun://runtime/workspace-123/plans/demo.plan.md");

        let parsed = parse_openbitfun_runtime_uri(&uri).unwrap();
        assert_eq!(parsed.workspace_scope, "workspace-123");
        assert_eq!(parsed.relative_path, "plans/demo.plan.md");
    }

    #[test]
    fn runtime_uri_rejects_parent_directory_escape() {
        let err = build_openbitfun_runtime_uri("workspace-123", "../secret.txt")
            .expect_err("runtime URI should reject parent directory escape");

        assert!(err.to_string().contains("cannot escape"));
    }
}
