//! A loopback MCP server for one agent process. Only the session host can
//! answer workspace requests. Local addresses and credentials stay on the peer.

mod stdio;

use super::{integration::Integration, WorkspaceCall};
use agent_client_protocol::schema::{HttpHeader, McpServer, McpServerHttp};
use axum::{
    extract::{DefaultBodyLimit, FromRequest, Request, State},
    http::StatusCode,
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    routing::{get, post},
    Json, Router,
};
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};
use tokio::sync::{oneshot, Notify};
use tokio_util::sync::CancellationToken;

pub(super) const NAME: &str = "openbitfun_workspace";
const HEADER: &str = "x-openbitfun-workspace";
const MAX_PENDING: usize = 16;
const MAX_REQUEST: usize = 1024 * 1024;
const CLOSED: &str = "Workspace tool connection closed.";

pub(super) struct Endpoint {
    bound: tokio::sync::OnceCell<Binding>,
    state: Arc<Server>,
}

struct Binding {
    stdio: bool,
    port: u16,
    config: Value,
}

// Transport tasks hold this state, never the Endpoint that owns their lifetime.
struct Server {
    integration: Arc<Integration>,
    key: String,
    queue: Mutex<Queue>,
    ready: Notify,
    stop: CancellationToken,
}

#[derive(Default)]
struct Queue {
    turn: Option<String>,
    completed: u64,
    pending: VecDeque<Pending>,
}

struct Pending {
    call: WorkspaceCall,
    answer: Option<oneshot::Sender<Value>>,
}

impl Queue {
    fn discard_expired(&mut self) {
        self.pending.retain_mut(|item| {
            let valid = item.call.method == "tools/list"
                || (item.call.turn.is_some() && item.call.turn == self.turn);
            if valid && item.answer.as_ref().is_some_and(|tx| !tx.is_closed()) {
                return true;
            }
            // An unpolled request never received an id. An already delivered
            // one needs an acknowledgement even if the poll response was lost.
            // Keep only its position: an absent turn can never authorize work.
            if item.call.id == 0 {
                return false;
            }
            item.answer = None;
            item.call.turn = None;
            item.call.params = Value::Null;
            true
        });
    }
}

struct Waiter<'a> {
    server: &'a Server,
    receiver: oneshot::Receiver<Value>,
}

impl Drop for Waiter<'_> {
    fn drop(&mut self) {
        // A disconnected HTTP request or cancelled stdio call can be dropped
        // while waiting for an answer. Free its queue slot right away.
        let mut queue = self.server.queue();
        self.receiver.close();
        queue.discard_expired();
    }
}

impl Server {
    fn queue(&self) -> MutexGuard<'_, Queue> {
        self.queue.lock().unwrap_or_else(|err| err.into_inner())
    }

    fn enqueue(
        &self,
        method: &str,
        params: Value,
        turn: Option<String>,
    ) -> Result<Waiter<'_>, &'static str> {
        let mut queue = self.queue();
        if self.stop.is_cancelled() {
            return Err(CLOSED);
        }
        if queue.pending.len() >= MAX_PENDING {
            return Err("Workspace tool queue is full.");
        }
        let turn = match method {
            "tools/list" => None,
            "tools/call" if turn.is_some() && turn == queue.turn => turn,
            "tools/call" => return Err("No active workspace turn."),
            _ => return Err("Unknown workspace method."),
        };
        let (answer, receiver) = oneshot::channel();
        queue.pending.push_back(Pending {
            call: WorkspaceCall {
                id: 0,
                turn,
                method: method.into(),
                params,
            },
            answer: Some(answer),
        });
        self.ready.notify_waiters();
        Ok(Waiter {
            server: self,
            receiver,
        })
    }
}

impl Endpoint {
    #[cfg(test)]
    pub(super) fn new() -> Arc<Self> {
        Self::with_integration(Default::default())
    }

    pub(super) fn with_integration(integration: Integration) -> Arc<Self> {
        let state = Arc::new(Server {
            integration: Arc::new(integration),
            key: uuid::Uuid::new_v4().to_string(),
            queue: Mutex::default(),
            ready: Notify::new(),
            stop: CancellationToken::new(),
        });
        Arc::new(Self {
            bound: Default::default(),
            state,
        })
    }

    pub(super) fn integration(&self) -> &Arc<Integration> {
        &self.state.integration
    }

    pub(super) async fn extension_credentials(&self) -> Result<(u16, &str), String> {
        Ok((self.bind(false).await?.port, &self.state.key))
    }

    pub(super) async fn server(&self, stdio: bool) -> Result<&Value, String> {
        Ok(&self.bind(stdio).await?.config)
    }

    // Negotiate first, then bind just one transport for this child. Session
    // load/resume and retries must use the same endpoint and credentials.
    async fn bind(&self, stdio: bool) -> Result<&Binding, String> {
        if self.state.stop.is_cancelled() {
            return Err(CLOSED.into());
        }
        let bound = self
            .bound
            .get_or_try_init(|| async {
                let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
                    .await
                    .map_err(|error| format!("Cannot start workspace MCP server: {error}"))?;
                let address = listener.local_addr().map_err(|e| e.to_string())?;
                let config = if stdio {
                    stdio::start(listener, self.state.clone())?
                } else {
                    let url = format!("http://{address}/mcp");
                    let app = Router::new()
                        .route("/mcp", post(handle))
                        .route("/pi/session", get(pi_session))
                        .layer(DefaultBodyLimit::max(MAX_REQUEST))
                        .with_state(self.state.clone());
                    let shutdown = self.state.stop.clone();
                    tokio::spawn(async move {
                        if let Err(error) = axum::serve(listener, app)
                            .with_graceful_shutdown(shutdown.cancelled_owned())
                            .await
                        {
                            log::warn!("Workspace MCP server stopped: {error}");
                        }
                    });
                    json!(McpServer::Http(
                        McpServerHttp::new(NAME, url)
                            .headers(vec![HttpHeader::new(HEADER, &self.state.key)])
                    ))
                };
                Ok::<_, String>(Binding {
                    stdio,
                    port: address.port(),
                    config,
                })
            })
            .await?;
        if bound.stdio != stdio {
            return Err("The workspace transport changed during this session.".into());
        }
        Ok(bound)
    }

    pub(super) fn set_turn(&self, turn: Option<String>) {
        let mut queue = self.state.queue();
        queue.turn = turn.filter(|id| !id.trim().is_empty());
        queue.discard_expired();
    }

    pub(super) fn close(&self) {
        self.state.stop.cancel();
        self.state.queue().pending.clear();
        self.state.ready.notify_waiters();
    }

    pub(super) async fn poll(&self, after: u64) -> Result<Option<WorkspaceCall>, String> {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            let notified = self.state.ready.notified();
            {
                let mut queue = self.state.queue();
                if self.state.stop.is_cancelled() {
                    return Err(CLOSED.into());
                }
                if after != queue.completed {
                    return Err("Unexpected workspace tool cursor.".into());
                }
                if let Some(item) = queue.pending.front_mut() {
                    item.call.id = after
                        .checked_add(1)
                        .ok_or("Workspace tool cursor exhausted.")?;
                    return Ok(Some(item.call.clone()));
                }
            }
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                return Ok(None);
            }
        }
    }

    pub(super) async fn reply(&self, id: u64, result: Value) -> Result<(), String> {
        let mut queue = self.state.queue();
        if self.state.stop.is_cancelled() {
            return Err(CLOSED.into());
        }
        if id != 0 && id == queue.completed {
            return Ok(());
        }
        if id == 0 || queue.pending.front().is_none_or(|item| item.call.id != id) {
            return Err("Unexpected workspace tool reply.".into());
        }
        queue.completed = id;
        if let Some(answer) = queue.pending.pop_front().and_then(|item| item.answer) {
            let _ = answer.send(result);
        }
        Ok(())
    }
}

impl Drop for Endpoint {
    fn drop(&mut self) {
        self.close();
    }
}

fn authenticated(state: &Server, request: &Request) -> bool {
    let headers = request.headers();
    !headers.contains_key("origin")
        && headers.get(HEADER).map(|v| v.as_bytes()) == Some(state.key.as_bytes())
}

// One stream per Pi RPC child. Keep the guard until the client disconnects
// or the owner shuts down, including while the model is silent.
async fn pi_session(State(state): State<Arc<Server>>, request: Request) -> Response {
    use futures::{stream, StreamExt};
    if !authenticated(&state, &request) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(guard) = state.integration.extension_ready() else {
        return StatusCode::CONFLICT.into_response();
    };
    let ready = Ok::<_, std::convert::Infallible>(Event::default().data("ready"));
    let end = async move {
        let _guard = guard;
        state.stop.cancelled().await;
    };
    let events = stream::iter([ready])
        .chain(stream::pending())
        .take_until(end);
    Sse::new(events)
        .keep_alive(KeepAlive::default())
        .into_response()
}

async fn handle(State(state): State<Arc<Server>>, request: Request) -> Response {
    if !authenticated(&state, &request) {
        return StatusCode::FORBIDDEN.into_response();
    }
    // A delayed request body must not inherit a subsequent turn's authority.
    let turn = state.queue().turn.clone();
    let Json(request) = tokio::select! {
        _ = state.stop.cancelled() => return StatusCode::SERVICE_UNAVAILABLE.into_response(),
        parsed = Json::<Value>::from_request(request, &()) => match parsed {
            Ok(request) => request,
            Err(error) => return error.status().into_response(),
        },
    };
    match dispatch(&state, turn, request).await {
        Some(reply) => Json(reply).into_response(),
        None => StatusCode::ACCEPTED.into_response(),
    }
}

async fn dispatch(state: &Server, turn: Option<String>, mut request: Value) -> Option<Value> {
    if request["jsonrpc"] != "2.0" || !request["method"].is_string() {
        return rpc_error(Value::Null, -32600, "Invalid request");
    }
    let id = request.get("id")?.clone();
    if !id.is_string() && !id.is_number() {
        return rpc_error(Value::Null, -32600, "Invalid request");
    }
    let params = request
        .get_mut("params")
        .map(Value::take)
        .unwrap_or_else(|| json!({}));
    let result = match request["method"].as_str() {
        Some("initialize") => json!({
            "protocolVersion": "2025-06-18", "capabilities": {"tools": {}},
            "serverInfo": {"name": NAME, "version": env!("CARGO_PKG_VERSION")}
        }),
        Some("ping") => json!({}),
        Some(method @ ("tools/list" | "tools/call")) => {
            let answer = match state.enqueue(method, params, turn) {
                Ok(mut waiter) => (&mut waiter.receiver)
                    .await
                    .map_err(|_| "Workspace request cancelled."),
                Err(error) => Err(error),
            };
            match answer {
                Ok(result) => result,
                Err(message) => return rpc_error(id, -32000, message),
            }
        }
        _ => return rpc_error(id, -32601, "Method not found"),
    };
    Some(json!({"jsonrpc":"2.0", "id":id, "result":result}))
}

fn rpc_error(id: Value, code: i32, message: &str) -> Option<Value> {
    Some(json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}}))
}

#[cfg(test)]
mod tests;
