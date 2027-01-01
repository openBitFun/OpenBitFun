use super::*;
use axum::body::{to_bytes, Body};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn request(state: &Server, body: Value) -> Request {
    Request::builder()
        .method("POST")
        .uri("/mcp")
        .header(HEADER, &state.key)
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap()
}

async fn response_body(response: Response) -> Value {
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = to_bytes(response.into_body(), 65536).await.unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

#[tokio::test]
async fn loopback_requires_its_own_header_and_rejects_origins() {
    let endpoint = Endpoint::new();
    let other = Endpoint::new();
    let state = State(endpoint.state.clone());
    let init = json!({"jsonrpc":"2.0","id":1,"method":"initialize"});
    let mut missing = request(&endpoint.state, init.clone());
    missing.headers_mut().remove(HEADER);
    let wrong = request(&other.state, init.clone());
    let mut web = request(&endpoint.state, init.clone());
    web.headers_mut()
        .insert("origin", "https://example.org".parse().unwrap());
    for req in [missing, wrong, web] {
        assert_eq!(
            handle(state.clone(), req).await.status(),
            StatusCode::FORBIDDEN
        );
    }
    let init = response_body(handle(state.clone(), request(&endpoint.state, init)).await).await;
    assert_eq!(init["result"]["capabilities"], json!({"tools":{}}));
    let notice = json!({"jsonrpc":"2.0","method":"notifications/initialized"});
    assert_eq!(
        handle(state, request(&endpoint.state, notice))
            .await
            .status(),
        StatusCode::ACCEPTED
    );
    assert!(endpoint.state.queue().pending.is_empty());
}

#[tokio::test]
async fn only_the_authenticated_pi_extension_can_confirm_a_pending_setup() {
    let config = crate::client::builtin_clients::default_config_for_builtin_client("pi").unwrap();
    let endpoint = Endpoint::with_integration(Integration::for_client("pi", &config));
    let other = Endpoint::new();
    let state = State(endpoint.state.clone());
    let connect = |target: &Endpoint| {
        Request::builder()
            .uri("/pi/session")
            .header(HEADER, &target.state.key)
            .body(Body::empty())
            .unwrap()
    };
    assert_eq!(
        pi_session(State(other.state.clone()), connect(&other))
            .await
            .status(),
        StatusCode::CONFLICT
    );
    let pi = endpoint.integration();
    pi.before_write("session/new", &json!(2)).unwrap();
    assert_eq!(
        pi_session(state.clone(), connect(&other)).await.status(),
        StatusCode::FORBIDDEN
    );
    let first = pi_session(state.clone(), connect(&endpoint)).await;
    assert_eq!(first.status(), StatusCode::OK);
    pi.on_response(&mut json!({"id":2,"result":{"sessionId":"s"}}));
    pi.before_write("session/prompt", &json!(3)).unwrap();
    assert_eq!(
        pi_session(state, connect(&endpoint)).await.status(),
        StatusCode::CONFLICT
    );

    // A real HTTP disconnect releases the correct child, including when
    // the old stream closes after a new session has already been loaded.
    let (port, key) = endpoint.extension_credentials().await.unwrap();
    pi.before_write("session/load", &json!(4)).unwrap();
    let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .unwrap();
    socket
        .write_all(
            format!(
                "GET /pi/session HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{HEADER}: {key}\r\n\r\n"
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let mut bytes = Vec::new();
    tokio::time::timeout(Duration::from_secs(3), async {
        while !String::from_utf8_lossy(&bytes).contains("data: ready\n\n") {
            assert_ne!(socket.read_buf(&mut bytes).await.unwrap(), 0);
            assert!(bytes.len() < 4096);
        }
    })
    .await
    .unwrap();
    pi.on_response(&mut json!({"id":4,"result":{}}));
    drop(first);
    pi.before_write("session/prompt", &json!(5)).unwrap();
    drop(socket);
    tokio::time::timeout(Duration::from_secs(3), pi.extension_lost())
        .await
        .unwrap();
    assert!(pi.before_write("session/prompt", &json!(6)).is_err());
}

#[tokio::test]
async fn advertised_http_server_passes_mcp_results_through() {
    let endpoint = Endpoint::new();
    let server = endpoint.server(false).await.unwrap();
    assert!(endpoint.server(true).await.is_err());
    assert_eq!(endpoint.server(false).await.unwrap(), server);
    assert_eq!(server["type"], "http");
    assert_eq!(server["name"], "openbitfun_workspace");
    let url = server["url"].as_str().unwrap();
    assert!(url.starts_with("http://127.0.0.1:"));
    let address = url
        .strip_prefix("http://")
        .unwrap()
        .strip_suffix("/mcp")
        .unwrap();
    let name = server["headers"][0]["name"].as_str().unwrap();
    let key = server["headers"][0]["value"].as_str().unwrap();
    let mut stream = tokio::net::TcpStream::connect(address).await.unwrap();
    let body = json!({"jsonrpc":"2.0","id":"list","method":"tools/list"}).to_string();
    let message = format!(
        "POST /mcp HTTP/1.1\r\nHost: {address}\r\n{name}: {key}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(message.as_bytes()).await.unwrap();
    let call = endpoint.poll(0).await.unwrap().unwrap();
    assert_eq!(call.method, "tools/list");
    assert!(call.turn.is_none());
    assert_eq!(call.params, json!({}));
    let result = json!({"tools":[{"name":"Read","inputSchema":{"type":"object"}}]});
    endpoint.reply(call.id, result.clone()).await.unwrap();
    let mut response = String::new();
    tokio::time::timeout(Duration::from_secs(3), stream.read_to_string(&mut response))
        .await
        .unwrap()
        .unwrap();
    let (_, body) = response.split_once("\r\n\r\n").unwrap();
    let reply: Value = serde_json::from_str(body).unwrap();
    assert_eq!(reply, json!({"jsonrpc":"2.0","id":"list","result":result}));
    assert!(!response.contains(key));
}

#[tokio::test(start_paused = true)]
async fn polls_replay_until_reply_and_only_the_last_ack_is_retryable() {
    let endpoint = Endpoint::new();
    let start = tokio::time::Instant::now();
    assert!(endpoint.poll(0).await.unwrap().is_none());
    assert!(start.elapsed() >= Duration::from_secs(10));
    assert!(endpoint.poll(1).await.is_err());
    assert!(endpoint.reply(0, Value::Null).await.is_err());
    endpoint.set_turn(Some("turn-1".into()));
    let params = json!({"name":"Read","arguments":{"path":"file.txt"}});
    let req = request(
        &endpoint.state,
        json!({"jsonrpc":"2.0","id":7,"method":"tools/call","params":params}),
    );
    let result = json!({"content":[{"type":"text","text":"denied"}],"isError":true});
    let (response, ()) = tokio::join!(handle(State(endpoint.state.clone()), req), async {
        let call = endpoint.poll(0).await.unwrap().unwrap();
        assert_eq!(call.id, 1);
        assert_eq!(call.turn.as_deref(), Some("turn-1"));
        assert_eq!(call.params, params);
        let mut list = endpoint
            .state
            .enqueue("tools/list", json!({}), None)
            .unwrap();
        assert_eq!(endpoint.poll(0).await.unwrap().unwrap().id, 1);
        assert!(endpoint.reply(2, Value::Null).await.is_err());
        endpoint.reply(1, result.clone()).await.unwrap();
        assert!(endpoint.poll(0).await.is_err());
        assert!(endpoint.reply(2, Value::Null).await.is_err());
        assert_eq!(endpoint.poll(1).await.unwrap().unwrap().id, 2);
        endpoint.reply(1, Value::Null).await.unwrap();
        endpoint.reply(2, json!({"tools":[]})).await.unwrap();
        assert_eq!((&mut list.receiver).await.unwrap(), json!({"tools":[]}));
        assert!(endpoint.reply(1, Value::Null).await.is_err());
    });
    assert_eq!(
        response_body(response).await,
        json!({"jsonrpc":"2.0","id":7,"result":result})
    );
}

#[tokio::test]
async fn changing_turn_cancels_queued_and_delivered_calls_but_preserves_discovery() {
    let endpoint = Endpoint::new();
    let state = &endpoint.state;
    assert!(state.enqueue("tools/call", json!({}), None).is_err());
    endpoint.set_turn(Some("old".into()));
    let mut delivered = state
        .enqueue("tools/call", json!({"name":"Read"}), Some("old".into()))
        .unwrap();
    let mut queued = state
        .enqueue("tools/call", json!({"name":"Write"}), Some("old".into()))
        .unwrap();
    let _list = state.enqueue("tools/list", json!({}), None).unwrap();
    let old = endpoint.poll(0).await.unwrap().unwrap();
    endpoint.set_turn(Some("new".into()));
    assert!(state
        .enqueue("tools/call", json!({}), Some("old".into()))
        .is_err());
    assert!((&mut delivered.receiver).await.is_err());
    assert!((&mut queued.receiver).await.is_err());
    let cancelled = endpoint.poll(0).await.unwrap().unwrap();
    assert_eq!(cancelled.id, old.id);
    assert!(cancelled.turn.is_none());
    assert!(cancelled.params.is_null());
    endpoint.reply(old.id, Value::Null).await.unwrap();
    assert_eq!(
        endpoint.poll(old.id).await.unwrap().unwrap().method,
        "tools/list"
    );
    endpoint.set_turn(None);
    assert!(state
        .enqueue("tools/call", json!({}), Some("new".into()))
        .is_err());
}

#[tokio::test]
async fn dropped_http_requests_release_capacity_and_cannot_be_replayed_as_work() {
    let endpoint = Endpoint::new();
    let state = &endpoint.state;
    let pending: Vec<_> = (0..MAX_PENDING)
        .map(|_| state.enqueue("tools/list", json!({}), None).unwrap())
        .collect();
    assert!(state.enqueue("tools/list", json!({}), None).is_err());
    drop(pending);
    assert!(state.queue().pending.is_empty());
    endpoint.set_turn(Some("active".into()));
    let req = request(
        state,
        json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"Write"}}),
    );
    let handler = tokio::spawn(handle(State(state.clone()), req));
    let call = endpoint.poll(0).await.unwrap().unwrap();
    handler.abort();
    assert!(handler.await.unwrap_err().is_cancelled());
    let cancelled = endpoint.poll(0).await.unwrap().unwrap();
    assert!(cancelled.turn.is_none());
    assert!(cancelled.params.is_null());
    endpoint.reply(call.id, Value::Null).await.unwrap();
    assert!(state.queue().pending.is_empty());
}

#[tokio::test]
async fn shutdown_wakes_polls_and_drops_pending_senders() {
    let endpoint = Endpoint::new();
    let (poll, ()) = tokio::join!(endpoint.poll(0), async {
        tokio::task::yield_now().await;
        endpoint.close();
    });
    assert!(poll.is_err());
    assert!(endpoint
        .state
        .enqueue("tools/list", json!({}), None)
        .is_err());
    let endpoint = Endpoint::new();
    let state = endpoint.state.clone();
    let mut pending = state.enqueue("tools/list", json!({}), None).unwrap();
    drop(endpoint);
    assert!(state.stop.is_cancelled());
    assert!((&mut pending.receiver).await.is_err());
}
