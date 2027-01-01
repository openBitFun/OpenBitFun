use super::*;
use crate::client::execution::tests::Journal;
use openbitfun_core::agentic::tools::user_input_manager::get_user_input_manager;
use openbitfun_core::service::config::{get_global_config_service, initialize_global_config};

fn request() -> RequestPermissionRequest {
    serde_json::from_value(json!({
        "sessionId":"remote",
        "toolCall":{"toolCallId":"interaction_1","status":"pending","title":"Choose a color","rawInput":{}},
        "options":[
            {"kind":"allow_once","optionId":"id:1","name":"Red"},
            {"kind":"allow_once","optionId":" id:2 ","name":"Blue"}
        ]
    })).unwrap()
}

#[test]
fn recognizes_the_agent_from_initialize() {
    for (name, expected) in [
        ("Antigravity ACP Server", true),
        ("antigravity-acp", true),
        ("another-agent", false),
    ] {
        let init = InitializeResponse::new(ProtocolVersion::V1)
            .agent_info(Implementation::new(name, "1.6.1"));
        assert_eq!(is_antigravity(&init), expected);
    }
}

#[test]
fn a_question_requires_unambiguous_choices_and_exactly_one_offered_answer() {
    let question = Question::from_request(&request()).unwrap();
    for invalid in [
        json!("id:1"),
        json!("Other"),
        json!(["Blue", "Red"]),
        Value::Null,
    ] {
        assert!(question
            .answer(&json!({"status":"answered","answers":{"0":invalid}}))
            .is_none());
    }
    assert_eq!(
        question
            .answer(&json!({"status":"answered","answers":{"0":["Blue"]}}))
            .as_deref(),
        Some(" id:2 ")
    );
    let mut ambiguous = request();
    ambiguous.options[1].name = " Red ".to_owned();
    assert!(Question::from_request(&ambiguous).is_none());
    ambiguous.options[1] = PermissionOption::new("id:1", "Blue", PermissionOptionKind::AllowOnce);
    assert!(Question::from_request(&ambiguous).is_none());
}

#[tokio::test]
async fn interaction_uses_the_turn_mailbox_even_with_automatic_approval() -> OpenBitFunResult<()> {
    // The built-in question tool reads the global timeout setting. Keep this
    // test's configuration and mailbox isolated from concurrent ACP tests.
    const CHILD: &str = "OBF_ACP_QUESTION_FIXTURE";
    let root = tempfile::tempdir()?;
    if std::env::var_os(CHILD).is_none() {
        let module = module_path!().split_once("::").unwrap().1;
        let test =
            format!("{module}::interaction_uses_the_turn_mailbox_even_with_automatic_approval");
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
    initialize_global_config().await?;
    let paths = Arc::new(PathManager::with_user_root_for_tests(
        root.path().to_path_buf(),
    ));
    let service = AcpClientService::new(get_global_config_service().await?, paths)?;
    service
        .configure_execution_journal(Arc::new(Journal::default()))
        .unwrap();
    let client = "fleet:peer/antigravity";
    let connection = Arc::new(AcpClientConnection::new(
        "connection".into(),
        client.into(),
        default_config_for_builtin_client("antigravity").unwrap(),
    ));
    connection
        .antigravity_questions
        .store(true, Ordering::Release);
    service.clients.insert(connection.id.clone(), connection);
    let key = ("connection".to_owned(), "remote".to_owned());
    service
        .session_permission_modes
        .insert(key.clone(), AcpClientPermissionMode::AllowOnce);
    service.remote_session_contexts.insert(
        key,
        AcpRemoteSessionContext {
            openbitfun_session_id: "session".into(),
            client_id: client.into(),
            connection_id: "connection".into(),
            cwd: root.path().to_owned(),
        },
    );
    let ask = || {
        service
            .clone()
            .handle_permission_request(request(), "connection")
    };
    // Neither an unadmitted CLI request nor a stale turn can auto-pick Red.
    assert!(matches!(
        ask().await.unwrap().outcome,
        RequestPermissionOutcome::Cancelled
    ));
    service
        .admit_dialog_turn(AdmitDialogTurnParams {
            session: "session",
            turn: "turn",
            client,
            input: "pick",
            original_input: "pick",
            metadata: None,
            storage: None,
        })
        .await
        .unwrap();
    let mut ordinary = request();
    ordinary.tool_call.tool_call_id = "tool-1".into();
    ordinary.options.truncate(1);
    let approval = service
        .clone()
        .handle_permission_request(ordinary, "connection")
        .await
        .unwrap();
    assert!(matches!(
        approval.outcome,
        RequestPermissionOutcome::Selected(_)
    ));
    let manager = get_user_input_manager();
    for action in ["answer", "disconnect", "late_answer"] {
        let task = tokio::spawn(ask());
        let question = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Some(question) = manager.pending_question_snapshot("session").questions.pop()
                {
                    break question;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("expected a user question");
        assert_eq!(question.dialog_turn_id.as_deref(), Some("turn"));
        assert_ne!(question.tool_id, "interaction_1");
        if action == "disconnect" {
            service.cancel_pending_permissions_for_connection("connection");
        } else {
            if action == "late_answer" {
                service.executions.finish_turn("session", false);
            }
            manager
                .send_answer(&question.tool_id, json!({"0":"Blue"}))
                .unwrap();
        }
        let response = tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        if action != "answer" {
            assert!(matches!(
                response.outcome,
                RequestPermissionOutcome::Cancelled
            ));
        } else {
            assert!(
                matches!(response.outcome, RequestPermissionOutcome::Selected(choice) if choice.option_id.to_string() == " id:2 ")
            );
        }
        assert!(service.pending_permissions.is_empty());
        assert!(manager
            .pending_question_snapshot("session")
            .questions
            .is_empty());
    }
    Ok(())
}
