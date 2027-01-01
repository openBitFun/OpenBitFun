use super::*;

fn frame(method: &str) -> Value {
    json!({"jsonrpc":"2.0", "id":1, "method":method, "params":{}})
}

#[tokio::test]
async fn rewrites_session_roots_and_rejects_external_mcp_servers() {
    let endpoint = Endpoint::new();
    let server = endpoint.server(false).await.unwrap();
    for method in ["session/new", "session/load", "session/resume"] {
        let mut request = frame(method);
        request["params"] = json!({"cwd":"/controller/project", "sessionId":"s", "mcpServers":[]});
        let encoded = encode_frame(&mut request.clone(), "/owner/work", &endpoint, false)
            .await
            .unwrap();
        let sent: Value = serde_json::from_slice(&encoded).unwrap();
        assert_eq!(sent["params"]["cwd"], "/owner/work");
        assert_eq!(sent["params"]["mcpServers"], json!([server]));
        assert_eq!(sent["params"]["sessionId"], "s");
        request["params"]["mcpServers"] = json!([{"name":"controller","command":"example"}]);
        assert!(encode_frame(&mut request, "/owner/work", &endpoint, false)
            .await
            .is_err());
    }
    assert!(encode_frame(
        &mut frame("terminal/create"),
        "/owner/work",
        &endpoint,
        false
    )
    .await
    .is_err());
    assert!(encode_frame(
        &mut frame("_session/steering"),
        "/owner/work",
        &endpoint,
        false
    )
    .await
    .is_ok());
    for response in [
        json!({"jsonrpc":"2.0","id":2,"result":{"outcome":{"outcome":"cancelled"}}}),
        json!({"jsonrpc":"2.0","id":3,"error":{"code":-32601,"message":"unknown"}}),
    ] {
        let bytes = encode_frame(&mut response.clone(), "/owner/work", &endpoint, false)
            .await
            .unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), response);
    }
}

#[tokio::test]
async fn pi_gets_a_provider_directory_without_a_duplicate_mcp_server() {
    let config = default_config_for_builtin_client("pi").unwrap();
    let endpoint = Endpoint::with_integration(Integration::for_client("pi", &config));
    for method in ["session/new", "session/load", "session/resume"] {
        let mut request = frame(method);
        request["params"] = json!({"cwd":"/controller/project", "sessionId":"s", "mcpServers":[]});
        let encoded = encode_frame(&mut request, "/owner/work", &endpoint, true)
            .await
            .unwrap();
        let sent: Value = serde_json::from_slice(&encoded).unwrap();
        assert_eq!(
            sent["params"],
            json!({"cwd":"/owner/work", "sessionId":"s", "mcpServers":[]})
        );
    }
}

#[tokio::test]
async fn scratch_workspace_is_stable_and_cannot_escape_the_owner_root() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("acp");
    let key = "a7".repeat(32);
    for invalid in [
        "../other".into(),
        "A".repeat(64),
        "f".repeat(63),
        "g".repeat(64),
    ] {
        assert!(workspace(&root, &invalid).await.is_err());
    }
    assert_eq!(
        tokio::fs::canonicalize(workspace(&root, &key).await.unwrap())
            .await
            .unwrap(),
        tokio::fs::canonicalize(root.join(&key)).await.unwrap()
    );
    assert!(workspace(&root, &key).await.is_ok());
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let link = "2".repeat(64);
        symlink(temp.path(), root.join(&link)).unwrap();
        assert!(workspace(&root, &link).await.is_err());
        let linked_root = temp.path().join("other");
        symlink(&root, &linked_root).unwrap();
        assert!(workspace(&linked_root, &key).await.is_err());
    }
}

#[tokio::test]
async fn writes_are_ordered_and_retries_do_not_repeat_a_prompt() {
    let (tx, rx) = mpsc::channel(1);
    let (stdin, stdout) = tokio::io::duplex(1024);
    let endpoint = Endpoint::new();
    let input = tokio::spawn(async move {
        write_frames(Box::pin(stdin.compat_write()), rx, "/work", &endpoint).await
    });
    let send = |seq, method| {
        let tx = tx.clone();
        async move {
            let (reply, accepted) = oneshot::channel();
            tx.send(Write {
                seq,
                frame: frame(method),
                stdio: false,
                turn: None,
                reply,
            })
            .await
            .unwrap();
            accepted.await.unwrap()
        }
    };
    assert!(send(0, "session/prompt").await.is_err());
    assert!(send(1, "session/prompt").await.is_ok());
    assert!(send(1, "session/prompt").await.is_ok());
    assert!(send(1, "session/cancel").await.is_err());
    assert!(send(3, "session/cancel").await.is_err());
    assert!(send(2, "session/cancel").await.is_ok());
    drop(tx);
    input.await.unwrap();
    let mut output = Output::new(Box::pin(stdout.compat()), Default::default());
    let batch = output.read(0).await.unwrap();
    assert_eq!(
        batch,
        json!({"seq":2, "frames":[frame("session/prompt"), frame("session/cancel")], "closed":true})
    );
    assert_eq!(output.read(0).await.unwrap(), batch);
    assert!(output.read(1).await.is_err());
    assert_eq!(
        output.read(2).await.unwrap(),
        json!({"seq":2,"frames":[],"closed":true})
    );
    assert!(output.read(0).await.is_err());
}

#[tokio::test(start_paused = true)]
async fn incomplete_output_survives_a_poll_timeout() {
    use tokio::io::AsyncWriteExt;
    let (mut agent, reader) = tokio::io::duplex(1024);
    let mut output = Output::new(Box::pin(reader.compat()), Default::default());
    agent.write_all(b"{\"id\":").await.unwrap();
    assert_eq!(
        output.read(0).await.unwrap(),
        json!({"seq":0,"closed":false,"frames":[]})
    );
    agent.write_all(b"1}\n{\"id\":").await.unwrap();
    let first = output.read(0).await.unwrap();
    assert_eq!(first, json!({"seq":1,"closed":false,"frames":[{"id":1}]}));
    agent.write_all(b"2}\n").await.unwrap();
    assert_eq!(output.read(0).await.unwrap(), first);
    assert_eq!(
        output.read(1).await.unwrap(),
        json!({"seq":2,"closed":false,"frames":[{"id":2}]})
    );
}

#[tokio::test(start_paused = true)]
async fn reading_renews_the_lease_and_idle_pipes_expire() {
    let (stop, activity) = watch::channel(false);
    let task = tokio::spawn(wait_for_close(activity));
    tokio::time::sleep(LEASE / 2).await;
    stop.send_modify(|_| {});
    tokio::time::sleep(LEASE / 2).await;
    assert!(!task.is_finished());
    tokio::time::timeout(LEASE, task).await.unwrap().unwrap();
}

#[tokio::test]
async fn configuration_revocation_closes_only_the_affected_agents() {
    let endpoint = Endpoint::new();
    let owner = Owner::new(PathBuf::new());
    let add = |client: &str| {
        let (stop, signal) = watch::channel(false);
        let (writes, input) = mpsc::channel(1);
        owner.pipes.insert(
            client.into(),
            Arc::new(Pipe {
                client_id: client.into(),
                subagent: client == "revoked",
                permission_mode: AcpClientPermissionMode::Ask,
                readonly: false,
                endpoint: endpoint.clone(),
                writes,
                output: Mutex::new(Output::new(
                    Box::pin(futures::io::empty()),
                    Default::default(),
                )),
                stop,
            }),
        );
        (signal, input)
    };
    let (unchanged, _input) = add("unchanged");
    let (removed, input) = add("removed");
    let (disabled, _disabled_input) = add("disabled");
    let (changed, _changed_input) = add("changed");
    let (restricted, _restricted_input) = add("restricted");
    let (revoked, _revoked_input) = add("revoked");
    assert_eq!(owner.active_count("unchanged"), 1);
    assert_eq!(owner.active_count("removed"), 1);
    drop(input);
    assert_eq!(owner.active_count("removed"), 0);
    let configs = serde_json::from_value(json!({
        "unchanged": {"command": "agent", "subagent":{"enabled":false}},
        "revoked": {"command": "agent", "subagent":{"enabled":false}},
        "disabled": {"command": "agent", "enabled": false},
        "restricted": {"command": "agent", "readonly": true},
        "changed": {"command": "agent", "permissionMode": "reject_once"}
    }))
    .unwrap();
    owner.retain_enabled(&configs);
    for signal in [removed, disabled, changed, restricted, revoked] {
        assert!(*signal.borrow());
    }
    assert!(!*unchanged.borrow());
    assert!(owner.pipe("unchanged").is_ok());
    owner.stop_client("unchanged");
    assert!(*unchanged.borrow());
    assert!(owner.pipe("unchanged").is_err());
    assert_eq!(owner.active_count("unchanged"), 0);
}

#[tokio::test]
async fn final_reply_precedes_terminal_errors_even_on_retry() {
    let bytes = b"{\"id\":3}\nbroken\n";
    let mut output = Output::new(
        Box::pin(futures::io::Cursor::new(bytes)),
        Default::default(),
    );
    let first = output.read(0).await.unwrap();
    assert_eq!(first["frames"], json!([{"id":3}]));
    assert_eq!(output.read(0).await.unwrap(), first);
    let error = output.read(1).await.unwrap_err();
    assert!(error.contains("Invalid ACP output"));
    assert_eq!(output.read(1).await.unwrap_err(), error);
}
