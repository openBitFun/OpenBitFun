//! Adapt only provider-specific parts of fleet workspace setup. Agent process
//! selection and all credentials belong to the provider. The session host
//! still owns the tool set, the permission check and the turn.
use super::*;
use crate::client::builtin_clients::executable_name;
use tokio_util::sync::{CancellationToken, DropGuard};

#[derive(Default)]
pub(super) enum Integration {
    #[default]
    Mcp,
    Antigravity {
        eager: AtomicBool,
    },
    Pi(watch::Sender<PiSetup>),
}

#[derive(Default)]
pub(super) enum PiSetup {
    #[default]
    Idle,
    Starting {
        id: Value,
        registered: Option<CancellationToken>,
    },
    Ready(CancellationToken),
}

impl Integration {
    pub(super) fn for_client(id: &str, config: &AcpClientConfig) -> Self {
        let Some(preset) = builtin_acp_client_preset(id) else {
            return Self::Mcp;
        };
        // A customized command under a built-in id can speak a different
        // protocol. Never inject a launcher into an unrelated executable.
        let program = executable_name(&config.command);
        let preset_command = preset.matches_launch(config);
        match id {
            "pi" if preset_command || program == "pi-acp" => {
                Self::Pi(watch::channel(PiSetup::Idle).0)
            }
            "antigravity" if preset_command => Self::Antigravity {
                eager: AtomicBool::new(false),
            },
            _ => Self::Mcp,
        }
    }

    pub(super) fn uses_extension(&self) -> bool {
        matches!(self, Self::Pi(_))
    }

    pub(super) fn prepare_session(&self, frame: &mut Value) {
        if matches!(self, Self::Antigravity { eager } if eager.load(Ordering::Acquire)) {
            antigravity::prepare_session(frame);
        }
    }

    // Only called on the first write, never on a replayed receipt. Pi starts
    // a new RPC child even for session/load, so each setup needs a fresh ack.
    pub(super) fn before_write(&self, method: &str, id: &Value) -> Result<(), String> {
        if let Self::Pi(state) = self {
            match method {
                "session/new" | "session/load" | "session/resume" => {
                    state.send_replace(PiSetup::Starting {
                        id: id.clone(),
                        registered: None,
                    });
                }
                "session/prompt" if !matches!(&*state.borrow(), PiSetup::Ready(token) if !token.is_cancelled()) =>
                {
                    return Err(pi::UNAVAILABLE.into());
                }
                "session/close" => {
                    state.send_replace(PiSetup::Idle);
                }
                _ => {}
            }
        }
        Ok(())
    }

    // The guard is owned by the HTTP stream to the Pi RPC process. Each
    // load replaces the child, so a late disconnect cannot retire its successor.
    pub(super) fn extension_ready(&self) -> Option<DropGuard> {
        let Self::Pi(state) = self else { return None };
        let token = CancellationToken::new();
        state
            .send_if_modified(|setup| match setup {
                PiSetup::Starting { registered, .. } if registered.is_none() => {
                    *registered = Some(token.clone());
                    true
                }
                _ => false,
            })
            .then(|| token.drop_guard())
    }

    // pi-acp can outlive a crashed RPC process and keep an accepted prompt
    // pending forever. Observe the current child's socket, not model latency.
    pub(super) async fn extension_lost(&self) {
        let Self::Pi(state) = self else {
            return std::future::pending().await;
        };
        let mut changes = state.subscribe();
        loop {
            let token = match &*changes.borrow_and_update() {
                PiSetup::Ready(token) if token.is_cancelled() => return,
                PiSetup::Ready(token) => Some(token.clone()),
                _ => None,
            };
            if let Some(token) = token {
                tokio::select! {
                    _ = changes.changed() => {},
                    _ = token.cancelled() => {},
                }
            } else {
                let _ = changes.changed().await;
            }
        }
    }

    // Apply this once, before the result enters the replayable output batch.
    pub(super) fn on_response(&self, frame: &mut Value) {
        if frame.get("method").is_some() {
            return;
        }
        match self {
            Self::Antigravity { eager } if frame["result"].get("protocolVersion").is_some() => {
                let supported = frame["result"]["agentInfo"]["version"]
                    .as_str()
                    .is_some_and(antigravity::supports_eager);
                eager.store(supported, Ordering::Release);
            }
            Self::Pi(state) => {
                state.send_if_modified(|setup| {
                    let PiSetup::Starting { id, registered } = setup else {
                        return false;
                    };
                    if frame.get("id") != Some(id) {
                        return false;
                    }
                    if frame.get("result").is_none() {
                        *setup = PiSetup::Idle;
                    } else if let Some(token) =
                        registered.take().filter(|token| !token.is_cancelled())
                    {
                        *setup = PiSetup::Ready(token);
                    } else {
                        // Pi can report success even after failing to load an
                        // extension. Never run that session with local tools.
                        *setup = PiSetup::Idle;
                        *frame = json!({"jsonrpc":"2.0","id":frame["id"],
                            "error":{"code":-32603, "message":pi::UNAVAILABLE}});
                    }
                    true
                });
            }
            _ => {}
        }
    }

    pub(super) fn normalize(&self, call: &mut WorkspaceCall) {
        if matches!(self, Self::Antigravity { .. }) && call.method == "tools/call" {
            if let Some(args) = call.params.get_mut("arguments") {
                antigravity::normalize_arguments(args);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn integration(id: &str) -> Integration {
        Integration::for_client(id, &default_config_for_builtin_client(id).unwrap())
    }

    #[test]
    fn only_known_adapter_commands_enable_special_handling() {
        for id in ["codex", "claude-code", "grok", "opencode", "dsh"] {
            assert!(matches!(integration(id), Integration::Mcp));
        }
        for id in ["pi", "antigravity"] {
            let mut config = default_config_for_builtin_client(id).unwrap();
            config.command = "custom".into();
            assert!(matches!(
                Integration::for_client(id, &config),
                Integration::Mcp
            ));
        }
        let mut pi = default_config_for_builtin_client("pi").unwrap();
        pi.command = "pi-acp.custom".into();
        assert!(!Integration::for_client("pi", &pi).uses_extension());
        pi.command = r"C:\bin\pi-acp.cmd".into();
        pi.args.clear();
        assert!(Integration::for_client("pi", &pi).uses_extension());
        assert!(integration("pi").uses_extension());
        assert!(integration("opencode").extension_ready().is_none());
    }

    #[test]
    fn pi_must_register_tools_for_each_setup_and_original_auth_errors_survive() {
        let pi = integration("pi");
        for method in ["session/new", "session/load", "session/resume"] {
            pi.before_write(method, &json!(42)).unwrap();
            assert!(pi.before_write("session/prompt", &json!(43)).is_err());
            let auth_error =
                json!({"jsonrpc":"2.0","id":42,"error":{"code":-32000,"message":"Log in"}});
            let _failed_stream = pi.extension_ready().unwrap();
            let mut auth = auth_error.clone();
            pi.on_response(&mut auth);
            assert_eq!(auth, auth_error);
            assert!(pi.before_write("session/prompt", &json!(43)).is_err());
            assert!(pi.extension_ready().is_none());
            pi.before_write(method, &json!(42)).unwrap();
            let ok = json!({"jsonrpc":"2.0","id":42,"result":{}});
            let mut missing = ok.clone();
            pi.on_response(&mut missing);
            assert_eq!(missing["error"]["message"], pi::UNAVAILABLE);
            assert!(missing.get("result").is_none());
            assert!(pi.extension_ready().is_none());
            pi.before_write(method, &json!(42)).unwrap();
            let _stream = pi.extension_ready().unwrap();
            assert!(pi.before_write("session/prompt", &json!(43)).is_err());
            let mut confirmed = ok.clone();
            pi.on_response(&mut confirmed);
            assert_eq!(confirmed, ok);
            pi.before_write("session/prompt", &json!(43)).unwrap();
        }
    }

    #[test]
    fn agy_hints_and_display_arguments_are_isolated_to_the_matching_adapter() {
        let agent = integration("antigravity");
        let mut frame = json!({"params":{}});
        agent.prepare_session(&mut frame);
        assert_eq!(frame["params"], json!({}));
        agent.on_response(
            &mut json!({"result":{"protocolVersion":1,"agentInfo":{"version":"1.6.1"}}}),
        );
        agent.prepare_session(&mut frame);
        assert_eq!(
            frame["params"]["_meta"]["antigravity"]["eagerMcpServers"],
            json!([endpoint::NAME])
        );
        let mut call = WorkspaceCall {
            id: 2,
            turn: Some("turn".into()),
            method: "tools/call".into(),
            params: json!({"name":"Read","arguments":{"file_path":"index","toolSummary":"Read index","unknown":true}}),
        };
        integration("grok").normalize(&mut call);
        assert_eq!(call.params["arguments"]["toolSummary"], "Read index");
        agent.normalize(&mut call);
        assert_eq!(
            call.params["arguments"],
            json!({"file_path":"index","unknown":true})
        );
    }
}
