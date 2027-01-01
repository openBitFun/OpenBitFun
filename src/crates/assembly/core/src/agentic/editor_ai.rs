//! Editor AI API
//!
//! Ephemeral streaming AI calls for in-editor experiences such as Markdown continuation:
//! - No session or dialog turn is created
//! - No persistence writes
//! - Supports streaming output and cancellation by request id

use crate::agentic::side_question::SideQuestionRuntime;
use crate::infrastructure::ai::AIClientFactory;
use crate::util::types::ai::GeminiUsage;
use crate::util::types::message::Message as AIMessage;
use futures::StreamExt;
use log::warn;
use openbitfun_ai_adapters::UnifiedTokenUsage;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorAiStreamRequest {
    pub request_id: String,
    pub prompt: String,
    /// Optional model id override. Supports "fast"/"primary" aliases.
    pub model_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorAiStreamResponse {
    pub ok: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorAiCancelRequest {
    pub request_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorAiTextChunkEvent {
    pub request_id: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorAiCompletedEvent {
    pub request_id: String,
    pub full_text: String,
    pub finish_reason: Option<String>,
    /// Only this request's provider counters. Missing usage is never a zero bill.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<GeminiUsage>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorAiErrorEvent {
    pub request_id: String,
    pub error: String,
}

fn system_prompt() -> &'static str {
    "You are an in-editor AI writing assistant.\n\
Follow the user's prompt exactly.\n\
- Return only the requested document content.\n\
- Do not add wrapper text or explanations unless the prompt explicitly asks for them.\n\
- Do not call tools.\n"
}

pub async fn editor_ai_cancel(
    runtime: &SideQuestionRuntime,
    request: EditorAiCancelRequest,
) -> Result<(), String> {
    if request.request_id.trim().is_empty() {
        return Err("requestId is required".to_string());
    }

    runtime.cancel(&request.request_id).await;
    Ok(())
}

pub async fn editor_ai_stream(
    runtime: Arc<SideQuestionRuntime>,
    factory: &AIClientFactory,
    emit: impl Fn(&str, serde_json::Value) -> anyhow::Result<()> + Send + 'static,
    request: EditorAiStreamRequest,
) -> Result<EditorAiStreamResponse, String> {
    if request.request_id.trim().is_empty() {
        return Err("requestId is required".to_string());
    }
    if request.prompt.trim().is_empty() {
        return Err("prompt is required".to_string());
    }

    let model_id = request
        .model_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("primary")
        .to_string();

    let client = factory
        .get_client_resolved(&model_id)
        .await
        .map_err(|error| format!("Failed to create AI client: {}", error))?;

    let cancel_token = runtime.register(request.request_id.clone()).await;

    let request_id = request.request_id.clone();
    let prompt = request.prompt.clone();

    tokio::spawn(async move {
        let messages = vec![
            AIMessage::system(system_prompt().to_string()),
            AIMessage::user(prompt),
        ];

        let mut full_text = String::new();
        let mut last_finish_reason: Option<String> = None;
        let mut usage = UnifiedTokenUsage::default();

        let mut stream = match client.send_message_stream(messages, None, None).await {
            Ok(response) => response.stream,
            Err(error) => {
                runtime.remove(&request_id).await;
                let payload = EditorAiErrorEvent {
                    request_id,
                    error: format!("AI call failed: {}", error),
                };
                if let Err(emit_error) = emit("editor-ai://error", serde_json::json!(payload)) {
                    warn!("Failed to emit editor AI error: {}", emit_error);
                }
                return;
            }
        };

        while let Some(chunk_result) = stream.next().await {
            if cancel_token.is_cancelled() {
                runtime.remove(&request_id).await;
                return;
            }

            match chunk_result {
                Ok(chunk) => {
                    // A stream may split input/output across frames or repeat a
                    // cumulative snapshot, including in frames without text.
                    if let Some(next) = chunk.usage {
                        usage.merge_from(&next);
                    }
                    if let Some(reason) = chunk.finish_reason.clone() {
                        last_finish_reason = Some(reason);
                    }

                    if let Some(text) = chunk.text {
                        if text.is_empty() {
                            continue;
                        }

                        full_text.push_str(&text);
                        let payload = EditorAiTextChunkEvent {
                            request_id: request_id.clone(),
                            text,
                        };
                        if let Err(error) =
                            emit("editor-ai://text-chunk", serde_json::json!(payload))
                        {
                            warn!("Failed to emit editor AI text chunk: {}", error);
                        }
                    }
                }
                Err(error) => {
                    runtime.remove(&request_id).await;
                    let payload = EditorAiErrorEvent {
                        request_id,
                        error: format!("Stream error: {}", error),
                    };
                    if let Err(emit_error) = emit("editor-ai://error", serde_json::json!(payload)) {
                        warn!("Failed to emit editor AI error: {}", emit_error);
                    }
                    return;
                }
            }
        }

        runtime.remove(&request_id).await;

        if cancel_token.is_cancelled() {
            return;
        }

        let payload = EditorAiCompletedEvent {
            request_id,
            full_text: full_text.trim().to_string(),
            finish_reason: last_finish_reason,
            usage: completed_usage(usage),
        };
        if let Err(error) = emit("editor-ai://completed", serde_json::json!(payload)) {
            warn!("Failed to emit editor AI completion: {}", error);
        }
    });

    Ok(EditorAiStreamResponse { ok: true })
}

fn completed_usage(usage: UnifiedTokenUsage) -> Option<GeminiUsage> {
    // Prompt counts already include cache hits and writes. A missing half of
    // the stream cannot be interpreted as a complete text generation.
    (usage.prompt_token_count > 0
        && usage.candidates_token_count > 0
        && usage
            .prompt_token_count
            .checked_add(usage.candidates_token_count)
            == Some(usage.total_token_count))
    .then(|| usage.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn editor_usage_is_request_scoped_and_optional() {
        let completed = |usage| {
            serde_json::to_value(EditorAiCompletedEvent {
                request_id: "one".into(),
                full_text: "ok".into(),
                finish_reason: None,
                usage: completed_usage(usage),
            })
            .unwrap()
        };
        let mut usage = UnifiedTokenUsage::default();
        let legacy = serde_json::json!({"requestId":"one","fullText":"ok","finishReason":null});
        assert_eq!(completed(usage.clone()), legacy);
        usage.merge_from(&UnifiedTokenUsage {
            prompt_token_count: 29,
            total_token_count: 29,
            cached_content_token_count: Some(13),
            cache_creation_token_count: Some(11),
            ..Default::default()
        });
        assert_eq!(completed(usage.clone()), legacy);
        for _ in 0..2 {
            usage.merge_from(&UnifiedTokenUsage {
                candidates_token_count: 7,
                total_token_count: 7,
                ..Default::default()
            });
        }
        assert_eq!(
            completed(usage.clone())["usage"],
            serde_json::json!({
                "promptTokenCount":29, "candidatesTokenCount":7, "totalTokenCount":36,
                "cachedContentTokenCount":13, "cacheCreationTokenCount":11
            })
        );
        usage.total_token_count = 37;
        assert_eq!(completed(usage), legacy);
    }
}
