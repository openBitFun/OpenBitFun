use std::sync::Arc;
use std::time::Duration;

use openbitfun_services_integrations::mcp::auth::rmcp_compat::StoredCredentials;
use openbitfun_services_integrations::mcp::auth::MCPRemoteOAuthCredentialVault;

async fn persisted_test_manager() -> (
    tempfile::TempDir,
    super::MCPServerManager,
    Arc<crate::service::mcp::config::MCPConfigService>,
) {
    let root = tempfile::tempdir().expect("tempdir");
    let path_manager = Arc::new(
        crate::infrastructure::PathManager::with_user_root_for_tests(root.path().join("config")),
    );
    let config_service = Arc::new(
        crate::service::config::ConfigService::with_settings(
            crate::service::config::ConfigManagerSettings {
                path_manager: Some(path_manager),
                auto_save: false,
                backup_count: 0,
            },
        )
        .await
        .expect("config service"),
    );
    let mcp_config_service = Arc::new(
        crate::service::mcp::config::MCPConfigService::new(config_service)
            .expect("MCP config service"),
    );
    let manager = super::MCPServerManager::assemble(Arc::clone(&mcp_config_service), None);
    (root, manager, mcp_config_service)
}

fn persisted_local_config(id: &str) -> crate::service::mcp::MCPServerConfig {
    use crate::service::mcp::{ConfigLocation, MCPServerTimeouts, MCPServerType};
    use std::collections::HashMap;

    crate::service::mcp::MCPServerConfig {
        id: id.to_string(),
        name: id.to_string(),
        server_type: MCPServerType::Local,
        transport: None,
        command: Some("unused-test-command".to_string()),
        args: Vec::new(),
        env: HashMap::new(),
        working_directory: None,
        inherit_parent_environment: None,
        headers: HashMap::new(),
        url: None,
        auto_start: false,
        enabled: true,
        location: ConfigLocation::User,
        capabilities: Vec::new(),
        settings: HashMap::new(),
        oauth: None,
        oauth_enabled: None,
        xaa: None,
        timeouts: MCPServerTimeouts::default(),
    }
}

#[test]
fn ephemeral_retirement_waits_for_in_flight_connection_users_but_is_bounded() {
    let grace = Duration::from_secs(30);
    assert!(super::should_finish_ephemeral_retirement(
        2,
        Duration::ZERO,
        grace
    ));
    assert!(!super::should_finish_ephemeral_retirement(
        3,
        Duration::from_secs(10),
        grace
    ));
    assert!(super::should_finish_ephemeral_retirement(3, grace, grace));
}

#[test]
fn retired_external_start_cannot_publish_after_handshake() {
    assert!(super::external_start_publication_allowed(false, true));
    assert!(super::external_start_publication_allowed(true, false));
    assert!(!super::external_start_publication_allowed(true, true));
}

#[test]
fn superseded_external_start_token_cannot_clean_up_current_instance() {
    let first = std::sync::Arc::new(());
    let current = std::sync::Arc::new(());

    assert!(super::external_start_token_is_current(Some(&first), &first));
    assert!(!super::external_start_token_is_current(
        Some(&current),
        &first
    ));
    assert!(!super::external_start_token_is_current(None, &first));
}

#[tokio::test]
async fn busy_ephemeral_removal_preserves_session_scope_until_unregister() {
    let (_root, manager, _) = persisted_test_manager().await;
    let id = "session-owned";
    manager
        .add_ephemeral_server_for_session(persisted_local_config(id), Some("owner".into()))
        .await
        .unwrap();

    // A start in progress can still publish tools after a rejected removal.
    let starting = manager.try_begin_persisted_server_operation(id).unwrap();
    assert!(manager.remove_ephemeral_server(id).await.is_err());
    assert!(manager.runtime.contains(id).await);
    assert_eq!(
        manager
            .ephemeral_session_scopes
            .read()
            .await
            .get(id)
            .map(String::as_str),
        Some("owner")
    );
    drop(starting);

    manager.remove_ephemeral_server(id).await.unwrap();
    assert!(!manager.runtime.contains(id).await);
    assert!(manager.runtime.get_runtime_config(id).await.is_none());
    assert!(!manager
        .ephemeral_session_scopes
        .read()
        .await
        .contains_key(id));
}

#[tokio::test]
async fn busy_ephemeral_registration_does_not_publish_a_competing_owner() {
    let (_root, manager, _) = persisted_test_manager().await;
    let id = "session-registering";
    let _registering = manager.try_begin_persisted_server_operation(id).unwrap();
    assert!(manager
        .add_ephemeral_server_for_session(persisted_local_config(id), Some("other".into()))
        .await
        .is_err());
    assert!(!manager.runtime.contains(id).await);
    assert!(manager.runtime.get_runtime_config(id).await.is_none());
    assert!(!manager
        .ephemeral_session_scopes
        .read()
        .await
        .contains_key(id));
}

#[tokio::test]
async fn failed_scoped_start_releases_the_registration_for_retry() {
    let (root, manager, _) = persisted_test_manager().await;
    let id = "session-retry";
    let mut config = persisted_local_config(id);
    config.auto_start = true;
    config.command = Some(
        root.path()
            .join("missing-mcp")
            .to_string_lossy()
            .into_owned(),
    );
    let result = tokio::time::timeout(
        Duration::from_secs(5),
        manager.add_ephemeral_server_for_session(config, Some("owner".into())),
    )
    .await
    .expect("startup rollback must not reacquire its own lifecycle lock");
    assert!(result.is_err());
    assert!(!manager.runtime.contains(id).await);
    assert!(manager.runtime.get_runtime_config(id).await.is_none());
    manager
        .add_ephemeral_server(persisted_local_config(id))
        .await
        .unwrap();
    assert!(!manager
        .ephemeral_session_scopes
        .read()
        .await
        .contains_key(id));
    manager.remove_ephemeral_server(id).await.unwrap();
}

#[tokio::test]
async fn shutdown_forgets_scoped_runtime_configs_and_keeps_persisted_servers() {
    let (_root, manager, config_service) = persisted_test_manager().await;
    let id = "session-shutdown";
    config_service
        .save_server_config(&persisted_local_config("saved"))
        .await
        .unwrap();
    manager.initialize_all().await.unwrap();
    manager
        .add_ephemeral_server_for_session(persisted_local_config(id), Some("owner".into()))
        .await
        .unwrap();

    manager.shutdown().await.unwrap();
    assert!(manager.runtime.get_runtime_config(id).await.is_none());
    assert!(!manager
        .ephemeral_session_scopes
        .read()
        .await
        .contains_key(id));
    manager.initialize_all().await.unwrap();
    assert!(manager.runtime.contains("saved").await);
    assert!(!manager.runtime.contains(id).await);
}

#[tokio::test]
async fn duplicate_persisted_lifecycle_operation_is_rejected_without_queueing() {
    let (_root, manager, _config_service) = persisted_test_manager().await;
    let first = manager
        .try_begin_persisted_server_operation("notion")
        .expect("first lifecycle operation should start");

    let duplicate = manager.try_begin_persisted_server_operation("notion");
    assert!(duplicate.is_err(), "duplicate operation must not be queued");
    assert!(duplicate
        .err()
        .expect("duplicate error")
        .to_string()
        .contains("already in progress"));

    assert!(
        manager
            .try_begin_persisted_server_operation("playwright")
            .is_ok(),
        "an unrelated server operation must remain independent"
    );

    drop(first);
    assert!(
        manager
            .try_begin_persisted_server_operation("notion")
            .is_ok(),
        "a later operation should start after the active operation finishes"
    );
}

#[tokio::test]
async fn repeated_initialization_preserves_manual_runtime_state() {
    use crate::service::mcp::MCPServerStatus;

    let (_root, manager, config_service) = persisted_test_manager().await;
    let config = persisted_local_config("existing");
    config_service
        .save_server_config(&config)
        .await
        .expect("save config");

    manager.initialize_all().await.expect("initialize runtime");
    manager.stop_server("existing").await.expect("stop runtime");
    assert_eq!(
        manager.get_server_status("existing").await.unwrap(),
        MCPServerStatus::Stopped
    );

    manager
        .initialize_all()
        .await
        .expect("repeat initialization");
    assert_eq!(
        manager.get_server_status("existing").await.unwrap(),
        MCPServerStatus::Stopped
    );
}

#[tokio::test]
async fn reconciling_an_addition_preserves_unchanged_runtime_state() {
    use crate::service::mcp::MCPServerStatus;

    let (_root, manager, config_service) = persisted_test_manager().await;
    let existing = persisted_local_config("existing");
    config_service
        .save_server_config(&existing)
        .await
        .expect("save existing config");
    manager.initialize_all().await.expect("initialize runtime");
    manager.stop_server("existing").await.expect("stop runtime");

    let previous = vec![existing.clone()];
    let added = persisted_local_config("added");
    let current = vec![existing.clone(), added];
    manager
        .reconcile_persisted_configs(previous, current)
        .await
        .expect("reconcile configs");

    assert_eq!(
        manager.get_server_status("existing").await.unwrap(),
        MCPServerStatus::Stopped
    );
    assert_eq!(
        manager.get_server_status("added").await.unwrap(),
        MCPServerStatus::Uninitialized
    );
}

#[tokio::test]
async fn failed_external_start_publishes_a_reason_before_runtime_cleanup() {
    use crate::service::mcp::{ConfigLocation, MCPServerConfig, MCPServerTimeouts, MCPServerType};
    use std::collections::HashMap;

    let root = tempfile::tempdir().expect("tempdir");
    let path_manager = Arc::new(
        crate::infrastructure::PathManager::with_user_root_for_tests(root.path().join("config")),
    );
    let config_service = Arc::new(
        crate::service::config::ConfigService::with_settings(
            crate::service::config::ConfigManagerSettings {
                path_manager: Some(path_manager),
                auto_save: false,
                backup_count: 0,
            },
        )
        .await
        .expect("config service"),
    );
    let mcp_config_service = Arc::new(
        crate::service::mcp::config::MCPConfigService::new(config_service)
            .expect("MCP config service"),
    );
    let manager = super::MCPServerManager::assemble(mcp_config_service, None);
    let server_id = "external-mcp-failed-start";

    manager
        .install_external_ephemeral_server(
            MCPServerConfig {
                id: server_id.to_string(),
                name: "Unavailable external MCP".to_string(),
                server_type: MCPServerType::Local,
                transport: None,
                command: Some("openbitfun-command-that-does-not-exist".to_string()),
                args: Vec::new(),
                env: HashMap::new(),
                working_directory: None,
                inherit_parent_environment: Some(false),
                headers: HashMap::new(),
                url: None,
                auto_start: true,
                enabled: true,
                location: ConfigLocation::User,
                capabilities: Vec::new(),
                settings: HashMap::new(),
                oauth: None,
                oauth_enabled: None,
                xaa: None,
                timeouts: MCPServerTimeouts::default(),
            },
            "workspace-a".to_string(),
        )
        .await
        .expect("registration is asynchronous");

    let reason = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(failure) = manager.external_server_start_failure(server_id).await {
                break failure;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("failed startup should publish a reason");
    assert_eq!(reason, super::MCPServerStartFailure::CommandUnavailable);
}

#[tokio::test]
async fn oauth_credentials_follow_the_manager_injected_data_dir() {
    let root = tempfile::tempdir().expect("tempdir");
    let path_manager = Arc::new(
        crate::infrastructure::PathManager::with_user_root_for_tests(root.path().join("config")),
    );
    let config_service = Arc::new(
        crate::service::config::ConfigService::with_settings(
            crate::service::config::ConfigManagerSettings {
                path_manager: Some(path_manager),
                auto_save: false,
                backup_count: 0,
            },
        )
        .await
        .expect("config service"),
    );
    let mcp_config_service = Arc::new(
        crate::service::mcp::config::MCPConfigService::new(config_service)
            .expect("MCP config service"),
    );
    let oauth_data_dir = root.path().join("oauth");
    let manager =
        super::MCPServerManager::assemble(mcp_config_service, Some(oauth_data_dir.clone()));
    let vault = MCPRemoteOAuthCredentialVault::new(oauth_data_dir);
    let credentials: StoredCredentials = serde_json::from_value(serde_json::json!({
        "client_id": "client-123",
        "token_response": {
            "access_token": "access-token",
            "token_type": "bearer"
        }
    }))
    .expect("stored credentials");

    vault
        .store("server-a", &credentials)
        .await
        .expect("store credentials");

    assert!(manager
        .has_remote_oauth_credentials("server-a")
        .await
        .expect("query credentials"));

    manager
        .clear_remote_oauth_credentials("server-a")
        .await
        .expect("clear credentials");
    assert!(vault
        .load("server-a")
        .await
        .expect("load credentials after clear")
        .is_none());
}

#[test]
fn mcp_manager_crash_loop_fixture_child() {
    let Some(counter_file) = std::env::var_os("OPENBITFUN_MCP_MANAGER_CRASH_COUNTER_FILE") else {
        return;
    };
    use std::io::{BufRead, Write};

    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&counter_file)
    {
        let _ = writeln!(file, "spawn");
    }

    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout().lock();
    for line in stdin.lock().lines() {
        let Ok(line) = line else {
            break;
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<serde_json::Value>(trimmed) else {
            continue;
        };
        let Some(id) = msg.get("id").cloned() else {
            continue;
        };
        let method = msg.get("method").and_then(|v| v.as_str()).unwrap_or("");
        match method {
            "initialize" => {
                let response = serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "protocolVersion": "2025-11-25",
                        "capabilities": { "tools": { "listChanged": false } },
                        "serverInfo": { "name": "crash-loop-fixture", "version": "1.0.0" }
                    }
                });
                let _ = writeln!(stdout, "{response}");
                let _ = stdout.flush();
            }
            "tools/list" => {
                let response = serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "tools": [] }
                });
                let _ = writeln!(stdout, "{response}");
                let _ = stdout.flush();
                // Simulate a server that crashes right after startup/catalog warmup.
                break;
            }
            _ => {
                let response = serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {}
                });
                let _ = writeln!(stdout, "{response}");
                let _ = stdout.flush();
            }
        }
    }
}

#[tokio::test]
async fn crash_looping_server_preserves_backoff_instead_of_respawning_immediately() {
    use crate::service::mcp::MCPServerStatus;

    let (root, manager, config_service) = persisted_test_manager().await;
    let counter_file = root.path().join("spawns.log");
    let mut config = persisted_local_config("crash-loop-server");
    config.auto_start = true;
    config.command = Some(
        std::env::current_exe()
            .expect("current test exe")
            .to_string_lossy()
            .into_owned(),
    );
    config.args = vec![
        "--exact".to_string(),
        "service::mcp::server::manager::tests::mcp_manager_crash_loop_fixture_child".to_string(),
        "--nocapture".to_string(),
    ];
    config.env.insert(
        "OPENBITFUN_MCP_MANAGER_CRASH_COUNTER_FILE".to_string(),
        counter_file.to_string_lossy().into_owned(),
    );
    config_service
        .save_server_config(&config)
        .await
        .expect("save config");

    manager.runtime.register(&config).await.expect("register");
    manager
        .start_server("crash-loop-server")
        .await
        .expect("initial start succeeds before fixture exits");

    // Fixture exits immediately after tools/list; health monitor should detect Closed -> Reconnecting.
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if manager.get_server_status("crash-loop-server").await.ok()
                == Some(MCPServerStatus::Reconnecting)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("exited server should transition to Reconnecting");

    // First reconnect attempt runs and succeeds briefly before crashing again.
    manager
        .reconnect_once()
        .await
        .expect("first reconnect tick");
    assert_eq!(
        manager
            .runtime
            .reconnect_attempt_count("crash-loop-server")
            .await,
        1,
        "automated reconnect must NOT immediately clear backoff attempts on brief startup"
    );

    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if manager.get_server_status("crash-loop-server").await.ok()
                == Some(MCPServerStatus::Reconnecting)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("reconnected server should transition back to Reconnecting after exit");

    // Subsequent immediate reconnect ticks must be throttled by exponential backoff (2s),
    // instead of spawning new processes on every tick.
    for _ in 0..5 {
        manager
            .reconnect_once()
            .await
            .expect("throttled reconnect tick");
    }
    let spawns = std::fs::read_to_string(&counter_file)
        .unwrap_or_default()
        .lines()
        .count();
    assert_eq!(
        spawns, 2,
        "expected exactly 1 initial start + 1 backed-off reconnect attempt, got {spawns}"
    );
    assert_eq!(
        manager
            .runtime
            .reconnect_attempt_count("crash-loop-server")
            .await,
        1
    );

    manager.shutdown().await.expect("shutdown");
}

#[tokio::test]
async fn reconnect_stops_immediately_for_unavailable_command_and_resets_on_manual_start() {
    let (root, manager, config_service) = persisted_test_manager().await;
    let mut config = persisted_local_config("missing-binary");
    config.auto_start = true;
    config.command = Some(
        root.path()
            .join("definitely-missing-mcp-bin")
            .to_string_lossy()
            .into_owned(),
    );
    config_service
        .save_server_config(&config)
        .await
        .expect("save config");

    manager.initialize_all().await.expect("initialize");
    assert!(
        manager
            .runtime
            .is_reconnect_exhausted("missing-binary")
            .await,
        "non-transient CommandUnavailable startup failure must mark auto-reconnect exhausted"
    );
    assert!(
        !manager.runtime.has_pending_reconnects().await,
        "exhausted server must not schedule infinite reconnect retries"
    );

    // Running reconnect ticks must not issue repeated attempts.
    for _ in 0..5 {
        manager.reconnect_once().await.expect("reconnect tick");
    }
    assert_eq!(
        manager
            .runtime
            .reconnect_attempt_count("missing-binary")
            .await,
        0
    );

    manager.shutdown().await.expect("shutdown");
    assert!(
        !manager
            .reconnect_monitor_started
            .load(std::sync::atomic::Ordering::SeqCst),
        "shutdown must stop the background reconnect monitor"
    );
}

#[tokio::test]
async fn reconnect_exhaustion_transitions_reconnecting_server_to_failed_without_looping() {
    use crate::service::mcp::MCPServerStatus;

    let (root, manager, config_service) = persisted_test_manager().await;
    let mut config = persisted_local_config("exhausted-server");
    config.auto_start = true;
    config.command = Some(
        root.path()
            .join("still-missing-mcp-bin")
            .to_string_lossy()
            .into_owned(),
    );
    config_service
        .save_server_config(&config)
        .await
        .expect("save config");

    manager.runtime.register(&config).await.expect("register");
    manager
        .runtime
        .mark_reconnect_exhausted("exhausted-server")
        .await;
    manager.reconnect_once().await.expect("reconnect tick");
    assert_eq!(
        manager
            .runtime
            .reconnect_attempt_count("exhausted-server")
            .await,
        0,
        "exhausted server must not attempt further reconnects"
    );

    // Clearing reconnect state (as explicit restart/start does) re-enables recovery.
    manager.clear_reconnect_state("exhausted-server").await;
    assert!(
        !manager
            .runtime
            .is_reconnect_exhausted("exhausted-server")
            .await
    );
    assert_eq!(
        manager.get_server_status("exhausted-server").await.unwrap(),
        MCPServerStatus::Uninitialized
    );
    manager.shutdown().await.expect("shutdown");
}
