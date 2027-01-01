//! The session runtime owns workspace selection, approval and tool execution.
//! A process on the agent device can only call the tools of an admitted turn.
use super::*;
use openbitfun_core::agentic::coordination::{get_global_coordinator, ExternalDelegationTurn};
use std::sync::Weak;
use tokio_util::sync::CancellationToken;

pub(in crate::client::manager) const GUIDANCE: &str = concat!(
    "<openbitfun-workspace>\n",
    "The user's project belongs to the session workspace. Your process directory is separate and does not contain the project. ",
    "Use only the openbitfun_workspace MCP tools for project operations, including file access, edits, git and running commands or tests. ",
    "Discover these tools first (ToolSearch if deferred). Use paths relative to the project root. ",
    "Start by listing the project and reading applicable AGENTS.md instructions. ",
    "Never substitute a built-in filesystem, shell, or subagent on this device. ",
    "If workspace tools are unavailable or an operation is denied, tell the user and stop that operation.\n",
    "</openbitfun-workspace>\n\n",
);

#[derive(Default)]
pub(super) struct Workspace {
    pub(super) stdio: AtomicBool,
    current: std::sync::Mutex<Weak<Turn>>,
}

struct Turn {
    id: String,
    runtime: ExternalDelegationTurn,
    cancel: CancellationToken,
}

pub(in crate::client::manager) struct Active(Arc<Turn>);

impl Drop for Active {
    fn drop(&mut self) {
        self.0.cancel.cancel();
    }
}

pub(in crate::client::manager) fn activate(
    resolved: &ResolvedClientSession,
    session: &str,
    admitted: Option<&str>,
) -> OpenBitFunResult<Option<Active>> {
    let (StartClientConfig::Fleet(target), Some(turn)) = (&resolved.client.launch, admitted) else {
        return Ok(None);
    };
    let coordinator = get_global_coordinator().ok_or_else(|| {
        OpenBitFunError::service("The session device's workspace runtime is unavailable")
    })?;
    let cancel = CancellationToken::new();
    let runtime = coordinator.external_delegation_turn_for_workspace(
        session.to_owned(),
        turn.to_owned(),
        resolved.cwd.to_string_lossy().into_owned(),
        target.remote_connection_id.clone(),
        0,
        cancel.clone(),
    )?;
    let active = Arc::new(Turn {
        // This opaque reference is carried outside the agent's prompt and
        // cannot be reused after cancel, handoff or a new turn.
        id: uuid::Uuid::new_v4().to_string(),
        runtime,
        cancel,
    });
    *target
        .workspace
        .current
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = Arc::downgrade(&active);
    Ok(Some(Active(active)))
}

impl Workspace {
    fn current(&self) -> Option<Arc<Turn>> {
        self.current
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .upgrade()
            .filter(|turn| !turn.cancel.is_cancelled())
    }

    pub(super) fn current_id(&self) -> Option<String> {
        self.current().map(|turn| turn.id.clone())
    }

    pub(super) fn cancel(&self) {
        if let Some(turn) = self.current() {
            turn.cancel.cancel();
        }
    }

    async fn execute(&self, mut call: WorkspaceCall, readonly: bool) -> OpenBitFunResult<String> {
        let active = self
            .current()
            .filter(|turn| call.turn.as_ref() == Some(&turn.id))
            .ok_or_else(|| OpenBitFunError::tool("The workspace turn is no longer active."))?;
        let arguments = call
            .params
            .get_mut("arguments")
            .map(Value::take)
            .unwrap_or_else(|| json!({}));
        let name = call.params["name"]
            .as_str()
            .ok_or_else(|| OpenBitFunError::tool("Missing workspace tool name."))?;
        active
            .runtime
            .execute_workspace_tool(name, arguments, readonly)
            .await
    }
}

impl Link {
    pub(super) async fn serve_workspace(&self) -> Result<(), Error> {
        let mut after = 0u64;
        loop {
            let value = self
                .exchange(Request::WorkspacePoll {
                    token: self.token.clone(),
                    after,
                })
                .await?;
            let Some(call) = serde_json::from_value::<Option<WorkspaceCall>>(value)
                .map_err(Error::into_internal_error)?
            else {
                continue;
            };
            let id = call.id;
            if after.checked_add(1) != Some(id) {
                return Err(
                    Error::internal_error().data("Fleet ACP workspace stream lost its position")
                );
            }
            let result = match call.method.as_str() {
                "tools/list" => {
                    let tools = ExternalDelegationTurn::workspace_tools(self.readonly)
                        .await
                        .map_err(|e| Error::internal_error().data(e.to_string()))?;
                    json!({"tools":tools})
                }
                "tools/call" => {
                    let (text, failed) = match self.workspace.execute(call, self.readonly).await {
                        Ok(text) => (text, false),
                        Err(error) => (error.to_string(), true),
                    };
                    json!({"content":[{"type":"text","text":text}],"isError":failed})
                }
                _ => return Err(Error::internal_error().data("Unsupported workspace request")),
            };
            // Retrying only the receipt keeps even non-idempotent edits and
            // shell commands single-shot after a lost response.
            self.exchange(Request::WorkspaceReply {
                token: self.token.clone(),
                id,
                result,
            })
            .await?;
            after = id;
        }
    }
}
