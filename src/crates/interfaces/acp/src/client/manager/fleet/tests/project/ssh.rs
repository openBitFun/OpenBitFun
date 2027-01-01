//! Optional end-to-end coverage over an isolated loopback SSH/SFTP server.
//! The SSH process and the simulated second device deliberately use different
//! agents. Both must edit only the session's project, even on a shared host.
use super::*;
use openbitfun_core::agentic::{
    core::SessionConfig, tools::framework::ToolUseContext, WorkspaceBinding,
};
use openbitfun_core::service::remote_ssh::{
    init_remote_workspace_manager, RemoteFileService, SSHAuthMethod, SSHConnectionConfig,
    SSHConnectionManager,
};

const SSH_AGENT: &str = r#"
import json, os, sys, subprocess, pathlib
def send(**data):
    print(json.dumps(dict(jsonrpc='2.0',**data)), flush=True)
def call(name, **arguments):
    body = dict(jsonrpc='2.0', id=1, method='tools/call', params=dict(name=name, arguments=arguments))
    helper.stdin.write(json.dumps(body)+'\n')
    helper.stdin.flush()
    reply = json.loads(helper.stdout.readline())['result']
    assert not reply['isError'], reply
    return json.loads(reply['content'][0]['text'])
def options():
    return [dict(id='reasoning_effort', name='Effort', type='select', category='thought_level',
        currentValue=level, options=[dict(value=v,name=v) for v in ('low','high')])]
model, level = 'first', 'low'
for line in sys.stdin:
    row = json.loads(line)
    method, params = row['method'], row.get('params',{})
    result = {}
    try:
        if method == 'initialize':
            result = dict(protocolVersion=1,agentCapabilities={})
        elif method == 'session/new':
            assert os.path.samefile(params['cwd'], os.getcwd())
            if sys.argv[1] == 'parent':
                server, = params['mcpServers']
                assert server['name']=='openbitfun' and 'url' not in server
                helper = subprocess.Popen([server['command'],*server['args']],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True)
            result = dict(sessionId='ssh',configOptions=options(),models=dict(currentModelId=model,
                availableModels=[dict(modelId=v,name=v) for v in ('first','single')]))
        elif method == 'session/set_model':
            model = params['modelId']
        elif method == 'session/set_config_option':
            level = params['value']
            result = dict(configOptions=options())
        elif method == 'session/prompt':
            if sys.argv[1]=='parent':
                agents = call('ListAvailableAgents')
                assert [a['agent_type'] for a in agents['agents']]==['acp:worker'], agents
                choices = call('ListAvailableAgents',agent_type='acp:worker',model_id='single')
                assert choices['current_model_id']=='single', choices
                turn = agents['turn_ref']
                child = call('AgentSpawn',agent_type='acp:worker',agent_id='worker',turn_ref=turn,
                    prompt='Edit the project',model_id='single',thought_level='high')
                done = call('AgentWait',turn_ref=turn,bg_task_ids=[child['bg_task_id']])
                assert 'ssh-edited' in done['results'][0]['content'], done
            else:
                assert (model,level)==('single','high'), (model,level)
                f=pathlib.Path('source.txt')
                assert f.read_text()=='unique_source_marker\n'
                f.write_text('updated_on_host\n')
                subprocess.run(['sh','-c','printf passed >> check.log'],check=True)
            send(method='session/update',params=dict(sessionId='ssh',update=dict(
                sessionUpdate='agent_message_chunk',content=dict(type='text',text='ssh-edited'))))
            result = dict(stopReason='end_turn')
        if 'id' in row:
            send(id=row['id'],result=result)
    except Exception as exc:
        send(id=row['id'],error=dict(code=-32603,message=repr(exc)))
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires a disposable loopback SSH/SFTP server with bash and python3"]
async fn ssh_delegation_roundtrip() -> OpenBitFunResult<()> {
    let root = tempfile::tempdir()?;
    let env = |key| std::env::var(format!("OPENBITFUN_TEST_ACP_SSH_{key}")).unwrap();
    if std::env::var_os("OBF_SSH_ACP_CHILD").is_none() {
        let module = module_path!().split_once("::").unwrap().1;
        let status =
            openbitfun_core::util::process_manager::create_tokio_command(std::env::current_exe()?)
                .args([
                    "--ignored",
                    "--exact",
                    &format!("{module}::ssh_delegation_roundtrip"),
                    "--nocapture",
                ])
                .env("OBF_SSH_ACP_CHILD", "1")
                .env("OPENBITFUN_E2E_STORAGE_GUARD", "1")
                .env("OPENBITFUN_USER_ROOT", root.path().join("user"))
                .env("OPENBITFUN_HOME", root.path().join("home"))
                .status()
                .await?;
        assert!(status.success());
        return Ok(());
    }
    initialize_global_config().await?;
    let connection = format!("ssh-acp-{}", uuid::Uuid::new_v4());
    let manager = SSHConnectionManager::new(root.path().join("ssh"));
    let config = SSHConnectionConfig {
        id: connection.clone(),
        name: "Test".into(),
        host: "127.0.0.1".into(),
        port: env("PORT").parse().unwrap(),
        username: env("USER"),
        auth: SSHAuthMethod::Password {
            password: env("PASSWORD"),
        },
        default_workspace: None,
        proxy_jump: None,
        proxy_command: None,
        container: None,
        wsl: None,
        options: Default::default(),
    };
    manager.connect(config.clone()).await.unwrap();
    manager.save_connection(&config).await.unwrap();
    let state = init_remote_workspace_manager();
    let files = RemoteFileService::new(Arc::new(RwLock::new(Some(manager.clone()))));
    state.set_file_service(files.clone()).await;
    state.set_ssh_manager(manager.clone()).await;
    let project = format!("{}/{} with space", env("ROOT"), connection);
    files.create_dir_all(&connection, &project).await.unwrap();
    let ws = Arc::new(
        workspace::WorkspaceService::new_isolated_for_tests(root.path().join("user")).await,
    );
    workspace::set_global_workspace_service(ws.clone());
    let paths = Arc::new(PathManager::with_user_root_for_tests(
        root.path().join("user"),
    ));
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
        sessions.clone(),
        Arc::new(pipeline),
        events,
        Arc::new(EventRouter::new()),
        Arc::new(CoreRuntimeOwnership::embedded(&paths, "test")),
        Arc::new(ProductModelRequests),
        Arc::new(TokenUsageService::new(paths).await?),
    )
    .await;
    system
        .coordinator
        .set_remote_exec_port(CoreRuntimeServicesProvider::remote_exec_port());
    ConversationCoordinator::set_global(system.coordinator.clone());
    set_global_scheduler(system.scheduler.clone());
    let record = system
        .coordinator
        .create_remote_workspace_with_runtime_ownership(
            &ws,
            &project,
            &connection,
            Some("127.0.0.1"),
            Default::default(),
            false,
        )
        .await?;
    let session = "ssh-project";
    sessions
        .create_session_with_id(
            Some(session.into()),
            "Test".into(),
            "Standard".into(),
            SessionConfig {
                workspace_id: Some(record.id.clone()),
                workspace_path: Some(project.clone()),
                remote_connection_id: Some(connection.clone()),
                remote_ssh_host: Some("127.0.0.1".into()),
                ..Default::default()
            },
        )
        .await?;
    let host=service(&root.path().join("runtime"),json!({
        "parent":{"command":"python3","args":["-I","-u","-c",SSH_AGENT,"parent"],"subagent":{"delegateTo":["worker"]}},
        "worker":{"command":"python3","args":["-I","-u","-c",SSH_AGENT,"worker"],"subagent":{"delegateTo":[]}},
        "disabled":{"command":"python3","enabled":false}
    })).await?;
    let owner = service(
        &root.path().join("peer"),
        json!({
            "demo":{"command":"python3","args":["-I","-u","-c",AGENT,"http","test","single"]},
            "main":{"command":"python3","args":["-I","-u","-c",AGENT,"http","test","original"]}
        }),
    )
    .await?;
    let (host, pair) = connect_pair(host, owner);
    host.configure_execution_journal(Arc::new(Journal::default()))
        .map_err(OpenBitFunError::service)?;
    host.initialize_all().await?;
    let rows = host.mode_catalog_sources(Some(&connection)).await;
    assert!(rows
        .iter()
        .any(|r| r.id == "acp:worker" && r.availability.as_deref() == Some("ready")));
    assert!(rows.iter().any(|r| r.id == format!("acp:{CLIENT}")));
    assert!(!rows.iter().any(|r| r.id == "acp:disabled"));
    let mut context = ToolUseContext::for_direct_execution(
        Some(WorkspaceBinding::resolve(&record.id).await?),
        None,
        None,
        None,
    );
    context.session_id = Some(session.into());
    context.dialog_turn_id = Some("turn".into());
    context.tool_call_id = Some("delegate".into());
    let task = async {
        let catalog = get_global_tool_registry()
            .read()
            .await
            .get_tool(openbitfun_agent_tools::ACP_LIST_MODELS_TOOL_NAME)
            .unwrap();
        for id in ["worker", CLIENT] {
            let options = catalog
                .call_impl(&json!({"client":id,"model_id":"single"}), &context)
                .await?;
            let [openbitfun_agent_tools::ToolResult::Result { data, .. }] = options.as_slice()
            else {
                panic!("missing ACP model choices");
            };
            assert_eq!(data["current_model_id"], "single");
            assert_eq!(data["thought_level"]["options"][1]["value"], "high");
        }
        for (id, as_main) in [
            ("worker", false),
            (CLIENT, false),
            ("parent", false), // native -> SSH ACP -> SSH ACP
            ("parent", true),
            ("fleet:laptop/main", true),
        ] {
            let input = format!("{project}/source.txt");
            let log = format!("{project}/check.log");
            files
                .write_file(&connection, &input, b"unique_source_marker\n")
                .await
                .unwrap();
            files.write_file(&connection, &log, b"").await.unwrap();
            if as_main {
                let turn = if id == "parent" {
                    "ssh-main"
                } else {
                    "fleet-main"
                };
                host.admit_dialog_turn(AdmitDialogTurnParams {
                    session,
                    turn,
                    client: id,
                    input: "test",
                    original_input: "test",
                    metadata: None,
                    storage: None,
                })
                .await
                .map_err(OpenBitFunError::service)?;
                let mut answer = String::new();
                host.prompt_agent_stream(
                    PromptAgentStreamParams {
                        client_id: id,
                        prompt: "test".into(),
                        workspace_path: Some(project.clone()),
                        remote_connection_id: Some(connection.clone()),
                        openbitfun_session_id: session.into(),
                        admitted_turn: Some(turn),
                        session_storage_path: None,
                        timeout_seconds: Some(60),
                    },
                    |event| {
                        if let AcpClientStreamEvent::AgentText(text) = event {
                            answer.push_str(&text);
                        }
                        Ok(())
                    },
                )
                .await?;
                host.finish_dialog_turn(
                    session,
                    None,
                    "agentic://dialog-turn-completed",
                    &mut json!({"sessionId":session, "turnId":turn}),
                )
                .await?;
                assert_eq!(
                    answer,
                    if id == "parent" {
                        "ssh-edited"
                    } else {
                        "edited"
                    }
                );
            } else {
                let name = if id == CLIENT {
                    openbitfun_agent_tools::FLEET_ACP_TOOL_NAME.to_owned()
                } else {
                    AcpAgentTool::tool_name_for(id)
                };
                let tool = get_global_tool_registry()
                    .read()
                    .await
                    .get_tool(&name)
                    .unwrap();
                assert!(tool.is_available_in_context(Some(&context)).await);
                let mut input = json!({"prompt":"Update source.txt","model_id":"single","thought_level":"high","timeout_seconds":45});
                if id == CLIENT {
                    input["client"] = json!(id);
                }
                let result = tool.call_impl(&input, &context).await?;
                let [openbitfun_agent_tools::ToolResult::Result { data, .. }] = result.as_slice()
                else {
                    panic!("missing ACP delegation response");
                };
                assert_eq!(data["client_id"], id);
                assert_eq!(
                    data["response"],
                    if id == CLIENT { "edited" } else { "ssh-edited" }
                );
            }
            assert_eq!(
                files.read_file(&connection, &input).await.unwrap(),
                b"updated_on_host\n"
            );
            assert_eq!(files.read_file(&connection, &log).await.unwrap(), b"passed");
            eprintln!("Verified SSH read, edit and command via {id} (main={as_main})");
        }
        Ok::<_, OpenBitFunError>(())
    };
    let permissions = async {
        loop {
            for (id, _, _, _) in list_pending_external_permissions(session).unwrap() {
                reply_external_permission_request(&id, ExternalPermissionDecision::Once)
                    .await
                    .unwrap();
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    tokio::select! {
        result = task => result?,
        () = permissions => unreachable!(),
        () = tokio::time::sleep(Duration::from_secs(180)) => panic!("SSH ACP test timed out"),
    }
    host.release_openbitfun_session(session).await;
    // The providing device sees only a session-scoped project identity at launch.
    // Tool replies may later include file names from the workspace itself.
    let requests = pair.requests.lock().unwrap().clone();
    assert!(requests
        .iter()
        .any(|r| r["op"] == "open" && r["subagent"] == true));
    assert!(requests
        .iter()
        .filter(|r| r["op"] == "open" || r["frame"]["method"] == "session/new")
        .all(|r| !r.to_string().contains(&connection)));
    files.remove_dir_all(&connection, &project).await.unwrap();
    manager.disconnect(&connection).await.unwrap();
    Ok(())
}
