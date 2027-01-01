//! Shared desktop and CLI requests for ACP delegation model discovery and settings.
use openbitfun_core::service::workspace::{WorkspaceInfo, WorkspaceService};
use serde::Deserialize;

use super::AcpClientService;

/// Remote paths are POSIX even when the session owner runs on Windows.
pub(super) fn validate_remote_workspace(
    root: Option<&str>,
    connection: &str,
) -> Result<(), &'static str> {
    if connection.trim().is_empty() {
        return Err("Remote ACP requires an SSH connection ID.");
    }
    if root.is_none_or(|path| !path.starts_with('/') || path.contains('\0')) {
        return Err("Remote ACP requires an absolute POSIX workspace path.");
    }
    Ok(())
}

impl AcpClientService {
    /// Always bind the launch to the owner's workspace kind, including when
    /// a local record still carries stale SSH metadata.
    pub fn workspace_connection(workspace: &WorkspaceInfo) -> Result<Option<String>, String> {
        let connection = workspace.filesystem_connection_id()?;
        if let Some(id) = connection {
            validate_remote_workspace(workspace.root_path.to_str(), id)?;
        }
        Ok(connection.map(str::to_owned))
    }

    /// Pre-ID sessions may omit the entire workspace, but a remote hint must
    /// never turn into an unscoped local launch if the workspace is missing.
    pub fn has_workspace_reference(
        workspace_id: Option<&str>,
        workspace_path: Option<&str>,
        remote_connection_id: Option<&str>,
        remote_ssh_host: Option<&str>,
    ) -> bool {
        workspace_id.is_some_and(|id| !id.trim().is_empty())
            || workspace_path.is_some_and(|path| !path.trim().is_empty())
            || remote_connection_id.is_some()
            || remote_ssh_host.is_some_and(|host| !host.is_empty() && host != "localhost")
    }

    pub async fn catalog_connection(
        service: &WorkspaceService,
        workspace_id: Option<&str>,
        legacy_connection: Option<&str>,
        legacy_host: Option<&str>,
    ) -> Result<Option<String>, String> {
        if let Some(id) = workspace_id {
            let workspace = service
                .require_workspace(id)
                .await
                .map_err(|e| e.to_string())?;
            return Self::workspace_connection(&workspace);
        }
        // Pre-ID mode catalogs may supply a connection directly. A hostname
        // alone cannot identify a particular SSH connection.
        match legacy_connection {
            Some(id) if !id.trim().is_empty() => Ok(Some(id.to_owned())),
            None if !Self::has_workspace_reference(None, None, None, legacy_host) => Ok(None),
            _ => Err("Remote ACP requires an SSH connection ID.".into()),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetAcpDelegationModelsRequest {
    pub client_id: String,
    /// Omitted only when discovering models from device settings.
    pub workspace_id: Option<String>,
    /// Probe the options this model actually exposes after switching.
    pub model_id: Option<String>,
}

impl GetAcpDelegationModelsRequest {
    pub async fn workspace_scope(
        &self,
        service: &WorkspaceService,
    ) -> Result<(Option<String>, Option<String>), String> {
        let Some(id) = self.workspace_id.as_deref() else {
            return Ok((None, None));
        };
        let workspace = service
            .require_workspace(id)
            .await
            .map_err(|e| e.to_string())?;
        let (path, connection) = delegation_scope(workspace)?;
        Ok((Some(path), connection))
    }
}

fn delegation_scope(workspace: WorkspaceInfo) -> Result<(String, Option<String>), String> {
    let connection = AcpClientService::workspace_connection(&workspace)?;
    if connection.is_none() && !workspace.root_path.is_absolute() {
        return Err("ACP delegation requires an absolute workspace path.".into());
    }
    let path = workspace
        .root_path
        .into_os_string()
        .into_string()
        .map_err(|_| "The ACP workspace path is not valid UTF-8.".to_string())?;
    Ok((path, connection))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetAcpClientDefaultModelRequest {
    pub client_id: String,
    /// Require the field even though its value may be null to clear the default.
    #[serde(deserialize_with = "Option::<String>::deserialize")]
    pub model_id: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use openbitfun_core::service::workspace::WorkspaceKind;
    use serde_json::{from_value, json};

    #[test]
    fn only_an_unscoped_local_session_can_omit_its_workspace() {
        let required = AcpClientService::has_workspace_reference;
        assert!(!required(None, None, None, None));
        assert!(!required(None, None, None, Some("localhost")));
        assert!(required(Some("project"), None, None, None));
        assert!(required(None, Some("/project"), None, None));
        assert!(required(None, None, Some("conn"), None));
        assert!(required(None, None, Some(" "), None));
        assert!(required(None, None, None, Some("ssh.dev")));
    }

    #[test]
    fn clearing_a_default_requires_an_explicit_null() {
        let parse = from_value::<SetAcpClientDefaultModelRequest>;
        assert!(parse(json!({"clientId":"demo"})).is_err());
        assert!(parse(json!({"clientId":"demo","modelId":false})).is_err());
        assert!(parse(json!({"clientId":"demo","modelId":null}))
            .unwrap()
            .model_id
            .is_none());
        let set = parse(json!({"clientId":"demo","modelId":"vendor/model"})).unwrap();
        assert_eq!(set.model_id.as_deref(), Some("vendor/model"));
    }

    #[tokio::test]
    async fn discovery_uses_only_the_owners_workspace() {
        let root = tempfile::tempdir().unwrap();
        let service = WorkspaceService::new_isolated_for_tests(root.path().join("user")).await;
        let parse = from_value::<GetAcpDelegationModelsRequest>;
        assert!(parse(json!({"clientId":"demo","workspacePath":"/caller/path"})).is_err());
        assert!(parse(json!({"clientId":"demo","remoteConnectionId":"caller"})).is_err());
        let mut request = parse(json!({"clientId":"demo"})).unwrap();
        assert_eq!(
            request.workspace_scope(&service).await.unwrap(),
            (None, None)
        );
        for id in ["", "unknown"] {
            request.workspace_id = Some(id.into());
            assert!(request.workspace_scope(&service).await.is_err());
            assert!(
                AcpClientService::catalog_connection(&service, Some(id), Some("caller"), None)
                    .await
                    .is_err()
            );
        }

        let project = root.path().join("project");
        tokio::fs::create_dir(&project).await.unwrap();
        let mut workspace = service
            .register_local_workspace_record(project)
            .await
            .unwrap();
        request.workspace_id = Some(workspace.id.clone());
        assert_eq!(
            request.workspace_scope(&service).await.unwrap(),
            (Some(workspace.root_path.to_str().unwrap().to_owned()), None)
        );
        assert_eq!(
            AcpClientService::catalog_connection(
                &service,
                Some(&workspace.id),
                Some("caller"),
                None
            )
            .await
            .unwrap(),
            None
        );
        assert!(
            AcpClientService::catalog_connection(&service, None, None, Some("remote-host"))
                .await
                .is_err()
        );
        assert_eq!(
            AcpClientService::catalog_connection(&service, None, Some("legacy"), None)
                .await
                .unwrap()
                .as_deref(),
            Some("legacy")
        );

        workspace.workspace_kind = WorkspaceKind::Remote;
        workspace.root_path = "/srv/项目 with spaces".into();
        assert!(delegation_scope(workspace.clone()).is_err());
        workspace
            .metadata
            .insert("connectionId".into(), json!("  "));
        assert!(delegation_scope(workspace.clone()).is_err());
        workspace
            .metadata
            .insert("connectionId".into(), json!("ssh-project"));
        assert_eq!(
            delegation_scope(workspace.clone()).unwrap(),
            (
                "/srv/项目 with spaces".to_owned(),
                Some("ssh-project".into())
            )
        );
        workspace.root_path = r"C:\controller\project".into();
        assert!(delegation_scope(workspace.clone()).is_err());
        workspace.workspace_kind = WorkspaceKind::Normal;
        assert_eq!(
            AcpClientService::workspace_connection(&workspace).unwrap(),
            None
        );
        workspace.root_path = "relative".into();
        assert!(delegation_scope(workspace).is_err());
    }
}
