//! Settings manage this host's configurations. Mentions only expose runnable
//! delegation targets, including those published by other account devices.
use super::*;
use openbitfun_core::agentic::session_policy::SessionModeSource;

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct GetAcpClientsRequest {
    pub for_delegation: bool,
    pub workspace_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum AcpClientListing {
    Configured(Vec<AcpClientInfo>),
    Delegation(Vec<AcpDelegate>),
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpDelegate {
    id: String,
    name: String,
    enabled: bool,
    tool_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    device_name: Option<String>,
    show_device: bool,
    supports_model_selection: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    default_model_id: Option<String>,
}

pub(super) struct CatalogAgent {
    pub source: SessionModeSource,
    pub subagent: bool,
    pub default_model_id: Option<String>,
}

impl AcpClientService {
    pub async fn client_listing(
        self: &Arc<Self>,
        request: GetAcpClientsRequest,
    ) -> OpenBitFunResult<AcpClientListing> {
        self.client_listing_in_workspace(request, None).await
    }

    pub async fn client_listing_in_workspace(
        self: &Arc<Self>,
        request: GetAcpClientsRequest,
        remote_connection_id: Option<&str>,
    ) -> OpenBitFunResult<AcpClientListing> {
        if !request.for_delegation {
            return self.list_clients().await.map(AcpClientListing::Configured);
        }
        let agents = self.catalog_agents(remote_connection_id).await?;
        let mut names = HashMap::new();
        let mut delegates = Vec::new();
        for agent in agents {
            let row = agent.source;
            if !agent.subagent || row.availability.as_deref() != Some("ready") {
                continue;
            }
            let Some(id) = row.client_id else { continue };
            let fleet = row.status_hint.as_deref() == Some("fleet_acp");
            if !fleet && id.starts_with(fleet::PREFIX) {
                continue;
            }
            *names.entry(row.name.clone()).or_insert(0) += 1;
            delegates.push(AcpDelegate {
                tool_name: if fleet {
                    openbitfun_agent_tools::FLEET_ACP_TOOL_NAME.into()
                } else {
                    AcpAgentTool::tool_name_for(&id)
                },
                id,
                name: row.name,
                enabled: true,
                status: row.status_hint.filter(|s| s == "running"),
                device_name: fleet.then_some(row.description),
                show_device: false,
                supports_model_selection: true,
                default_model_id: agent.default_model_id,
            });
        }
        for delegate in &mut delegates {
            delegate.show_device = names[&delegate.name] > 1;
        }
        Ok(AcpClientListing::Delegation(delegates))
    }

    pub(in crate::client) async fn delegation_targets(
        self: &Arc<Self>,
        remote_connection_id: Option<&str>,
    ) -> OpenBitFunResult<serde_json::Value> {
        let AcpClientListing::Delegation(rows) = self
            .client_listing_in_workspace(
                GetAcpClientsRequest {
                    for_delegation: true,
                    workspace_id: None,
                },
                remote_connection_id,
            )
            .await?
        else {
            return Err(OpenBitFunError::service(
                "ACP delegation catalog unavailable",
            ));
        };
        let agents = rows
            .into_iter()
            .map(|row| {
                json!({
                    "client":row.id, "name":row.name, "tool":row.tool_name,
                    "device_name":row.device_name, "default_model_id":row.default_model_id
                })
            })
            .collect::<Vec<_>>();
        Ok(json!({"agents":agents}))
    }

    pub(super) async fn catalog_agents(
        self: &Arc<Self>,
        remote: Option<&str>,
    ) -> OpenBitFunResult<Vec<CatalogAgent>> {
        let primary = async {
            match remote {
                Some(connection) => self.ssh_mode_sources(connection).await,
                None => self.local_mode_sources().await,
            }
        };
        let (local, peers) = tokio::join!(primary, self.fleet_mode_sources());
        let mut agents = match local {
            Ok(local) => local,
            Err(error) if peers.is_empty() => return Err(error),
            Err(error) => {
                warn!("Workspace ACP catalog unavailable: {error}");
                Vec::new()
            }
        };
        agents.extend(peers);
        Ok(agents)
    }
}

impl AcpClientService {
    async fn ssh_mode_sources(&self, connection: &str) -> OpenBitFunResult<Vec<CatalogAgent>> {
        use openbitfun_core::agentic::session_policy::ACP_MODE_PREFIX;
        let probes = self.workspace_probes(connection, false).await?;
        let file = self.load_config_file().await?;
        Ok(probes
            .into_iter()
            .filter_map(|probe| {
                let config = resolve_config_for_client(&file, &probe.id, Some(connection))?;
                if !config.enabled || probe.id.starts_with(fleet::PREFIX) {
                    return None;
                }
                let ready = probe.runnable && !config.command.trim().is_empty();
                Some(CatalogAgent {
                    subagent: config.subagent.enabled,
                    default_model_id: config.subagent.default_model_id,
                    source: SessionModeSource {
                        id: format!("{ACP_MODE_PREFIX}{}", probe.id),
                        name: config
                            .name
                            .or(probe.preset_name)
                            .unwrap_or_else(|| probe.id.clone()),
                        description: probe.tool.path.unwrap_or_default(),
                        runtime_kind: Some("acp".into()),
                        client_id: Some(probe.id),
                        availability: Some(if ready { "ready" } else { "needs_setup" }.into()),
                        status_hint: (!ready).then(|| {
                            probe
                                .notes
                                .into_iter()
                                .next()
                                .unwrap_or_else(|| "Setup required on remote host".into())
                        }),
                    },
                })
            })
            .collect())
    }

    pub(in crate::client) async fn delegation_configs(
        &self,
        remote: Option<&str>,
    ) -> OpenBitFunResult<HashMap<String, AcpClientConfig>> {
        let Some(connection) = remote else {
            return self.load_configs().await;
        };
        let probes = self.workspace_probes(connection, false).await?;
        let file = self.load_config_file().await?;
        Ok(probes
            .into_iter()
            .filter(|p| p.runnable && !p.id.starts_with(fleet::PREFIX))
            .filter_map(|p| {
                let config = resolve_config_for_client(&file, &p.id, Some(connection))?;
                (config.enabled && !config.command.trim().is_empty()).then_some((p.id, config))
            })
            .collect())
    }
}
