use super::*;
use crate::service::session::SessionMetadata;

// Direct ACP sessions may only have flow-chat metadata, without a live Session.
async fn ssh_turn(
    coordinator: &Arc<ConversationCoordinator>,
    path: &str,
    connection: &str,
) -> ExternalDelegationTurn {
    let host = format!("host-{}", uuid::Uuid::new_v4());
    let workspace =
        crate::service::workspace::legacy_compat::register_remote_fixture(path, connection, &host)
            .await;
    let storage = coordinator
        .resolve_session_restore_scope(path, Some(connection), Some(&host))
        .await
        .unwrap()
        .effective_storage_path;
    let session = format!("external-{}", uuid::Uuid::new_v4());
    let mut metadata = SessionMetadata::new(
        session.clone(),
        "ACP".into(),
        "acp:test".into(),
        "primary".into(),
    );
    metadata.workspace_id = Some(workspace.id);
    metadata.workspace_path = Some(path.into());
    coordinator
        .session_manager
        .persistence_manager()
        .save_session_metadata(&storage, &metadata)
        .await
        .unwrap();
    assert!(coordinator.session_manager.get_session(&session).is_none());
    coordinator
        .external_delegation_turn_for_workspace(
            session,
            "turn".into(),
            path.into(),
            Some(connection.into()),
            0,
            CancellationToken::new(),
        )
        .unwrap()
}

#[derive(Debug)]
struct LocalOnly;

#[async_trait::async_trait]
impl ExternalSubagentExecutor for LocalOnly {
    async fn execute(
        &self,
        _: String,
        _: String,
        _: String,
        _: String,
        _: CancellationToken,
    ) -> OpenBitFunResult<String> {
        panic!("An SSH turn must never invoke a local-only executor")
    }
}

#[tokio::test]
async fn ssh_child_inherits_its_persisted_parent_and_rejects_a_different_host() {
    let coordinator = Arc::new(test_support::test_coordinator().0);
    let path = format!("/srv/{}", uuid::Uuid::new_v4());
    let connection = format!("ssh-{}", uuid::Uuid::new_v4());
    let turn = ssh_turn(&coordinator, &path, &connection).await;
    let binding = turn.admitted_workspace().await.unwrap();
    assert_eq!(binding.connection_id(), Some(connection.as_str()));
    if let Ok(omitted) = coordinator.external_delegation_turn(
        turn.parent.clone(),
        "turn".into(),
        path.clone(),
        0,
        CancellationToken::new(),
    ) {
        assert!(omitted.admitted_workspace().await.is_err());
    }
    let child = turn
        .request(
            "reader".into(),
            "acp:test".into(),
            "Read".into(),
            Arc::new(LocalOnly),
            None,
        )
        .await
        .unwrap()
        .session_config;
    assert!(child.is_remote_workspace());
    assert_eq!(child.workspace_id, binding.workspace_id);
    assert_eq!(
        child.remote_connection_id.as_deref(),
        Some(connection.as_str())
    );
    assert_eq!(
        child.remote_ssh_host.as_deref(),
        Some(binding.session_identity.hostname.as_str())
    );
    assert_eq!(child.workspace_path.as_deref(), Some(path.as_str()));
    assert!(LocalOnly
        .execute_remote(
            "child".into(),
            "turn".into(),
            path.clone(),
            "Read".into(),
            CancellationToken::new(),
            connection.clone()
        )
        .await
        .is_err());

    for (session, root, id) in [
        (turn.parent.clone(), path.clone(), "other-host".to_owned()),
        (
            turn.parent.clone(),
            format!("{path}/other"),
            connection.clone(),
        ),
        ("missing-session".into(), path.clone(), connection.clone()),
    ] {
        let invalid = coordinator
            .external_delegation_turn_for_workspace(
                session,
                "turn".into(),
                root,
                Some(id),
                0,
                CancellationToken::new(),
            )
            .unwrap();
        assert!(invalid.admitted_workspace().await.is_err());
        assert!(invalid
            .execute_workspace_tool("Read", json!({"file_path":"secret"}), true)
            .await
            .is_err());
    }
}

#[cfg(feature = "ssh-remote")]
#[tokio::test]
#[ignore = "Needs a disposable loopback SSH/SFTP server and OPENBITFUN_TEST_ACP_SSH_{PORT,USER,PASSWORD,ROOT}"]
async fn ssh_workspace_roundtrip() {
    use crate::service::remote_ssh::{
        init_remote_workspace_manager, RemoteFileService, SSHAuthMethod, SSHConnectionConfig,
        SSHConnectionManager,
    };
    let env = |key| std::env::var(format!("OPENBITFUN_TEST_ACP_SSH_{key}")).unwrap();
    let root = tempfile::tempdir().unwrap();
    let connection = format!("test-{}", uuid::Uuid::new_v4());
    let manager = SSHConnectionManager::new(root.path().join("ssh"));
    manager
        .connect(SSHConnectionConfig {
            id: connection.clone(),
            name: "External turn test".into(),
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
        })
        .await
        .unwrap();
    let files = RemoteFileService::new(Arc::new(tokio::sync::RwLock::new(Some(manager.clone()))));
    let state = init_remote_workspace_manager();
    state.set_file_service(files.clone()).await;
    state.set_ssh_manager(manager.clone()).await;
    let path = format!("{}/{}", env("ROOT"), connection);
    files.create_dir_all(&connection, &path).await.unwrap();
    let (mut coordinator, _) = test_support::test_coordinator();
    coordinator.remote_exec_port.take();
    coordinator.set_remote_exec_port(
        crate::product_runtime::CoreRuntimeServicesProvider::remote_exec_port(),
    );
    let turn = ssh_turn(&Arc::new(coordinator), &path, &connection).await;
    let config = config(&root.path().join("user")).await;
    let global: crate::service::config::types::GlobalConfig =
        config.get_config(None).await.unwrap();
    let mut permissions = global.tool_permissions;
    permissions.policy.preset = openbitfun_runtime_ports::PermissionPolicyPreset::FullAccess;
    config
        .set_config("tool_permissions", permissions)
        .await
        .unwrap();
    let policy =
        crate::service::config::project_permission_store::project_permission_file_path_for_remote(
            &path,
        );
    let check_turn = async {
        let context = turn.workspace_context("ExecCommand").await.unwrap();
        assert!(context.terminal_port.is_none());
        assert!(context.remote_exec_port.is_some());
        let call = |name, args| turn.execute_workspace_tool(name, args, false);
        call("Write", json!({"payload":"+++ check.txt\nssh-first\n"}))
            .await
            .unwrap();
        let text = call("Read", json!({"file_path":"check.txt"}))
            .await
            .unwrap();
        assert!(text.contains("ssh-first"), "{text}");
        let edit =
            json!({"file_path":"check.txt","old_string":"ssh-first","new_string":"ssh-second"});
        call("Edit", edit).await.unwrap();
        let output = call("ExecCommand", json!({"cmd":"cat check.txt","tty":false}))
            .await
            .unwrap();
        assert!(output.contains("ssh-second"), "{output}");
        let delayed = json!({"cmd":"sleep 1 && cat check.txt","tty":false,"yield_time_ms":10});
        let started = call("ExecCommand", delayed).await.unwrap();
        let command = *turn
            .workspace_guard
            .remote_commands
            .lock()
            .unwrap()
            .iter()
            .next()
            .unwrap_or_else(|| panic!("Expected a running command: {started}"));
        let resumed = call("WriteStdin", json!({"session_id":command}))
            .await
            .unwrap();
        assert!(resumed.contains("ssh-second"), "{resumed}");
        assert!(turn
            .workspace_guard
            .remote_commands
            .lock()
            .unwrap()
            .is_empty());
        assert!(call("Read", json!({"file_path":"../check.txt"}))
            .await
            .is_err());
        assert!(
            call("ExecControl", json!({"session_id":35,"action":"kill"}))
                .await
                .is_err()
        );
        let fs = context.workspace_services.unwrap().fs;
        let deny = br#"{"rules":[{"action":"edit","resource":"*","effect":"deny"}]}"#;
        fs.write_file(&policy, deny).await.unwrap();
        assert!(call("Write", json!({"payload":"+++ forbidden.txt\nno"}))
            .await
            .is_err());
        assert!(!fs.exists(&format!("{path}/forbidden.txt")).await.unwrap());
    };
    TEST_CONFIG_SERVICE.scope(config, check_turn).await;
    files.remove_dir_all(&connection, &path).await.unwrap();
    manager.disconnect(&connection).await.unwrap();
    let context = turn.workspace_context("Read").await.unwrap();
    let fs = context.workspace_services.unwrap().fs;
    assert!(load_project_permission_config_remote(fs.as_ref(), &path)
        .await
        .is_err());
}
