use super::*;
use crate::client::session_options::AcpSessionConfigKind;
use agent_client_protocol::schema::{
    SessionConfigKind, SessionConfigOptionCategory, SessionConfigSelectOptions, SessionModeId,
};

/// Only a non-native option from the current connection can use set_mode.
/// Saved metadata may describe a different picker or an older agent.
pub(super) fn legacy_selection(
    snapshot: &AcpSessionOptions,
    config_id: &str,
    value: AcpSessionConfigValue,
) -> OpenBitFunResult<SessionModeId> {
    let mode = snapshot
        .config_options
        .iter()
        .find(|option| option.id == config_id && option.category.as_deref() == Some("mode"))
        .ok_or_else(|| {
            OpenBitFunError::NotFound(format!("ACP session config option not found: {config_id}"))
        })?;
    match (&mode.kind, value) {
        (AcpSessionConfigKind::Select { options, .. }, AcpSessionConfigValue::Select { value })
            if options.iter().any(|choice| choice.value == value) =>
        {
            Ok(value.into())
        }
        _ => Err(OpenBitFunError::validation("Invalid ACP session mode")),
    }
}

impl AcpRemoteSession {
    pub(super) fn update_current_mode(&mut self, id: &SessionModeId) {
        if let Some(modes) = &mut self.modes {
            modes.current_mode_id.clone_from(id);
        }
        // Hybrid agents can send the legacy delta even for a native option.
        // Do not overwrite a native selection when its value IDs differ.
        for option in &mut self.config_options {
            if !matches!(option.category, Some(SessionConfigOptionCategory::Mode)) {
                continue;
            }
            let SessionConfigKind::Select(select) = &mut option.kind else {
                continue;
            };
            let available = match &select.options {
                SessionConfigSelectOptions::Ungrouped(options) => {
                    options.iter().any(|choice| choice.value.0 == id.0)
                }
                SessionConfigSelectOptions::Grouped(groups) => groups
                    .iter()
                    .flat_map(|group| &group.options)
                    .any(|choice| choice.value.0 == id.0),
                _ => false,
            };
            if available {
                select.current_value = id.0.clone().into();
            }
        }
    }
}
