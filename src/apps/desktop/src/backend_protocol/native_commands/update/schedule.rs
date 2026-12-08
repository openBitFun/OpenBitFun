use std::path::Path;
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use super::CheckResponse;
use crate::api::update_api::atomic_write;

const FILE: &str = "update-preferences.json";
const HOUR: u64 = 60 * 60 * 1000;
const STARTUP_INTERVAL: u64 = 2 * HOUR;
const CHECK_INTERVAL: u64 = 6 * HOUR;
const FIRST_RETRY: u64 = HOUR / 2;
const REMINDER_INTERVAL: u64 = 24 * HOUR;

pub(super) static WAKE: tokio::sync::Notify = tokio::sync::Notify::const_new();
pub(super) static CHECK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub(super) fn now() -> u64 {
    chrono::Utc::now().timestamp_millis().max(0) as u64
}

#[derive(Clone, Deserialize, Serialize)]
struct Snapshot {
    result: CheckResponse,
    at: u64,
}

#[derive(Deserialize, Serialize)]
struct Deferral {
    version: String,
    at: u64,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Stage {
    Available,
    Ready,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Action {
    Later,
    Skip,
    Restore,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(default)]
struct Saved {
    check: Option<Snapshot>,
    skipped: Option<String>,
    available: Option<Deferral>,
    ready: Option<Deferral>,
}

#[derive(Default)]
pub(super) struct Policy {
    saved: Saved,
    attempt: Option<u64>,
    failures: u32,
    last_result: Option<Result<CheckResponse, String>>,
    writable: bool,
}

pub(super) fn policy(dir: &Path) -> MutexGuard<'static, Policy> {
    static POLICY: std::sync::OnceLock<Mutex<Policy>> = std::sync::OnceLock::new();
    POLICY
        .get_or_init(|| Mutex::new(Policy::load(dir)))
        .lock()
        .unwrap_or_else(|error| error.into_inner())
}

impl Policy {
    fn load(dir: &Path) -> Self {
        let saved = match std::fs::read(dir.join(FILE)) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(std::io::Error::other),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Saved::default()),
            Err(error) => Err(error),
        };
        match saved {
            Ok(saved) => Self {
                saved,
                writable: true,
                ..Self::default()
            },
            Err(error) => {
                log::warn!("Cannot read desktop updater preferences; leaving them intact: {error}");
                Self::default()
            }
        }
    }

    fn persist(&self, dir: &Path) {
        if !self.writable {
            return;
        }
        let result = serde_json::to_vec(&self.saved)
            .map_err(|error| error.to_string())
            .and_then(|bytes| atomic_write(dir, FILE, &bytes));
        if let Err(error) = result {
            log::warn!("Cannot save desktop updater preferences: {error}");
        }
    }

    fn snapshot(&self, current: &str, now: u64) -> Option<&Snapshot> {
        self.saved
            .check
            .as_ref()
            .filter(|check| check.result.current_version == current && check.at <= now)
    }

    pub(super) fn available(&self, current: &str, now: u64) -> Option<&str> {
        self.snapshot(current, now)?
            .result
            .latest_version
            .as_deref()
    }

    pub(super) fn due(&self, current: &str, now: u64, startup: bool) -> u64 {
        if let Some(at) = self.attempt.filter(|at| self.failures > 0 && *at <= now) {
            return at.saturating_add(if self.failures == 1 {
                FIRST_RETRY
            } else {
                CHECK_INTERVAL
            });
        }
        self.snapshot(current, now).map_or(now, |check| {
            check.at.saturating_add(if startup {
                STARTUP_INTERVAL
            } else {
                CHECK_INTERVAL
            })
        })
    }

    pub(super) fn record(
        &mut self,
        dir: &Path,
        started: u64,
        result: &Result<CheckResponse, String>,
    ) {
        self.attempt = Some(started);
        self.last_result = Some(result.clone());
        match result {
            Ok(response) => {
                self.failures = 0;
                self.saved.check = Some(Snapshot {
                    result: response.clone(),
                    at: now(),
                });
                self.persist(dir);
            }
            Err(_) => self.failures = self.failures.saturating_add(1),
        }
    }

    pub(super) fn last_result(&self) -> Option<Result<CheckResponse, String>> {
        self.last_result.clone()
    }

    pub(super) fn reminder(&self, stage: Stage, version: &str, now: u64) -> Option<u64> {
        let record = match stage {
            Stage::Available if self.saved.skipped.as_deref() == Some(version) => return None,
            Stage::Available => &self.saved.available,
            Stage::Ready => &self.saved.ready,
        };
        Some(
            record
                .as_ref()
                .filter(|entry| entry.version == version && entry.at <= now)
                .map_or(0, |entry| entry.at.saturating_add(REMINDER_INTERVAL)),
        )
    }

    pub(super) fn update_reminder(
        &mut self,
        dir: &Path,
        stage: Stage,
        version: String,
        action: Action,
        now: u64,
    ) -> Result<(), String> {
        let record = match stage {
            Stage::Available => &mut self.saved.available,
            Stage::Ready => &mut self.saved.ready,
        };
        match action {
            Action::Skip if matches!(stage, Stage::Available) => self.saved.skipped = Some(version),
            Action::Skip => return Err("A downloaded update can only be postponed".into()),
            Action::Later => *record = Some(Deferral { version, at: now }),
            Action::Restore => {
                if record
                    .as_ref()
                    .is_some_and(|record| record.version == version)
                {
                    *record = None;
                }
                if matches!(stage, Stage::Available)
                    && self.saved.skipped.as_deref() == Some(version.as_str())
                {
                    self.saved.skipped = None;
                }
            }
        }
        self.persist(dir);
        Ok(())
    }
}

pub(super) async fn wait(foreground: &mut tokio::sync::watch::Receiver<bool>, delay_ms: u64) {
    tokio::select! {
        _ = foreground.changed() => {},
        _ = WAKE.notified() => {},
        _ = tokio::time::sleep(Duration::from_millis(delay_ms)) => {},
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn response() -> CheckResponse {
        CheckResponse {
            current_version: "2.0.0-beta.2".into(),
            latest_version: Some("2.0.0-beta.3".into()),
            update_available: true,
            release_notes: None,
            release_date: None,
        }
    }

    #[test]
    fn restart_reuses_fresh_discovery_and_consecutive_failures_back_off() {
        let dir = tempfile::tempdir().unwrap();
        let mut policy = Policy::load(dir.path());
        let current = response().current_version;
        policy.record(dir.path(), now(), &Ok(response()));
        let mut policy = Policy::load(dir.path());
        let checked = policy.saved.check.as_ref().unwrap().at;
        let now = checked + HOUR;
        assert_eq!(policy.available(&current, now), Some("2.0.0-beta.3"));
        assert_eq!(policy.due(&current, now, true), checked + 2 * HOUR);
        assert_eq!(policy.due(&current, now, false), checked + 6 * HOUR);
        assert_eq!(policy.due("2.0.0-beta.4", now, true), now);
        policy.record(dir.path(), now, &Err("offline".into()));
        assert_eq!(policy.due(&current, now, false), now + FIRST_RETRY);
        policy.record(dir.path(), now, &Err("offline".into()));
        assert_eq!(policy.due(&current, now, false), now + 6 * HOUR);
    }

    #[test]
    fn later_and_skip_are_version_and_stage_specific() {
        let dir = tempfile::tempdir().unwrap();
        let mut policy = Policy::load(dir.path());
        policy
            .update_reminder(
                dir.path(),
                Stage::Available,
                "2.0.0-beta.3".into(),
                Action::Later,
                10,
            )
            .unwrap();
        assert_eq!(
            policy.reminder(Stage::Available, "2.0.0-beta.3", 11),
            Some(10 + REMINDER_INTERVAL)
        );
        assert_eq!(policy.reminder(Stage::Ready, "2.0.0-beta.3", 11), Some(0));
        policy
            .update_reminder(
                dir.path(),
                Stage::Available,
                "2.0.0-beta.3".into(),
                Action::Skip,
                12,
            )
            .unwrap();
        let policy = Policy::load(dir.path());
        assert_eq!(policy.reminder(Stage::Available, "2.0.0-beta.3", 13), None);
        assert_eq!(
            policy.reminder(Stage::Available, "2.0.0-beta.4", 13),
            Some(0)
        );
    }
}
