//! Probe and prompt use the same configured adapter, but no protocol session
//! or user prompt is shared between discovery and execution.
use super::*;
use crate::client::tool::AcpModelCatalogTool;
use openbitfun_agent_tools::ToolResult;
use openbitfun_core::agentic::{
    tools::{Tool, ToolUseContext},
    WorkspaceBinding,
};

// Run one preset per process with an isolated HOME. Unlike live_acp_project,
// this only queries and switches models. It never submits a task or grants tool access.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "starts the selected external ACP adapter on both routes"]
async fn live_delegation_models() -> OpenBitFunResult<()> {
    if std::env::var_os("OBF_MCP_TEST_SHIM").is_some() {
        return crate::serve_workspace_stdio().map_err(OpenBitFunError::service);
    }
    crate::enable_workspace_stdio();
    let id = std::env::var("OBF_TEST_ACP_PRESET").expect("set a built-in agent ID");
    let preset = default_config_for_builtin_client(&id).expect("unknown ACP preset");
    let clients = json!({(id.clone()):preset});
    let root = tempfile::tempdir()?;
    let local = service(&root.path().join("local"), clients.clone()).await?;
    let peer = service(&root.path().join("peer"), clients).await?;
    let (host, pair) = connect_pair(local, peer);
    for target in [id.clone(), format!("fleet:laptop/{id}")] {
        let data = host
            .delegation_models(&target, root.path().to_str())
            .await?;
        assert_eq!(data.client_id, target);
        assert!(data
            .available_models
            .iter()
            .all(|m| !m.id.trim().is_empty()));
        eprintln!(
            "{target} selectable models: {}",
            data.available_models.len()
        );
        assert!(host.clients.is_empty());
        if data.available_models.len() > 1 || data.thought_level.is_some() {
            // Reopen as a delegate to catch discrepancies between the picker
            // and a fresh task. Do not rely on a cached probe session.
            let key = uuid::Uuid::new_v4().to_string();
            let mut resolved = host
                .resolve_or_create_client_session(
                    &target,
                    Some(root.path().display().to_string()),
                    None,
                    &key,
                    Role::Delegate,
                )
                .await?;
            let (mut session, _, deadline) = host
                .prepare_prompt_session(&mut resolved, &key, None, None, Some(60))
                .await?;
            let original = session
                .publish_metadata()
                .current_model_id
                .expect("current model");
            let selected = data
                .available_models
                .iter()
                .find(|m| m.id != original)
                .map(|m| m.id.as_str())
                .unwrap_or(&original);
            session.switch_delegated_model(selected, deadline).await?;
            let snapshot = session.publish_metadata();
            let probe = host
                .delegation_models_for(&target, root.path().to_str(), Some(selected))
                .await?;
            assert_eq!(probe.current_model_id.as_deref(), Some(selected));
            if let Some(option) = &probe.thought_level {
                let crate::client::AcpSessionConfigKind::Select {
                    current_value,
                    options,
                } = &option.kind
                else {
                    panic!("expected an effort picker");
                };
                assert!(snapshot.config_options.contains(option));
                let level = options
                    .iter()
                    .find(|option| option.value != *current_value)
                    .unwrap_or(&options[0]);
                session
                    .switch_delegated_thought_level(selected, &level.value, deadline)
                    .await?;
                eprintln!("{target} verified thought level, {} options", options.len());
            }
            drop(session);
            host.release_openbitfun_session(&key).await;
            let next = host
                .delegation_models(&target, root.path().to_str())
                .await?;
            assert_eq!(next.current_model_id.as_deref(), Some(original.as_str()));
            assert_eq!(data.thought_level, next.thought_level);
            eprintln!("{target} retained the original default");
        }
    }
    assert!(!pair
        .requests
        .lock()
        .unwrap()
        .iter()
        .any(|r| { r["op"] == "write" && r["frame"]["method"] == "session/prompt" }));
    Ok(())
}

const AGENT: &str = r#"
import json,sys
def send(**kwargs):
    print(json.dumps(dict(jsonrpc='2.0', **kwargs)),flush=True)
def options():
    rows = [dict(id='engine',name='Engine',type='select',category='model',
        currentValue=model,options=[dict(value=m,name=m) for m in ['native','fast','deep','refused']])]
    if model == 'deep':
        rows.append(dict(id='effort-choice',name='Thought level',category='thought_level',type='select',
            currentValue=level,options=[dict(value=v,name=v) for v in ['low','high','ignored','drift']]))
    return rows
for line in sys.stdin:
    row=json.loads(line)
    if 'id' not in row: continue
    method=row['method']
    params=row['params']
    result={}
    if method=='initialize':
        result=dict(protocolVersion=1,agentCapabilities=dict(mcpCapabilities=dict(http=True)))
    elif method=='session/new':
        model='native'
        level='low'
        result=dict(sessionId='protocol-id',configOptions=options())
    elif method=='session/set_config_option':
        if params['configId']=='effort-choice':
            assert model=='deep'
            # A delayed notification from the model change may arrive just
            # before the response that confirms the new reasoning effort.
            send(method='session/update',params=dict(sessionId='protocol-id',update=dict(
                sessionUpdate='config_option_update',configOptions=options())))
            if params['value']!='ignored': level=params['value']
            if level=='drift': model='fast'
            send(id=row['id'],result=dict(configOptions=options()))
            continue
        assert params['configId']=='engine'
        # A custom startup model may disappear from the selectable list
        # after switching. A host must never rely on switching back.
        if params['value']=='native':
            send(id=row['id'],error=dict(code=-32602,message='Invalid params'))
            continue
        if params['value']!='refused': model=params['value']
        result=dict(configOptions=options())
    elif method=='session/prompt':
        if level!='low': model += ':' + level
        with open(sys.argv[1], 'a') as log: print(model,file=log)
        send(method='session/update',params=dict(sessionId='protocol-id',update=dict(
            sessionUpdate='agent_message_chunk',content=dict(type='text',text=model))))
        result=dict(stopReason='end_turn')
    else:
        raise RuntimeError(method)
    send(id=row['id'],result=result)
"#;

fn value(results: &[ToolResult]) -> &Value {
    let [ToolResult::Result { data, .. }] = results else {
        panic!("missing tool result")
    };
    data
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn model_discovery_is_targeted_and_single_use_choices_never_leak() -> OpenBitFunResult<()> {
    let root = tempfile::tempdir()?;
    let prompts = root.path().join("prompts");
    let config = json!({"command":"python3","args":["-I","-u","-c",AGENT,prompts],
        "subagent":{"extra":"preserve"},"unknown":true});
    let local = service(&root.path().join("local"), json!({"demo":config})).await?;
    let peer = service(&root.path().join("peer"), json!({"demo":config})).await?;
    peer.set_client_default_model("demo", Some("deep")).await?;
    let (host, pair) = connect_pair(local, peer);
    let mut ctx = ToolUseContext::for_direct_execution(
        Some(WorkspaceBinding::new(None, root.path().into())),
        None,
        None,
        None,
    );
    ctx.session_id = Some(uuid::Uuid::new_v4().to_string());
    let catalog = AcpModelCatalogTool {
        service: host.clone(),
        has_local: true,
    };
    let targets = catalog.call_impl(&json!({}), &ctx).await?;
    let rows = value(&targets)["agents"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[1]["client"], CLIENT);
    assert_eq!(rows[1]["device_name"], "Office");
    assert!(rows[0]["device_name"].is_null());
    assert_eq!(rows[1]["default_model_id"], "deep");
    assert!(host.clients.is_empty());
    assert!(pair
        .requests
        .lock()
        .unwrap()
        .iter()
        .all(|r| r["op"] == "catalog"));
    for id in ["demo", CLIENT, CLIENT] {
        let result = catalog.call_impl(&json!({"client":id}), &ctx).await?;
        assert!(
            matches!(&result[0],ToolResult::Result { result_for_assistant: Some(text), .. } if text.contains("available_models") && text.contains("fast"))
        );
        assert_eq!(value(&result)["current_model_id"], "native");
        assert!(value(&result).get("thought_level").is_none());
        assert!(value(&result)["thought_level_query"]
            .as_str()
            .unwrap()
            .contains("model_id"));
        assert_eq!(value(&result)["available_models"][1]["id"], "fast");
        assert!(host.clients.is_empty());
    }
    let probe_keys: Vec<_> = pair
        .requests
        .lock()
        .unwrap()
        .iter()
        .filter(|request| request["op"] == "open")
        .map(|request| request["workspaceKey"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(probe_keys.len(), 2);
    assert_eq!(probe_keys[0], probe_keys[1]);
    for id in ["demo", CLIENT] {
        let result = catalog
            .call_impl(&json!({"client":id,"model_id":"deep"}), &ctx)
            .await?;
        assert_eq!(value(&result)["current_model_id"], "deep");
        assert_eq!(
            value(&result)["thought_level"]["options"][1]["value"],
            "high"
        );
        assert!(host.clients.is_empty());
    }
    assert!(!prompts.exists());
    let tool = AcpAgentTool::new(
        "demo".into(),
        &serde_json::from_value(config)?,
        host.clone(),
        false,
    );
    let ask = |input: Value| {
        let tool = &tool;
        let ctx = &ctx;
        async move { tool.call_impl(&input, ctx).await }
    };
    let default = json!({"prompt":"go"});
    let single = json!({"prompt":"go","model_id":"deep"});
    assert_eq!(value(&ask(default.clone()).await?)["response"], "native");
    let original = host.clients.iter().next().unwrap().value().clone();
    host.set_client_default_model("demo", Some("fast")).await?;
    assert_eq!(value(&ask(default.clone()).await?)["response"], "fast");
    assert_eq!(value(&ask(single).await?)["response"], "deep");
    let level =
        |model: &str, level: &str| json!({"prompt":"go","model_id":model,"thought_level":level});
    assert_eq!(
        value(&ask(level("deep", "high")).await?)["response"],
        "deep:high"
    );
    for (model, level_id) in [
        ("fast", "high"),
        ("deep", "missing"),
        ("deep", "ignored"),
        ("deep", "drift"),
    ] {
        assert!(ask(level(model, level_id)).await.is_err());
    }
    assert_eq!(value(&ask(default.clone()).await?)["response"], "fast");
    assert!(ask(json!({"prompt":"go","model_id":"refused"}))
        .await
        .is_err());
    host.set_client_default_model("demo", Some("missing"))
        .await?;
    assert!(ask(default.clone()).await.is_err());
    host.set_client_default_model("demo", None).await?;
    assert_eq!(value(&ask(default).await?)["response"], "native");
    assert_eq!(host.clients.len(), 1);
    assert!(Arc::ptr_eq(
        &original,
        host.clients.iter().next().unwrap().value()
    ));
    let raw = host.load_config_value().await?;
    assert_eq!(
        raw["acpClients"]["demo"]["subagent"],
        json!({"extra":"preserve"})
    );
    assert_eq!(raw["acpClients"]["demo"]["unknown"], true);
    assert_eq!(
        tokio::fs::read_to_string(prompts)
            .await?
            .lines()
            .collect::<Vec<_>>(),
        ["native", "fast", "deep", "deep:high", "fast", "native"]
    );
    host.release_openbitfun_session(ctx.session_id.as_deref().unwrap())
        .await;
    Ok(())
}
