//! A real ACP subprocess invokes the negotiated MCP endpoint. Use an isolated
//! process for the product coordinator, workspace catalog and permission manager.
use super::*;
use crate::client::execution::tests::Journal;
use openbitfun_core::agentic::{
    coordination::{set_global_scheduler, ConversationCoordinator},
    events::{EventQueue, EventRouter},
    execution::model_requests::ProductModelRequests,
    persistence::PersistenceManager,
    session::{SessionContextStore, SessionManager},
    system::assemble_agentic_system,
    tools::{registry::ToolRegistry, ToolPipeline, ToolStateManager},
};
use openbitfun_core::product_runtime::{
    core_permission_request_manager, list_pending_external_permissions,
    reply_external_permission_request, CoreRuntimeServicesProvider, ExternalPermissionDecision,
};
use openbitfun_core::runtime_ownership::CoreRuntimeOwnership;
use openbitfun_core::service::{
    config::initialize_global_config, token_usage::TokenUsageService, workspace,
};

const AGENT: &str = r#"
import json, os, sys, http.client, urllib.parse, subprocess, signal, itertools
ids = itertools.count(1)
mode = sys.argv[1]

def send(**args):
    print(json.dumps(dict(jsonrpc='2.0', **args)), flush=True)

def mcp(method, **params):
    request_id = next(ids)
    body = json.dumps(dict(jsonrpc='2.0',id=request_id,method=method,params=params))
    if mode == 'stdio':
        def timed_out(*_):
            raise TimeoutError(f"stdio {request_id} {method} {params.get('name', '')}")
        signal.signal(signal.SIGALRM, timed_out)
        signal.alarm(15)
        try:
            helper.stdin.write(body+'\n')
            helper.stdin.flush()
            for line in helper.stdout:
                if line.startswith('{'):
                    reply = json.loads(line)
                    assert reply['id'] == request_id
                    return reply['result']
            raise RuntimeError('Workspace stdio closed before replying')
        finally:
            signal.alarm(0)
    url = urllib.parse.urlsplit(server['url'])
    assert url.hostname == '127.0.0.1'
    conn = http.client.HTTPConnection(url.hostname, url.port, timeout=15)
    headers = {h['name']:h['value'] for h in server['headers']}
    headers['Content-Type'] = 'application/json'
    conn.request('POST', url.path, body, headers)
    result = json.load(conn.getresponse())
    conn.close()
    return result['result']

def call(name, **arguments):
    result = mcp('tools/call',name=name,arguments=arguments)
    assert not result.get('isError'), result
    return result['content'][0]['text']

for line in sys.stdin:
    row = json.loads(line)
    method = row['method']
    params = row['params']
    try:
        if method == 'initialize':
            result = dict(protocolVersion=1,agentCapabilities={})
            if mode == 'http':
                result['agentCapabilities']['mcpCapabilities'] = dict(http=True)
            elif mode == 'dsh':
                result['_meta'] = dict(openbitfunWorkspaceV1=True)
        elif method == 'session/new':
            server, = params['mcpServers']
            assert server['name'] == 'openbitfun_workspace'
            if mode == 'stdio':
                assert 'type' not in server and 'url' not in server
                assert server['args'] == ['__openbitfun-acp-workspace-mcp']
                env = {v['name']:v['value'] for v in server['env']}
                assert set(env) == {'OPENBITFUN_WORKSPACE_MCP_KEY', 'OPENBITFUN_WORKSPACE_MCP_PORT'}
                # current_exe is a libtest executable. Select the production
                # helper through its test entry point and skip libtest's banner.
                helper = subprocess.Popen([server['command'], '--exact', sys.argv[2], '--nocapture', '--format=terse'],
                    env={**os.environ, **env, 'OBF_MCP_TEST_SHIM':'1'},
                    stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True)
            else:
                assert server['type'] == 'http'
            assert not os.path.exists('source.txt')
            mcp('initialize')
            names = {t['name'] for t in mcp('tools/list')['tools']}
            assert {'Read','LS','Grep','Edit','Write','ExecCommand'} <= names, names
            model = 'original'
            level = 'low'
            def efforts():
                return [dict(id='reasoning_effort',name='Effort',category='thought_level',type='select',
                    currentValue=level,options=[dict(value=v,name=v) for v in ['low','high']])]
            result = dict(sessionId='remote', configOptions=efforts(), models=dict(currentModelId=model,
                availableModels=[dict(modelId=x, name=x) for x in ['original','default-peer','single']]))
        elif method == 'session/set_model':
            model = params['modelId']
            result = {}
        elif method == 'session/set_config_option':
            assert params['configId']=='reasoning_effort' and model=='single'
            level = params['value']
            result = dict(configOptions=efforts())
        elif method == 'session/prompt':
            assert model == sys.argv[3], model
            assert level == ('high' if model=='single' else 'low'), level
            assert 'openbitfun_workspace' in params['prompt'][0]['text']
            if model == 'single':
                # Adapters can ask for permission before invoking an MCP tool.
                # The submitting session must be able to answer that request.
                send(id=91, method='session/request_permission', params=dict(sessionId='remote',
                    toolCall=dict(toolCallId='review',title='Read the project'),
                    options=[dict(optionId='yes',kind='allow_once',name='Allow')]))
                approval = json.loads(sys.stdin.readline())
                assert approval['id'] == 91 and approval['result']['outcome']['optionId'] == 'yes', approval
            assert 'source.txt' in call('LS',path='.')
            contents = call('Read',file_path='source.txt')
            assert 'unique_source_marker' in contents, contents
            assert 'source.txt' in call('Grep',pattern='unique_source_marker')
            call('Edit',file_path='source.txt',old_string='unique_source_marker',new_string='updated_on_host')
            assert not os.path.exists('source.txt')
            call('ExecCommand',cmd="grep -q updated_on_host source.txt && printf 'passed' >> check.log")
            assert not os.path.exists('check.log')
            forbidden = mcp('tools/call',name='Read',arguments=dict(file_path='../outside.txt'))
            assert forbidden['isError'], forbidden
            assert 'private_marker' not in str(forbidden)
            send(method='session/update',params=dict(sessionId='remote',update=dict(
                sessionUpdate='agent_message_chunk',content=dict(type='text',text='edited'))))
            result = dict(stopReason='end_turn')
        else:
            result = {}
        send(id=row['id'],result=result)
        if method == 'initialize':
            # Actual Claude Code and Codex adapters emit these extensions.
            send(method='_auth/status_update', params={})
            send(method='auth/status_update', params={})
    except Exception as error:
        send(id=row['id'],error=dict(code=-32603,message='MCP fixture: '+repr(error)))
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn edits_the_session_project() -> OpenBitFunResult<()> {
    check_project("http", "edits_the_session_project").await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn delegated_agent_edits_the_session_project() -> OpenBitFunResult<()> {
    check_project("delegated", "delegated_agent_edits_the_session_project").await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn delegated_model_overrides_the_peer_default() -> OpenBitFunResult<()> {
    check_project("override", "delegated_model_overrides_the_peer_default").await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn edits_the_session_project_over_stdio() -> OpenBitFunResult<()> {
    // libtest owns main(). Give the inner MCP child the same entry point as
    // the CLI. The CLI integration test checks the exact argv and stdout.
    if std::env::var_os("OBF_MCP_TEST_SHIM").is_some() {
        return crate::serve_workspace_stdio().map_err(OpenBitFunError::service);
    }
    check_project("stdio", "edits_the_session_project_over_stdio").await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bundled_workspace_does_not_require_general_mcp_support() -> OpenBitFunResult<()> {
    check_project(
        "dsh",
        "bundled_workspace_does_not_require_general_mcp_support",
    )
    .await
}

// Run one built-in adapter and route per isolated process. Use a test
// account or an isolated model endpoint. The test approves tool requests.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "starts a selected external ACP agent and uses its configured model"]
async fn live_acp_project() -> OpenBitFunResult<()> {
    if std::env::var_os("OBF_MCP_TEST_SHIM").is_some() {
        return crate::serve_workspace_stdio().map_err(OpenBitFunError::service);
    }
    let route = std::env::var("OBF_TEST_ACP_ROUTE").expect("set local or fleet");
    assert!(matches!(route.as_str(), "local" | "fleet"));
    check_project(&route, "live_acp_project").await
}

async fn check_project(mode: &str, test: &str) -> OpenBitFunResult<()> {
    const CHILD: &str = "OBF_FLEET_ACP_FIXTURE";
    let module = module_path!().split_once("::").unwrap().1;
    let root = tempfile::tempdir()?;
    if std::env::var_os(CHILD).is_none() {
        let test = format!("{module}::{test}");
        let output =
            openbitfun_core::util::process_manager::create_tokio_command(std::env::current_exe()?)
                .args(["--include-ignored", "--exact", &test, "--nocapture"])
                .env(CHILD, mode)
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
    let live = matches!(mode, "local" | "fleet");
    if mode == "stdio" || live {
        crate::enable_workspace_stdio();
    }
    initialize_global_config().await?;
    let project = root.path().join("project");
    tokio::fs::create_dir(&project).await?;
    let project = tokio::fs::canonicalize(project).await?;
    let marker = if live {
        format!("unique_source_marker_{}", uuid::Uuid::new_v4().simple())
    } else {
        "unique_source_marker".to_owned()
    };
    tokio::fs::write(project.join("source.txt"), format!("{marker}\n")).await?;
    tokio::fs::write(root.path().join("outside.txt"), "private_marker").await?;
    let user = root.path().join("host");
    let ws = Arc::new(workspace::WorkspaceService::new_isolated_for_tests(user.clone()).await);
    workspace::set_global_workspace_service(ws.clone());
    ws.register_local_workspace_record(project.clone()).await?;
    let paths = Arc::new(PathManager::with_user_root_for_tests(user));
    let sessions = Arc::new(SessionManager::new(
        Arc::new(SessionContextStore::new()),
        Arc::new(PersistenceManager::new(paths.clone())?),
        Default::default(),
    ));
    let events = Arc::new(EventQueue::new(Default::default()));
    let pipeline = ToolPipeline::new(
        Arc::new(RwLock::new(ToolRegistry::new())),
        Arc::new(ToolStateManager::new(events.clone())),
        None,
    )
    .with_permission_request_manager(core_permission_request_manager().unwrap());
    let system = assemble_agentic_system(
        sessions,
        Arc::new(pipeline),
        events,
        Arc::new(EventRouter::new()),
        Arc::new(CoreRuntimeOwnership::embedded(&paths, "test")),
        Arc::new(ProductModelRequests),
        Arc::new(TokenUsageService::new(paths).await?),
    )
    .await;
    let _terminal = openbitfun_core::service::terminal::TerminalApi::new(Default::default()).await;
    system
        .coordinator
        .set_terminal_port(CoreRuntimeServicesProvider::terminal_port());
    ConversationCoordinator::set_global(system.coordinator.clone());
    set_global_scheduler(system.scheduler.clone());

    let delegated = matches!(mode, "delegated" | "override");
    let (host, pair, client, prompt) = if live {
        let id = std::env::var("OBF_TEST_ACP_PRESET").expect("set a built-in agent ID");
        let config = default_config_for_builtin_client(&id).expect("unknown ACP preset");
        let clients = json!({(id.clone()):config});
        let host = service(&root.path().join("local"), clients.clone()).await?;
        let owner = service(&root.path().join("peer"), clients).await?;
        let (host, pair) = connect_pair(host, owner);
        let client = if mode == "fleet" {
            format!("fleet:laptop/{id}")
        } else {
            id
        };
        (host, pair, client, "Read source.txt in the project root using a file tool and return only its exact contents. Do not modify anything.")
    } else {
        let expected = match mode {
            "delegated" => "default-peer",
            "override" => "single",
            _ => "original",
        };
        let mode = if delegated { "http" } else { mode };
        let (host, pair) = paired(
            root.path(),
            json!({"command":"python3", "args":["-I","-u","-c",AGENT,mode,format!("{module}::{test}"),expected],
                "subagent":{"defaultModelId":"default-peer"}}),
        )
        .await?;
        (host, pair, CLIENT.to_owned(), "Update source.txt")
    };
    host.configure_execution_journal(Arc::new(Journal::default()))
        .map_err(OpenBitFunError::service)?;
    let session = "test-project";
    let timeout = if live { 120 } else { 30 };
    let mut answer = String::new();
    let permission = async {
        loop {
            for pending in host.pending_permissions.iter() {
                assert_eq!(
                    pending.openbitfun_session_id, session,
                    "ACP approval did not reach the parent"
                );
            }
            for (id, _, _, _) in list_pending_external_permissions(session).unwrap() {
                reply_external_permission_request(&id, ExternalPermissionDecision::Once)
                    .await
                    .unwrap();
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    let stream = async {
        if delegated {
            use openbitfun_core::agentic::{tools::framework::ToolUseContext, WorkspaceBinding};
            host.initialize_all().await?;
            let delegates = json!(
                host.client_listing(GetAcpClientsRequest {
                    for_delegation: true,
                    workspace_id: None,
                })
                .await?
            );
            let row = &delegates[1];
            assert_eq!(row["id"], client);
            assert_eq!(row["defaultModelId"], "default-peer");
            let tool = get_global_tool_registry()
                .read()
                .await
                .get_tool(row["toolName"].as_str().unwrap())
                .expect("advertised ACP tool");
            let mut context = ToolUseContext::for_direct_execution(
                Some(WorkspaceBinding::new(None, project.clone())),
                None,
                None,
                None,
            );
            context.session_id = Some(session.into());
            context.dialog_turn_id = Some("turn".into());
            context.tool_call_id = Some("delegate".into());
            assert!(tool.is_available_in_context(Some(&context)).await);
            if mode == "override" {
                // Exercise catalog discovery and cold subagent startup on the
                // same caller stack, before any task has been submitted.
                let catalog = get_global_tool_registry()
                    .read()
                    .await
                    .get_tool(openbitfun_agent_tools::ACP_LIST_MODELS_TOOL_NAME)
                    .expect("registered ACP model catalog");
                let options = catalog
                    .call_impl(&json!({"client":client, "model_id":"single"}), &context)
                    .await?;
                let [openbitfun_agent_tools::ToolResult::Result { data, .. }] = options.as_slice()
                else {
                    panic!("missing model choices");
                };
                assert_eq!(data["default_model_id"], "default-peer");
                assert_eq!(data["current_model_id"], "single");
                assert_eq!(data["thought_level"]["options"][1]["value"], "high");
                assert_eq!(data["model_id"], "single");
                assert!(data.get("available_models").is_none());
                assert!(pair
                    .requests
                    .lock()
                    .unwrap()
                    .iter()
                    .all(|r| r["frame"]["method"] != "session/prompt"));
            }
            let mut input = json!({"client":client,"prompt":prompt,"timeout_seconds":timeout});
            if mode == "override" {
                input["model_id"] = json!("single");
                input["thought_level"] = json!("high");
            }
            let result = tool.call_impl(&input, &context).await?;
            let [openbitfun_agent_tools::ToolResult::Result { data, .. }] = result.as_slice()
            else {
                panic!("missing ACP result");
            };
            assert_eq!(data["client_id"], client);
            answer = data["response"].as_str().unwrap().to_owned();
            return Ok(());
        }
        host.admit_dialog_turn(AdmitDialogTurnParams {
            session,
            turn: "turn",
            client: &client,
            input: prompt,
            original_input: prompt,
            metadata: None,
            storage: None,
        })
        .await
        .map_err(OpenBitFunError::service)?;
        host.prompt_agent_stream(
            PromptAgentStreamParams {
                client_id: &client,
                prompt: prompt.into(),
                workspace_path: Some(project.display().to_string()),
                remote_connection_id: None,
                openbitfun_session_id: session.into(),
                admitted_turn: Some("turn"),
                session_storage_path: None,
                timeout_seconds: Some(timeout),
            },
            |event| {
                if let AcpClientStreamEvent::AgentText(text) = event {
                    answer.push_str(&text);
                }
                Ok(())
            },
        )
        .await
    };
    tokio::select! {
        result = stream => {
            if let Err(error) = result {
                let requests = pair.requests.lock().unwrap();
                let cursor = |op: &str, key: &str| requests.iter().rev()
                    .find(|r| r["op"] == op).and_then(|r| r[key].as_u64());
                panic!("{mode} turn failed at workspace poll {:?}, reply {:?}: {error}",
                    cursor("workspacePoll", "after"), cursor("workspaceReply", "id"));
            }
        },
        () = permission => unreachable!(),
        () = tokio::time::sleep(Duration::from_secs(timeout + 10)) => panic!("Workspace turn stalled"),
    }
    host.release_openbitfun_session(session).await;
    if live {
        assert!(
            answer.contains(&marker),
            "Agent did not return the project's random marker"
        );
        assert_eq!(
            tokio::fs::read_to_string(project.join("source.txt"))
                .await?
                .trim(),
            marker
        );
    } else {
        assert_eq!(answer, "edited");
        assert_eq!(
            tokio::fs::read_to_string(project.join("source.txt"))
                .await?
                .trim(),
            "updated_on_host"
        );
        // The relay deliberately lost the first acknowledgement of each tool
        // result. A duplicate command would have appended a second marker.
        assert_eq!(
            tokio::fs::read_to_string(project.join("check.log")).await?,
            "passed"
        );
    }
    let requests = pair.requests.lock().unwrap();
    if mode == "local" {
        assert!(!requests.iter().any(|r| r["op"] == "open"));
        return Ok(());
    }
    if delegated {
        assert!(requests
            .iter()
            .any(|r| r["op"] == "open" && r["subagent"] == true));
    }
    assert!(requests
        .iter()
        .any(|r| r["op"] == "workspaceReply" && r.to_string().contains(&marker)));
    let wire = json!(*requests).to_string();
    assert!(!wire.contains("x-openbitfun-workspace"));
    assert!(!wire.contains("OPENBITFUN_WORKSPACE_MCP_KEY"));
    assert!(!wire.contains(crate::WORKSPACE_STDIO_COMMAND));
    Ok(())
}

mod ssh;
