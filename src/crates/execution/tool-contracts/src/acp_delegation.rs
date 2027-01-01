//! Product delegation adds model choice to the SDK's portable ACP prompt.
use super::{acp_tool_bridge, ValidationResult};
use serde_json::{json, Value};

pub const ACP_LIST_MODELS_TOOL_NAME: &str = "acp__list_models";
pub const ACP_MODEL_HINT: &str = concat!(
    "Honor model and reasoning effort requests even in plain text. ",
    "Use acp__list_models with client to match available_models[].id, then with client and model_id ",
    "to match the requested effort to thought_level.options[].value. ",
    "Pass the exact IDs as model_id and thought_level on this call. Prompt text alone does not set them. ",
    "If only effort is specified, use default_model_id or current_model_id. ",
    "Omit unspecified settings to keep defaults. Report unavailable requests or clarify ambiguous choices."
);

pub fn acp_external_agent_tool_input_schema() -> Value {
    let mut schema = acp_tool_bridge::acp_external_agent_tool_input_schema();
    schema["properties"]["model_id"] = json!({
        "type":"string", "minLength":1,
        "description":"Exact ACP model ID for this task only. See acp__list_models."
    });
    schema["properties"]["thought_level"] = json!({
        "type":"string", "minLength":1,
        "description":"Optional exact thinking effort for model_id, from acp__list_models."
    });
    schema["x-property-order"] = json!([
        "prompt",
        "model_id",
        "thought_level",
        "workspace_path",
        "timeout_seconds"
    ]);
    schema
}

pub fn validate_acp_external_agent_tool_input(input: &Value) -> ValidationResult {
    let result = acp_tool_bridge::validate_acp_external_agent_tool_input(input);
    if result.result
        && input
            .get("model_id")
            .is_some_and(|id| id.as_str().is_none_or(|s| s.trim().is_empty()))
    {
        return invalid("model_id must be a non-empty string");
    }
    if result.result
        && input.get("thought_level").is_some_and(|level| {
            input.get("model_id").is_none() || level.as_str().is_none_or(|s| s.trim().is_empty())
        })
    {
        return invalid("thought_level requires a model_id and a non-empty string");
    }
    result
}

fn invalid(message: &str) -> ValidationResult {
    ValidationResult {
        result: false,
        message: Some(message.into()),
        error_code: Some(400),
        meta: None,
    }
}

pub fn acp_list_models_input_schema() -> Value {
    json!({
        "type":"object",
        "properties":{"client":{"type":"string","minLength":1,
            "description":"Exact ACP client ID. Omit to list eligible local and account-device targets without starting them."},
            "model_id":{"type":"string","minLength":1,"description":"Check thought levels for this exact model on the specified client."}},
        "additionalProperties":false
    })
}

pub fn validate_acp_list_models_input(input: &Value) -> ValidationResult {
    if input.as_object().is_none_or(|fields| {
        fields.iter().any(|(key, value)| {
            !matches!(key.as_str(), "client" | "model_id")
                || value.as_str().is_none_or(|s| s.trim().is_empty())
        })
    }) || (input.get("model_id").is_some() && input.get("client").is_none())
    {
        return invalid("Use a non-empty client ID and optionally a model_id, or omit both");
    }
    ValidationResult::default()
}

/// A level belongs to exactly one model. Never carry it across a model switch.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AcpModelSelection {
    pub model_id: String,
    pub thought_level: Option<String>,
}

impl From<String> for AcpModelSelection {
    fn from(model_id: String) -> Self {
        Self {
            model_id,
            thought_level: None,
        }
    }
}

/// Explicit choices in the current user turn. Parse only the structured
/// ACP reference emitted by promptReferences.ts, never model names in prose.
/// These are preferences for an already authorized client, not tool grants.
#[derive(Debug, Default)]
pub struct AcpModelChoices(Vec<(String, Option<AcpModelSelection>)>);

impl AcpModelChoices {
    pub fn from_request(text: &str) -> Self {
        fn quoted(s: &str) -> Option<(String, &str)> {
            let mut stream = serde_json::Deserializer::from_str(s).into_iter::<String>();
            let value = stream.next()?.ok()?;
            Some((value, &s[stream.byte_offset()..]))
        }
        fn reference(s: &str) -> Option<(String, Option<AcpModelSelection>)> {
            let (_, s) = quoted(s)?;
            let (client, s) = quoted(s.strip_prefix(" (client: ")?)?;
            let s = if let Some(tool) = s.strip_prefix(", tool: ") {
                quoted(tool)?.1
            } else {
                s
            };
            if s.starts_with(')') {
                return Some((client, None));
            }
            let (model, tail) = quoted(s.strip_prefix(", model_id: ")?)?;
            let (thought_level, tail) = if let Some(s) = tail.strip_prefix(", thought_level: ") {
                let (level, tail) = quoted(s)?;
                if level.trim().is_empty() {
                    return None;
                }
                (Some(level), tail)
            } else {
                (None, tail)
            };
            (tail.starts_with(')') && !model.trim().is_empty()).then_some((
                client,
                Some(AcpModelSelection {
                    model_id: model,
                    thought_level,
                }),
            ))
        }
        Self(
            text.match_indices("ACP \"")
                .filter_map(|(index, _)| reference(&text[index + "ACP ".len()..]))
                .collect(),
        )
    }

    pub fn resolve(
        &self,
        client: &str,
        proposed: Option<AcpModelSelection>,
    ) -> Result<Option<AcpModelSelection>, String> {
        let mut models = self
            .0
            .iter()
            .filter(|(id, _)| id == client)
            .map(|(_, model)| model);
        let Some(first) = models.next() else {
            return Ok(proposed);
        };
        if models.all(|model| model == first) {
            // An @agent reference can be followed by an ordinary-language
            // request. Fill only the choices left open by the picker.
            return Ok(match (first, proposed) {
                (None, proposed) => proposed,
                (Some(selected), Some(proposed))
                    if selected.model_id == proposed.model_id
                        && selected.thought_level.is_none() =>
                {
                    Some(proposed)
                }
                _ => first.clone(),
            });
        }
        // The same agent can be mentioned twice, including one reference
        // that deliberately leaves the default selected.
        if self
            .0
            .iter()
            .any(|(agent, model)| agent == client && model == &proposed)
        {
            return Ok(proposed);
        }
        Err("Multiple selections for this ACP agent. Pass the exact model_id and thought_level for this task.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_choices_bind_to_the_exact_client_and_only_this_request() {
        let model = |id: &str| Some(AcpModelSelection::from(id.to_owned()));
        let text = r#"ACP "Demo" (client: "fleet:a/demo", tool: "acp__fleet_prompt", model_id: "fast\"1") ACP "Demo" (client: "demo", model_id: "local")"#;
        let choices = AcpModelChoices::from_request(text);
        assert_eq!(
            choices
                .resolve("fleet:a/demo", None)
                .unwrap()
                .unwrap()
                .model_id,
            "fast\"1"
        );
        assert_eq!(
            choices
                .resolve("demo", model("wrong"))
                .unwrap()
                .unwrap()
                .model_id,
            "local"
        );
        assert_eq!(choices.resolve("fleet:b/demo", None).unwrap(), None);
        let both = AcpModelChoices::from_request(&format!(
            r#"{text} ACP "Demo" (client: "demo", model_id: "slow")"#
        ));
        let mixed =
            AcpModelChoices::from_request(&format!(r#"{text} ACP "Demo" (client: "demo")"#));
        assert_eq!(mixed.resolve("demo", None).unwrap(), None);
        assert_eq!(
            mixed.resolve("demo", model("local")).unwrap(),
            model("local")
        );
        assert!(both.resolve("demo", None).is_err());
        assert!(both.resolve("demo", model("slow")).is_ok());
        assert_eq!(
            AcpModelChoices::from_request("model_id: \"local\"")
                .resolve("demo", None)
                .unwrap(),
            None
        );
    }

    #[test]
    fn plain_text_can_fill_missing_choices_but_cannot_override_the_picker() {
        let proposed = Some(AcpModelSelection {
            model_id: "deep".into(),
            thought_level: Some("high".into()),
        });
        for prompt in [
            "Ask Demo to use Deep with high effort",
            r#"ACP "Demo" (client: "demo") use Deep with high effort"#,
            r#"ACP "Demo" (client: "demo", model_id: "deep") use high effort"#,
        ] {
            assert_eq!(
                AcpModelChoices::from_request(prompt)
                    .resolve("demo", proposed.clone())
                    .unwrap(),
                proposed
            );
        }
        let explicit = AcpModelChoices::from_request(
            r#"ACP "Demo" (client: "demo", model_id: "deep", thought_level: "low")"#,
        );
        assert_eq!(
            explicit
                .resolve("demo", proposed.clone())
                .unwrap()
                .unwrap()
                .thought_level
                .as_deref(),
            Some("low")
        );
        let other =
            AcpModelChoices::from_request(r#"ACP "Demo" (client: "demo", model_id: "fast")"#);
        assert_eq!(
            other.resolve("demo", proposed).unwrap(),
            Some("fast".to_owned().into())
        );
    }

    #[test]
    fn thought_level_is_bound_to_the_model_and_target() {
        let text = r#"ACP "Agent" (client: "fleet:a/demo", tool: "acp__fleet_prompt", model_id: "deep", thought_level: "x\"high")"#;
        let choices = AcpModelChoices::from_request(text);
        let explicit = choices.resolve("fleet:a/demo", None).unwrap().unwrap();
        assert_eq!(explicit.model_id, "deep");
        assert_eq!(explicit.thought_level.as_deref(), Some("x\"high"));
        assert_eq!(choices.resolve("demo", None).unwrap(), None);
        let both = AcpModelChoices::from_request(&format!(
            r#"{text} ACP "Agent" (client: "fleet:a/demo", model_id: "deep", thought_level: "low")"#
        ));
        assert!(both
            .resolve("fleet:a/demo", Some("deep".to_owned().into()))
            .is_err());
        assert_eq!(
            both.resolve("fleet:a/demo", Some(explicit.clone()))
                .unwrap(),
            Some(explicit)
        );
        assert!(validate_acp_list_models_input(&json!({"client":"demo","model_id":"deep"})).result);
        assert!(!validate_acp_list_models_input(&json!({"model_id":"deep"})).result);
        for bad in [json!(null), json!(" "), json!(true)] {
            assert!(
                !validate_acp_external_agent_tool_input(
                    &json!({"prompt":"go","model_id":"deep","thought_level":bad})
                )
                .result
            );
        }
        assert!(
            !validate_acp_external_agent_tool_input(&json!({"prompt":"go","thought_level":"high"}))
                .result
        );
    }
}
