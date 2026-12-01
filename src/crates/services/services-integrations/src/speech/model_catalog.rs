use super::types::SpeechModelManifest;
use super::{OpenBitFunError, OpenBitFunResult};

/// Local speech models were removed with the native recognizer backend.
pub(super) fn builtin_speech_model_manifests() -> Vec<SpeechModelManifest> {
    Vec::new()
}

pub(super) fn get_builtin_speech_model_manifest(
    model_id: &str,
) -> OpenBitFunResult<SpeechModelManifest> {
    Err(OpenBitFunError::NotFound(format!(
        "Local speech models are no longer available: {model_id}"
    )))
}
