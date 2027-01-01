//! The MCP child relays its stdio to this process. Bind only to loopback,
//! authenticate before sending a response and keep tool state in Server.
use super::*;
use crate::workspace_stdio::{self, KEY, PORT, TIMEOUT, UNAVAILABLE, WORKSPACE_STDIO_COMMAND};
use agent_client_protocol::schema::{EnvVariable, McpServerStdio};
use futures::future::{select_all, BoxFuture};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};

pub(super) fn start(listener: TcpListener, state: Arc<Server>) -> Result<Value, String> {
    let executable = workspace_stdio::executable().ok_or(UNAVAILABLE)?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let config = json!(McpServer::Stdio(
        McpServerStdio::new(NAME, executable)
            .args(vec![WORKSPACE_STDIO_COMMAND.into()])
            .env(vec![
                EnvVariable::new(PORT, port.to_string()),
                EnvVariable::new(KEY, &state.key)
            ])
    ));
    tokio::spawn(accept(listener, state));
    Ok(config)
}

async fn accept(listener: TcpListener, state: Arc<Server>) {
    let permits = Arc::new(tokio::sync::Semaphore::new(MAX_PENDING));
    loop {
        let connection = tokio::select! {
            _ = state.stop.cancelled() => break,
            result = listener.accept() => result,
        };
        let Ok((stream, _)) = connection else { break };
        let Ok(permit) = permits.clone().try_acquire_owned() else {
            continue;
        };
        let state = state.clone();
        tokio::spawn(async move {
            let _permit = permit;
            tokio::select! {
                _ = state.stop.cancelled() => {},
                _ = serve(&state, stream) => {},
            }
        });
    }
}

async fn serve(state: &Server, mut stream: TcpStream) -> std::io::Result<()> {
    let mut key = [0; 36];
    tokio::time::timeout(TIMEOUT, stream.read_exact(&mut key)).await??;
    if key != state.key.as_bytes() {
        return Ok(());
    }
    stream.set_nodelay(true)?;
    stream.write_all(&[1]).await?;
    relay(state, stream).await
}

async fn relay(
    state: &Server,
    stream: impl tokio::io::AsyncRead + tokio::io::AsyncWrite,
) -> std::io::Result<()> {
    let (reader, mut writer) = tokio::io::split(stream);
    let mut input = BufReader::new(reader);
    let mut pending: Vec<(Value, BoxFuture<'_, Option<Value>>)> = Vec::new();
    let mut eof = false;
    let mut frame = Vec::new();
    let mut turn = None;
    while !eof || !pending.is_empty() {
        let reply = tokio::select! {
            (reply, index) = async {
                let (reply, index, _) = select_all(pending.iter_mut().map(|(_, task)| task)).await;
                (reply, index)
            }, if !pending.is_empty() => {
                // Keep the remaining calls in input order for first dispatch.
                drop(pending.remove(index));
                reply
            }
            next = input.fill_buf(), if !eof => {
                let buf = next?;
                if buf.is_empty() {
                    eof = true;
                    continue;
                }
                // Pin authority when the first bytes arrive. A partial line
                // must never acquire the next prompt's workspace permissions.
                if frame.is_empty() {
                    turn = state.queue().turn.clone();
                }
                let len = buf.iter().position(|&b| b == b'\n').map_or(buf.len(), |n| n + 1);
                if frame.len() + len > MAX_REQUEST {
                    return Err(std::io::ErrorKind::InvalidData.into());
                }
                frame.extend_from_slice(&buf[..len]);
                input.consume(len);
                if !frame.ends_with(b"\n") {
                    continue;
                }
                let turn = turn.take();
                let request = serde_json::from_slice::<Value>(&frame);
                frame.clear();
                match request {
                    Err(_) => rpc_error(Value::Null, -32700, "Invalid JSON"),
                    Ok(request) if request["jsonrpc"] == "2.0" && request.get("id").is_none() => {
                        // Drop just this connection's waiter, including when
                        // all queue slots are full. Dispatched work may already
                        // have run, so never replay it or promise a rollback.
                        if request["method"] == "notifications/cancelled" {
                            let id = &request["params"]["requestId"];
                            pending.retain(|(key, _)| key != id);
                        }
                        continue;
                    }
                    Ok(request) if pending.len() == MAX_PENDING => {
                        rpc_error(request["id"].clone(), -32000, "Workspace tool queue is full.")
                    }
                    Ok(request) => {
                        pending.push((request["id"].clone(), Box::pin(dispatch(state, turn, request))));
                        continue;
                    }
                }
            }
        };
        if let Some(reply) = reply {
            let mut bytes = serde_json::to_vec(&reply)?;
            bytes.push(b'\n');
            writer.write_all(&bytes).await?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn rejects_another_process_key_and_closes_authenticated_children() {
        let endpoint = Endpoint::new();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(accept(listener, endpoint.state.clone()));
        let mut wrong = TcpStream::connect(addr).await.unwrap();
        wrong
            .write_all(Endpoint::new().state.key.as_bytes())
            .await
            .unwrap();
        assert!(wrong.read_u8().await.is_err());
        let mut client = TcpStream::connect(addr).await.unwrap();
        client
            .write_all(endpoint.state.key.as_bytes())
            .await
            .unwrap();
        assert_eq!(client.read_u8().await.unwrap(), 1);
        endpoint.close();
        task.await.unwrap();
        assert!(client.read_u8().await.is_err());
        assert!(endpoint.state.queue().pending.is_empty());
    }

    #[tokio::test]
    async fn split_frame_cannot_borrow_the_next_turn() {
        let endpoint = Endpoint::new();
        endpoint.set_turn(Some("first".into()));
        // A one-byte buffer guarantees that the reader has started a frame
        // before write_all completes. No sleep or network timing assumptions.
        let (mut client, server) = tokio::io::duplex(1);
        let (result, ()) = tokio::join!(relay(&endpoint.state, server), async {
            client.write_all(b"{\"").await.unwrap();
            endpoint.set_turn(Some("second".into()));
            client
                .write_all(b"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\"}\n")
                .await
                .unwrap();
            let mut reply = String::new();
            BufReader::new(client).read_line(&mut reply).await.unwrap();
            assert_eq!(
                serde_json::from_str::<Value>(&reply).unwrap()["error"]["code"],
                -32000
            );
        });
        result.unwrap();
        assert!(endpoint.state.queue().pending.is_empty());
    }

    #[tokio::test]
    async fn withdrawing_a_queued_edit_keeps_the_turn_available() {
        let endpoint = Endpoint::new();
        endpoint.set_turn(Some("active".into()));
        let (mut client, server) = tokio::io::duplex(1024);
        let (result, ()) = tokio::join!(relay(&endpoint.state, server), async {
            let mut client = BufReader::new(&mut client);
            let edit =
                json!({"jsonrpc":"2.0","id":"edit","method":"tools/call","params":{"name":"Edit"}});
            let cancel = json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":"edit"}});
            let read =
                json!({"jsonrpc":"2.0","id":"read","method":"tools/call","params":{"name":"Read"}});
            let enqueued = endpoint.state.ready.notified();
            client
                .write_all(format!("{edit}\n").as_bytes())
                .await
                .unwrap();
            enqueued.await;
            assert_eq!(endpoint.state.queue().pending.len(), 1);
            let enqueued = endpoint.state.ready.notified();
            client
                .write_all(format!("{cancel}\n{read}\n").as_bytes())
                .await
                .unwrap();
            enqueued.await;
            let call = endpoint.poll(0).await.unwrap().unwrap();
            assert_eq!(call.params["name"], "Read");
            assert_eq!(call.turn.as_deref(), Some("active"));
            endpoint.reply(call.id, json!({})).await.unwrap();
            client.shutdown().await.unwrap();
            let mut reply = String::new();
            client.read_to_string(&mut reply).await.unwrap();
            assert_eq!(serde_json::from_str::<Value>(&reply).unwrap()["id"], "read");
        });
        result.unwrap();
    }

    #[tokio::test]
    async fn notifications_are_silent_and_pending_calls_do_not_block_ping() {
        let endpoint = Endpoint::new();
        let (mut client, server) = tokio::io::duplex(1024);
        let (result, ()) = tokio::join!(relay(&endpoint.state, server), async {
            client
                .write_all(
                    concat!(
                        "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n",
                        "{\"jsonrpc\":\"2.0\",\"method\":\"tools/list\",\"id\":1}\n",
                        "{\"jsonrpc\":\"2.0\",\"method\":\"ping\",\"id\":2}\n",
                        "invalid\n",
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            client.shutdown().await.unwrap();
            let call = endpoint.poll(0).await.unwrap().unwrap();
            let mut lines = BufReader::new(client).lines();
            let mut replies = Vec::new();
            for _ in 0..2 {
                let line = lines.next_line().await.unwrap().unwrap();
                replies.push(serde_json::from_str::<Value>(&line).unwrap());
            }
            assert!(replies
                .iter()
                .any(|r| r["id"] == 2 && r["result"] == json!({})));
            assert!(replies.iter().any(|r| r["error"]["code"] == -32700));
            endpoint.reply(call.id, json!({"tools":[]})).await.unwrap();
            let reply = lines.next_line().await.unwrap().unwrap();
            assert_eq!(serde_json::from_str::<Value>(&reply).unwrap()["id"], 1);
            assert!(lines.next_line().await.unwrap().is_none());
        });
        result.unwrap();
    }
}
