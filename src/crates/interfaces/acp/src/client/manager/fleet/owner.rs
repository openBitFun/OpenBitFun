//! The device that owns the agent also owns its executable, environment and cwd.
//! The requesting runtime remains the ACP client, including permission handling.

use super::endpoint::Endpoint;
use super::integration::Integration;
use super::*;
use futures::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use std::sync::atomic::AtomicU64;
use tokio::sync::mpsc;

const POLL: Duration = Duration::from_secs(10);
const LEASE: Duration = Duration::from_secs(90);
// Leave room for the OBP envelope and one large final frame in a batch.
const MAX_FRAME: usize = 16 * 1024 * 1024;
const BATCH_BYTES: usize = 256 * 1024;
const CLOSED: &str = "The ACP connection on the other device has closed or expired.";

pub(in crate::client::manager) struct Owner {
    root: PathBuf,
    revision: AtomicU64,
    pipes: Arc<DashMap<String, Arc<Pipe>>>,
}

struct Pipe {
    client_id: String,
    subagent: bool,
    permission_mode: AcpClientPermissionMode,
    readonly: bool,
    endpoint: Arc<Endpoint>,
    writes: mpsc::Sender<Write>,
    output: Mutex<Output>,
    stop: watch::Sender<bool>,
}

struct Write {
    seq: u64,
    frame: Value,
    stdio: bool,
    turn: Option<String>,
    reply: oneshot::Sender<Result<(), String>>,
}

impl Owner {
    pub(in crate::client::manager) fn new(root: PathBuf) -> Self {
        Self {
            root,
            revision: AtomicU64::new(0),
            pipes: Arc::new(DashMap::new()),
        }
    }

    /// A process that has exited may still hold its last output for replay.
    pub(in crate::client::manager) fn active_count(&self, client_id: &str) -> usize {
        self.pipes
            .iter()
            .filter(|pipe| pipe.client_id == client_id && !pipe.writes.is_closed())
            .count()
    }

    pub(in crate::client::manager) fn stop_client(&self, client_id: &str) {
        self.retain(|pipe| pipe.client_id != client_id);
    }

    pub(in crate::client::manager) fn retain_enabled(
        &self,
        configs: &HashMap<String, AcpClientConfig>,
    ) {
        self.retain(|pipe| {
            configs.get(&pipe.client_id).is_some_and(|config| {
                config.enabled
                    && (!pipe.subagent || config.subagent.enabled)
                    && config.permission_mode == pipe.permission_mode
                    && config.readonly == pipe.readonly
            })
        });
    }

    fn retain(&self, keep: impl Fn(&Pipe) -> bool) {
        self.revision.fetch_add(1, Ordering::SeqCst);
        self.pipes.retain(|_, pipe| {
            let keep = keep(pipe);
            if !keep {
                pipe.endpoint.close();
                pipe.stop.send_replace(true);
            }
            keep
        });
    }

    fn close(&self, token: &str) {
        if let Some((_, pipe)) = self.pipes.remove(token) {
            pipe.endpoint.close();
            pipe.stop.send_replace(true);
        }
    }

    fn pipe(&self, token: &str) -> Result<Arc<Pipe>, String> {
        self.pipes
            .get(token)
            .map(|pipe| pipe.clone())
            .ok_or_else(|| CLOSED.into())
    }

    pub(super) async fn handle(
        &self,
        service: &Arc<AcpClientService>,
        request: Request,
    ) -> Result<Value, String> {
        match request {
            Request::Open {
                client_id,
                workspace_key,
                subagent,
            } => self.open(service, client_id, workspace_key, subagent).await,
            Request::Write {
                token,
                seq,
                frame,
                stdio,
                turn,
            } => {
                let pipe = self.pipe(&token)?;
                let (reply, accepted) = oneshot::channel();
                pipe.writes
                    .send(Write {
                        seq,
                        frame,
                        stdio,
                        turn,
                        reply,
                    })
                    .await
                    .map_err(|_| CLOSED)?;
                accepted.await.map_err(|_| CLOSED)??;
                Ok(json!({}))
            }
            Request::Read { token, after } => {
                let pipe = self.pipe(&token)?;
                // A new poll renews the lease. A racing close must stay closed.
                pipe.stop.send_modify(|_| {});
                let mut output = pipe.output.lock().await;
                output.read(after).await
            }
            Request::WorkspacePoll { token, after } => {
                let pipe = self.pipe(&token)?;
                let mut call = pipe.endpoint.poll(after).await?;
                if let Some(call) = &mut call {
                    pipe.endpoint.integration().normalize(call);
                }
                serde_json::to_value(call).map_err(|e| e.to_string())
            }
            Request::WorkspaceReply { token, id, result } => {
                self.pipe(&token)?.endpoint.reply(id, result).await?;
                Ok(json!({}))
            }
            Request::Close { token } => {
                self.close(&token);
                Ok(json!({}))
            }
            Request::Catalog => Err("ACP catalog must be handled by the host.".into()),
        }
    }

    async fn open(
        &self,
        service: &AcpClientService,
        client_id: String,
        workspace_key: String,
        subagent: bool,
    ) -> Result<Value, String> {
        if !valid_client(&client_id) {
            return Err("A local ACP agent id is required on this device.".into());
        }
        let revision = self.revision.load(Ordering::SeqCst);
        let mut config = service
            .load_configs()
            .await
            .map_err(|error| error.to_string())?
            .remove(&client_id)
            .filter(|config| config.enabled && !config.command.trim().is_empty())
            .ok_or_else(|| format!("ACP agent '{client_id}' is not enabled on this device."))?;
        if subagent && !config.subagent.enabled {
            return Err(format!(
                "ACP agent '{client_id}' no longer accepts delegated tasks."
            ));
        }
        let cwd = workspace(&self.root, &workspace_key).await?;
        let token = uuid::Uuid::new_v4().to_string();
        let default_model_id = subagent
            .then(|| config.subagent.default_model_id.clone())
            .flatten();
        let permission_mode = config.permission_mode;
        let readonly = config.readonly;
        let endpoint = Endpoint::with_integration(Integration::for_client(&client_id, &config));
        let extension = if endpoint.integration().uses_extension() {
            Some(pi::configure(&self.root, &endpoint, &mut config).await?)
        } else {
            None
        };
        let uses_extension = extension.is_some();
        let (streams, mut child, _) = service
            .start_local_transport(&client_id, &client_id, &config, Some(&cwd))
            .await
            .map_err(|error| error.to_string())?;

        let (writes, pending) = mpsc::channel(1);
        let (stop, activity) = watch::channel(false);
        self.pipes.insert(
            token.clone(),
            Arc::new(Pipe {
                client_id: client_id.clone(),
                subagent,
                permission_mode,
                readonly,
                endpoint: endpoint.clone(),
                writes,
                output: Mutex::new(Output::new(
                    streams.incoming,
                    endpoint.integration().clone(),
                )),
                stop,
            }),
        );
        let pipes = Arc::downgrade(&self.pipes);
        let key = token.clone();
        tokio::spawn(async move {
            let expired = wait_for_close(activity);
            tokio::pin!(expired);
            // Keep stdin alive until termination so closing the pipe cannot
            // race process-group cleanup. On natural exit, drop the writer
            // immediately and leave the last stdout batch available for retry.
            let mut writer = Box::pin(write_frames(streams.outgoing, pending, &cwd, &endpoint));
            tokio::select! {
                biased;
                _ = &mut expired => terminate_child_process_tree(&client_id, child).await,
                _ = endpoint.integration().extension_lost() => {
                    endpoint.close();
                    terminate_child_process_tree(&client_id, child).await;
                }
                _ = &mut writer => {
                    terminate_child_process_tree(&client_id, child).await;
                }
                _ = child.wait() => {
                    endpoint.set_turn(None);
                    drop(writer);
                    let _ = tokio::time::timeout(LEASE, expired).await;
                }
            }
            endpoint.close();
            drop(extension);
            if let Some(pipes) = pipes.upgrade() {
                pipes.remove(&key);
            }
        });
        // A stop or settings refresh can overlap a slow adapter startup.
        // Do not issue a token for a process started under stale permissions.
        if self.revision.load(Ordering::SeqCst) != revision {
            self.close(&token);
            return Err("ACP settings changed during startup. Reconnect to the agent.".into());
        }
        serde_json::to_value(Opened {
            default_model_id,
            token,
            permission_mode,
            readonly,
            workspace_stdio: crate::workspace_stdio::executable().is_some(),
            workspace_extension: Some(uses_extension),
            supports_set_mode: true,
        })
        .map_err(|error| error.to_string())
    }
}

async fn wait_for_close(mut signal: watch::Receiver<bool>) {
    while matches!(
        tokio::time::timeout(LEASE, signal.changed()).await,
        Ok(Ok(()))
    ) {
        if *signal.borrow_and_update() {
            break;
        }
    }
}

async fn workspace(root: &Path, key: &str) -> Result<String, String> {
    if !root.is_absolute()
        || key.len() != 64
        || !key
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    {
        return Err("Invalid ACP workspace key or root.".into());
    }
    let cwd = root.join(key);
    for dir in [root, cwd.as_path()] {
        tokio::fs::create_dir_all(dir)
            .await
            .map_err(|error| error.to_string())?;
        let meta = tokio::fs::symlink_metadata(dir)
            .await
            .map_err(|error| error.to_string())?;
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            // Junctions can redirect directories without reporting a symlink.
            const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
            if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return Err("The ACP workspace cannot use a reparse point.".into());
            }
        }
        if !meta.is_dir() || meta.is_symlink() {
            return Err("The ACP workspace must be a directory on the agent's device.".into());
        }
    }
    // Unix shells report the physical path (e.g. /private/var on macOS).
    #[cfg(unix)]
    let cwd = {
        let resolved = tokio::fs::canonicalize(&cwd)
            .await
            .map_err(|e| e.to_string())?;
        let root = tokio::fs::canonicalize(root)
            .await
            .map_err(|e| e.to_string())?;
        if resolved != root.join(key) {
            return Err("The ACP workspace changed while opening it.".into());
        }
        resolved
    };
    cwd.into_os_string()
        .into_string()
        .map_err(|_| "Invalid ACP workspace path.".into())
}

// Only the endpoint generated here may be attached to the agent.
// Never let a caller supply a local launch command or choose a path on this device.
async fn encode_frame(
    frame: &mut Value,
    cwd: &str,
    endpoint: &Endpoint,
    stdio: bool,
) -> Result<Vec<u8>, String> {
    if frame["jsonrpc"] != "2.0" {
        return Err("Invalid ACP JSON-RPC frame.".into());
    }
    if frame.get("method").is_some() {
        if frame["params"]
            .get("mcpServers")
            .is_some_and(|servers| !servers.as_array().is_some_and(Vec::is_empty))
        {
            return Err("MCP servers cannot be forwarded to a device's ACP agent.".into());
        }
        match frame["method"].as_str() {
            Some("session/new" | "session/load" | "session/resume") => {
                let params = frame["params"]
                    .as_object_mut()
                    .ok_or("Missing ACP session parameters.")?;
                params.insert("cwd".into(), json!(cwd));
                let servers = if endpoint.integration().uses_extension() {
                    Vec::new()
                } else {
                    vec![endpoint.server(stdio).await?.clone()]
                };
                params.insert("mcpServers".into(), Value::Array(servers));
                endpoint.integration().prepare_session(frame);
            }
            Some(
                "initialize"
                | "session/prompt"
                | "session/cancel"
                | "session/close"
                | "session/set_model"
                | "session/set_mode"
                | "session/set_config_option"
                | "_session/steering",
            ) => {}
            _ => return Err("Unsupported method for an ACP agent on another device.".into()),
        }
    } else if frame.get("id").is_none()
        || frame.get("result").is_some() == frame.get("error").is_some()
    {
        return Err("Invalid ACP JSON-RPC response.".into());
    }
    let mut bytes = serde_json::to_vec(&frame).map_err(|error| error.to_string())?;
    if bytes.len() >= MAX_FRAME {
        return Err("ACP input exceeded the device frame limit.".into());
    }
    bytes.push(b'\n');
    Ok(bytes)
}

// This task owns stdin across RPC cancellation. A lost write receipt can be
// retried without sending a partial or duplicate prompt to the child.
async fn write_frames(
    mut stdin: AcpOutgoingStream,
    mut writes: mpsc::Receiver<Write>,
    cwd: &str,
    endpoint: &Endpoint,
) {
    let mut seq = 0;
    let mut previous = Vec::new();
    while let Some(mut write) = writes.recv().await {
        let turn = match write.frame["method"].as_str() {
            Some("session/prompt") => Some(write.turn),
            Some(
                "session/cancel" | "session/close" | "session/new" | "session/load"
                | "session/resume",
            ) => Some(None),
            _ => None,
        };
        let bytes = match encode_frame(&mut write.frame, cwd, endpoint, write.stdio).await {
            Ok(bytes) => bytes,
            Err(error) => {
                let _ = write.reply.send(Err(error));
                continue;
            }
        };
        if write.seq == seq + 1 {
            if let Err(error) = endpoint.integration().before_write(
                write.frame["method"].as_str().unwrap_or_default(),
                &write.frame["id"],
            ) {
                let _ = write.reply.send(Err(error));
                continue;
            }
            if let Some(turn) = turn {
                endpoint.set_turn(turn);
            }
            if let Err(error) = stdin.write_all(&bytes).await {
                let _ = write.reply.send(Err(format!("ACP input closed: {error}")));
                return;
            }
            previous = bytes;
            seq += 1;
        } else if write.seq != seq || bytes != previous {
            let _ = write
                .reply
                .send(Err("Unexpected ACP input sequence.".into()));
            continue;
        }
        let _ = write.reply.send(Ok(()));
    }
}

// No unbounded output queue. The child pipe supplies backpressure and only the
// last unacknowledged batch plus a partial line survive a poll or reconnect.
struct Output {
    integration: Arc<Integration>,
    input: BufReader<AcpIncomingStream>,
    pending: Vec<u8>,
    batch: Batch,
    failure: Option<String>,
}

impl Output {
    fn new(input: AcpIncomingStream, integration: Arc<Integration>) -> Self {
        Self {
            integration,
            input: BufReader::new(input),
            pending: Vec::new(),
            failure: None,
            batch: Batch {
                seq: 0,
                frames: Vec::new(),
                closed: false,
            },
        }
    }

    async fn read(&mut self, after: u64) -> Result<Value, String> {
        if after == self.batch.seq {
            self.batch.frames.clear();
            if let Some(error) = &self.failure {
                return Err(error.clone());
            }
            if let Err(error) = self.fill().await {
                // Deliver any complete frames before reporting the same
                // terminal error on every retry at the failed cursor.
                self.failure = Some(error.clone());
                if self.batch.frames.is_empty() {
                    return Err(error);
                }
            }
        } else if after != self.batch.seq - self.batch.frames.len() as u64 {
            return Err("Unexpected ACP output cursor.".into());
        }
        serde_json::to_value(&self.batch).map_err(|error| error.to_string())
    }

    async fn fill(&mut self) -> Result<(), String> {
        let batch = &mut self.batch;
        let mut size = 0;
        while !batch.closed && size < BATCH_BYTES && batch.frames.len() < 128 {
            let mut limited = (&mut self.input).take((MAX_FRAME - self.pending.len()) as u64);
            let next = limited.read_until(b'\n', &mut self.pending);
            let available = if batch.frames.is_empty() {
                tokio::time::timeout(POLL, next).await.ok()
            } else {
                next.now_or_never()
            };
            let Some(read) = available else { break };
            if read.map_err(|error| format!("ACP output failed: {error}"))? == 0
                && self.pending.is_empty()
            {
                batch.closed = true;
                break;
            }
            if !self.pending.ends_with(b"\n") {
                return Err("Incomplete or oversized ACP output frame.".into());
            }
            size += self.pending.len();
            let mut frame = serde_json::from_slice(&self.pending)
                .map_err(|error| format!("Invalid ACP output: {error}"))?;
            self.pending.clear();
            self.pending.shrink_to(BATCH_BYTES);
            self.integration.on_response(&mut frame);
            batch.frames.push(frame);
            batch.seq += 1;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
