use super::recognizer::{SpeechRecognizer, SpeechRecognizerWarmupRequest};
use super::types::{SpeechTranscribeRequest, SpeechTranscriptionResult};
use super::{OpenBitFunError, OpenBitFunResult};
use async_trait::async_trait;

#[derive(Clone, Default)]
pub(super) struct SpeechRecognizerRouter;

impl SpeechRecognizerRouter {
    pub(super) fn new() -> Self {
        Self
    }
}

#[async_trait]
impl SpeechRecognizer for SpeechRecognizerRouter {
    async fn warmup(&self, request: SpeechRecognizerWarmupRequest) -> OpenBitFunResult<()> {
        let _ = request;
        Err(OpenBitFunError::service(
            "Local speech recognition is no longer available",
        ))
    }

    async fn unload(&self) -> OpenBitFunResult<()> {
        Ok(())
    }

    async fn transcribe(
        &self,
        request: SpeechTranscribeRequest,
    ) -> OpenBitFunResult<SpeechTranscriptionResult> {
        let _ = request;
        Err(OpenBitFunError::service(
            "Local speech recognition is no longer available",
        ))
    }
}
