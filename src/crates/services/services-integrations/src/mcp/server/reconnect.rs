//! MCP reconnect scheduling state.

use crate::mcp::server::compute_mcp_backoff_delay;
use std::collections::HashMap;
use std::time::{Duration, Instant};
use tokio::sync::RwLock;

#[derive(Debug, Clone, Copy)]
struct MCPReconnectPolicy {
    poll_interval: Duration,
    base_delay: Duration,
    max_delay: Duration,
    max_attempts: u32,
    stable_connection_threshold: Duration,
}

impl MCPReconnectPolicy {
    #[cfg(test)]
    fn new(
        poll_interval: Duration,
        base_delay: Duration,
        max_delay: Duration,
        max_attempts: u32,
        stable_connection_threshold: Duration,
    ) -> Self {
        Self {
            poll_interval,
            base_delay,
            max_delay,
            max_attempts,
            stable_connection_threshold,
        }
    }

    fn poll_interval(&self) -> Duration {
        self.poll_interval
    }
}

impl Default for MCPReconnectPolicy {
    fn default() -> Self {
        Self {
            poll_interval: Duration::from_secs(5),
            base_delay: Duration::from_secs(2),
            max_delay: Duration::from_secs(60),
            max_attempts: 8,
            stable_connection_threshold: Duration::from_secs(60),
        }
    }
}

#[derive(Debug, Clone)]
struct MCPReconnectAttemptState {
    attempts: u32,
    next_retry_at: Instant,
    exhausted: bool,
}

impl MCPReconnectAttemptState {
    fn new(now: Instant) -> Self {
        Self {
            attempts: 0,
            next_retry_at: now,
            exhausted: false,
        }
    }
}

pub struct MCPReconnectTracker {
    policy: MCPReconnectPolicy,
    states: RwLock<HashMap<String, MCPReconnectAttemptState>>,
}

impl MCPReconnectTracker {
    fn new(policy: MCPReconnectPolicy) -> Self {
        Self {
            policy,
            states: RwLock::new(HashMap::new()),
        }
    }

    pub fn poll_interval(&self) -> Duration {
        self.policy.poll_interval()
    }

    pub fn max_attempts(&self) -> u32 {
        self.policy.max_attempts
    }

    pub fn stable_connection_threshold(&self) -> Duration {
        self.policy.stable_connection_threshold
    }

    pub async fn has_pending(&self) -> bool {
        self.states
            .read()
            .await
            .values()
            .any(|state| !state.exhausted && state.attempts < self.policy.max_attempts)
    }

    pub async fn is_exhausted(&self, server_id: &str) -> bool {
        self.states
            .read()
            .await
            .get(server_id)
            .is_some_and(|state| state.exhausted || state.attempts >= self.policy.max_attempts)
    }

    pub async fn mark_exhausted(&self, server_id: &str) {
        let now = Instant::now();
        let mut states = self.states.write().await;
        let state = states
            .entry(server_id.to_string())
            .or_insert_with(|| MCPReconnectAttemptState::new(now));
        state.exhausted = true;
    }

    pub async fn attempt_count(&self, server_id: &str) -> u32 {
        self.states
            .read()
            .await
            .get(server_id)
            .map(|state| state.attempts)
            .unwrap_or(0)
    }

    pub async fn next_due_attempt(&self, server_id: &str) -> Option<(u32, Duration)> {
        let now = Instant::now();
        let mut states = self.states.write().await;
        let state = states
            .entry(server_id.to_string())
            .or_insert_with(|| MCPReconnectAttemptState::new(now));

        if state.exhausted || state.attempts >= self.policy.max_attempts {
            state.exhausted = true;
            return None;
        }

        if now < state.next_retry_at {
            return None;
        }

        state.attempts += 1;
        let next_delay = compute_mcp_backoff_delay(
            self.policy.base_delay,
            self.policy.max_delay,
            state.attempts,
        );
        state.next_retry_at = now + next_delay;

        Some((state.attempts, next_delay))
    }

    pub async fn clear(&self, server_id: &str) {
        self.states.write().await.remove(server_id);
    }

    pub async fn clear_all(&self) {
        self.states.write().await.clear();
    }
}

impl Default for MCPReconnectTracker {
    fn default() -> Self {
        Self::new(MCPReconnectPolicy::default())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn tracker_schedules_first_attempt_and_blocks_until_delay_expires() {
        let tracker = MCPReconnectTracker::new(MCPReconnectPolicy::new(
            Duration::from_millis(1),
            Duration::from_secs(2),
            Duration::from_secs(60),
            5,
            Duration::from_secs(60),
        ));

        let (attempt_number, next_delay) = tracker.next_due_attempt("server-a").await.unwrap();
        assert_eq!(attempt_number, 1);
        assert_eq!(next_delay, Duration::from_secs(2));
        assert!(tracker.next_due_attempt("server-a").await.is_none());
    }

    #[tokio::test]
    async fn tracker_stops_after_max_attempts_until_explicitly_cleared() {
        let tracker = MCPReconnectTracker::new(MCPReconnectPolicy::new(
            Duration::from_millis(1),
            Duration::ZERO,
            Duration::ZERO,
            3,
            Duration::from_secs(60),
        ));

        for expected in 1..=3 {
            let (attempt, _) = tracker
                .next_due_attempt("server-a")
                .await
                .expect("attempt within limit");
            assert_eq!(attempt, expected);
        }

        assert!(tracker.is_exhausted("server-a").await);
        assert!(
            tracker.next_due_attempt("server-a").await.is_none(),
            "attempts beyond max_attempts must stop"
        );
        assert!(
            !tracker.has_pending().await,
            "exhausted servers must not keep pending reconnect polling active"
        );

        tracker.clear("server-a").await;
        assert!(!tracker.is_exhausted("server-a").await);
        assert_eq!(
            tracker.next_due_attempt("server-a").await.map(|(n, _)| n),
            Some(1)
        );
    }

    #[tokio::test]
    async fn tracker_can_clear_pending_state() {
        let tracker = MCPReconnectTracker::default();

        assert!(!tracker.has_pending().await);
        assert!(tracker.next_due_attempt("server-a").await.is_some());
        assert!(tracker.has_pending().await);

        tracker.clear("server-a").await;
        assert!(!tracker.has_pending().await);
    }
}
