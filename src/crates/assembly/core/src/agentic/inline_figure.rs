//! The identity of a replayable FlowChat figure belongs to the producing session.
use std::path::Path;

use super::tools::framework::{ToolPathResolution, ToolUseContext};

#[cfg(feature = "remote-connect")]
mod bindings;
#[cfg(feature = "remote-connect")]
pub(crate) use bindings::{refreshed_figure_binding, sealed_figure_bindings};

const URI_PREFIX: &str = "openbitfun://current-session/artifacts/visualizations/v2/";
const LEGACY_URI_PREFIX: &str = "openbitfun://current-session/artifacts/visualizations/v1/";
pub(crate) const MAX_SOURCE_BYTES: usize = 1024 * 1024;

/// New writes use the v2 artifact namespace while reads continue to accept v1.
pub(crate) fn canonical_figure_write_path(path: &str) -> String {
    path.strip_prefix(LEGACY_URI_PREFIX)
        .map(|name| format!("{URI_PREFIX}{name}"))
        .unwrap_or_else(|| path.to_owned())
}

pub(crate) fn figure_uri(path: &str, session_dir: Option<&Path>) -> Option<String> {
    let filename = if let Some(name) = path.strip_prefix(URI_PREFIX) {
        name
    } else if let Some(name) = path.strip_prefix(LEGACY_URI_PREFIX) {
        name
    } else {
        let path = Path::new(path);
        if !path.is_absolute() {
            return None;
        }
        let parent = path.parent()?;
        let session_dir = session_dir?;
        if parent != session_dir.join("artifacts/visualizations/v2")
            && parent != session_dir.join("artifacts/visualizations/v1")
        {
            return None;
        }
        path.file_name()?.to_str()?
    };
    let slug = filename.strip_suffix(".html")?;
    if slug.is_empty()
        || slug.len() > 96
        || slug.starts_with('-')
        || !slug
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
    {
        return None;
    }
    Some(format!("{URI_PREFIX}{filename}"))
}

pub(super) fn written_figure_uri(
    context: &ToolUseContext,
    path: &ToolPathResolution,
) -> Option<String> {
    if path.uses_remote_workspace_backend() {
        return None;
    }
    if path.logical_path.starts_with(URI_PREFIX) || path.logical_path.starts_with(LEGACY_URI_PREFIX)
    {
        return figure_uri(&path.logical_path, None);
    }
    if !path.logical_path.ends_with(".html") {
        return None;
    }
    let root = context
        .current_workspace_session_dir(context.session_id.as_deref()?)
        .ok()?;
    figure_uri(&path.resolved_path, Some(&root))
}

pub(super) fn reference_hint(uri: &str) -> String {
    format!("\nFlowChat attaches this figure to your final reply automatically. Reply in ordinary prose. For explicit placement among several figures, the optional standalone reference is:\nvisualize{}", serde_json::json!({ "path": uri }))
}

#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FigureCheckRequest {
    pub source: String,
    pub user_request: Option<String>,
    pub uri: String,
    pub session_id: Option<String>,
    pub turn_id: Option<String>,
    pub tool_call_id: Option<String>,
}

#[derive(serde::Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct FigureCheckResult {
    pub rendered_source: Option<String>,
    pub bindings: Option<serde_json::Map<String, serde_json::Value>>,
    #[serde(default)]
    pub deferred: bool,
}

/// Implemented by the producing host. Headless runtimes defer the check to the reader.
pub type FigureVerifier = std::sync::Arc<
    dyn Fn(
            FigureCheckRequest,
        ) -> std::pin::Pin<
            Box<dyn std::future::Future<Output = Result<FigureCheckResult, String>> + Send>,
        > + Send
        + Sync,
>;
static VERIFIER: std::sync::OnceLock<FigureVerifier> = std::sync::OnceLock::new();
pub fn register_figure_verifier(verifier: FigureVerifier) {
    let _ = VERIFIER.set(verifier);
}

/// Accept one native program per new publication. Historical snapshots skip this gate.
pub(super) fn native_figure_payload(source: &str) -> bool {
    fn native_json(json: &str) -> bool {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(json) else {
            return false;
        };
        let Some(program) = value["content"].as_str() else {
            return false;
        };
        // Ignore literals and line comments when checking OpenUI component calls.
        static TOKENS: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
            regex::Regex::new(
                r#"(?s:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|//[^\n]*|\bHtmlView\s*\("#,
            )
            .unwrap()
        });
        value["kind"] == "openui-lang"
            && !program.trim().is_empty()
            && !TOKENS
                .find_iter(program)
                .any(|token| token.as_str().starts_with("HtmlView"))
    }
    if source.trim_start().starts_with('{') {
        return native_json(source);
    }
    let Ok(tree) = htmd::HtmlToMarkdown::new().html_to_tree(source) else {
        return false;
    };
    let root = tree.root();
    let html_children = root.children();
    let Some(html) = html_children.iter().find(|n| n.tag_name() == Some("html")) else {
        return false;
    };
    let sections = html.children();
    let Some(body) = sections.iter().find(|n| n.tag_name() == Some("body")) else {
        return false;
    };
    let contents = body.children();
    let mut figures = contents
        .iter()
        .filter(|n| n.tag_name().is_some() || n.text().is_some_and(|t| !t.trim().is_empty()));
    let Some(figure) = figures.next() else {
        return false;
    };
    if figures.next().is_some()
        || figure.tag_name() != Some("figure")
        || figure.attr("data-openbitfun-visualize").is_none()
    {
        return false;
    }
    let mut found = false;
    for child in figure.children().iter() {
        match child.tag_name() {
            None | Some("figcaption") => continue,
            Some("script")
                if !found
                    && child.attr("data-openbitfun-openui").is_some()
                    && child
                        .attr("type")
                        .is_some_and(|v| v.trim().eq_ignore_ascii_case("application/json")) =>
            {
                let nodes = child.children();
                found = nodes
                    .first()
                    .and_then(|n| n.text().map(|t| native_json(&t)))
                    .unwrap_or(false);
                if !found {
                    return false;
                }
            }
            _ => return false,
        }
    }
    found
}

pub(super) async fn verify_written_figure(
    context: &ToolUseContext,
    uri: &str,
    source: &str,
    data: &mut serde_json::Value,
    message: &mut String,
) {
    if context
        .custom_data
        .get(openbitfun_agent_runtime::remote_file_delivery::TOOL_CONTEXT_REMOTE_FILE_DELIVERY_KEY)
        .and_then(serde_json::Value::as_bool)
        == Some(true)
    {
        data["visualization_checked"] = false.into();
        message.push_str("\nThis reader needs a downloadable file. Write a standalone SVG or HTML in the workspace and include its computer:// link in the final answer.");
        return;
    }
    if source.trim().is_empty() || source.len() > MAX_SOURCE_BYTES {
        data["visualization_checked"] = false.into();
        message.push_str("\nThis revision cannot be published. Write a nonempty figure of at most 1 MiB before replying.");
        return;
    }
    if !native_figure_payload(source) {
        data["visualization_checked"] = false.into();
        message.push_str(&format!("\nThis figure was not published. Use Write or Edit at {uri} to supply a native OpenUI JSON object with kind openui-lang and a nonempty content program. Replace HtmlView and browser scripts with native components."));
        return;
    }
    let Some(verifier) = VERIFIER.get() else {
        data["visualization_check_deferred"] = true.into();
        message.push_str("\nThis runtime has no background renderer. FlowChat will check this revision on display.");
        message.push_str(&reference_hint(uri));
        return;
    };
    let request = FigureCheckRequest {
        source: source.to_owned(),
        user_request: context
            .custom_data
            .get(super::tools::tool_context_runtime::TURN_USER_REQUEST)
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned),
        uri: uri.into(),
        session_id: context.session_id.clone(),
        turn_id: context.dialog_turn_id.clone(),
        tool_call_id: context.tool_call_id.clone(),
    };
    match verifier(request).await.and_then(|rendered| {
        if rendered
            .rendered_source
            .as_ref()
            .is_some_and(|s| s.is_empty() || s.len() > MAX_SOURCE_BYTES)
        {
            Err("Invalid rendered figure size".to_owned())
        } else {
            Ok(rendered)
        }
    }) {
        Ok(rendered) => {
            if rendered.deferred {
                data["visualization_check_deferred"] = true.into();
                message.push_str("\nThe producing turn is unavailable to the background renderer. FlowChat will verify this revision with its recorded data on display.");
                message.push_str(&reference_hint(uri));
                return;
            }
            if let Some(bindings) = rendered.bindings {
                data["visualization_bindings"] = bindings.into();
            }
            if let Some(html) = rendered.rendered_source {
                data["visualization_rendered_bytes"] = html.len().into();
                data["visualization_rendered_source"] = html.into();
            }
            data["visualization_checked"] = true.into();
            message
                .push_str("\nFlowChat rendered and checked this exact revision in the background.");
            message.push_str(&reference_hint(uri));
        }
        Err(issue) => {
            data["visualization_checked"] = false.into();
            let issue: String = issue.chars().take(500).collect();
            message.push_str(&format!("\nFlowChat could not publish this revision: {issue}. Fix the fragment using Edit or Write at the same destination. The host repeats the check automatically."));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{canonical_figure_write_path, figure_uri};
    use std::path::Path;

    #[test]
    fn canonicalizes_legacy_and_current_figure_uris() {
        let session = Path::new("/tmp/session");
        for path in [
            "openbitfun://current-session/artifacts/visualizations/v1/legacy.html",
            "openbitfun://current-session/artifacts/visualizations/v2/current.html",
        ] {
            assert_eq!(
                figure_uri(path, Some(session)),
                Some(format!(
                    "openbitfun://current-session/artifacts/visualizations/v2/{}.html",
                    path.rsplit('/').next().unwrap().trim_end_matches(".html")
                ))
            );
        }
    }

    #[test]
    fn canonicalizes_legacy_figure_paths_for_new_writes() {
        assert_eq!(
            canonical_figure_write_path(
                "openbitfun://current-session/artifacts/visualizations/v1/legacy.html"
            ),
            "openbitfun://current-session/artifacts/visualizations/v2/legacy.html"
        );
        assert_eq!(
            canonical_figure_write_path(
                "openbitfun://current-session/artifacts/visualizations/v2/current.html"
            ),
            "openbitfun://current-session/artifacts/visualizations/v2/current.html"
        );
    }

    #[test]
    fn accepts_legacy_and_current_artifact_directories() {
        let session = Path::new("/tmp/session");
        assert_eq!(
            figure_uri(
                "/tmp/session/artifacts/visualizations/v1/legacy.html",
                Some(session)
            ),
            Some("openbitfun://current-session/artifacts/visualizations/v2/legacy.html".into())
        );
        assert_eq!(
            figure_uri(
                "/tmp/session/artifacts/visualizations/v2/current.html",
                Some(session)
            ),
            Some("openbitfun://current-session/artifacts/visualizations/v2/current.html".into())
        );
    }
}
