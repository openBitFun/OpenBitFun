//! MiniApp ↔ normal-session bridge and instance-scoped chat operations.
//!
//! Owns backend-first normal session resolution, creation, persistent
//! `miniappBinding` metadata, direct turn submission, turn cancellation,
//! turn-text fallback, and read-only compact chat snapshots.
use super::*;
use crate::api::agentic_api::{create_desktop_session, CreateSessionRequest};
use crate::api::session_policy_api::{
    stop_dialog_turn, submit_user_message, StopDialogTurnRequest, SubmitUserMessageRequest,
};
use crate::runtime::{DesktopRuntimeContext, DesktopSessionScopeRequest};
use openbitfun_core::agentic::coordination::{ConversationCoordinator, DialogScheduler};
use openbitfun_core::agentic::core::{MessageContent, MessageRole};
use openbitfun_core::agentic::image_analysis::ImageContextData;
use openbitfun_core::miniapp::agent_bridge::{
    extract_agent_turn_text, MiniAppAgentRateLimiter, MiniAppAgentTurnMessage,
    MiniAppAgentTurnMessageRole,
};
use openbitfun_core::miniapp::MiniAppPermissions;
use openbitfun_core::service::config::types::ChatInputSendDuringTurn;
use openbitfun_core::service::session::{
    DialogTurnData, SessionKind, SessionMetadata, SessionStatus, TurnStatus,
};
use openbitfun_core::service::workspace::{WorkspaceInfo, WorkspaceKind};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

pub(super) const MINIAPP_BINDING_METADATA_KEY: &str = "miniappBinding";
const MAX_TRACKED_NORMAL_TURNS_PER_INSTANCE: usize = 32;
const MAX_CHAT_CONTEXT_FILES: usize = 16;
const MAX_CHAT_CONTEXT_TOTAL_BYTES: usize = 8 * 1024 * 1024;
const MAX_RETAINED_CONTEXT_TURN_DIRS: usize = 8;

static CHAT_SUBMIT_RATE_LIMITER: OnceLock<MiniAppAgentRateLimiter> = OnceLock::new();

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct MiniAppSessionBinding {
    pub app_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_subdir: Option<String>,
}

/// Legacy strict-mode check for `chatSnapshot` and `require_session`.
pub(super) fn chat_allowed(permissions: &MiniAppPermissions, strict: bool) -> bool {
    permissions.agent.as_ref().is_some_and(|p| p.enabled)
        && (!strict || permissions.host.as_ref().is_some_and(|p| p.chat_composer))
}

/// 2.0 normal-session collaboration check: any MiniApp with `permissions.agent.enabled`
/// or `permissions.host.chat_composer` may collaborate with normal sessions.
pub(super) fn chat_submit_allowed(permissions: &MiniAppPermissions) -> bool {
    permissions.agent.as_ref().is_some_and(|p| p.enabled)
        || permissions.host.as_ref().is_some_and(|p| p.chat_composer)
}

pub(super) fn require_session(
    host: &DesktopMiniApps,
    instance_id: &str,
    session_id: &str,
) -> Result<(), String> {
    if !host
        .sessions
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(instance_id)
        .is_some_and(|sessions| sessions.contains(session_id))
    {
        return Err("MiniApp cannot access a session it does not own".into());
    }
    Ok(())
}

pub(super) fn has_tracked_session(
    host: &DesktopMiniApps,
    instance_id: &str,
    session_id: &str,
) -> bool {
    let in_hidden = host
        .sessions
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(instance_id)
        .is_some_and(|sessions| sessions.contains(session_id));
    if in_hidden {
        return true;
    }
    let in_normal = host
        .normal_sessions
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(instance_id)
        .is_some_and(|sessions| sessions.contains(session_id));
    if in_normal {
        return true;
    }
    host.normal_turns
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(instance_id)
        .is_some_and(|turns| turns.iter().any(|turn| turn.session_id == session_id))
}

pub(super) fn track_normal_session(host: &DesktopMiniApps, instance_id: &str, session_id: &str) {
    host.normal_sessions
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .entry(instance_id.to_owned())
        .or_default()
        .insert(session_id.to_owned());
}

pub(super) fn register_normal_turn(
    host: &DesktopMiniApps,
    instance_id: &str,
    session_id: &str,
    turn_id: &str,
) {
    track_normal_session(host, instance_id, session_id);
    let mut turns_map = host.normal_turns.lock().unwrap_or_else(|p| p.into_inner());
    let list = turns_map.entry(instance_id.to_owned()).or_default();
    if let Some(existing) = list
        .iter_mut()
        .find(|entry| entry.session_id == session_id && entry.turn_id == turn_id)
    {
        existing.terminal_status = None;
        return;
    }
    if list.len() >= MAX_TRACKED_NORMAL_TURNS_PER_INSTANCE {
        if let Some(pos) = list
            .iter()
            .position(|entry| entry.terminal_status.is_some())
        {
            list.remove(pos);
        } else {
            list.remove(0);
        }
    }
    list.push(TrackedNormalTurn {
        session_id: session_id.to_owned(),
        turn_id: turn_id.to_owned(),
        subagent_sessions: HashSet::new(),
        terminal_status: None,
    });
}

fn update_normal_turn_id(
    host: &DesktopMiniApps,
    instance_id: &str,
    session_id: &str,
    old_turn_id: &str,
    new_turn_id: &str,
) {
    if old_turn_id == new_turn_id {
        return;
    }
    let mut turns_map = host.normal_turns.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(list) = turns_map.get_mut(instance_id) {
        if let Some(entry) = list
            .iter_mut()
            .find(|entry| entry.session_id == session_id && entry.turn_id == old_turn_id)
        {
            entry.turn_id = new_turn_id.to_owned();
        }
    }
}

fn remove_normal_turn(host: &DesktopMiniApps, instance_id: &str, session_id: &str, turn_id: &str) {
    let mut turns_map = host.normal_turns.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(list) = turns_map.get_mut(instance_id) {
        list.retain(|entry| !(entry.session_id == session_id && entry.turn_id == turn_id));
    }
}

fn mark_normal_turn_terminal(
    host: &DesktopMiniApps,
    instance_id: &str,
    session_id: &str,
    turn_id: &str,
    status: &str,
) {
    let mut turns_map = host.normal_turns.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(list) = turns_map.get_mut(instance_id) {
        if let Some(entry) = list
            .iter_mut()
            .find(|entry| entry.session_id == session_id && entry.turn_id == turn_id)
        {
            entry.terminal_status = Some(status.to_owned());
        }
    }
}

fn lookup_normal_turn_status(
    host: &DesktopMiniApps,
    instance_id: &str,
    session_id: &str,
    turn_id: &str,
) -> Option<String> {
    host.normal_turns
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(instance_id)
        .and_then(|list| {
            list.iter()
                .rev()
                .find(|entry| entry.session_id == session_id && entry.turn_id == turn_id)
                .and_then(|entry| entry.terminal_status.clone())
        })
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn opt_trimmed(params: &Value, key: &str) -> Option<String> {
    params
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

fn sanitize_turn_dir_segment(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                ch
            } else {
                '_'
            }
        })
        .take(96)
        .collect();
    if cleaned.is_empty() {
        format!("turn-{}", now_ms())
    } else {
        cleaned
    }
}

fn validate_chat_context_filename(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed.chars().any(|ch| ch.is_control())
    {
        return Err(format!("Invalid MiniApp context filename: {name}"));
    }
    Ok(trimmed.to_string())
}

fn prune_old_context_dirs(context_root: &std::path::Path, keep: usize) {
    let Ok(entries) = std::fs::read_dir(context_root) else {
        return;
    };
    let mut dirs: Vec<(std::time::SystemTime, std::path::PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if !path.is_dir() {
                return None;
            }
            let modified = entry
                .metadata()
                .ok()
                .and_then(|meta| meta.modified().ok())
                .unwrap_or(UNIX_EPOCH);
            Some((modified, path))
        })
        .collect();
    if dirs.len() <= keep {
        return;
    }
    dirs.sort_by_key(|dir| std::cmp::Reverse(dir.0));
    for (_, old_dir) in dirs.into_iter().skip(keep) {
        let _ = std::fs::remove_dir_all(old_dir);
    }
}

/// Materializes per-turn immutable context files under `<app_data_dir>/context/<turn_id>/`
/// so concurrent or rapid multi-topic turns never overwrite each other.
pub(super) async fn write_chat_context_files(
    state: &AppState,
    app_id: &str,
    turn_key: Option<&str>,
    files: &[Value],
) -> Result<Vec<Value>, String> {
    if files.len() > MAX_CHAT_CONTEXT_FILES {
        return Err(format!(
            "Too many MiniApp context files (max {MAX_CHAT_CONTEXT_FILES})"
        ));
    }
    let mut prepared: Vec<(String, String)> = Vec::with_capacity(files.len());
    let mut total_bytes: usize = 0;
    for entry in files {
        let Some(obj) = entry.as_object() else {
            return Err("MiniApp context file entry must be an object".into());
        };
        let raw_name = obj
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| "MiniApp context file requires a string name".to_string())?;
        let name = validate_chat_context_filename(raw_name)?;
        let content_val = obj
            .get("content")
            .ok_or_else(|| format!("MiniApp context file '{name}' requires content"))?;
        let content = match content_val {
            Value::String(text) => text.clone(),
            other => serde_json::to_string_pretty(other).map_err(|e| e.to_string())?,
        };
        total_bytes = total_bytes.saturating_add(content.len());
        if total_bytes > MAX_CHAT_CONTEXT_TOTAL_BYTES {
            return Err(format!(
                "MiniApp context files exceed size limit ({MAX_CHAT_CONTEXT_TOTAL_BYTES} bytes)"
            ));
        }
        prepared.push((name, content));
    }

    let data_dir = crate::api::miniapp_api::resolve_miniapp_data_dir(state, app_id).await;
    let context_root = data_dir.join("context");
    let turn_segment = turn_key
        .map(sanitize_turn_dir_segment)
        .unwrap_or_else(|| format!("turn-{}", uuid::Uuid::new_v4()));
    let context_dir = context_root.join(turn_segment);
    tokio::task::spawn_blocking(move || -> Result<Vec<Value>, String> {
        std::fs::create_dir_all(&context_dir)
            .map_err(|e| format!("Failed to create MiniApp context directory: {e}"))?;
        let mut written = Vec::with_capacity(prepared.len());
        for (name, content) in prepared {
            let target = context_dir.join(&name);
            std::fs::write(&target, content.as_bytes())
                .map_err(|e| format!("Failed to write MiniApp context file '{name}': {e}"))?;
            written.push(json!({
                "name": name,
                "path": target.to_string_lossy().to_string(),
            }));
        }
        prune_old_context_dirs(&context_root, MAX_RETAINED_CONTEXT_TURN_DIRS);
        Ok(written)
    })
    .await
    .map_err(|e| format!("MiniApp context file task failed: {e}"))?
}

fn is_hidden_miniapp_or_subagent(metadata: &SessionMetadata) -> bool {
    metadata.session_kind == SessionKind::Subagent
        || metadata
            .created_by
            .as_deref()
            .is_some_and(|owner| owner.starts_with("miniapp-agent:"))
}

fn read_miniapp_binding(metadata: &SessionMetadata) -> Option<MiniAppSessionBinding> {
    metadata
        .custom_metadata
        .as_ref()
        .and_then(|custom| custom.get(MINIAPP_BINDING_METADATA_KEY))
        .and_then(|raw| serde_json::from_value::<MiniAppSessionBinding>(raw.clone()).ok())
}

async fn resolve_default_assistant_workspace(state: &AppState) -> Result<WorkspaceInfo, String> {
    if let Some(ws) = state
        .workspace_service
        .get_primary_assistant_workspace()
        .await
    {
        return Ok(ws);
    }
    let all = state.workspace_service.list_workspace_infos().await;
    if let Some(ws) = all
        .iter()
        .find(|ws| ws.workspace_kind == WorkspaceKind::Assistant)
    {
        return Ok(ws.clone());
    }
    if let Some(ws) = all
        .iter()
        .find(|ws| ws.workspace_kind != WorkspaceKind::Remote)
    {
        return Ok(ws.clone());
    }
    Err("No local workspace is available for MiniApp sessions".into())
}

struct ResolvedNormalSession {
    session_id: String,
    session_name: String,
    workspace_id: String,
    workspace_path: String,
    is_remote_workspace: bool,
    miniapp_binding: Option<MiniAppSessionBinding>,
}

async fn load_normal_session(
    state: &AppState,
    coordinator: &ConversationCoordinator,
    default_workspace: &WorkspaceInfo,
    session_id: &str,
    explicit_workspace_id: Option<&str>,
) -> Result<Option<ResolvedNormalSession>, String> {
    let sessions = coordinator.get_session_manager();

    // 1. Try explicit workspace if provided.
    if let Some(ws_id) = explicit_workspace_id
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        if let Ok(ws) = state.workspace_service.require_workspace(ws_id).await {
            let is_remote = ws.workspace_kind == WorkspaceKind::Remote;
            if is_remote {
                if let Some(session) = sessions.get_session(session_id) {
                    let is_hidden = session
                        .created_by
                        .as_deref()
                        .is_some_and(|owner| owner.starts_with("miniapp-agent:"));
                    if !is_hidden {
                        return Ok(Some(ResolvedNormalSession {
                            session_id: session.session_id.clone(),
                            session_name: session.session_name.clone(),
                            workspace_id: ws.id,
                            workspace_path: ws.root_path.to_string_lossy().to_string(),
                            is_remote_workspace: true,
                            miniapp_binding: None,
                        }));
                    }
                }
            } else if let Some(metadata) = sessions
                .load_session_metadata(&ws.root_path, session_id)
                .await
                .map_err(|error| error.to_string())?
            {
                if !is_hidden_miniapp_or_subagent(&metadata)
                    && metadata.status != SessionStatus::Archived
                {
                    let miniapp_binding = read_miniapp_binding(&metadata);
                    return Ok(Some(ResolvedNormalSession {
                        session_id: metadata.session_id,
                        session_name: metadata.session_name,
                        workspace_id: ws.id,
                        workspace_path: ws.root_path.to_string_lossy().to_string(),
                        is_remote_workspace: false,
                        miniapp_binding,
                    }));
                }
            }
        }
    }

    // 2. Resolve from session binding index (handles any local/assistant workspace).
    if let Some(binding) = sessions.resolve_session_workspace_binding(session_id).await {
        let storage_dir = binding.session_storage_dir();
        let workspace_id = binding.workspace_id.clone().unwrap_or_default();
        let workspace_record = if !workspace_id.is_empty() {
            state
                .workspace_service
                .require_workspace(&workspace_id)
                .await
                .ok()
        } else {
            None
        };
        let is_remote = workspace_record
            .as_ref()
            .is_some_and(|ws| ws.workspace_kind == WorkspaceKind::Remote);
        if let Ok(Some(metadata)) = sessions
            .load_session_metadata(&storage_dir, session_id)
            .await
        {
            if !is_hidden_miniapp_or_subagent(&metadata)
                && metadata.status != SessionStatus::Archived
            {
                let resolved_ws_id = workspace_record
                    .as_ref()
                    .map(|ws| ws.id.clone())
                    .filter(|id| !id.is_empty())
                    .unwrap_or_else(|| {
                        if storage_dir == default_workspace.root_path {
                            default_workspace.id.clone()
                        } else {
                            workspace_id
                        }
                    });
                let resolved_ws_path = workspace_record
                    .as_ref()
                    .map(|ws| ws.root_path.to_string_lossy().to_string())
                    .or_else(|| metadata.workspace_path.clone())
                    .unwrap_or_else(|| storage_dir.to_string_lossy().to_string());
                let miniapp_binding = read_miniapp_binding(&metadata);
                return Ok(Some(ResolvedNormalSession {
                    session_id: metadata.session_id,
                    session_name: metadata.session_name,
                    workspace_id: resolved_ws_id,
                    workspace_path: resolved_ws_path,
                    is_remote_workspace: is_remote,
                    miniapp_binding,
                }));
            }
        }
    }

    // 3. Direct check in the default primary assistant workspace.
    if let Ok(Some(metadata)) = sessions
        .load_session_metadata(&default_workspace.root_path, session_id)
        .await
    {
        if !is_hidden_miniapp_or_subagent(&metadata) && metadata.status != SessionStatus::Archived {
            let miniapp_binding = read_miniapp_binding(&metadata);
            return Ok(Some(ResolvedNormalSession {
                session_id: metadata.session_id,
                session_name: metadata.session_name,
                workspace_id: default_workspace.id.clone(),
                workspace_path: default_workspace.root_path.to_string_lossy().to_string(),
                is_remote_workspace: false,
                miniapp_binding,
            }));
        }
    }

    Ok(None)
}

fn derive_session_name(
    explicit_name: Option<&str>,
    display_text: Option<&str>,
    title: Option<&str>,
    fallback: &str,
) -> String {
    for raw in [explicit_name, display_text, title].into_iter().flatten() {
        let single_line = raw.split_whitespace().collect::<Vec<_>>().join(" ");
        if !single_line.is_empty() {
            let clipped: String = single_line.chars().take(48).collect();
            return clipped;
        }
    }
    fallback.to_string()
}

fn validate_inline_images(raw: Option<&Value>) -> Result<Vec<ImageContextData>, String> {
    let Some(value) = raw else {
        return Ok(Vec::new());
    };
    let Some(array) = value.as_array() else {
        return Ok(Vec::new());
    };
    let mut images = Vec::new();
    for (idx, item) in array.iter().enumerate() {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let data_url = obj
            .get("data_url")
            .or_else(|| obj.get("dataUrl"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let Some(data_url) = data_url else {
            return Err("MiniApp image attachments require inline image data".into());
        };
        if obj
            .get("image_path")
            .or_else(|| obj.get("imagePath"))
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty())
        {
            return Err("MiniApp image attachments must not contain host filesystem paths".into());
        }
        let mime_type = obj
            .get("mime_type")
            .or_else(|| obj.get("mimeType"))
            .and_then(Value::as_str)
            .unwrap_or("image/png")
            .to_owned();
        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| format!("miniapp-img-{}-{idx}", now_ms()));
        let metadata = obj
            .get("metadata")
            .cloned()
            .and_then(|val| serde_json::from_value(val).ok());
        images.push(ImageContextData {
            id,
            image_path: None,
            data_url: Some(data_url),
            mime_type,
            metadata,
        });
    }
    Ok(images)
}

/// Resolves a MiniApp's persisted normal session (by `sessionId` or `scopeId`)
/// without creating blank junk sessions or failing loudly on deleted/legacy IDs.
pub(super) async fn resolve_session(
    app: &HostHandle,
    instance: &MiniAppInstance,
    params: Value,
) -> Result<Value, String> {
    let state = app.state::<AppState>();
    let coordinator = app.state::<Arc<ConversationCoordinator>>();
    let runtime = app.state::<DesktopRuntimeContext>();
    let host = app.state::<DesktopMiniApps>();
    let default_ws = resolve_default_assistant_workspace(&state).await?;
    let requested_session_id = opt_trimmed(&params, "sessionId");
    let explicit_workspace_id = opt_trimmed(&params, "workspaceId");
    let scope_id = opt_trimmed(&params, "scopeId");

    if let Some(session_id) = requested_session_id {
        if let Some(resolved) = load_normal_session(
            &state,
            coordinator.as_ref(),
            &default_ws,
            &session_id,
            explicit_workspace_id.as_deref(),
        )
        .await?
        {
            track_normal_session(&host, &instance.instance_id, &resolved.session_id);
            return Ok(json!({
                "status": "found",
                "sessionId": resolved.session_id,
                "workspaceId": resolved.workspace_id,
                "workspacePath": resolved.workspace_path,
                "isRemoteWorkspace": resolved.is_remote_workspace,
                "sessionName": resolved.session_name,
                "miniappBinding": resolved.miniapp_binding,
            }));
        }
        return Ok(json!({
            "status": "missing",
            "sessionId": Value::Null,
            "workspaceId": default_ws.id,
            "workspacePath": default_ws.root_path.to_string_lossy().to_string(),
            "isRemoteWorkspace": false,
        }));
    }

    if let Some(scope_id) = scope_id {
        let records = runtime
            .session_application()
            .list_persisted_sessions(DesktopSessionScopeRequest {
                workspace_id: Some(default_ws.id.clone()),
                workspace_path: default_ws.root_path.to_string_lossy().to_string(),
                remote_connection_id: None,
                remote_ssh_host: None,
            })
            .await
            .unwrap_or_default();
        let matched = records
            .into_iter()
            .filter(|meta| {
                !is_hidden_miniapp_or_subagent(meta) && meta.status != SessionStatus::Archived
            })
            .filter(|meta| {
                read_miniapp_binding(meta).is_some_and(|binding| {
                    binding.app_id == instance.app_id
                        && binding.scope_id.as_deref() == Some(scope_id.as_str())
                })
            })
            .max_by_key(|meta| meta.last_active_at);
        if let Some(meta) = matched {
            track_normal_session(&host, &instance.instance_id, &meta.session_id);
            let binding = read_miniapp_binding(&meta);
            return Ok(json!({
                "status": "found",
                "sessionId": meta.session_id,
                "workspaceId": default_ws.id,
                "workspacePath": default_ws.root_path.to_string_lossy().to_string(),
                "isRemoteWorkspace": false,
                "sessionName": meta.session_name,
                "miniappBinding": binding,
            }));
        }
    }

    Ok(json!({
        "status": "unbound",
        "sessionId": Value::Null,
        "workspaceId": default_ws.id,
        "workspacePath": default_ws.root_path.to_string_lossy().to_string(),
        "isRemoteWorkspace": false,
    }))
}

/// Creates a real, visible normal session in the target workspace (defaulting
/// to the primary assistant workspace) and persists `custom_metadata.miniappBinding`.
pub(super) async fn create_bound_session(
    app: &HostHandle,
    instance: &MiniAppInstance,
    params: Value,
) -> Result<Value, String> {
    let state = app.state::<AppState>();
    let miniapp = state
        .miniapp_manager
        .get(&instance.app_id)
        .await
        .map_err(|e| e.to_string())?;
    if !chat_submit_allowed(&miniapp.permissions) {
        return Err("MiniApp lacks permission to create a chat session".into());
    }
    let coordinator = app.state::<Arc<ConversationCoordinator>>();
    let runtime = app.state::<DesktopRuntimeContext>();
    let host = app.state::<DesktopMiniApps>();

    let target_ws = if let Some(ws_id) = opt_trimmed(&params, "workspaceId") {
        let ws = state
            .workspace_service
            .require_workspace(&ws_id)
            .await
            .map_err(|e| e.to_string())?;
        if ws.workspace_kind == WorkspaceKind::Remote {
            return Err("MiniApp sessions require a local workspace on this device".into());
        }
        ws
    } else {
        resolve_default_assistant_workspace(&state).await?
    };

    let scope_id = opt_trimmed(&params, "scopeId");
    let title = opt_trimmed(&params, "title").or_else(|| Some(miniapp.name.clone()));
    let workspace_subdir = opt_trimmed(&params, "workspaceSubdir");
    let session_name = derive_session_name(
        opt_trimmed(&params, "sessionName").as_deref(),
        opt_trimmed(&params, "displayText").as_deref(),
        title.as_deref(),
        &miniapp.name,
    );

    let created = create_desktop_session(
        coordinator.as_ref(),
        &state,
        &runtime,
        CreateSessionRequest {
            session_id: None,
            request_id: None,
            session_name: session_name.clone(),
            agent_type: "Standard".to_string(),
            session_kind: Some(SessionKind::Standard),
            workspace_id: Some(target_ws.id.clone()),
            workspace_path: target_ws.root_path.to_string_lossy().to_string(),
            project_workspace_path: None,
            execution_target: None,
            reuse_blank: None,
            remote_connection_id: None,
            remote_ssh_host: None,
            relationship: None,
            deep_review_run_manifest: None,
            review_target_evidence: None,
            admitted_review_revision: None,
            config: None,
        },
    )
    .await?;

    let binding = MiniAppSessionBinding {
        app_id: instance.app_id.clone(),
        scope_id,
        title,
        workspace_subdir,
    };
    let _ = coordinator
        .get_session_manager()
        .merge_session_custom_metadata(
            &created.session_id,
            json!({ MINIAPP_BINDING_METADATA_KEY: binding }),
        )
        .await;
    crate::fleet::refresh_workspace_now(Some(&target_ws.id)).await;
    track_normal_session(&host, &instance.instance_id, &created.session_id);

    Ok(json!({
        "sessionId": created.session_id,
        "workspaceId": target_ws.id,
        "workspacePath": target_ws.root_path.to_string_lossy().to_string(),
        "sessionName": created.session_name,
        "created": true,
        "miniappBinding": binding,
    }))
}

/// Validates and registers an existing normal session with this MiniApp instance,
/// optionally persisting `miniappBinding` metadata.
pub(super) async fn bind_normal_session(
    app: &HostHandle,
    instance: &MiniAppInstance,
    params: Value,
) -> Result<Value, String> {
    let state = app.state::<AppState>();
    let miniapp = state
        .miniapp_manager
        .get(&instance.app_id)
        .await
        .map_err(|e| e.to_string())?;
    if !chat_submit_allowed(&miniapp.permissions) {
        return Err("MiniApp lacks permission to bind a chat session".into());
    }
    let session_id = string(&params, "sessionId")?;
    let explicit_ws = opt_trimmed(&params, "workspaceId");
    let coordinator = app.state::<Arc<ConversationCoordinator>>();
    let host = app.state::<DesktopMiniApps>();
    let default_ws = resolve_default_assistant_workspace(&state).await?;

    let Some(resolved) = load_normal_session(
        &state,
        coordinator.as_ref(),
        &default_ws,
        &session_id,
        explicit_ws.as_deref(),
    )
    .await?
    else {
        return Err("Session does not exist on this device".into());
    };

    track_normal_session(&host, &instance.instance_id, &resolved.session_id);
    if params.get("persistBinding").and_then(Value::as_bool) == Some(true)
        && !resolved.is_remote_workspace
    {
        let binding = MiniAppSessionBinding {
            app_id: instance.app_id.clone(),
            scope_id: opt_trimmed(&params, "scopeId"),
            title: opt_trimmed(&params, "title").or_else(|| Some(miniapp.name.clone())),
            workspace_subdir: opt_trimmed(&params, "workspaceSubdir"),
        };
        let _ = coordinator
            .get_session_manager()
            .merge_session_custom_metadata(
                &resolved.session_id,
                json!({ MINIAPP_BINDING_METADATA_KEY: binding }),
            )
            .await;
        crate::fleet::refresh_workspace_now(Some(&resolved.workspace_id)).await;
    }

    Ok(json!({
        "sessionId": resolved.session_id,
        "workspaceId": resolved.workspace_id,
        "workspacePath": resolved.workspace_path,
        "isRemoteWorkspace": resolved.is_remote_workspace,
        "sessionName": resolved.session_name,
    }))
}

/// Submits a MiniApp turn directly into a normal session on the Rust backend,
/// registering event tracking BEFORE submission so zero `agentic://*` events
/// are dropped and every client (companion window, main window, mobile, WebUI)
/// receives the live turn identically.
pub(super) async fn submit_normal_turn(
    app: &HostHandle,
    instance: &MiniAppInstance,
    params: Value,
) -> Result<Value, String> {
    let state = app.state::<AppState>();
    let miniapp = state
        .miniapp_manager
        .get(&instance.app_id)
        .await
        .map_err(|e| e.to_string())?;
    if !chat_submit_allowed(&miniapp.permissions) {
        return Err("MiniApp lacks permission for chat.submitTurn".into());
    }
    let rate_limit = miniapp
        .permissions
        .agent
        .as_ref()
        .and_then(|perms| perms.rate_limit_per_minute)
        .unwrap_or(0);
    CHAT_SUBMIT_RATE_LIMITER
        .get_or_init(MiniAppAgentRateLimiter::default)
        .check(&instance.app_id, rate_limit, now_ms())?;

    let raw_prompt = opt_trimmed(&params, "prompt")
        .or_else(|| opt_trimmed(&params, "text"))
        .unwrap_or_default();
    let display_text = opt_trimmed(&params, "displayText")
        .or_else(|| opt_trimmed(&params, "userText"))
        .unwrap_or_else(|| raw_prompt.clone());
    let images = validate_inline_images(
        params
            .get("imageContexts")
            .or_else(|| params.get("attachments")),
    )?;
    if raw_prompt.is_empty() && images.is_empty() {
        return Err("chat.submitTurn requires non-empty prompt or imageContexts".into());
    }

    let coordinator = app.state::<Arc<ConversationCoordinator>>();
    let host = app.state::<DesktopMiniApps>();
    let default_ws = resolve_default_assistant_workspace(&state).await?;

    let requested_session_id = opt_trimmed(&params, "sessionId");
    let explicit_ws = opt_trimmed(&params, "workspaceId");
    let scope_id = opt_trimmed(&params, "scopeId");
    let title = opt_trimmed(&params, "title").or_else(|| Some(miniapp.name.clone()));
    let workspace_subdir = opt_trimmed(&params, "workspaceSubdir");
    let create_if_missing = params
        .get("createIfMissing")
        .and_then(Value::as_bool)
        .unwrap_or(true);

    let (session_id, workspace_id, workspace_path, created_session) = if let Some(sid) =
        requested_session_id
    {
        if let Some(resolved) = load_normal_session(
            &state,
            coordinator.as_ref(),
            &default_ws,
            &sid,
            explicit_ws.as_deref(),
        )
        .await?
        {
            if resolved.is_remote_workspace {
                return Err(
                        "Remote workspace sessions cannot directly collaborate with a local MiniApp; open the local floating companion chat instead".into(),
                    );
            }
            (
                resolved.session_id,
                resolved.workspace_id,
                resolved.workspace_path,
                false,
            )
        } else if create_if_missing {
            let created = create_bound_session(
                app,
                instance,
                json!({
                    "scopeId": scope_id,
                    "title": title,
                    "displayText": display_text,
                    "workspaceSubdir": workspace_subdir,
                }),
            )
            .await?;
            (
                string(&created, "sessionId")?,
                string(&created, "workspaceId")?,
                string(&created, "workspacePath")?,
                true,
            )
        } else {
            return Err("Target session no longer exists on this device".into());
        }
    } else {
        let created = create_bound_session(
            app,
            instance,
            json!({
                "scopeId": scope_id,
                "title": title,
                "displayText": display_text,
                "workspaceSubdir": workspace_subdir,
                "workspaceId": explicit_ws,
            }),
        )
        .await?;
        (
            string(&created, "sessionId")?,
            string(&created, "workspaceId")?,
            string(&created, "workspacePath")?,
            true,
        )
    };

    let turn_id = opt_trimmed(&params, "turnId")
        .or_else(|| opt_trimmed(&params, "runId"))
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());

    let mut submitted_prompt = if raw_prompt.is_empty() {
        display_text.clone()
    } else {
        raw_prompt
    };
    if let Some(files) = params.get("contextFiles").and_then(Value::as_array) {
        if !files.is_empty() {
            let written =
                write_chat_context_files(&state, &instance.app_id, Some(&turn_id), files).await?;
            let lines: Vec<String> = written
                .iter()
                .filter_map(|entry| {
                    let name = entry.get("name")?.as_str()?;
                    let path = entry.get("path")?.as_str()?;
                    Some(format!("- {name}: {path}"))
                })
                .collect();
            if !lines.is_empty() {
                submitted_prompt = format!(
                    "{submitted_prompt}\n\n[MiniApp Context Files]\nThe host materialized the following context files for this turn:\n{}",
                    lines.join("\n")
                );
            }
        }
    }

    let send_during_turn = params
        .get("sendDuringTurn")
        .and_then(|val| serde_json::from_value::<ChatInputSendDuringTurn>(val.clone()).ok());

    // Register BEFORE submitting so zero early `agentic://*` events are missed.
    register_normal_turn(&host, &instance.instance_id, &session_id, &turn_id);

    let submit_result = submit_user_message(
        app.state::<AppState>(),
        app.clone(),
        app.state::<DesktopRuntimeContext>(),
        app.state::<Arc<ConversationCoordinator>>(),
        app.state::<Arc<DialogScheduler>>(),
        SubmitUserMessageRequest {
            session_id: session_id.clone(),
            workspace_id: Some(workspace_id.clone()),
            workspace_path: Some(workspace_path.clone()),
            remote_connection_id: None,
            remote_ssh_host: None,
            text: submitted_prompt,
            display_text: Some(display_text),
            agent_type: None,
            attachments: images,
            turn_id: Some(turn_id.clone()),
            continue_from_turn_id: None,
            user_message_metadata: Some(json!({
                "miniappSource": {
                    "appId": instance.app_id,
                    "scopeId": scope_id,
                }
            })),
            send_during_turn,
        },
    )
    .await;

    let response = match submit_result {
        Ok(resp) => {
            if resp.outcome == "failed" {
                remove_normal_turn(&host, &instance.instance_id, &session_id, &turn_id);
                return Err(resp
                    .error
                    .unwrap_or_else(|| "Failed to submit MiniApp turn".into()));
            }
            update_normal_turn_id(
                &host,
                &instance.instance_id,
                &session_id,
                &turn_id,
                &resp.turn_id,
            );
            resp
        }
        Err(error) => {
            remove_normal_turn(&host, &instance.instance_id, &session_id, &turn_id);
            return Err(error);
        }
    };

    Ok(json!({
        "sessionId": session_id,
        "workspaceId": workspace_id,
        "workspacePath": workspace_path,
        "turnId": response.turn_id,
        "actionRunId": response.turn_id,
        "outcome": response.outcome,
        "createdSession": created_session,
    }))
}

/// Cancels/interrupts an active turn in a normal session tracked by this MiniApp instance.
pub(super) async fn cancel_normal_turn(
    app: &HostHandle,
    instance: &MiniAppInstance,
    params: Value,
) -> Result<Value, String> {
    let state = app.state::<AppState>();
    let miniapp = state
        .miniapp_manager
        .get(&instance.app_id)
        .await
        .map_err(|e| e.to_string())?;
    if !chat_submit_allowed(&miniapp.permissions) {
        return Err("MiniApp lacks permission for chat.cancelTurn".into());
    }
    let session_id = string(&params, "sessionId")?;
    let turn_id = opt_trimmed(&params, "turnId");
    let host = app.state::<DesktopMiniApps>();
    if !has_tracked_session(&host, &instance.instance_id, &session_id) {
        return Err("MiniApp cannot cancel a turn in a session it has not bound".into());
    }

    let response = stop_dialog_turn(
        app.state::<DesktopRuntimeContext>(),
        app.state::<AppState>(),
        app.state::<Arc<DialogScheduler>>(),
        StopDialogTurnRequest {
            session_id: session_id.clone(),
            dialog_turn_id: turn_id.clone(),
        },
    )
    .await?;

    mark_normal_turn_terminal(
        &host,
        &instance.instance_id,
        &session_id,
        &response.turn_id,
        "cancelled",
    );

    Ok(json!({
        "sessionId": session_id,
        "turnId": response.turn_id,
        "method": response.method,
    }))
}

/// Reads the final assistant text of a normal-session turn owned/bound by this
/// MiniApp instance as a reliable fallback when streaming hiccups or reloads occur.
pub(super) async fn normal_turn_text(
    app: &HostHandle,
    instance: &MiniAppInstance,
    params: Value,
) -> Result<Value, String> {
    let state = app.state::<AppState>();
    let miniapp = state
        .miniapp_manager
        .get(&instance.app_id)
        .await
        .map_err(|e| e.to_string())?;
    if !chat_submit_allowed(&miniapp.permissions) {
        return Err("MiniApp lacks permission for chat.getTurnText".into());
    }
    let session_id = string(&params, "sessionId")?;
    let turn_id = string(&params, "turnId")?;
    let host = app.state::<DesktopMiniApps>();
    if !has_tracked_session(&host, &instance.instance_id, &session_id) {
        return Err("MiniApp cannot read a turn from a session it has not bound".into());
    }

    let terminal_status =
        lookup_normal_turn_status(&host, &instance.instance_id, &session_id, &turn_id);
    let coordinator = app.state::<Arc<ConversationCoordinator>>();
    let messages = coordinator
        .get_session_manager()
        .get_context_messages(&session_id)
        .await
        .unwrap_or_default();

    let turn_messages: Vec<MiniAppAgentTurnMessage> = messages
        .iter()
        .map(|message| {
            let role = if message.role == MessageRole::Assistant {
                MiniAppAgentTurnMessageRole::Assistant
            } else if message.role == MessageRole::Tool {
                MiniAppAgentTurnMessageRole::Tool
            } else {
                MiniAppAgentTurnMessageRole::Other
            };
            let text = match &message.content {
                MessageContent::Text(text) => text.clone(),
                MessageContent::Multimodal { text, .. } => text.clone(),
                MessageContent::Mixed { text, .. } => text.clone(),
                MessageContent::ToolResult { .. } => String::new(),
            };
            MiniAppAgentTurnMessage {
                turn_id: message.metadata.turn_id.clone(),
                role,
                is_tool_result: matches!(message.content, MessageContent::ToolResult { .. }),
                text,
            }
        })
        .collect();
    let mut text = extract_agent_turn_text(&turn_messages, &turn_id);

    // Fallback to persisted session turns if the session is no longer hot in memory.
    if text.is_empty() {
        if let Some(binding) = coordinator
            .get_session_manager()
            .resolve_session_workspace_binding(&session_id)
            .await
        {
            let runtime = app.state::<DesktopRuntimeContext>();
            let storage_path = binding.session_storage_dir().to_string_lossy().to_string();
            if let Ok(restored) = runtime
                .session_application()
                .restore_session_view(
                    DesktopSessionScopeRequest {
                        workspace_id: binding.workspace_id,
                        workspace_path: storage_path,
                        remote_connection_id: None,
                        remote_ssh_host: None,
                    },
                    &session_id,
                    false,
                    Some(32),
                    |_| {},
                )
                .await
            {
                if let Some(found) = restored.turns.into_iter().find(|t| t.turn_id == turn_id) {
                    text = found
                        .model_rounds
                        .into_iter()
                        .flat_map(|r| r.text_items)
                        .map(|item| item.content)
                        .filter(|s| !s.trim().is_empty())
                        .collect::<Vec<_>>()
                        .join("\n\n");
                }
            }
        }
    }

    Ok(json!({
        "text": text,
        "terminalStatus": terminal_status,
    }))
}

fn project_turn(turn: DialogTurnData) -> Value {
    let status = match turn.status {
        TurnStatus::InProgress => "running",
        TurnStatus::Completed => "completed",
        TurnStatus::Error => "failed",
        TurnStatus::Cancelled => "cancelled",
    };
    let rounds: Vec<_> = turn.model_rounds.into_iter().map(|round| {
        json!({"id":round.id,"text":round.text_items.into_iter().map(|item| item.content).collect::<Vec<_>>().join("\n\n")})
    }).collect();
    json!({"id":turn.turn_id,"user":turn.user_message.content,"rounds":rounds,"status":status,"error":turn.error})
}

pub(super) async fn snapshot(
    app: &HostHandle,
    instance: &MiniAppInstance,
    session_id: &str,
) -> Result<Value, String> {
    let state = app.state::<AppState>();
    let miniapp = state
        .miniapp_manager
        .get(&instance.app_id)
        .await
        .map_err(|e| e.to_string())?;
    let strict = state
        .miniapp_manager
        .uses_market_strict_runtime(&instance.app_id)
        .await;
    if !chat_allowed(&miniapp.permissions, strict) {
        return Err("MiniApp lacks permission for chat history".into());
    }
    require_session(
        &app.state::<DesktopMiniApps>(),
        &instance.instance_id,
        session_id,
    )?;
    // ensureSession/agent.run already restored and validated this session. The
    // controller never supplies its filesystem path or another workspace ID.
    let coordinator = app.state::<Arc<ConversationCoordinator>>();
    let session = coordinator
        .get_session_manager()
        .get_session(session_id)
        .ok_or("MiniApp session is unavailable; rebind it through agent.ensureSession")?;
    let workspace_id = session
        .config
        .workspace_id
        .ok_or("MiniApp session has no owning workspace identity")?;
    let runtime = app.state::<DesktopRuntimeContext>();
    let restored = runtime
        .session_application()
        .restore_session_view(
            DesktopSessionScopeRequest {
                workspace_id: Some(workspace_id),
                workspace_path: String::new(),
                remote_connection_id: None,
                remote_ssh_host: None,
            },
            session_id,
            true,
            Some(16),
            |_| {},
        )
        .await
        .map_err(|e| e.to_string())?;
    let is_partial = restored.turns.len() < restored.total_turn_count;
    let turns: Vec<_> = restored
        .turns
        .into_iter()
        .filter(|turn| turn.kind.is_transcript_visible())
        .map(project_turn)
        .collect();
    let runtime = restored.runtime_event_snapshot.map(|snapshot| {
        let events: Vec<_> = snapshot.events.into_iter()
            .filter_map(openbitfun_events::project_agentic_frontend_event)
            .filter_map(|event| {
                let name = event.event_name.strip_prefix("agentic://")?;
                if !matches!(name, "dialog-turn-started" | "model-round-started" | "text-chunk"
                    | "tool-event" | "dialog-turn-completed" | "dialog-turn-failed" | "dialog-turn-cancelled") {
                    return None;
                }
                // Keep full tool arguments/results and other host internals out
                // of this compact presentation response.
                let mut payload = serde_json::Map::new();
                for key in ["sessionId", "turnId", "roundId", "attemptId", "text", "userInput", "originalUserInput", "success", "error", "message"] {
                    if let Some(value) = event.payload.get(key) { payload.insert(key.into(), value.clone()); }
                }
                payload.insert("sourceEvent".into(), json!(name));
                Some(Value::Object(payload))
            }).collect();
        json!({"streamId":snapshot.stream_id,"cursor":snapshot.cursor,"activeTurnId":snapshot.active_turn_id,"events":events})
    });
    Ok(json!({"sessionId":session_id,"turns":turns,"isPartial":is_partial,"runtime":runtime}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chat_permissions_keep_legacy_builtins_and_default_deny_market_apps() {
        let legacy: MiniAppPermissions =
            serde_json::from_value(json!({"agent":{"enabled":true}})).unwrap();
        assert!(chat_allowed(&legacy, false));
        assert!(!chat_allowed(&legacy, true));
        assert!(chat_submit_allowed(&legacy));
        let market: MiniAppPermissions =
            serde_json::from_value(json!({"agent":{"enabled":true},"host":{"chat_composer":true}}))
                .unwrap();
        assert!(chat_allowed(&market, true));
        assert!(chat_submit_allowed(&market));
        assert!(!chat_allowed(&MiniAppPermissions::default(), false));
        assert!(!chat_submit_allowed(&MiniAppPermissions::default()));
    }

    #[test]
    fn session_scope_cannot_cross_instances_even_for_the_same_app() {
        let host = DesktopMiniApps::default();
        host.sessions
            .lock()
            .unwrap()
            .insert("first".into(), HashSet::from(["owned".into()]));
        assert!(require_session(&host, "first", "owned").is_ok());
        assert!(require_session(&host, "second", "owned").is_err());
        assert!(require_session(&host, "first", "other").is_err());
    }

    #[test]
    fn normal_turn_tracking_bounds_history_and_isolates_instances() {
        let host = DesktopMiniApps::default();
        register_normal_turn(&host, "inst-a", "sess-1", "turn-1");
        assert!(has_tracked_session(&host, "inst-a", "sess-1"));
        assert!(!has_tracked_session(&host, "inst-b", "sess-1"));
        assert_eq!(
            lookup_normal_turn_status(&host, "inst-a", "sess-1", "turn-1"),
            None
        );
        mark_normal_turn_terminal(&host, "inst-a", "sess-1", "turn-1", "completed");
        assert_eq!(
            lookup_normal_turn_status(&host, "inst-a", "sess-1", "turn-1").as_deref(),
            Some("completed")
        );
        update_normal_turn_id(&host, "inst-a", "sess-1", "turn-1", "turn-steered");
        assert_eq!(
            lookup_normal_turn_status(&host, "inst-a", "sess-1", "turn-steered").as_deref(),
            Some("completed")
        );
        remove_normal_turn(&host, "inst-a", "sess-1", "turn-steered");
        assert_eq!(
            lookup_normal_turn_status(&host, "inst-a", "sess-1", "turn-steered"),
            None
        );
    }

    #[test]
    fn miniapp_session_binding_roundtrips_tolerantly() {
        let binding = MiniAppSessionBinding {
            app_id: "builtin-ppt-live".into(),
            scope_id: Some("deck-42".into()),
            title: Some("PPT Live".into()),
            workspace_subdir: Some("decks/project-42".into()),
        };
        let encoded = serde_json::to_value(&binding).unwrap();
        assert_eq!(encoded["appId"], "builtin-ppt-live");
        assert_eq!(encoded["scopeId"], "deck-42");
        assert_eq!(encoded["workspaceSubdir"], "decks/project-42");
        let decoded: MiniAppSessionBinding = serde_json::from_value(encoded).unwrap();
        assert_eq!(decoded, binding);

        // Minimal legacy payload without optional fields deserializes cleanly.
        let minimal: MiniAppSessionBinding =
            serde_json::from_value(json!({"appId": "demo"})).unwrap();
        assert_eq!(minimal.app_id, "demo");
        assert_eq!(minimal.scope_id, None);
    }

    #[test]
    fn legacy_turn_projects_messages_without_tool_payloads() {
        let legacy = json!({
            "turn_id":"turn", "turn_index":0, "session_id":"session", "timestamp":1,
            "user_message":{"id":"user","content":"Make a slide","timestamp":1},
            "model_rounds":[{"id":"round","turn_id":"turn","round_index":0,"timestamp":1,"start_time":1,"status":"completed",
                "text_items":[{"id":"text","content":"Done","is_streaming":false,"timestamp":1}],
                "tool_items":[],"thinking_items":[]}], "start_time":1,"status":"completed"
        });
        let turn: DialogTurnData = serde_json::from_value(legacy).unwrap();
        let result = project_turn(turn);
        assert_eq!(result["user"], "Make a slide");
        assert_eq!(result["rounds"][0]["text"], "Done");
        assert_eq!(result["status"], "completed");
        assert!(result.get("modelRounds").is_none());
    }
}
