//! The session host owns the ACP protocol, transcript and permission mailbox.
//! Only the configured agent process runs on a second, same-account device.
//! Workspace tools execute back on the session host. The peer creates its
//! own loopback MCP endpoint. Neither endpoint credentials nor the session
//! host's launch directory are needed to start the agent.
use super::*;
use agent_client_protocol::{Channel, ConnectTo};
use futures::{stream, StreamExt};
use openbitfun_core::agentic::session_policy::{SessionModeSource, ACP_MODE_PREFIX};
use serde_json::Value;
use std::sync::OnceLock;

mod antigravity;
mod endpoint;
mod integration;
mod owner;
mod pi;
mod workspace;
pub(super) use owner::Owner;
use workspace::Workspace;
pub(super) use workspace::{activate, GUIDANCE};

pub(super) const PREFIX: &str = "fleet:";
const CALL_TIMEOUT: Duration = Duration::from_secs(20);
const CATALOG_TIMEOUT: Duration = Duration::from_secs(2);

/// Runtime devices other than this session host which advertise fleet_acp_v1.
pub struct FleetAcpDevice {
    pub id: String,
    pub name: String,
    pub online: bool,
}

/// Installed once by the host. Each operation uses the current account's links.
pub trait FleetAcpPeers: Send + Sync {
    fn self_device_id(&self) -> Option<String>;
    fn devices(&self) -> Vec<FleetAcpDevice>;
    fn call<'a>(
        &'a self,
        device_id: &'a str,
        args: Value,
    ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + 'a>>;
}

#[derive(Deserialize, Serialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Request {
    Catalog,
    Open {
        client_id: String,
        workspace_key: String,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        subagent: bool,
    },
    Write {
        token: String,
        seq: u64,
        frame: Value,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        stdio: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turn: Option<String>,
    },
    Read {
        token: String,
        after: u64,
    },
    WorkspacePoll {
        token: String,
        after: u64,
    },
    WorkspaceReply {
        token: String,
        id: u64,
        result: Value,
    },
    Close {
        token: String,
    },
}

#[derive(Clone, Deserialize, Serialize)]
struct WorkspaceCall {
    id: u64,
    turn: Option<String>,
    method: String,
    params: Value,
}

#[derive(Deserialize, Serialize)]
struct AgentInfo {
    id: String,
    name: String,
    // An older peer can serve a main session without accepting delegation.
    #[serde(default)]
    subagent: bool,
    #[serde(
        default,
        rename = "defaultModelId",
        skip_serializing_if = "Option::is_none"
    )]
    default_model_id: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Opened {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    default_model_id: Option<String>,
    token: String,
    permission_mode: AcpClientPermissionMode,
    readonly: bool,
    #[serde(default)]
    workspace_stdio: bool,
    /// Older providers did not check whether their Pi adapter exposed tools.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    workspace_extension: Option<bool>,
    #[serde(default)]
    supports_set_mode: bool,
}

#[derive(Deserialize, Serialize)]
struct Batch {
    seq: u64,
    frames: Vec<Value>,
    closed: bool,
}

fn valid_client(id: &str) -> bool {
    !id.trim().is_empty() && id.trim() == id && !id.starts_with(PREFIX)
}

impl AcpClientService {
    pub fn set_fleet_peers(&self, peers: Arc<dyn FleetAcpPeers>) {
        let _ = self.fleet_peers.set(peers);
    }

    pub(in crate::client) fn has_online_acp_peer(&self) -> bool {
        self.fleet_peers
            .get()
            .is_some_and(|peers| peers.devices().iter().any(|d| d.online))
    }

    /// Only called by the same-account mesh host verb, never by a UI command.
    pub async fn handle_fleet_acp(self: &Arc<Self>, mut args: Value) -> Result<Value, String> {
        let request =
            serde_json::from_value(args.get_mut("request").map(Value::take).unwrap_or_default())
                .map_err(|e| format!("Invalid fleet ACP request: {e}"))?;
        if matches!(request, Request::Catalog) {
            // Do not recursively ask our peers or send the local description
            // (it contains the configured command and its arguments).
            let agents: Vec<_> = self
                .local_mode_sources()
                .await
                .map_err(|_| "Cannot read the ACP configuration on this device.")?
                .into_iter()
                .filter(|agent| agent.source.availability.as_deref() == Some("ready"))
                .filter_map(|agent| {
                    let id = agent.source.client_id?;
                    valid_client(&id).then_some(AgentInfo {
                        id,
                        name: agent.source.name,
                        subagent: agent.subagent,
                        default_model_id: agent.default_model_id,
                    })
                })
                .collect();
            return Ok(json!(agents));
        }
        self.fleet_owner.handle(self, request).await
    }

    pub(super) async fn fleet_mode_sources(&self) -> Vec<CatalogAgent> {
        let Some(peers) = self.fleet_peers.get() else {
            return Vec::new();
        };
        let mut devices = peers.devices();
        devices.retain(|d| d.online && !d.id.is_empty() && !d.id.contains('/'));
        devices.sort_by_cached_key(|d| (d.name.to_lowercase(), d.id.clone()));
        // Bound the wait for the entire catalog. A slow device must not hide
        // another device's agents or hold up this host's local modes.
        let mut requests = stream::iter(devices.into_iter().enumerate())
            .map(|(index, device)| async move {
                let response = peers
                    .call(&device.id, json!({"request": Request::Catalog}))
                    .await;
                let agents = response.and_then(|value| {
                    serde_json::from_value::<Vec<AgentInfo>>(value)
                        .map_err(|error| format!("Invalid ACP catalog: {error}"))
                });
                (index, device, agents)
            })
            .buffer_unordered(8);
        let mut groups = std::collections::BTreeMap::new();
        let _ = tokio::time::timeout(CATALOG_TIMEOUT, async {
            while let Some((index, device, result)) = requests.next().await {
                let agents = match result {
                    Ok(agents) => agents,
                    Err(error) => {
                        debug!("Fleet ACP catalog unavailable on {}: {error}", device.id);
                        continue;
                    }
                };
                let device_name = if device.name.trim().is_empty() {
                    &device.id
                } else {
                    &device.name
                };
                let mut entries = Vec::new();
                for agent in agents.into_iter().filter(|a| valid_client(&a.id)) {
                    let id = format!("{PREFIX}{}/{}", device.id, agent.id);
                    let name = if agent.name.trim().is_empty() {
                        &agent.id
                    } else {
                        &agent.name
                    };
                    entries.push(CatalogAgent {
                        default_model_id: agent.default_model_id,
                        subagent: agent.subagent,
                        source: SessionModeSource {
                            id: format!("{ACP_MODE_PREFIX}{id}"),
                            name: name.to_owned(),
                            description: device_name.to_owned(),
                            runtime_kind: Some("acp".into()),
                            client_id: Some(id),
                            availability: Some("ready".into()),
                            status_hint: Some("fleet_acp".into()),
                        },
                    });
                }
                groups.insert(index, entries);
            }
        })
        .await;
        groups.into_values().flatten().collect()
    }

    pub(super) fn fleet_target(&self, client: &str) -> OpenBitFunResult<Option<Target>> {
        let Some(reference) = client.strip_prefix(PREFIX) else {
            return Ok(None);
        };
        let (device_id, client_id) = reference
            .split_once('/')
            .filter(|(device, id)| !device.trim().is_empty() && valid_client(id))
            .ok_or_else(|| OpenBitFunError::validation("Invalid fleet ACP agent reference"))?;
        let peers = self
            .fleet_peers
            .get()
            .ok_or_else(|| OpenBitFunError::service("The account device network is unavailable"))?;
        let device = peers
            .devices()
            .into_iter()
            .find(|d| d.id == device_id)
            .ok_or_else(|| {
                OpenBitFunError::service(format!(
                    "Device '{device_id}' is unavailable or does not support fleet ACP"
                ))
            })?;
        if !device.online {
            return Err(OpenBitFunError::service(format!(
                "ACP device '{}' is offline",
                device.name
            )));
        }
        Ok(Some(Target {
            peers: peers.clone(),
            device_id: device.id,
            client_id: client_id.to_owned(),
            role: Role::Conversation,
            remote_connection_id: None,
            permission_mode: OnceLock::new(),
            default_model_id: OnceLock::new(),
            supports_stdio: OnceLock::new(),
            workspace_extension: OnceLock::new(),
            supports_set_mode: OnceLock::new(),
            workspace: Arc::default(),
        }))
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Role {
    Conversation,
    Delegate,
    ModelDiscovery,
}

pub(super) struct Target {
    peers: Arc<dyn FleetAcpPeers>,
    device_id: String,
    client_id: String,
    pub(super) role: Role,
    // Session host only. Never forward this connection identity or its root to the agent provider.
    pub(super) remote_connection_id: Option<String>,
    pub(super) permission_mode: OnceLock<AcpClientPermissionMode>,
    pub(super) default_model_id: OnceLock<String>,
    supports_stdio: OnceLock<bool>,
    workspace_extension: OnceLock<bool>,
    pub(super) supports_set_mode: OnceLock<bool>,
    workspace: Arc<Workspace>,
}

// A restored session reuses its directory, even if a different frontend drives
// it. Session ids can also exist on other runtime devices (e.g. after import).
fn workspace_key(session_device: &str, connection_id: &str) -> String {
    let key = format!("{}:{session_device}{connection_id}", session_device.len());
    crate::client::execution::hash_receipt_text(&key)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

impl Target {
    /// The bundled DSH bridge accepts just this workspace endpoint, not
    /// arbitrary HTTP MCP servers. Other agents default to ACP's stdio.
    pub(super) fn select_transport(
        &self,
        http: bool,
        bundled_workspace: bool,
    ) -> OpenBitFunResult<()> {
        let extension = self.workspace_extension.get();
        if self.client_id == "pi" && extension.is_none() && !http && !bundled_workspace {
            return Err(OpenBitFunError::service(
                "fleet_acp_workspace_unsupported: Update OpenBitFun on the Pi device to enable workspace tools.",
            ));
        }
        let stdio = !http && !bundled_workspace && extension != Some(&true);
        if stdio && self.supports_stdio.get() != Some(&true) {
            return Err(OpenBitFunError::service(
                crate::workspace_stdio::UNAVAILABLE,
            ));
        }
        self.workspace.stdio.store(stdio, Ordering::Release);
        Ok(())
    }

    pub(super) async fn open(
        &self,
        connection_id: &str,
    ) -> OpenBitFunResult<agent_client_protocol::DynConnectTo<Client>> {
        let session_device = self
            .peers
            .self_device_id()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| OpenBitFunError::service("The account device network is unavailable"))?;
        // Probes have unique transport IDs but share a dedicated directory
        // per source device and agent. Never attach to a user's conversation.
        let key = if self.role == Role::ModelDiscovery {
            workspace_key(&session_device, &format!("models:{}", self.client_id))
        } else {
            workspace_key(&session_device, connection_id)
        };
        let request = Request::Open {
            client_id: self.client_id.clone(),
            workspace_key: key,
            subagent: self.role != Role::Conversation,
        };
        let answer = tokio::time::timeout(
            CLIENT_STARTUP_TIMEOUT,
            self.peers
                .call(&self.device_id, json!({"request": request})),
        )
        .await
        .map_err(|_| startup_timeout_error(connection_id, "fleet/open"))?
        .map_err(OpenBitFunError::service)?;
        let opened: Opened = serde_json::from_value(answer)?;
        let _ = self.permission_mode.set(opened.permission_mode);
        if let Some(model) = opened.default_model_id {
            let _ = self.default_model_id.set(model);
        }
        let _ = self.supports_stdio.set(opened.workspace_stdio);
        if let Some(uses_extension) = opened.workspace_extension {
            let _ = self.workspace_extension.set(uses_extension);
        }
        let _ = self.supports_set_mode.set(opened.supports_set_mode);
        Ok(agent_client_protocol::DynConnectTo::new(Link {
            peers: self.peers.clone(),
            device_id: self.device_id.clone(),
            token: opened.token,
            readonly: opened.readonly,
            workspace: self.workspace.clone(),
        }))
    }
}

struct Link {
    peers: Arc<dyn FleetAcpPeers>,
    device_id: String,
    token: String,
    readonly: bool,
    workspace: Arc<Workspace>,
}

impl Drop for Link {
    fn drop(&mut self) {
        self.workspace.cancel();
        // The owner's lease also reaps the process if the link went away.
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            let (peers, device, token) = (
                self.peers.clone(),
                self.device_id.clone(),
                self.token.clone(),
            );
            runtime.spawn(async move {
                let _ = tokio::time::timeout(
                    CALL_TIMEOUT,
                    peers.call(&device, json!({"request": Request::Close { token }})),
                )
                .await;
            });
        }
    }
}

impl Link {
    /// Only sequenced writes, cursor reads and acknowledged tool replies are retried.
    async fn exchange(&self, request: Request) -> Result<Value, Error> {
        let args = json!({"request": request});
        for attempt in 0..=1 {
            let result =
                tokio::time::timeout(CALL_TIMEOUT, self.peers.call(&self.device_id, args.clone()))
                    .await
                    .unwrap_or_else(|_| Err("Timed out waiting for fleet ACP".into()));
            match result {
                Ok(value) => return Ok(value),
                Err(_) if attempt == 0 => tokio::time::sleep(Duration::from_millis(300)).await,
                Err(error) => {
                    return Err(Error::internal_error().data(format!(
                        "Fleet ACP connection to {} failed: {error}",
                        self.device_id
                    )))
                }
            }
        }
        unreachable!()
    }

    async fn run(&self, channel: Channel) -> Result<(), Error> {
        let Channel { mut rx, tx } = channel;
        let write = async {
            let mut seq = 0;
            while let Some(message) = rx.next().await {
                let frame = serde_json::to_value(message?).map_err(Error::into_internal_error)?;
                // The SDK emits an uncorrelated method-not-found error for
                // unknown agent notifications (e.g. auth/status_update).
                // Notifications take no response. Suppress this on the client
                // before assigning a sequence, including for older providers.
                if frame.get("id").is_none()
                    && frame.get("method").is_none()
                    && frame.get("result").is_none()
                    && frame["error"]["code"] == -32601
                {
                    continue;
                }
                seq += 1;
                let turn = match frame["method"].as_str() {
                    Some("session/prompt") => self.workspace.current_id(),
                    Some("session/cancel" | "session/close") => {
                        self.workspace.cancel();
                        None
                    }
                    _ => None,
                };
                let stdio = matches!(
                    frame["method"].as_str(),
                    Some("session/new" | "session/load" | "session/resume")
                ) && self.workspace.stdio.load(Ordering::Acquire);
                self.exchange(Request::Write {
                    token: self.token.clone(),
                    seq,
                    frame,
                    stdio,
                    turn,
                })
                .await?;
            }
            Ok(())
        };
        let read = async {
            let mut after = 0;
            loop {
                let result = self
                    .exchange(Request::Read {
                        token: self.token.clone(),
                        after,
                    })
                    .await?;
                let batch: Batch =
                    serde_json::from_value(result).map_err(Error::into_internal_error)?;
                if after.checked_add(batch.frames.len() as u64) != Some(batch.seq) {
                    return Err(Error::internal_error().data("Fleet ACP stream lost its position"));
                }
                for frame in batch.frames {
                    let message =
                        serde_json::from_value(frame).map_err(Error::into_internal_error)?;
                    tx.unbounded_send(Ok(message))
                        .map_err(Error::into_internal_error)?;
                }
                after = batch.seq;
                if batch.closed {
                    return Ok(());
                }
            }
        };
        // Tool execution may wait for user approval. It must never block
        // notifications, cancellation, or renewal of the peer process lease.
        tokio::select! {
            result = write => result,
            result = read => result,
            result = self.serve_workspace() => result,
        }
    }
}

impl ConnectTo<Client> for Link {
    async fn connect_to(self, client: impl ConnectTo<Agent>) -> Result<(), Error> {
        let (channel, serve) = client.into_channel_and_future();
        futures::try_join!(self.run(channel), serve)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests;
