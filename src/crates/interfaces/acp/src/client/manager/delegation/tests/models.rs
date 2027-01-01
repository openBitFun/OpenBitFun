//! A local ACP parent calls the real MCP bridge. Its worker reports the
//! model active at session/prompt, independent of the delegated prompt text.
use super::*;

const AGENT: &str = r#"
import http.client, itertools, json, sys, traceback, urllib.parse
parent = sys.argv[1] == 'parent'
ids = itertools.count(1)

def send(**args):
    print(json.dumps(dict(jsonrpc='2.0', **args)), flush=True)

def call(name, expect_error=False, **arguments):
    url = urllib.parse.urlsplit(server['url'])
    assert url.hostname == '127.0.0.1'
    headers = {h['name']:h['value'] for h in server['headers']}
    headers['Content-Type'] = 'application/json'
    body = dict(jsonrpc='2.0',id=next(ids),method='tools/call',params=dict(name=name,arguments=arguments))
    conn = http.client.HTTPConnection(url.hostname, url.port, timeout=20)
    conn.request('POST', url.path, json.dumps(body), headers)
    result = json.load(conn.getresponse())['result']
    conn.close()
    assert result['isError'] == expect_error, result
    if not expect_error:
        return json.loads(result['content'][0]['text'])

def delegate():
    listing = call('ListAvailableAgents')
    target, = listing['agents']
    assert target['agent_type'] == 'acp:worker'
    assert target['default_model_id'] == 'provider/quick'
    call('ListAvailableAgents', agent_type='acp:parent', expect_error=True)
    models = call('ListAvailableAgents', agent_type=target['agent_type'])
    assert models['turn_ref'] == listing['turn_ref']
    assert models['current_model_id'] == 'native'
    assert 'thought_level' not in models
    assert models['default_model_id'] == 'provider/quick'
    choices = {m['name']:m['id'] for m in models['available_models']}
    args = dict(agent_type=models['agent_type'],turn_ref=models['turn_ref'],prompt='report')
    call('AgentSpawn', **args, agent_id='invalid', model_id=' ', expect_error=True)
    details = call('ListAvailableAgents', agent_type=target['agent_type'], model_id=choices['Deep'])
    assert details['current_model_id']==choices['Deep']
    level = details['thought_level']['options'][1]['value']
    call('AgentSpawn', **args, agent_id='invalid', thought_level=level, expect_error=True)
    first = call('AgentSpawn', **args, agent_id='explicit', model_id=choices['Deep'], thought_level=level)
    second = call('AgentSpawn', **args, agent_id='inherited')
    tasks = [first['bg_task_id'], second['bg_task_id']]
    answer = call('AgentWait', turn_ref=models['turn_ref'], bg_task_ids=tasks, timeout_seconds=15)
    return json.dumps({row['agent_id']: row['content'] for row in answer['results']})

for line in sys.stdin:
    row = json.loads(line)
    method = row.get('method')
    try:
        if method == 'initialize':
            result = dict(protocolVersion=1,agentCapabilities=dict(mcpCapabilities=dict(http=parent)))
        elif method == 'session/new':
            result = dict(sessionId='test')
            if parent:
                server, = row['params']['mcpServers']
                assert server['name'] == 'openbitfun'
            else:
                model = 'native'
                level = 'low'
                def efforts():
                    return [dict(id='effort',name='Effort',category='thought_level',type='select',
                        currentValue=level,options=[dict(value=v,name=v) for v in ['low','high']])]
                result['configOptions'] = efforts()
                result['models'] = dict(currentModelId=model,availableModels=[
                    dict(modelId=model,name='Native'),dict(modelId='provider/quick',name='Quick'),
                    dict(modelId='provider/deep',name='Deep')])
        elif method == 'session/set_model':
            assert not parent
            model = row['params']['modelId']
            result = {}
        elif method == 'session/set_config_option':
            assert not parent and model == 'provider/deep'
            assert row['params']['configId']=='effort'
            level=row['params']['value']
            result=dict(configOptions=efforts())
        elif method == 'session/prompt':
            text = delegate() if parent else model + ':' + level
            send(method='session/update',params=dict(sessionId='test',update=dict(
                sessionUpdate='agent_message_chunk',content=dict(type='text',text=text))))
            result = dict(stopReason='end_turn')
        else:
            continue
        send(id=row['id'],result=result)
    except Exception:
        send(id=row['id'],error=dict(code=-32603,message=traceback.format_exc()))
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn mcp_delegation_selects_explicit_and_default_models() -> OpenBitFunResult<()> {
    // The real scheduler and workspace service are process-global.
    const CHILD: &str = "OBF_ACP_MODEL_DELEGATION_FIXTURE";
    let root = tempfile::tempdir()?;
    if std::env::var_os(CHILD).is_none() {
        let module = module_path!().split_once("::").unwrap().1;
        let test = format!("{module}::mcp_delegation_selects_explicit_and_default_models");
        let output =
            openbitfun_core::util::process_manager::create_tokio_command(std::env::current_exe()?)
                .args(["--exact", &test, "--nocapture"])
                .env(CHILD, "1")
                .env("OPENBITFUN_E2E_STORAGE_GUARD", "1")
                .env("OPENBITFUN_USER_ROOT", root.path().join("user"))
                .env("OPENBITFUN_HOME", root.path().join("home"))
                .output()
                .await?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success() && stdout.contains("1 passed"),
            "{stdout}\n{}",
            String::from_utf8_lossy(&output.stderr)
        );
        return Ok(());
    }

    openbitfun_core::service::config::initialize_global_config().await?;
    let clients = json!({
        "parent":{"command":"python3","args":["-I","-u","-c",AGENT,"parent"]},
        "worker":{"command":"python3","args":["-I","-u","-c",AGENT,"worker"],
            "permissionMode":"reject_once","subagent":{"defaultModelId":"provider/quick"}}
    });
    let (service, workspace) = delegation_service(root.path(), clients).await?;
    service
        .admit_dialog_turn(AdmitDialogTurnParams {
            session: "chat",
            turn: "turn",
            client: "parent",
            input: "ask",
            original_input: "ask",
            metadata: None,
            storage: None,
        })
        .await
        .map_err(OpenBitFunError::service)?;
    let mut response = String::new();
    let prompt = service.prompt_agent_stream(
        PromptAgentStreamParams {
            client_id: "parent",
            prompt: "ask".into(),
            workspace_path: Some(workspace.display().to_string()),
            remote_connection_id: None,
            openbitfun_session_id: "chat".into(),
            admitted_turn: Some("turn"),
            session_storage_path: None,
            timeout_seconds: Some(45),
        },
        |event| {
            if let AcpClientStreamEvent::AgentText(text) = event {
                response.push_str(&text);
            }
            Ok(())
        },
    );
    let result = Box::pin(prompt).await;
    service.release_openbitfun_session("chat").await;
    result?;
    assert_eq!(
        serde_json::from_str::<Value>(&response)?,
        json!({"explicit":"provider/deep:high","inherited":"provider/quick:low"})
    );
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn aborting_a_scheduled_child_releases_its_connection() -> OpenBitFunResult<()> {
    let root = tempfile::tempdir()?;
    let script = r#"
import json,sys
for line in sys.stdin:
    row=json.loads(line)
    if row.get("method")=="initialize":
        result=dict(protocolVersion=1,agentCapabilities={})
    elif row.get("method")=="session/new":
        result=dict(sessionId="worker")
    elif row.get("method")=="session/prompt":
        prompt=row["id"]
        print(json.dumps(dict(jsonrpc="2.0",id=7,method="session/request_permission",
            params=dict(sessionId="worker",toolCall=dict(toolCallId="a",title="Wait"),
                options=[dict(optionId="ok",kind="allow_once",name="Allow")]))),flush=True)
        continue
    elif row.get("method")=="session/cancel":
        print(json.dumps(dict(jsonrpc="2.0",id=prompt,result=dict(stopReason="cancelled"))),flush=True)
        continue
    else:
        continue
    print(json.dumps(dict(jsonrpc="2.0",id=row["id"],result=result)),flush=True)
"#;
    let paths = Arc::new(PathManager::with_user_root_for_tests(
        root.path().join("user"),
    ));
    let config = ConfigService::with_settings(ConfigManagerSettings {
        path_manager: Some(paths.clone()),
        ..Default::default()
    })
    .await?;
    config
        .set_config(
            CONFIG_PATH,
            json!({"acpClients":{
                "worker":{"command":"python3","args":["-I","-u","-c",script]}
            }}),
        )
        .await?;
    let service = AcpClientService::new(Arc::new(config), paths)?;
    let child = Child {
        target: "worker".into(),
        service: Arc::downgrade(&service),
        chain: vec![],
        depth: 1,
        selection: None,
        native_parent: None,
    };
    let cwd = root.path().display().to_string();
    let handle = tokio::spawn(async move {
        child
            .execute(
                "child".into(),
                "turn".into(),
                cwd,
                "ask".into(),
                CancellationToken::new(),
            )
            .await
    });
    tokio::time::timeout(Duration::from_secs(10), async {
        while service.pending_permissions.is_empty() {
            assert!(!handle.is_finished());
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("approval request missing");
    handle.abort();
    assert!(handle.await.unwrap_err().is_cancelled());
    tokio::time::timeout(Duration::from_secs(10), async {
        while !service.clients.is_empty() || !service.pending_permissions.is_empty() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("cancelled child leaked a connection or approval");
    assert!(service.required_restores.is_empty());
    Ok(())
}
