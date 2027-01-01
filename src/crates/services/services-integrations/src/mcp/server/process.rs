//! MCP server process management
//!
//! Handles starting, stopping, monitoring, and restarting MCP server processes.

use super::connection::{MCPConnection, MCPConnectionEvent};
use super::{
    MCPServerConfig, MCPServerStatus, MCPServerTimeouts, MCPServerTransport, MCPServerType,
};
use crate::mcp::protocol::{InitializeResult, MCPMessage, MCPServerInfo};
use crate::mcp::server::is_mcp_auth_error_message;
use crate::mcp::{MCPRuntimeError, MCPRuntimeResult};
use log::{debug, error, info, warn};
use openbitfun_services_core::process_manager;
use openbitfun_services_core::process_tree::ProcessTreeChild;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio::process::ChildStderr;
use tokio::sync::{broadcast, mpsc, watch, RwLock};
use tokio::task::JoinHandle;

/// MCP server process.
pub struct MCPServerProcess {
    id: String,
    name: String,
    server_type: MCPServerType,
    status: Arc<RwLock<MCPServerStatus>>,
    generation: Arc<AtomicU64>,
    child: Option<ProcessTreeChild>,
    connection: Option<Arc<MCPConnection>>,
    server_info: Option<MCPServerInfo>,
    start_time: Option<Instant>,
    restart_count: u32,
    max_restarts: u32,
    health_check_interval: Duration,
    last_ping_time: Arc<RwLock<Option<Instant>>>,
    last_error_message: Arc<RwLock<Option<String>>>,
    message_rx: Option<mpsc::UnboundedReceiver<MCPMessage>>,
    remote_url: Option<String>,
    health_check_cancel: Option<watch::Sender<bool>>,
    health_check_task: Option<JoinHandle<()>>,
    stderr_task: Option<JoinHandle<()>>,
    #[cfg(test)]
    fail_next_stop: bool,
}

impl MCPServerProcess {
    /// Creates a new server process instance.
    pub fn new(id: String, name: String, server_type: MCPServerType) -> Self {
        Self {
            id,
            name,
            server_type,
            status: Arc::new(RwLock::new(MCPServerStatus::Uninitialized)),
            generation: Arc::new(AtomicU64::new(0)),
            child: None,
            connection: None,
            server_info: None,
            start_time: None,
            restart_count: 0,
            max_restarts: 3,
            health_check_interval: Duration::from_secs(30),
            last_ping_time: Arc::new(RwLock::new(None)),
            last_error_message: Arc::new(RwLock::new(None)),
            message_rx: None,
            remote_url: None,
            health_check_cancel: None,
            health_check_task: None,
            stderr_task: None,
            #[cfg(test)]
            fail_next_stop: false,
        }
    }

    fn stop_background_tasks(&mut self) {
        self.generation.fetch_add(1, Ordering::AcqRel);
        if let Some(cancel) = self.health_check_cancel.take() {
            let _ = cancel.send(true);
        }
        if let Some(task) = self.health_check_task.take() {
            task.abort();
        }
        if let Some(task) = self.stderr_task.take() {
            task.abort();
        }
    }

    async fn cleanup_existing_runtime(&mut self) -> MCPRuntimeResult<()> {
        self.stop_background_tasks();
        if let Some(child) = self.child.as_mut() {
            if let Err(error) = child.terminate(Duration::from_millis(500)).await {
                let message = format!(
                    "Failed to stop previous MCP server process before restart: name={} id={} error={}",
                    self.name, self.id, error
                );
                warn!("{}", message);
                self.set_status_with_error(MCPServerStatus::Failed, Some(message.clone()))
                    .await;
                return Err(MCPRuntimeError::process(message));
            }
            self.child = None;
        }
        if let Some(connection) = self.connection.take() {
            connection.close().await;
        }
        self.message_rx = None;
        self.server_info = None;
        self.start_time = None;
        Ok(())
    }

    pub(super) async fn mark_failed(&mut self, message: String) {
        self.stop_background_tasks();
        self.set_status_with_error(MCPServerStatus::Failed, Some(message))
            .await;
    }

    #[cfg(test)]
    pub(crate) fn fail_next_stop_for_test(&mut self) {
        self.fail_next_stop = true;
    }

    /// Starts the server process.
    pub async fn start(
        &mut self,
        command: &str,
        args: &[String],
        env: &std::collections::HashMap<String, String>,
    ) -> MCPRuntimeResult<()> {
        self.start_in_directory(command, args, env, None).await
    }

    /// Starts the server process in an explicitly selected working directory.
    pub async fn start_in_directory(
        &mut self,
        command: &str,
        args: &[String],
        env: &std::collections::HashMap<String, String>,
        working_directory: Option<&std::path::Path>,
    ) -> MCPRuntimeResult<()> {
        self.start_with_environment_policy(command, args, env, working_directory, true)
            .await
    }

    pub async fn start_with_environment_policy(
        &mut self,
        command: &str,
        args: &[String],
        env: &std::collections::HashMap<String, String>,
        working_directory: Option<&std::path::Path>,
        inherit_parent_environment: bool,
    ) -> MCPRuntimeResult<()> {
        self.start_with_environment_policy_and_timeouts(
            command,
            args,
            env,
            working_directory,
            inherit_parent_environment,
            MCPServerTimeouts::default(),
        )
        .await
    }

    pub(super) async fn start_with_environment_policy_and_timeouts(
        &mut self,
        command: &str,
        args: &[String],
        env: &std::collections::HashMap<String, String>,
        working_directory: Option<&std::path::Path>,
        inherit_parent_environment: bool,
        timeouts: MCPServerTimeouts,
    ) -> MCPRuntimeResult<()> {
        info!("Starting MCP server: name={} id={}", self.name, self.id);
        self.cleanup_existing_runtime().await?;
        self.set_status(MCPServerStatus::Starting).await;

        #[cfg(windows)]
        let (final_command, final_args) = {
            let node_commands = ["npm", "npx", "node", "yarn", "pnpm"];
            let is_node_command = node_commands
                .iter()
                .any(|&cmd| command.eq_ignore_ascii_case(cmd));

            if is_node_command {
                debug!("Using cmd.exe for Node.js command: command={}", command);
                let mut cmd_args = vec!["/c".to_string(), command.to_string()];
                cmd_args.extend_from_slice(args);
                ("cmd.exe".to_string(), cmd_args)
            } else {
                (command.to_string(), args.to_vec())
            }
        };

        #[cfg(not(windows))]
        let (final_command, final_args) = (command.to_string(), args.to_vec());

        let mut cmd = process_manager::create_tokio_command(&final_command);
        cmd.args(&final_args);
        if !inherit_parent_environment {
            cmd.env_clear();
            for key in safe_process_environment_keys() {
                if let Some(value) = std::env::var_os(key) {
                    cmd.env(key, value);
                }
            }
        }
        cmd.envs(env);
        if let Some(working_directory) = working_directory {
            cmd.current_dir(working_directory);
        }
        cmd.stdin(std::process::Stdio::piped());
        cmd.stdout(std::process::Stdio::piped());
        cmd.stderr(std::process::Stdio::piped());

        let child = ProcessTreeChild::spawn(&mut cmd).await.map_err(|e| {
            error!(
                "Failed to spawn MCP server process: command={} error={}",
                final_command, e
            );
            MCPRuntimeError::process(format!(
                "Failed to start MCP server '{}': {}",
                final_command, e
            ))
        });
        let mut child = match child {
            Ok(c) => c,
            Err(e) => {
                self.set_status_with_error(MCPServerStatus::Failed, Some(e.to_string()))
                    .await;
                return Err(e);
            }
        };

        let stdin = child
            .take_stdin()
            .ok_or_else(|| MCPRuntimeError::process("Failed to capture stdin".to_string()))?;
        let stdout = child
            .take_stdout()
            .ok_or_else(|| MCPRuntimeError::process("Failed to capture stdout".to_string()))?;
        if let Some(stderr) = child.take_stderr() {
            self.stderr_task = Some(spawn_stderr_drain(
                stderr,
                self.name.clone(),
                self.id.clone(),
            ));
        }

        let connection = Arc::new(MCPConnection::new_local_with_stdio(stdin, stdout, timeouts));
        self.message_rx = None; // The connection already owns its receive channel

        self.connection = Some(connection);
        self.child = Some(child);
        self.start_time = Some(Instant::now());

        if let Err(e) = self.handshake().await {
            error!(
                "MCP server handshake failed: name={} id={} error={}",
                self.name, self.id, e
            );
            let _ = self.stop().await;
            self.set_status_with_error(MCPServerStatus::Failed, Some(e.to_string()))
                .await;
            return Err(e);
        }

        self.set_status_with_error(MCPServerStatus::Connected, None)
            .await;
        self.restart_count = 0;
        info!(
            "MCP server started successfully: name={} id={}",
            self.name, self.id
        );

        self.start_health_check();

        Ok(())
    }

    /// Starts a remote server (Streamable HTTP).
    pub async fn start_remote(
        &mut self,
        data_dir: impl Into<PathBuf>,
        config: &MCPServerConfig,
    ) -> MCPRuntimeResult<()> {
        let url = config.url.as_deref().ok_or_else(|| {
            MCPRuntimeError::configuration(format!(
                "Remote MCP server '{}' is missing a URL",
                self.id
            ))
        })?;
        let transport = config.resolved_transport();
        if transport != MCPServerTransport::StreamableHttp {
            return Err(MCPRuntimeError::not_implemented(format!(
                "Remote MCP transport '{}' is not yet supported",
                transport.as_str()
            )));
        }
        info!(
            "Starting remote MCP server: name={} id={} transport={}",
            self.name,
            self.id,
            transport.as_str()
        );
        self.cleanup_existing_runtime().await?;
        self.set_status(MCPServerStatus::Starting).await;
        self.remote_url = Some(url.to_string());

        let connection = Arc::new(
            MCPConnection::new_remote_with_data_dir_and_timeouts(
                data_dir,
                &self.id,
                url.to_string(),
                config.headers.clone(),
                config.remote_oauth_enabled(),
                config.timeouts,
            )
            .await
            .map_err(|error| {
                MCPRuntimeError::mcp(redact_sensitive_value(&error.to_string(), Some(url)))
            })?,
        );
        self.connection = Some(connection.clone());
        self.start_time = Some(Instant::now());

        if let Err(e) = self.handshake().await {
            let is_timeout = e.kind() == crate::mcp::MCPRuntimeErrorKind::Timeout;
            let redacted_error = redact_sensitive_value(&e.to_string(), Some(url));
            error!(
                "Remote MCP server handshake failed: name={} id={} error={}",
                self.name, self.id, redacted_error
            );
            self.stop_background_tasks();
            if let Some(connection) = self.connection.take() {
                connection.close().await;
            }
            self.message_rx = None;
            self.child = None;
            self.server_info = None;
            self.start_time = None;
            if is_mcp_auth_error_message(&redacted_error) {
                self.set_status_with_error(
                    MCPServerStatus::NeedsAuth,
                    Some(redacted_error.clone()),
                )
                .await;
            } else {
                self.set_status_with_error(MCPServerStatus::Failed, Some(redacted_error.clone()))
                    .await;
            }
            return if is_timeout {
                Err(e)
            } else {
                Err(MCPRuntimeError::mcp(redacted_error))
            };
        }

        self.set_status_with_error(MCPServerStatus::Connected, None)
            .await;
        self.restart_count = 0;
        info!(
            "Remote MCP server started successfully: name={} id={}",
            self.name, self.id
        );

        self.start_health_check();

        Ok(())
    }

    /// Performs the handshake (`initialize`).
    async fn handshake(&mut self) -> MCPRuntimeResult<()> {
        let connection = self
            .connection
            .as_ref()
            .ok_or_else(|| MCPRuntimeError::mcp("Connection not established".to_string()))?;

        debug!(
            "Initiating handshake with MCP server: name={} id={}",
            self.name, self.id
        );

        let result: InitializeResult = connection
            .initialize("OpenBitFun", env!("CARGO_PKG_VERSION"))
            .await?;

        info!(
            "Handshake successful: server_name={} protocol={} resources={} prompts={} tools={}",
            result.server_info.name,
            result.protocol_version,
            result.capabilities.resources.is_some(),
            result.capabilities.prompts.is_some(),
            result.capabilities.tools.is_some()
        );

        self.server_info = Some(result.server_info);
        Ok(())
    }

    /// Stops the server process.
    pub async fn stop(&mut self) -> MCPRuntimeResult<()> {
        info!("Stopping MCP server: name={} id={}", self.name, self.id);
        self.set_status(MCPServerStatus::Stopping).await;

        #[cfg(test)]
        if self.fail_next_stop {
            self.fail_next_stop = false;
            return Err(MCPRuntimeError::process("Injected MCP stop failure"));
        }

        self.stop_background_tasks();

        if let Some(child) = self.child.as_mut() {
            if let Err(error) = child.terminate(Duration::from_millis(500)).await {
                let message = format!(
                    "Failed to kill MCP server process: name={} id={} error={}",
                    self.name, self.id, error
                );
                warn!("{}", message);
                self.set_status_with_error(MCPServerStatus::Failed, Some(message.clone()))
                    .await;
                return Err(MCPRuntimeError::process(message));
            }
            self.child = None;
        }

        if let Some(connection) = self.connection.take() {
            connection.close().await;
        }
        self.message_rx = None;
        self.server_info = None;
        self.start_time = None;
        self.set_status(MCPServerStatus::Stopped).await;

        info!("MCP server stopped: name={} id={}", self.name, self.id);
        Ok(())
    }

    /// Restarts the server.
    pub async fn restart(
        &mut self,
        command: &str,
        args: &[String],
        env: &std::collections::HashMap<String, String>,
    ) -> MCPRuntimeResult<()> {
        self.restart_in_directory(command, args, env, None).await
    }

    pub async fn restart_in_directory(
        &mut self,
        command: &str,
        args: &[String],
        env: &std::collections::HashMap<String, String>,
        working_directory: Option<&std::path::Path>,
    ) -> MCPRuntimeResult<()> {
        self.restart_with_environment_policy(command, args, env, working_directory, true)
            .await
    }

    pub async fn restart_with_environment_policy(
        &mut self,
        command: &str,
        args: &[String],
        env: &std::collections::HashMap<String, String>,
        working_directory: Option<&std::path::Path>,
        inherit_parent_environment: bool,
    ) -> MCPRuntimeResult<()> {
        if self.restart_count >= self.max_restarts {
            error!(
                "Max restart attempts reached: name={} id={} max_restarts={}",
                self.name, self.id, self.max_restarts
            );
            self.set_status_with_error(
                MCPServerStatus::Failed,
                Some(format!(
                    "Max restart attempts ({}) reached",
                    self.max_restarts
                )),
            )
            .await;
            return Err(MCPRuntimeError::mcp(format!(
                "Max restart attempts ({}) reached",
                self.max_restarts
            )));
        }

        self.restart_count += 1;
        info!(
            "Restarting MCP server: name={} id={} attempt={}/{}",
            self.name, self.id, self.restart_count, self.max_restarts
        );

        self.stop().await?;
        tokio::time::sleep(Duration::from_secs(1)).await;
        self.start_with_environment_policy(
            command,
            args,
            env,
            working_directory,
            inherit_parent_environment,
        )
        .await
    }

    /// Sets status.
    async fn set_status(&self, status: MCPServerStatus) {
        self.set_status_with_error(status, None).await;
    }

    async fn set_status_with_error(&self, status: MCPServerStatus, error: Option<String>) {
        let mut current_status = self.status.write().await;
        *current_status = status;
        let mut last_error_message = self.last_error_message.write().await;
        *last_error_message = error;
    }

    /// Gets status.
    pub async fn status(&self) -> MCPServerStatus {
        *self.status.read().await
    }

    /// Returns the last status/error detail associated with the process.
    pub async fn status_message(&self) -> Option<String> {
        self.last_error_message.read().await.clone()
    }

    /// Returns the connection.
    pub fn connection(&self) -> Option<Arc<MCPConnection>> {
        self.connection.clone()
    }

    /// Returns server info.
    pub fn server_info(&self) -> Option<&MCPServerInfo> {
        self.server_info.as_ref()
    }

    /// Starts health checks.
    fn start_health_check(&mut self) {
        if let Some(cancel) = self.health_check_cancel.take() {
            let _ = cancel.send(true);
        }
        if let Some(task) = self.health_check_task.take() {
            task.abort();
        }

        let Some(connection_arc) = self.connection.as_ref() else {
            return;
        };

        let expected_generation = self.generation.load(Ordering::Acquire);
        let generation = Arc::clone(&self.generation);
        let status = self.status.clone();
        let last_ping = self.last_ping_time.clone();
        let last_error_message = self.last_error_message.clone();
        // Hold only a weak reference so stopping the process releases MCPConnection
        // (and its transport/tasks/HTTP resources) immediately without waiting for a tick.
        let connection = Arc::downgrade(connection_arc);
        let mut event_rx = connection_arc.subscribe_events();
        let interval = self.health_check_interval;
        let server_name = self.name.clone();
        let remote_url = self.remote_url.clone();
        let (cancel_tx, mut cancel_rx) = watch::channel(false);

        let handle = tokio::spawn(async move {
            let mut ticker =
                tokio::time::interval_at(tokio::time::Instant::now() + interval, interval);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

            loop {
                tokio::select! {
                    biased;
                    changed = cancel_rx.changed() => {
                        if changed.is_err() || *cancel_rx.borrow() {
                            break;
                        }
                    }
                    event = event_rx.recv() => {
                        match event {
                            Ok(MCPConnectionEvent::Closed)
                            | Err(broadcast::error::RecvError::Closed) => {
                                if generation.load(Ordering::Acquire) != expected_generation
                                    || *cancel_rx.borrow()
                                {
                                    break;
                                }
                                let mut status_guard = status.write().await;
                                if matches!(
                                    *status_guard,
                                    MCPServerStatus::Connected | MCPServerStatus::Healthy
                                ) {
                                    warn!(
                                        "MCP connection closed unexpectedly; marking reconnecting: server_name={}",
                                        server_name
                                    );
                                    *status_guard = MCPServerStatus::Reconnecting;
                                    *last_error_message.write().await =
                                        Some("MCP server connection closed unexpectedly".to_string());
                                }
                                break;
                            }
                            Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => {}
                        }
                    }
                    _ = ticker.tick() => {
                        if generation.load(Ordering::Acquire) != expected_generation
                            || *cancel_rx.borrow()
                        {
                            break;
                        }

                        let current_status = *status.read().await;
                        if !matches!(
                            current_status,
                            MCPServerStatus::Connected | MCPServerStatus::Healthy
                        ) {
                            debug!(
                                "Health check stopped: server_name={} status={:?}",
                                server_name, current_status
                            );
                            break;
                        }

                        let Some(conn) = connection.upgrade() else {
                            break;
                        };

                        let ping_result = tokio::select! {
                            biased;
                            changed = cancel_rx.changed() => {
                                if changed.is_err() || *cancel_rx.borrow() {
                                    break;
                                }
                                continue;
                            }
                            result = conn.ping() => result,
                        };
                        drop(conn);

                        if generation.load(Ordering::Acquire) != expected_generation
                            || *cancel_rx.borrow()
                        {
                            break;
                        }

                        match ping_result {
                            Ok(_) => {
                                let mut status_guard = status.write().await;
                                if matches!(
                                    *status_guard,
                                    MCPServerStatus::Connected | MCPServerStatus::Healthy
                                ) {
                                    *status_guard = MCPServerStatus::Healthy;
                                    *last_ping.write().await = Some(Instant::now());
                                    *last_error_message.write().await = None;
                                } else {
                                    break;
                                }
                            }
                            Err(e) => {
                                let redacted_error =
                                    redact_sensitive_value(&e.to_string(), remote_url.as_deref());
                                warn!(
                                    "Health check failed: server_name={} error={}",
                                    server_name, redacted_error
                                );
                                let mut status_guard = status.write().await;
                                if matches!(
                                    *status_guard,
                                    MCPServerStatus::Connected | MCPServerStatus::Healthy
                                ) {
                                    if is_mcp_auth_error_message(&redacted_error) {
                                        *status_guard = MCPServerStatus::NeedsAuth;
                                    } else {
                                        *status_guard = MCPServerStatus::Reconnecting;
                                    }
                                    *last_error_message.write().await = Some(redacted_error);
                                }
                                // Exit immediately after reporting the health failure so this
                                // retired connection can never re-run and poison a future generation.
                                break;
                            }
                        }
                    }
                }
            }
        });

        self.health_check_cancel = Some(cancel_tx);
        self.health_check_task = Some(handle);
    }

    /// Returns the id.
    pub fn id(&self) -> &str {
        &self.id
    }

    /// Returns the name.
    pub fn name(&self) -> &str {
        &self.name
    }

    /// Returns the server type.
    pub fn server_type(&self) -> MCPServerType {
        self.server_type
    }

    /// Returns uptime.
    pub fn uptime(&self) -> Option<Duration> {
        self.start_time.map(|t| t.elapsed())
    }
}

#[cfg(windows)]
fn safe_process_environment_keys() -> &'static [&'static str] {
    &[
        "SYSTEMROOT",
        "WINDIR",
        "COMSPEC",
        "PATHEXT",
        "PATH",
        "TEMP",
        "TMP",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
    ]
}

fn redact_sensitive_value(message: &str, sensitive_value: Option<&str>) -> String {
    sensitive_value
        .filter(|value| !value.is_empty())
        .map(|value| message.replace(value, "<redacted-url>"))
        .unwrap_or_else(|| message.to_string())
}

#[cfg(not(windows))]
fn safe_process_environment_keys() -> &'static [&'static str] {
    &[
        "PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "SHELL",
    ]
}

fn spawn_stderr_drain(
    mut stderr: ChildStderr,
    server_name: String,
    server_id: String,
) -> JoinHandle<()> {
    const CHUNK_SIZE: usize = 4096;
    const MAX_LOG_SNIPPET: usize = 512;

    tokio::spawn(async move {
        let mut buf = [0u8; CHUNK_SIZE];
        let mut logged_chunks: usize = 0;
        loop {
            match stderr.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    // Always drain stderr so the child cannot deadlock on a full OS pipe
                    // buffer, while bounding debug logging so noisy servers cannot spam logs.
                    if logged_chunks < 32 {
                        logged_chunks += 1;
                        let snippet_len = n.min(MAX_LOG_SNIPPET);
                        let snippet = String::from_utf8_lossy(&buf[..snippet_len]);
                        let trimmed = snippet.trim();
                        if !trimmed.is_empty() {
                            debug!(
                                "MCP server stderr: name={} id={} output={}",
                                server_name, server_id, trimmed
                            );
                        }
                    }
                }
            }
        }
    })
}

impl Drop for MCPServerProcess {
    fn drop(&mut self) {
        self.stop_background_tasks();
        self.connection.take();
        self.child.take();
    }
}

#[cfg(test)]
mod tests {
    use super::{redact_sensitive_value, safe_process_environment_keys};
    use crate::mcp::server::{MCPServerProcess, MCPServerTimeouts, MCPServerType};
    use crate::mcp::MCPRuntimeErrorKind;
    use std::collections::HashMap;
    use std::time::Duration;

    #[test]
    fn isolated_environment_excludes_common_secret_variables() {
        let keys = safe_process_environment_keys();
        assert!(!keys.contains(&"OPENAI_API_KEY"));
        assert!(!keys.contains(&"ANTHROPIC_API_KEY"));
        assert!(keys.contains(&"PATH"));
    }

    #[test]
    fn remote_errors_do_not_expose_the_configured_url() {
        let url = "https://mcp.example.test/path?token=secret";
        let error = format!("request to {url} failed");
        let redacted = redact_sensitive_value(&error, Some(url));

        assert!(!redacted.contains("secret"));
        assert!(redacted.contains("<redacted-url>"));
    }

    #[test]
    fn mcp_process_timeout_child() {
        if std::env::var_os("OPENBITFUN_MCP_PROCESS_TIMEOUT_CHILD").is_some() {
            std::thread::sleep(Duration::from_secs(30));
        }
    }

    #[test]
    fn mcp_process_stdio_fixture_child() {
        let Some(mode) = std::env::var("OPENBITFUN_MCP_STDIO_FIXTURE_MODE").ok() else {
            return;
        };
        use std::io::{BufRead, Write};

        if mode == "heavy_stderr" {
            let chunk = "e".repeat(4096);
            let mut stderr = std::io::stderr().lock();
            for _ in 0..64 {
                let _ = writeln!(stderr, "{chunk}");
            }
            let _ = stderr.flush();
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
            let response = match method {
                "initialize" => serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "protocolVersion": "2025-11-25",
                        "capabilities": { "tools": { "listChanged": false } },
                        "serverInfo": { "name": "fixture-mcp", "version": "1.0.0" }
                    }
                }),
                "ping" if mode == "silent_ping" => continue,
                "ping" => serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {}
                }),
                _ => serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {}
                }),
            };
            let _ = writeln!(stdout, "{response}");
            let _ = stdout.flush();
        }
    }

    #[tokio::test]
    async fn local_restarts_release_prior_connections_and_do_not_poison_new_generation() {
        let executable = std::env::current_exe().unwrap();
        let args = vec![
            "--exact".to_string(),
            "mcp::server::process::tests::mcp_process_stdio_fixture_child".to_string(),
            "--nocapture".to_string(),
        ];
        let environment = HashMap::from([(
            "OPENBITFUN_MCP_STDIO_FIXTURE_MODE".to_string(),
            "normal".to_string(),
        )]);

        let mut process = MCPServerProcess::new(
            "restart-leak-repro".to_string(),
            "Restart leak repro".to_string(),
            MCPServerType::Local,
        );
        process.health_check_interval = Duration::from_millis(80);

        let mut prior_connections = Vec::new();
        for cycle in 0..5 {
            if cycle == 0 {
                process
                    .start_with_environment_policy_and_timeouts(
                        &executable.to_string_lossy(),
                        &args,
                        &environment,
                        None,
                        true,
                        MCPServerTimeouts {
                            startup_ms: Some(5_000),
                            ..Default::default()
                        },
                    )
                    .await
                    .expect("fixture server should start");
            }
            // Wait for the server to settle into steady-state Healthy (past the initial tick),
            // just like any live MCP server before a stop/restart occurs.
            tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    if process.status().await == super::MCPServerStatus::Healthy {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
            .expect("server should reach Healthy state");

            let weak_conn = std::sync::Arc::downgrade(
                &process
                    .connection()
                    .expect("running process should have a connection"),
            );
            // Simulate restart_server / try_reconnect_server: stop then immediately start.
            process.stop().await.expect("fixture server should stop");
            assert_eq!(
                weak_conn.strong_count(),
                0,
                "cycle {cycle}: stopping MCPServerProcess must immediately release its MCPConnection instead of pinning it in a sleeping health-check task"
            );
            prior_connections.push(weak_conn);

            process
                .start_with_environment_policy_and_timeouts(
                    &executable.to_string_lossy(),
                    &args,
                    &environment,
                    None,
                    true,
                    MCPServerTimeouts {
                        startup_ms: Some(5_000),
                        ..Default::default()
                    },
                )
                .await
                .expect("fixture server should restart");
        }

        // Wait across multiple health-check ticks to ensure no zombie health-check task
        // from an earlier generation poisons the running generation back to Reconnecting.
        tokio::time::sleep(Duration::from_millis(250)).await;

        let final_status = process.status().await;
        assert!(
            matches!(
                final_status,
                super::MCPServerStatus::Connected | super::MCPServerStatus::Healthy
            ),
            "fresh generation must remain connected/healthy instead of being poisoned to {final_status:?}"
        );
        assert!(
            prior_connections
                .iter()
                .all(|weak| weak.strong_count() == 0),
            "all prior connections must stay released"
        );

        process.stop().await.expect("final stop should succeed");
    }

    #[tokio::test]
    async fn local_server_with_heavy_stderr_output_does_not_deadlock() {
        let executable = std::env::current_exe().unwrap();
        let args = vec![
            "--exact".to_string(),
            "mcp::server::process::tests::mcp_process_stdio_fixture_child".to_string(),
            "--nocapture".to_string(),
        ];
        let environment = HashMap::from([(
            "OPENBITFUN_MCP_STDIO_FIXTURE_MODE".to_string(),
            "heavy_stderr".to_string(),
        )]);

        let mut process = MCPServerProcess::new(
            "heavy-stderr".to_string(),
            "Heavy stderr".to_string(),
            MCPServerType::Local,
        );

        process
            .start_with_environment_policy_and_timeouts(
                &executable.to_string_lossy(),
                &args,
                &environment,
                None,
                true,
                MCPServerTimeouts {
                    startup_ms: Some(3_000),
                    ..Default::default()
                },
            )
            .await
            .expect("server writing >256KiB to stderr must not deadlock startup");

        process.stop().await.expect("stop should succeed");
    }

    #[tokio::test]
    async fn local_ping_times_out_when_server_is_silent_and_transitions_to_reconnecting() {
        let executable = std::env::current_exe().unwrap();
        let args = vec![
            "--exact".to_string(),
            "mcp::server::process::tests::mcp_process_stdio_fixture_child".to_string(),
            "--nocapture".to_string(),
        ];
        let environment = HashMap::from([(
            "OPENBITFUN_MCP_STDIO_FIXTURE_MODE".to_string(),
            "silent_ping".to_string(),
        )]);

        let mut process = MCPServerProcess::new(
            "silent-ping".to_string(),
            "Silent ping".to_string(),
            MCPServerType::Local,
        );
        process.health_check_interval = Duration::from_millis(30);

        process
            .start_with_environment_policy_and_timeouts(
                &executable.to_string_lossy(),
                &args,
                &environment,
                None,
                true,
                MCPServerTimeouts {
                    startup_ms: Some(5_000),
                    catalog_ms: Some(50),
                    ..Default::default()
                },
            )
            .await
            .expect("initialize should succeed before silent ping");

        // Health check must time out promptly (instead of hanging forever) and mark Reconnecting.
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if process.status().await == super::MCPServerStatus::Reconnecting {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("silent ping should time out and transition server to Reconnecting");

        // Starting again directly from Reconnecting must cleanly stop the old process & connection
        // instead of leaking the old child process or old MCPConnection.
        let old_conn = std::sync::Arc::downgrade(
            &process
                .connection()
                .expect("connection should exist prior to restart"),
        );
        let normal_env = HashMap::from([(
            "OPENBITFUN_MCP_STDIO_FIXTURE_MODE".to_string(),
            "normal".to_string(),
        )]);
        process
            .start_with_environment_policy_and_timeouts(
                &executable.to_string_lossy(),
                &args,
                &normal_env,
                None,
                true,
                MCPServerTimeouts {
                    startup_ms: Some(5_000),
                    catalog_ms: Some(500),
                    ..Default::default()
                },
            )
            .await
            .expect("direct restart from Reconnecting should succeed");

        assert_eq!(
            old_conn.strong_count(),
            0,
            "direct restart from Reconnecting must release previous MCPConnection"
        );
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert_eq!(
            process.status().await,
            super::MCPServerStatus::Healthy,
            "new generation must settle to Healthy without being poisoned by the timed-out generation"
        );

        process.stop().await.expect("final stop should succeed");
    }

    #[tokio::test]
    async fn local_startup_timeout_releases_child_and_connection() {
        let executable = std::env::current_exe().unwrap();
        let args = vec![
            "--exact".to_string(),
            "mcp::server::process::tests::mcp_process_timeout_child".to_string(),
            "--nocapture".to_string(),
        ];
        let environment = HashMap::from([(
            "OPENBITFUN_MCP_PROCESS_TIMEOUT_CHILD".to_string(),
            "1".to_string(),
        )]);
        let mut process = MCPServerProcess::new(
            "startup-timeout".to_string(),
            "Startup timeout".to_string(),
            MCPServerType::Local,
        );

        let error = process
            .start_with_environment_policy_and_timeouts(
                &executable.to_string_lossy(),
                &args,
                &environment,
                None,
                true,
                MCPServerTimeouts {
                    startup_ms: Some(20),
                    ..Default::default()
                },
            )
            .await
            .expect_err("startup should time out");

        assert_eq!(error.kind(), MCPRuntimeErrorKind::Timeout);
        assert!(process.child.is_none());
        assert!(process.connection.is_none());
        assert_eq!(process.status().await, super::MCPServerStatus::Failed);
    }
}
