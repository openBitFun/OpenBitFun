use super::*;
use openbitfun_services_integrations::mcp::server::{
    mcp_reconnect_runtime_decision, mcp_server_is_running, MCPReconnectRuntimeDecision,
};

impl MCPServerManager {
    pub(super) fn start_reconnect_monitor_if_needed(&self) {
        let mut slot = self
            .reconnect_monitor_handle
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if slot.is_some() {
            return;
        }

        let (cancel_tx, cancel_rx) = watch::channel(false);
        let manager = self.clone();
        let task = tokio::spawn(async move {
            manager.run_reconnect_monitor(cancel_rx).await;
        });
        *slot = Some(ReconnectMonitorHandle { cancel_tx, task });
        self.reconnect_monitor_started.store(true, Ordering::SeqCst);
        info!("Started MCP reconnect monitor");
    }

    pub(super) async fn stop_reconnect_monitor(&self) {
        let handle = {
            let mut slot = self
                .reconnect_monitor_handle
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            self.reconnect_monitor_started
                .store(false, Ordering::SeqCst);
            slot.take()
        };
        if let Some(handle) = handle {
            let _ = handle.cancel_tx.send(true);
            handle.task.abort();
        }
    }

    async fn run_reconnect_monitor(self, mut cancel_rx: watch::Receiver<bool>) {
        let mut interval = tokio::time::interval(self.runtime.reconnect_poll_interval());
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                biased;
                changed = cancel_rx.changed() => {
                    if changed.is_err() || *cancel_rx.borrow() {
                        break;
                    }
                }
                _ = interval.tick() => {
                    if *cancel_rx.borrow() {
                        break;
                    }
                    if let Err(e) = self.reconnect_once().await {
                        warn!("MCP reconnect monitor tick failed: {}", e);
                    }
                }
            }
        }
        info!("Stopped MCP reconnect monitor");
    }

    pub(super) async fn reconnect_once(&self) -> OpenBitFunResult<()> {
        let has_pending_reconnects = self.runtime.has_pending_reconnects().await;
        if !has_pending_reconnects {
            let statuses = self.runtime.get_all_statuses().await;
            let mut needs_retry = false;
            for (server_id, status) in statuses {
                match status {
                    MCPServerStatus::Reconnecting => {
                        needs_retry = true;
                        break;
                    }
                    MCPServerStatus::Failed
                        if !self.runtime.is_reconnect_exhausted(&server_id).await =>
                    {
                        needs_retry = true;
                        break;
                    }
                    _ => {}
                }
            }
            if !needs_retry {
                return Ok(());
            }
        }

        let configs = self.config_service.load_all_configs().await?;

        for config in configs {
            if !(config.enabled && config.auto_start) {
                self.clear_reconnect_state(&config.id).await;
                continue;
            }

            let status = self
                .get_server_status(&config.id)
                .await
                .unwrap_or(MCPServerStatus::Uninitialized);

            match mcp_reconnect_runtime_decision(&config, status) {
                MCPReconnectRuntimeDecision::Clear => {
                    if mcp_server_is_running(status)
                        && self.runtime.reconnect_attempt_count(&config.id).await > 0
                    {
                        // Keep reconnect backoff intact until the recovered connection stays
                        // healthy past the stability threshold, so crash-looping servers cannot
                        // reset backoff on every brief startup.
                        let stable =
                            self.runtime
                                .process_uptime(&config.id)
                                .await
                                .is_some_and(|uptime| {
                                    uptime >= self.runtime.reconnect_stable_threshold()
                                });
                        if stable {
                            self.clear_reconnect_state(&config.id).await;
                        }
                    } else {
                        self.clear_reconnect_state(&config.id).await;
                    }
                }
                MCPReconnectRuntimeDecision::Retry => {
                    if self.runtime.is_reconnect_exhausted(&config.id).await {
                        if status == MCPServerStatus::Reconnecting {
                            let max_attempts = self.runtime.reconnect_max_attempts();
                            self.runtime
                                .mark_process_failed(
                                    &config.id,
                                    format!(
                                        "MCP auto-reconnect stopped after {} attempts; restart manually after fixing the server",
                                        max_attempts
                                    ),
                                )
                                .await;
                        }
                        continue;
                    }
                    self.try_reconnect_server(&config.id, &config.name, status)
                        .await;
                }
                MCPReconnectRuntimeDecision::Skip => {}
            }
        }

        Ok(())
    }

    async fn try_reconnect_server(
        &self,
        server_id: &str,
        server_name: &str,
        status: MCPServerStatus,
    ) {
        let Some((attempt_number, next_delay)) =
            self.runtime.next_due_reconnect_attempt(server_id).await
        else {
            if self.runtime.is_reconnect_exhausted(server_id).await
                && status == MCPServerStatus::Reconnecting
            {
                let max_attempts = self.runtime.reconnect_max_attempts();
                self.runtime
                    .mark_process_failed(
                        server_id,
                        format!(
                            "MCP auto-reconnect stopped after {} attempts; restart manually after fixing the server",
                            max_attempts
                        ),
                    )
                    .await;
            }
            return;
        };

        info!(
            "Attempting MCP reconnect: server_name={} server_id={} attempt={} status={:?}",
            server_name, server_id, attempt_number, status
        );

        match self.stop_server(server_id).await {
            Ok(()) | Err(OpenBitFunError::NotFound(_)) => {}
            Err(error) => {
                warn!(
                    "Skipping MCP reconnect because stopping previous instance failed: server_name={} server_id={} attempt={} error={}",
                    server_name, server_id, attempt_number, error
                );
                return;
            }
        }

        match self.start_server_for_reconnect(server_id).await {
            Ok(_) => {
                info!(
                    "MCP reconnect succeeded: server_name={} server_id={} attempt={}",
                    server_name, server_id, attempt_number
                );
            }
            Err(e) => {
                let failure = MCPServerStartFailure::classify(&e.to_string());
                if matches!(failure, MCPServerStartFailure::Authentication) {
                    self.clear_reconnect_state(server_id).await;
                } else if matches!(
                    failure,
                    MCPServerStartFailure::CommandUnavailable
                        | MCPServerStartFailure::WorkingDirectoryUnavailable
                ) {
                    warn!(
                        "Stopping MCP auto-reconnect after non-transient startup failure: server_name={} server_id={} failure={:?} error={}",
                        server_name, server_id, failure, e
                    );
                    self.runtime.mark_reconnect_exhausted(server_id).await;
                } else if attempt_number >= self.runtime.reconnect_max_attempts() {
                    let max_attempts = self.runtime.reconnect_max_attempts();
                    warn!(
                        "MCP auto-reconnect exhausted max attempts: server_name={} server_id={} attempts={} error={}",
                        server_name, server_id, max_attempts, e
                    );
                    self.runtime.mark_reconnect_exhausted(server_id).await;
                    self.runtime
                        .mark_process_failed(
                            server_id,
                            format!(
                                "MCP auto-reconnect stopped after {} failed attempts: {}",
                                max_attempts, e
                            ),
                        )
                        .await;
                } else {
                    warn!(
                        "MCP reconnect failed: server_name={} server_id={} attempt={} next_retry_in={}s error={}",
                        server_name,
                        server_id,
                        attempt_number,
                        next_delay.as_secs(),
                        e
                    );
                }
            }
        }
    }

    pub(super) async fn clear_reconnect_state(&self, server_id: &str) {
        self.runtime.clear_reconnect_state(server_id).await;
    }
}
