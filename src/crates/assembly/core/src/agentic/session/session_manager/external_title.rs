//! Titles for conversations whose turns are projected by an external agent.
//! The session owner can name a persisted conversation without restoring its
//! external runtime, touching its binding or starting another agent turn.
use super::{
    get_global_ai_client_factory, DialogTurnKind, OpenBitFunError, OpenBitFunResult,
    ResolvedSessionTitle, SessionConfig, SessionManager, SessionMetadata, SessionTitleMethod,
};
use crate::service::i18n::generated_locale_contract::{
    generated_shared_term, GENERATED_LOCALE_CONTRACT,
};
use std::path::Path;

fn has_placeholder(metadata: &SessionMetadata) -> bool {
    let Some(client) = metadata.agent_type.strip_prefix("acp:") else {
        return false;
    };
    if metadata.should_hide_from_user_lists() || !metadata.is_standard() {
        return false;
    }
    let custom = metadata
        .custom_metadata
        .as_ref()
        .unwrap_or(&serde_json::Value::Null);
    if custom["titleUserEdited"] == true
        || custom.get("externalBranchOf").is_some()
        || custom.get("importedFrom").is_some()
    {
        return false;
    }
    // is_default_title also requires an empty conversation. Here the first
    // visible turn has already been committed, but its provenance survives.
    match custom.get("titleSource").and_then(|v| v.as_str()) {
        Some("i18n") => {
            custom["titleKey"] == "flow-chat:session.new"
                && custom["titleParams"]["defaultTitleText"] == metadata.session_name
        }
        Some(_) => false,
        None => {
            metadata.session_name == format!("{client} ACP")
                || GENERATED_LOCALE_CONTRACT.iter().any(|locale| {
                    generated_shared_term(locale.id, "sessions.new")
                        .is_some_and(|default| default.eq_ignore_ascii_case(&metadata.session_name))
                })
        }
    }
}

impl SessionManager {
    /// The ACP model is owned by a different process. Inherit cannot resolve
    /// its binding here. Only use the workspace's configured title model.
    async fn external_ai_title(
        metadata: &SessionMetadata,
        input: &str,
    ) -> OpenBitFunResult<Option<String>> {
        let config = SessionConfig {
            workspace_id: metadata.workspace_id.clone(),
            ..Default::default()
        };
        let Some(ai) = Self::load_ai_config_for_session(&config).await? else {
            return Ok(None);
        };
        let Some(id) = ai.task_models.session_title.fixed_model_id() else {
            return Ok(None);
        };
        let factory = get_global_ai_client_factory().await?;
        let client = factory
            .get_client_resolved(id)
            .await
            .map_err(|e| OpenBitFunError::ai(e.to_string()))?;
        Self::session_title_from_client(&client, Self::session_title_messages(input, 20).await, 20)
            .await
    }

    pub(crate) async fn title_external_session(
        &self,
        path: &Path,
        session_id: &str,
        first_turn_id: &str,
        allow_ai: bool,
    ) -> OpenBitFunResult<Option<ResolvedSessionTitle>> {
        self.validate_session_storage_path_binding(session_id, path)?;
        let Some(metadata) = self
            .persistence_manager
            .load_session_metadata(path, session_id)
            .await?
            .filter(has_placeholder)
        else {
            return Ok(None);
        };
        let Some(first) = self
            .persistence_manager
            .load_dialog_turn(path, session_id, 0)
            .await?
        else {
            return Ok(None);
        };
        if first.kind != DialogTurnKind::UserDialog || first_turn_id != first.turn_id {
            return Ok(None);
        }
        // The visible text excludes project context, injected instructions and
        // handoff excerpts.
        let input = first.user_message.content.trim();
        if input.is_empty() {
            return Ok(None);
        }
        let ai_title = if allow_ai {
            match Self::external_ai_title(&metadata, input).await {
                Ok(title) => title,
                Err(error) => {
                    log::debug!("External session title model unavailable: {error}");
                    None
                }
            }
        } else {
            None
        };
        let resolved = match ai_title {
            Some(title) => ResolvedSessionTitle {
                title,
                method: SessionTitleMethod::Ai,
            },
            None => {
                self.resolve_session_title(session_id, input, None, false)
                    .await
            }
        };
        let _mutation = self.acquire_session_mutation(session_id).await?;
        let applied = self
            .update_session_title_locked(
                Some(path),
                session_id,
                &resolved.title,
                Some(&metadata.session_name),
            )
            .await?;
        Ok(applied.then_some(resolved))
    }
}
