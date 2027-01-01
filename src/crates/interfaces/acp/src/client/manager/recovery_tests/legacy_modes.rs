use super::*;
use serde_json::Value;

fn modes() -> Value {
    json!({"currentModeId":"ask", "availableModes":[
        {"id":"ask", "name":"Ask"}, {"id":"plan", "name":"Plan", "description":"Plan only"}
    ]})
}

fn change(session: &TestSession, id: &str, value: &str) -> SetAcpSessionConfigOptionRequest {
    SetAcpSessionConfigOptionRequest {
        client_id: "opencode".into(),
        session_id: CHAT.into(),
        workspace_id: None,
        workspace_path: Some(session.root.path().display().to_string()),
        remote_connection_id: None,
        remote_ssh_host: None,
        config_id: id.into(),
        value: AcpSessionConfigValue::Select {
            value: value.into(),
        },
    }
}

async fn open(session: &TestSession) -> OpenBitFunResult<AcpSessionOptions> {
    let path = session.root.path();
    session
        .service
        .get_session_options(
            "opencode",
            Some(path.display().to_string()),
            None,
            Some(path.into()),
            CHAT.into(),
        )
        .await
}

fn notification(id: &str) -> Value {
    json!({"jsonrpc":"2.0", "method":"session/update", "params":{
        "sessionId":"original", "update":{"sessionUpdate":"current_mode_update","currentModeId":id}
    }})
}

#[tokio::test]
async fn legacy_selector_preserves_real_ids_and_only_commits_an_acknowledged_mode(
) -> OpenBitFunResult<()> {
    let session = TestSession::new().await?;
    session.save_history(json!({})).await?;
    let path = session.root.path();
    let mut agent = session.connect(None).await;
    let native =
        json!({"id":"_openbitfun.acp.mode","name":"Search","type":"boolean","currentValue":true});
    let (options, _) = tokio::join!(
        open(&session),
        agent.reply(
            "session/new",
            json!({"result":{
                "sessionId":"original", "modes":modes(), "configOptions":[native]
            }})
        )
    );
    let options = options?;
    assert_eq!(options.config_options.len(), 2);
    let mode = &options.config_options[1];
    assert_ne!(mode.id, options.config_options[0].id);
    assert_eq!(mode.category.as_deref(), Some("mode"));
    assert_eq!(json!(mode)["options"][1]["description"], "Plan only");
    assert_eq!(json!(mode)["currentValue"], "ask");
    let set = |value: &str| {
        session
            .service
            .set_session_config_option(change(&session, &mode.id, value), Some(path.into()))
    };
    assert!(set("unknown").await.is_err());
    let (rejected, params) = tokio::join!(
        set("plan"),
        agent.reply(
            "session/set_mode",
            json!({"error":{"code":-32602,"message":"not allowed"}})
        )
    );
    assert_eq!(params, json!({"sessionId":"original","modeId":"plan"}));
    assert!(rejected.is_err());
    assert_eq!(
        json!(open(&session).await?.config_options[1])["currentValue"],
        "ask"
    );
    let (selected, _) = tokio::join!(
        set("plan"),
        agent.reply("session/set_mode", json!({"result":{}}))
    );
    let selected = selected?;
    assert_eq!(selected.config_options[0], options.config_options[0]);
    assert_eq!(json!(selected.config_options[1])["currentValue"], "plan");
    let (lost, ()) = tokio::join!(
        tokio::time::timeout(Duration::from_secs(2), set("ask")),
        async move {
            assert_eq!(agent.request().await["method"], "session/set_mode");
            drop(agent);
        }
    );
    assert!(lost
        .expect("a disconnected mode request must settle")
        .is_err());
    let last = session
        .service
        .observe_session_options("opencode", CHAT, path.to_str(), Some(path))
        .await?;
    assert_eq!(json!(last.config_options[1])["currentValue"], "plan");
    Ok(())
}

#[tokio::test]
async fn mode_updates_survive_metadata_only_load_and_resume() -> OpenBitFunResult<()> {
    for method in ["session/load", "session/resume"] {
        let session = TestSession::new().await?;
        session.save_history(json!({"acpRemoteSessionId":"original", "acpRestoreRequired":method=="session/load"})).await?;
        let mut agent = session.connect(None).await;
        let (options, ()) = tokio::join!(open(&session), async {
            let request = agent.request().await;
            assert_eq!(request["method"], method);
            agent.send(notification("plan")).await;
            agent
                .send(json!({"jsonrpc":"2.0","id":request["id"],"result":{"modes":modes()}}))
                .await;
        });
        assert_eq!(json!(options?.config_options[0])["currentValue"], "plan");
    }
    Ok(())
}

#[tokio::test]
async fn native_mode_config_wins_and_mode_only_notifications_keep_it_current(
) -> OpenBitFunResult<()> {
    let session = TestSession::new().await?;
    session.save_history(json!({})).await?;
    let mut agent = session.connect(None).await;
    let mut native = json!({"id":"policy","name":"Policy","category":"mode","type":"select",
        "currentValue":"plan","options":[{"value":"ask","name":"Ask"},{"value":"plan","name":"Plan"}]});
    let (options, _) = tokio::join!(
        open(&session),
        agent.reply(
            "session/new",
            json!({"result":{
                "sessionId":"original", "modes":modes(), "configOptions":[native]
            }})
        )
    );
    let options = options?;
    assert_eq!(options.config_options.len(), 1);
    assert_eq!(json!(options.config_options[0])["currentValue"], "plan");
    native["currentValue"] = json!("ask");
    let (selected, params) = tokio::join!(
        session.service.set_session_config_option(
            change(&session, "policy", "ask"),
            Some(session.root.path().into())
        ),
        agent.reply(
            "session/set_config_option",
            json!({"result":{"configOptions":[native]}})
        )
    );
    assert_eq!(params["configId"], "policy");
    assert_eq!(params["value"], "ask");
    assert_eq!(json!(selected?.config_options[0])["currentValue"], "ask");
    let (prompt, _) = tokio::join!(session.prompt("switch"), async {
        agent.send(notification("plan")).await;
        agent.finish_with_text("ready", "end_turn").await
    });
    assert_eq!(prompt?, "ready");
    assert_eq!(
        json!(open(&session).await?.config_options[0])["currentValue"],
        "plan"
    );
    Ok(())
}
