use super::*;
use crate::infrastructure::PathManager;
use crate::service::config::{
    global::TEST_CONFIG_SERVICE, manager::ConfigManagerSettings,
    project_permission_store::project_permission_file_path, ConfigService,
};
use std::fs;

#[cfg(feature = "remote-workspace")]
mod remote;

fn turn(root: &Path) -> ExternalDelegationTurn {
    Arc::new(test_support::test_coordinator().0)
        .external_delegation_turn(
            "external-parent".into(),
            "external-turn".into(),
            root.to_string_lossy().into_owned(),
            0,
            CancellationToken::new(),
        )
        .unwrap()
}

async fn config(root: &Path) -> Arc<ConfigService> {
    Arc::new(
        ConfigService::with_settings(ConfigManagerSettings {
            path_manager: Some(Arc::new(PathManager::with_user_root_for_tests(
                root.to_owned(),
            ))),
            auto_save: true,
            backup_count: 0,
        })
        .await
        .unwrap(),
    )
}

#[tokio::test]
async fn catalog_is_builtin_only_and_readonly_is_enforced_at_dispatch() {
    for readonly in [false, true] {
        let tools = ExternalDelegationTurn::workspace_tools(readonly)
            .await
            .unwrap();
        let names = tools
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| {
                assert!(tool["inputSchema"]["properties"].is_object());
                assert!(tool["inputSchema"]["properties"]
                    .get("source_artifact")
                    .is_none());
                tool["name"].as_str().unwrap()
            })
            .collect::<Vec<_>>();
        assert_eq!(names, tool_names(readonly).collect::<Vec<_>>());
    }
    let root = tempfile::tempdir().unwrap();
    let turn = turn(root.path());
    for (name, args, readonly) in [
        ("AgentSpawn", json!({}), false),
        ("Write", json!({"payload":"+++ new.txt\nhello"}), true),
        ("ExecCommand", json!({"cmd":"echo should-not-run"}), true),
        ("Read", json!({"file_path":"x","workspace":"wrong"}), false),
        ("WriteStdin", json!({"session_id":123}), false),
        (
            "ExecControl",
            json!({"session_id":123, "action":"kill"}),
            false,
        ),
    ] {
        let error = turn
            .execute_workspace_tool(name, args, readonly)
            .await
            .unwrap_err();
        assert!(
            !error.to_string().contains("config service"),
            "{name}: {error}"
        );
    }
    turn.cancellation.cancel();
    assert!(matches!(
        turn.execute_workspace_tool("LS", json!({"path":"."}), false)
            .await,
        Err(OpenBitFunError::Cancelled(_))
    ));
}

#[tokio::test]
async fn paths_cannot_escape_the_session_workspace() {
    let root = tempfile::tempdir().unwrap();
    let workspace = root.path().join("workspace");
    fs::create_dir(&workspace).unwrap();
    let turn = turn(&workspace);
    let context = turn.workspace_context("Read").await.unwrap();
    let context = build_tool_use_context_for_execution_context(
        &context,
        None,
        None,
        CancellationToken::new(),
        None,
    );
    for (name, args) in [
        ("Read", json!({"file_path":root.path().join("secret")})),
        ("LS", json!({"path":".."})),
        ("Glob", json!({"pattern":"../*"})),
        ("Grep", json!({"pattern":"secrets","path":root.path()})),
        ("Write", json!({"payload":"+++ ../secret\ndata"})),
        (
            "Write",
            json!({"payload":"+++ openbitfun://current-session/x\ndata"}),
        ),
        ("Write", json!({"payload":"no target"})),
        (
            "Edit",
            json!({"file_path":"../secret","old_string":"abc","new_string":"x"}),
        ),
        ("ExecCommand", json!({"cmd":"echo test","workdir":".."})),
    ] {
        assert!(
            turn.workspace_guard
                .check(name, &args, &context, true)
                .await
                .is_err(),
            "{name}: {args}"
        );
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(root.path(), workspace.join("outside")).unwrap();
        std::os::unix::fs::symlink(root.path().join("secret"), workspace.join("dangling")).unwrap();
        for target in ["outside/secret", "dangling"] {
            assert!(turn
                .workspace_guard
                .check(
                    "Write",
                    &json!({"payload":format!("+++ {target}\ndata")}),
                    &context,
                    true
                )
                .await
                .is_err());
        }
        assert!(turn
            .workspace_guard
            .check(
                "Glob",
                &json!({"pattern":"outside/**/*.rs"}),
                &context,
                true
            )
            .await
            .is_err());
    }
}

#[tokio::test]
async fn external_session_uses_local_files_and_live_host_policy_without_native_session() {
    let root = tempfile::tempdir().unwrap();
    let workspace = root.path().join("workspace");
    fs::create_dir(&workspace).unwrap();
    let turn = turn(&workspace);
    let permissions = project_permission_file_path(&workspace);
    fs::create_dir_all(permissions.parent().unwrap()).unwrap();
    let edit_rule = |effect: &str| {
        fs::write(
            &permissions,
            json!({"rules":[{"action":"edit","resource":"*","effect":effect}]}).to_string(),
        )
        .unwrap();
    };
    TEST_CONFIG_SERVICE
        .scope(config(&root.path().join("user")).await, async {
            let write = || {
                turn.execute_workspace_tool(
                    "Write",
                    json!({"payload":"+++ example.txt\nhello"}),
                    false,
                )
            };
            edit_rule("deny");
            assert!(write().await.is_err());
            assert!(!workspace.join("example.txt").exists());
            edit_rule("ask");
            assert!(
                write().await.is_err(),
                "No mailbox is attached to this host"
            );
            assert!(!workspace.join("example.txt").exists());
            edit_rule("allow");
            write().await.unwrap();
            assert_eq!(
                fs::read_to_string(workspace.join("example.txt")).unwrap(),
                "hello"
            );
            let files = turn
                .execute_workspace_tool("LS", json!({"path":"."}), true)
                .await
                .unwrap();
            assert!(files.contains("example.txt"), "{files}");
            let read = turn
                .execute_workspace_tool("Read", json!({"file_path":"example.txt"}), true)
                .await
                .unwrap();
            assert!(read.contains("hello"), "{read}");
            turn.execute_workspace_tool(
                "Edit",
                json!({"file_path":"example.txt","old_string":"hello","new_string":"done"}),
                false,
            )
            .await
            .unwrap();
            assert_eq!(
                fs::read_to_string(workspace.join("example.txt")).unwrap(),
                "done"
            );
        })
        .await;
}

#[tokio::test]
async fn ask_waits_for_the_host_mailbox_and_global_denials_take_effect() {
    use openbitfun_agent_runtime::permission::PermissionRequestManager;
    use openbitfun_runtime_ports::RuntimeServiceCapability;
    use openbitfun_runtime_services::test_support::FakeRuntimePort;
    use openbitfun_services_core::permission_store::ProjectPermissionSqliteStore;

    let root = tempfile::tempdir().unwrap();
    let workspace = root.path().join("project");
    fs::create_dir(&workspace).unwrap();
    let store = Arc::new(ProjectPermissionSqliteStore::new(
        root.path().join("permissions"),
    ));
    let mailbox = Arc::new(
        PermissionRequestManager::new(
            store.clone(),
            store.clone(),
            Arc::new(FakeRuntimePort::new(RuntimeServiceCapability::Clock)),
        )
        .with_grant_store(store),
    );
    let mut registry = ToolRegistry::new();
    // Removing or replacing registered tools must not affect external calls.
    registry.unregister_tool("Write").unwrap();
    let coordinator = Arc::new(
        test_support::test_coordinator_with_registry(
            4,
            false,
            Arc::new(CoreRuntimeOwnership::embedded_with_facts(
                root.path().join("owner"),
                "openbitfun".to_string(),
                "test",
            )),
            registry,
            Some(mailbox.clone()),
        )
        .0,
    );
    let turn = coordinator
        .external_delegation_turn(
            "workspace-parent".into(),
            "workspace-turn".into(),
            workspace.to_string_lossy().into_owned(),
            0,
            CancellationToken::new(),
        )
        .unwrap();
    let config = config(&root.path().join("user")).await;
    let global: crate::service::config::types::GlobalConfig =
        config.get_config(None).await.unwrap();
    let mut policy = global.tool_permissions;
    policy.policy.rules = vec![
        PermissionRule::new("edit", "*", PermissionEffect::Ask),
        PermissionRule::new("read", "*", PermissionEffect::Deny),
    ];
    config.set_config("tool_permissions", policy).await.unwrap();
    TEST_CONFIG_SERVICE
        .scope(config, async {
            let file = workspace.join("approved.txt");
            let write = turn.execute_workspace_tool(
                "Write",
                json!({"payload":"+++ approved.txt\nconfirmed"}),
                false,
            );
            let reply = async {
                let request = timeout(Duration::from_secs(5), async {
                    loop {
                        if let Some(request) = mailbox.pending_requests().into_iter().next() {
                            return request;
                        }
                        sleep(Duration::from_millis(5)).await;
                    }
                })
                .await
                .expect("Write must wait for the host decision");
                assert_eq!(request.session_id, turn.parent);
                assert_eq!(request.action, "edit");
                assert!(!file.exists());
                coordinator
                    .tool_pipeline
                    .reply_to_tool(&request.request_id, PermissionReply::Once)
                    .await
                    .unwrap();
            };
            let (result, ()) = tokio::join!(write, reply);
            result.unwrap();
            assert_eq!(fs::read_to_string(file).unwrap(), "confirmed");
            assert!(turn
                .execute_workspace_tool("Read", json!({"file_path":"approved.txt"}), true)
                .await
                .is_err());
            assert!(mailbox.pending_requests().is_empty());
        })
        .await;
}
