use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use log::warn;
use openbitfun_core::util::errors::{OpenBitFunError, OpenBitFunResult};
use tokio::sync::RwLock;
use tokio::time::Instant;

use super::config::{AcpClientRequirementProbe, RemoteAcpClientRequirementSnapshot};

const SNAPSHOT_TTL_MS: u64 = 5 * 60_000;
const EMPTY_TTL_MS: u64 = 30_000;
const RETRY_DELAY: Duration = Duration::from_secs(3);

#[derive(Default)]
struct Cache {
    generation: u64,
    entries: HashMap<String, RemoteAcpClientRequirementSnapshot>,
    // Avoid retrying the same failed transport for each preset in a manifest.
    // Keep these failures in memory only, separate from successful probes.
    failures: HashMap<String, (Instant, String)>,
}

fn fresh(snapshot: &RemoteAcpClientRequirementSnapshot, now: u64) -> bool {
    let ttl = if snapshot.probes.iter().any(|probe| probe.runnable) {
        SNAPSHOT_TTL_MS
    } else {
        EMPTY_TTL_MS
    };
    now.checked_sub(snapshot.last_probed_at)
        .is_some_and(|age| age < ttl)
}

#[derive(Clone)]
pub(crate) struct RemoteAcpCapabilityStore {
    path: PathBuf,
    snapshots: Arc<RwLock<Cache>>,
}

impl RemoteAcpCapabilityStore {
    pub(crate) fn new(path: PathBuf) -> Self {
        let snapshots = match std::fs::read_to_string(&path) {
            Ok(content) => {
                match serde_json::from_str::<Vec<RemoteAcpClientRequirementSnapshot>>(&content) {
                    Ok(entries) => entries
                        .into_iter()
                        // Older builds stored transport failures as missing
                        // commands. Recheck ambiguous records on first use.
                        .filter(|entry| {
                            entry.probes.iter().all(|probe| {
                                probe.tool.error.is_none()
                                    && probe.adapter.as_ref().is_none_or(|a| a.error.is_none())
                            })
                        })
                        .map(|entry| (entry.connection_id.clone(), entry))
                        .collect(),
                    Err(error) => {
                        warn!(
                            "Failed to parse remote ACP capability snapshots: path={} error={}",
                            path.display(),
                            error
                        );
                        HashMap::new()
                    }
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => HashMap::new(),
            Err(error) => {
                warn!(
                    "Failed to read remote ACP capability snapshots: path={} error={}",
                    path.display(),
                    error
                );
                HashMap::new()
            }
        };

        Self {
            path,
            snapshots: Arc::new(RwLock::new(Cache {
                entries: snapshots,
                ..Default::default()
            })),
        }
    }

    /// The caller serializes probes per connection. Never hold the cache
    /// lock during SSH I/O or allow a settings change to resurrect old data.
    pub(crate) async fn get_or_probe(
        &self,
        connection_id: &str,
        force: bool,
        now: u64,
        probe: impl Future<Output = OpenBitFunResult<RemoteAcpClientRequirementSnapshot>>,
    ) -> OpenBitFunResult<Vec<AcpClientRequirementProbe>> {
        let generation = {
            let cache = self.snapshots.read().await;
            if !force {
                if let Some((failed_at, message)) = cache.failures.get(connection_id) {
                    if failed_at.elapsed() < RETRY_DELAY {
                        return Err(OpenBitFunError::service(message.clone()));
                    }
                } else if let Some(snapshot) =
                    cache.entries.get(connection_id).filter(|s| fresh(s, now))
                {
                    return Ok(snapshot.probes.clone());
                }
            }
            cache.generation
        };
        let result = probe.await;
        let mut cache = self.snapshots.write().await;
        if generation != cache.generation {
            return Err(OpenBitFunError::service(
                "ACP settings changed during discovery. Refresh to retry.",
            ));
        }
        let snapshot = match result {
            Ok(snapshot) => snapshot,
            Err(error) => {
                let message = match &error {
                    OpenBitFunError::Service(message) => message.clone(),
                    _ => error.to_string(),
                };
                cache
                    .failures
                    .insert(connection_id.to_owned(), (Instant::now(), message));
                return Err(error);
            }
        };
        cache.failures.remove(connection_id);
        let probes = snapshot.probes.clone();
        cache.entries.insert(connection_id.to_owned(), snapshot);
        self.persist(cache.entries.values().cloned().collect())
            .await?;
        Ok(probes)
    }

    #[cfg(test)]
    pub(crate) async fn set(
        &self,
        snapshot: RemoteAcpClientRequirementSnapshot,
    ) -> OpenBitFunResult<()> {
        let id = snapshot.connection_id.clone();
        self.get_or_probe(&id, true, snapshot.last_probed_at, async { Ok(snapshot) })
            .await
            .map(|_| ())
    }

    pub(crate) async fn clear(&self) -> OpenBitFunResult<()> {
        let mut cache = self.snapshots.write().await;
        cache.generation = cache.generation.wrapping_add(1);
        cache.entries.clear();
        cache.failures.clear();
        self.persist(Vec::new()).await
    }

    async fn persist(
        &self,
        snapshots: Vec<RemoteAcpClientRequirementSnapshot>,
    ) -> OpenBitFunResult<()> {
        if let Some(parent) = self.path.parent() {
            tokio::fs::create_dir_all(parent).await.map_err(|error| {
                OpenBitFunError::io(format!(
                    "Failed to create remote ACP capability snapshot directory: {}",
                    error
                ))
            })?;
        }

        let content = serde_json::to_string_pretty(&snapshots).map_err(|error| {
            OpenBitFunError::serialization(format!(
                "Failed to serialize remote ACP capability snapshots: {}",
                error
            ))
        })?;
        tokio::fs::write(&self.path, content)
            .await
            .map_err(|error| {
                OpenBitFunError::io(format!(
                    "Failed to write remote ACP capability snapshots: {}",
                    error
                ))
            })?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snapshot(id: &str, at: u64) -> RemoteAcpClientRequirementSnapshot {
        RemoteAcpClientRequirementSnapshot {
            connection_id: id.into(),
            last_probed_at: at,
            probes: vec![serde_json::from_value(serde_json::json!({
                "id":"codex", "tool":{"name":"codex","installed":true}, "runnable":true
            }))
            .unwrap()],
        }
    }

    #[test]
    fn stale_or_future_snapshots_expire_and_empty_discovery_retries_earlier() {
        let mut saved = snapshot("ssh", 100);
        assert!(!fresh(&saved, 99));
        assert!(fresh(&saved, 100 + EMPTY_TTL_MS));
        assert!(!fresh(&saved, 100 + SNAPSHOT_TTL_MS));
        saved.probes[0].runnable = false;
        assert!(!fresh(&saved, 100 + EMPTY_TTL_MS));
        saved.probes.clear();
        assert!(fresh(&saved, 101));
        assert!(!fresh(&saved, 100 + EMPTY_TTL_MS));
    }

    #[tokio::test(start_paused = true)]
    async fn failed_refresh_preserves_disk_and_retries() -> OpenBitFunResult<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("snapshot.json");
        let store = RemoteAcpCapabilityStore::new(path.clone());
        store.set(snapshot("ssh", 100)).await?;
        let before = tokio::fs::read(&path).await?;
        assert!(store
            .get_or_probe("ssh", true, 101, async {
                Err(OpenBitFunError::service("offline"))
            })
            .await
            .is_err());
        assert_eq!(tokio::fs::read(&path).await?, before);
        assert!(store
            .get_or_probe("ssh", false, 102, async {
                panic!("a second tool lookup must respect the retry delay")
            })
            .await
            .is_err());
        tokio::time::advance(RETRY_DELAY).await;
        let refreshed = store
            .get_or_probe("ssh", false, 3102, async {
                let mut updated = snapshot("ssh", 3102);
                updated.probes.clear();
                Ok(updated)
            })
            .await?;
        assert!(refreshed.is_empty());
        assert!(
            store
                .get_or_probe("ssh", true, 3103, async { Ok(snapshot("ssh", 3103)) })
                .await?[0]
                .runnable
        );
        Ok(())
    }

    #[tokio::test]
    async fn legacy_connection_errors_trigger_a_new_probe() -> OpenBitFunResult<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("snapshot.json");
        tokio::fs::write(
            &path,
            br#"[{
            "connectionId":"ssh","lastProbedAt":100,
            "probes":[{"id":"codex","runnable":false,
                "tool":{"name":"codex","installed":false,"error":"connection lost"}}]
        }]"#,
        )
        .await?;
        let store = RemoteAcpCapabilityStore::new(path);
        let rows = store
            .get_or_probe("ssh", false, 101, async { Ok(snapshot("ssh", 101)) })
            .await?;
        assert!(rows[0].runnable);
        Ok(())
    }

    #[tokio::test]
    async fn settings_invalidate_pending_and_saved_probes() -> OpenBitFunResult<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("snapshot.json");
        let store = RemoteAcpCapabilityStore::new(path.clone());
        let (first, second) =
            tokio::join!(store.set(snapshot("a", 100)), store.set(snapshot("b", 100)));
        first?;
        second?;
        let reloaded = RemoteAcpCapabilityStore::new(path.clone());
        for id in ["a", "b"] {
            assert!(
                reloaded
                    .get_or_probe(id, false, 101, async { panic!("should reuse snapshot") })
                    .await?[0]
                    .runnable
            );
        }
        let old = reloaded
            .get_or_probe("a", true, 102, async {
                reloaded.clear().await?;
                Ok(snapshot("a", 103))
            })
            .await;
        assert!(old.is_err());
        assert_eq!(tokio::fs::read_to_string(path).await?, "[]");
        Ok(())
    }
}
