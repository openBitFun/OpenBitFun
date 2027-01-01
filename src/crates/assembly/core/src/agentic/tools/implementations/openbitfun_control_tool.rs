//! OpenBitFunControl — discover and control user-facing OpenBitFun features and settings.

use crate::agentic::agents::get_agent_registry;
use crate::agentic::tools::framework::{
    PermissionIntent, Tool, ToolExposure, ToolResult, ToolUseContext, ValidationResult,
};
use crate::agentic::tools::openbitfun_control_config::{
    custom_theme_seed, global_shared_product_control_executor, icon_paths,
    SharedProductControlExecutor, SKIN_MEDIA_PATHS,
};
use crate::agentic::tools::openbitfun_control_host::{
    invoke_openbitfun_control, openbitfun_control_host_available, with_caller_model_id,
    OpenBitFunControlHostRequest, ProductControlAction,
};
#[cfg(test)]
use crate::service::config::ConfigService;
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use crate::util::types::ToolImageAttachment;
use async_trait::async_trait;
use openbitfun_product_domains::product_control::{
    capability as product_capability, discover as discover_product_capabilities,
    validate_open_target, validate_operation_argument_scopes, validate_operation_arguments,
    ProductControlDeliveryProfile, ProductControlRisk, ProductControlSource,
};
use serde_json::{json, Value};
use std::sync::Arc;

const ACTIONS: &[&str] = &["list", "search", "get", "open", "execute", "configure"];
const INPUT_ID_ALIASES: &[(&str, &str)] = &[
    ("capability_id", "capabilityId"),
    ("item_id", "itemId"),
    ("operation_id", "operationId"),
    ("option_id", "optionId"),
];

pub struct OpenBitFunControlTool {
    shared_executor: Option<Arc<SharedProductControlExecutor>>,
}

impl OpenBitFunControlTool {
    pub fn new() -> Self {
        Self {
            shared_executor: None,
        }
    }

    #[cfg(test)]
    fn with_config_service(config_service: Arc<ConfigService>) -> Self {
        Self {
            shared_executor: Some(Arc::new(SharedProductControlExecutor::new(config_service))),
        }
    }

    async fn shared_executor(&self) -> Result<Arc<SharedProductControlExecutor>, String> {
        if let Some(executor) = &self.shared_executor {
            return Ok(executor.clone());
        }
        global_shared_product_control_executor().await
    }

    // Resolve icon files through the executing workspace's attachment grants.
    // An existing digest can travel between hosts, never a path or file bytes.
    async fn prepare_skin_icons(
        &self,
        value: &mut Value,
        context: &ToolUseContext,
        remote: bool,
        single: bool,
    ) -> OpenBitFunResult<()> {
        use crate::agentic::image_analysis::attachments;
        use crate::service::config::types::custom_theme::{skin_icon_digest, SkinIcon};
        let mut saved = std::collections::BTreeMap::new();
        for path in icon_paths(value, single) {
            let Some(icon) = value.pointer_mut(&path) else {
                continue;
            };
            let Some(src) = icon["src"].as_str() else {
                continue;
            };
            if skin_icon_digest(src).is_some() {
                continue;
            }
            if remote {
                return Err(OpenBitFunError::validation(
                    "Upload the icon on the executing device or use a saved icon ID.",
                ));
            }
            if !saved.contains_key(src) {
                let file = attachments::skin_icon_attachment(src, context).await?;
                let executor = self
                    .shared_executor()
                    .await
                    .map_err(OpenBitFunError::tool)?;
                let id = executor.save_skin_icon_file(file).await?;
                saved.insert(src.to_owned(), id);
            }
            icon["src"] = Value::String(saved[src].clone());
        }
        if single {
            if let Some(icon) = value.get("icon") {
                serde_json::from_value::<SkinIcon>(icon.clone())
                    .map_err(|error| OpenBitFunError::validation(error.to_string()))?
                    .validate()
                    .map_err(OpenBitFunError::validation)?;
            }
        }
        Ok(())
    }

    /// Convert an attachment reference before the host transaction. Only the
    /// opaque asset ID may reach persisted settings and readback.
    async fn prepare_skin_media(
        &self,
        seed: &mut Value,
        context: &ToolUseContext,
        remote_target: bool,
        media_edit: bool,
    ) -> OpenBitFunResult<()> {
        use crate::agentic::image_analysis::attachments;
        use crate::service::config::types::custom_theme::{CustomTheme, Media};
        // Resolve and validate all regions before publishing any assets.
        // A single uploaded wallpaper can be shared by more than one region.
        let mut uploads = std::collections::BTreeMap::<String, (String, std::path::PathBuf)>::new();
        let paths: &[&str] = if media_edit {
            &["/media"]
        } else {
            &SKIN_MEDIA_PATHS
        };
        for path in paths {
            let Some(media) = seed.pointer_mut(path) else {
                continue;
            };
            let Some(src) = media["src"].as_str() else {
                continue;
            };
            if src.starts_with("https://")
                || src.starts_with("skin-image:")
                || src.starts_with("skin-video:")
            {
                continue;
            }
            if remote_target {
                return Err(OpenBitFunError::validation(
                    "Attachment backgrounds require an upload on the executing device. Use its saved media ID or a public HTTPS address for a peer.",
                ));
            }
            if !uploads.contains_key(src) {
                let asset = match media["kind"].as_str() {
                    Some("video") => attachments::read_skin_video_attachment(src, context).await?,
                    Some("image") => attachments::read_skin_attachment(src, context).await?,
                    _ => return Err(OpenBitFunError::validation("Expected an image or video")),
                };
                uploads.insert(src.to_owned(), asset);
            }
            media["src"] = Value::String(uploads[src].0.clone());
        }
        // Validate before forwarding, including HTTPS media that may carry credentials.
        if media_edit {
            if let Some(media) = seed.get("media") {
                serde_json::from_value::<Media>(media.clone())
                    .map_err(|error| OpenBitFunError::validation(error.to_string()))?
                    .validate()
                    .map_err(OpenBitFunError::validation)?;
            }
        } else {
            CustomTheme::generate(&custom_theme_seed(seed)).map_err(OpenBitFunError::validation)?;
        }
        if !uploads.is_empty() {
            let executor = self
                .shared_executor()
                .await
                .map_err(OpenBitFunError::tool)?;
            for (expected, path) in uploads.into_values() {
                let saved = if expected.starts_with("skin-video:") {
                    executor.save_skin_video_file(path).await?
                } else {
                    executor.save_skin_image_file(path).await?
                };
                if saved != expected {
                    return Err(OpenBitFunError::validation(
                        "The uploaded skin media changed during import",
                    ));
                }
            }
        }
        Ok(())
    }

    // A peer may run an older build. Advertise only the IDs its own get
    // response offers, including whether it can create custom themes.
    fn next_tool_calls(capability_id: &str, capability: &Value) -> Value {
        let ids = |key: &str| {
            capability[key]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|entry| entry["id"].as_str())
                .collect::<Vec<_>>()
        };
        json!({
            "openCapabilityRoot": { "action": "open", "capability_id": capability_id },
            "delegateTool": capability["agentControl"]["tool"],
            "validItemIds": ids("items"),
            "validOperationIds": ids("operations"),
            "validOptionIds": ids("options"),
        })
    }

    fn assistant_payload(result: &Value) -> String {
        Self::compact_theme_catalog(result)
            .as_ref()
            .unwrap_or(result)
            .to_string()
    }

    /// Extracts multimodal image attachments returned by a host operation
    /// (for example, `setting.application.appearance` `capture-preview`) and
    /// removes raw base64 payloads from the JSON result sent to the assistant.
    fn extract_tool_image_attachments(result: &mut Value) -> Vec<ToolImageAttachment> {
        let Some(object) = result.as_object_mut() else {
            return Vec::new();
        };
        let Some(raw) = object.remove("toolImageAttachments") else {
            return Vec::new();
        };
        let attachments: Vec<ToolImageAttachment> = raw
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|item| {
                let mime_type = item.get("mimeType").and_then(Value::as_str)?.trim();
                let data_base64 = item.get("dataBase64").and_then(Value::as_str)?.trim();
                if !mime_type.starts_with("image/") || data_base64.is_empty() {
                    return None;
                }
                Some(ToolImageAttachment {
                    mime_type: mime_type.to_string(),
                    data_base64: data_base64.to_string(),
                })
            })
            .collect();
        if !attachments.is_empty() {
            object.insert("imageAttached".to_string(), json!(true));
            object.insert("imageAttachmentCount".to_string(), json!(attachments.len()));
        }
        attachments
    }

    // Keep the full schema for validation and UI. In the model's copy,
    // reference the menu schema for identical controls only. A peer can
    // expose fewer slots or different properties for an individual slot.
    fn compact_theme_catalog(result: &Value) -> Option<Value> {
        let options = result.pointer("/capability/options")?.as_array()?;
        let index = options
            .iter()
            .position(|option| option["id"] == "custom-theme")?;
        let path = "/properties/skin/properties/controls/properties";
        let menu = options[index]["valueSchema"]
            .pointer(path)?
            .get("menu")?
            .as_object()?;
        let mut compact = result.clone();
        let slots = compact["capability"]["options"][index]["valueSchema"]
            .pointer_mut(path)?
            .as_object_mut()?;
        for (slot, style) in slots {
            if slot != "menu" && style.as_object() == Some(menu) {
                *style = json!({ "$ref": format!("#{path}/menu") });
            }
        }
        let icons = "/properties/skin/properties/icons";
        if let Some(global) = options[index]["valueSchema"].pointer(icons) {
            for region in ["navigation", "auxiliary"] {
                let path = format!("/properties/skin/properties/{region}/properties/icons");
                if let Some(local) =
                    compact["capability"]["options"][index]["valueSchema"].pointer_mut(&path)
                {
                    if local == global {
                        *local = json!({ "$ref": format!("#{icons}") });
                    }
                }
            }
        }
        Some(compact)
    }

    #[cfg(feature = "remote-connect")]
    fn attach_account_im(
        result: &mut Value,
        action: ProductControlAction,
        bots: Option<&openbitfun_product_domains::fleet::FleetBotsResponse>,
    ) {
        let Some(result) = result.as_object_mut() else {
            return;
        };
        let status = if action == ProductControlAction::Get {
            let Some(status) = result
                .entry("remoteConnect")
                .or_insert_with(|| json!({}))
                .as_object_mut()
            else {
                return;
            };
            status
        } else {
            result
        };
        status.insert("botsScope".into(), json!("Executing device only. Use accountIm.boundChannels for bindings across devices and NotifyUser for notifications."));
        status.insert(
            "accountIm".into(),
            json!(super::account_im::AccountImStatus::from_fleet(
                bots,
                chrono::Utc::now().timestamp_millis()
            )),
        );
    }

    async fn inspect_shared_capability(&self, capability_id: &str) -> OpenBitFunResult<Value> {
        match self.shared_executor().await {
            Ok(executor) => executor
                .inspect(capability_id, ProductControlDeliveryProfile::Cli)
                .await
                .map_err(OpenBitFunError::tool),
            Err(error) => {
                let mut result =
                    openbitfun_product_domains::product_control::inspect_contract(capability_id)
                        .map_err(OpenBitFunError::tool)?;
                let object = result.as_object_mut().ok_or_else(|| {
                    OpenBitFunError::tool(
                        "Product-control inspection was not an object".to_string(),
                    )
                })?;
                object.insert(
                    "controlAvailability".to_string(),
                    json!({
                        "status": "unavailable",
                        "contractAvailable": true,
                        "readBack": false,
                        "reason": format!("Shared OpenBitFun configuration is unavailable: {error}"),
                    }),
                );
                Ok(result)
            }
        }
    }

    async fn configure_shared_option(
        &self,
        request: &OpenBitFunControlHostRequest,
    ) -> OpenBitFunResult<Value> {
        self.shared_executor()
            .await
            .map_err(OpenBitFunError::tool)?
            .configure(request)
            .await
            .map_err(OpenBitFunError::tool)
    }

    fn action(input: &Value) -> Option<&str> {
        input.get("action").and_then(Value::as_str).map(str::trim)
    }

    fn aliased_field<'a>(input: &'a Value, canonical: &str, alias: &str) -> Option<&'a Value> {
        input.get(canonical).or_else(|| input.get(alias))
    }

    fn aliased_string<'a>(input: &'a Value, canonical: &str, alias: &str) -> Option<&'a str> {
        Self::aliased_field(input, canonical, alias)
            .and_then(Value::as_str)
            .map(str::trim)
    }

    fn validate_input_aliases(input: &Value) -> Result<(), String> {
        for (canonical, alias) in INPUT_ID_ALIASES {
            if let (Some(canonical_value), Some(alias_value)) =
                (input.get(*canonical), input.get(*alias))
            {
                if canonical_value != alias_value {
                    return Err(format!(
                        "{canonical} and its compatibility alias {alias} must not disagree"
                    ));
                }
            }
        }
        Ok(())
    }

    fn capability_id(input: &Value) -> Option<&str> {
        Self::aliased_string(input, "capability_id", "capabilityId")
    }

    fn item_id(input: &Value) -> Option<&str> {
        Self::aliased_string(input, "item_id", "itemId")
    }

    fn operation_id(input: &Value) -> Option<&str> {
        Self::aliased_string(input, "operation_id", "operationId")
    }

    fn option_id(input: &Value) -> Option<&str> {
        Self::aliased_string(input, "option_id", "optionId")
    }

    fn requires_capability_id(action: &str) -> bool {
        matches!(action, "get" | "open" | "execute" | "configure")
    }

    fn typed_action(action: &str) -> Option<ProductControlAction> {
        match action {
            "list" => Some(ProductControlAction::List),
            "search" => Some(ProductControlAction::Search),
            "get" => Some(ProductControlAction::Get),
            "open" => Some(ProductControlAction::Open),
            "execute" => Some(ProductControlAction::Execute),
            "configure" => Some(ProductControlAction::Configure),
            _ => None,
        }
    }

    fn configure_value(input: &Value) -> Result<Option<Value>, String> {
        let mut values = Vec::new();
        let typed_fields = [
            ("value_boolean", "boolean"),
            ("value_string", "string"),
            ("value_integer", "integer"),
            ("value_number", "number"),
            ("value_object", "object"),
            ("value_array", "array"),
        ];
        for (field, expected_type) in typed_fields {
            let Some(value) = input.get(field) else {
                continue;
            };
            let valid = match expected_type {
                "boolean" => value.is_boolean(),
                "string" => value.is_string(),
                "integer" => value.as_i64().is_some() || value.as_u64().is_some(),
                "number" => value.is_number(),
                "object" => value.is_object(),
                "array" => value.is_array(),
                _ => false,
            };
            if !valid {
                return Err(format!("{field} must be a JSON {expected_type}"));
            }
            values.push((field, value.clone()));
        }
        if let Some(value) = input.get("value_null") {
            if value != &Value::Bool(true) {
                return Err("value_null must be true when used".to_string());
            }
            values.push(("value_null", Value::Null));
        }
        // Preserve compatibility with calls produced before typed value fields
        // were added. It is intentionally absent from the prompt schema so new
        // model calls cannot have an untyped value coerced by a provider.
        if let Some(value) = input.get("value") {
            values.push(("value", value.clone()));
        }
        if values.len() > 1 {
            return Err(format!(
                "configure accepts exactly one typed value field; received {}",
                values
                    .iter()
                    .map(|(field, _)| *field)
                    .collect::<Vec<_>>()
                    .join(", ")
            ));
        }
        Ok(values.into_iter().next().map(|(_, value)| value))
    }

    fn agent_is_readonly(context: &ToolUseContext) -> bool {
        let Some(agent_type) = context.agent_type.as_deref() else {
            return false;
        };
        get_agent_registry()
            .get_agent(agent_type, context.workspace_id())
            .is_some_and(|agent| agent.is_readonly())
    }

    fn operation_is_readonly(input: &Value) -> bool {
        let (Some(capability_id), Some(operation_id)) =
            (Self::capability_id(input), Self::operation_id(input))
        else {
            return false;
        };
        product_capability(capability_id)
            .ok()
            .and_then(|capability| {
                capability
                    .operations
                    .iter()
                    .find(|operation| operation.id == operation_id)
            })
            .is_some_and(|operation| operation.risk == ProductControlRisk::Read)
    }

    fn headless_unsupported(request: &OpenBitFunControlHostRequest) -> String {
        let definition_id = match request.action {
            ProductControlAction::Execute => request.operation_id.as_ref().map(|operation_id| {
                format!(
                    "{}:operation:{operation_id}",
                    request.capability_id.as_deref().unwrap_or_default()
                )
            }),
            ProductControlAction::Open => request.item_id.as_ref().map(|item_id| {
                format!(
                    "{}:open:{item_id}",
                    request.capability_id.as_deref().unwrap_or_default()
                )
            }),
            _ => None,
        };
        let reason = definition_id
            .as_deref()
            .and_then(|definition_id| {
                openbitfun_product_domains::product_control::ProductControlRegistry::global()
                    .definition(definition_id)
                    .ok()
            })
            .and_then(|definition| {
                definition
                    .availability
                    .get(&ProductControlDeliveryProfile::Cli)
            })
            .and_then(|availability| availability.reason.as_deref())
            .unwrap_or("This action requires a product-host or presentation adapter");
        format!(
            "unsupported[profile=headless]: {} {} is unavailable on this OpenBitFun surface: {reason}",
            request.action.as_str(),
            definition_id.as_deref().unwrap_or("product-control action")
        )
    }

    fn target_device(input: &Value) -> Option<&str> {
        input
            .get("target")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
    }

    fn targets_remote_device(target: Option<&str>) -> bool {
        target.is_some_and(|value| {
            !value.eq_ignore_ascii_case("self") && !value.eq_ignore_ascii_case("local")
        })
    }

    fn validate_operation_scope(input: &Value, context: &ToolUseContext) -> Result<(), String> {
        if Self::action(input) != Some("execute") {
            return Ok(());
        }
        // When explicitly targeting a peer device over Fleet, host-local paths
        // are evaluated on that target device rather than this SSH workspace host.
        if Self::targets_remote_device(Self::target_device(input)) {
            return Ok(());
        }
        let capability_id = Self::capability_id(input).unwrap_or_default();
        let operation_id = Self::operation_id(input).unwrap_or_default();
        let capability = product_capability(capability_id)?;
        let operation = capability
            .operations
            .iter()
            .find(|operation| operation.id == operation_id)
            .ok_or_else(|| format!("Operation {operation_id} is not exposed by {capability_id}"))?;
        validate_operation_argument_scopes(operation, input.get("arguments"), context.is_remote())
    }
}

impl Default for OpenBitFunControlTool {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl Tool for OpenBitFunControlTool {
    fn name(&self) -> &str {
        "OpenBitFunControl"
    }

    async fn description(&self) -> OpenBitFunResult<String> {
        Ok(
            "Control OpenBitFun features, settings, and Fleet peers. Set top-level target on get/configure/execute to control any capability on an online peer (e.g. feature.computer-use, setting.tools.mcp). Use feature.fleet for topology (navigator) and direct remote peer commands/files/Git/PTY/sessions; use built-in tools (ExecCommand/Read/Write) for this device. Prefer direct ops over remote sessions. Use a two-step flow: list or search, then get and follow its schema."
                .to_string(),
        )
    }

    fn short_description(&self) -> String {
        "Discover and control OpenBitFun features, settings, and same-account Fleet devices."
            .to_string()
    }

    fn default_exposure(&self) -> ToolExposure {
        ToolExposure::Deferred
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["action"],
            "x-property-order": [
                "action",
                "target",
                "query",
                "capability_id",
                "item_id",
                "operation_id",
                "arguments",
                "option_id",
                "value_boolean",
                "value_string",
                "value_integer",
                "value_number",
                "value_object",
                "value_array",
                "value_null",
                "cursor",
                "limit"
            ],
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ACTIONS,
                    "description": "Discovery: list/search/get. Control: open/execute/configure. Discover a capability before controlling it."
                },
                "target": {
                    "type": "string",
                    "description": "Optional target runtime device for get/configure/execute ('self'/'local' default for this device, or a peer deviceId, 'device:<id>', or exact device name/alias)."
                },
                "query": {
                    "type": "string",
                    "description": "Chinese or English query for search."
                },
                "capability_id": {
                    "type": "string",
                    "description": "Canonical tool field: copy the returned capabilityId or nextToolCall.capability_id value here."
                },
                "item_id": {
                    "type": "string",
                    "description": "Optional canonical tool field: copy a returned items[].id/itemId here to open an exact subview. Omit it to open the capability root; never copy destination.actionId here."
                },
                "operation_id": {
                    "type": "string",
                    "description": "User-level operations[].id returned by get; required for execute. A destination.actionId is not an operation ID."
                },
                "arguments": {
                    "type": "object",
                    "additionalProperties": true,
                    "description": "Arguments for execute, following the operation input schema returned by get. Omit for operations with no arguments."
                },
                "option_id": {
                    "type": "string",
                    "description": "Canonical tool field: copy a user-level options[].id returned by get; required for configure."
                },
                "value_boolean": {
                    "type": "boolean",
                    "description": "Configure value when get returns valueSchema.type=boolean."
                },
                "value_string": {
                    "type": "string",
                    "description": "Configure value when get returns valueSchema.type=string."
                },
                "value_integer": {
                    "type": "integer",
                    "description": "Configure value when get returns valueSchema.type=integer."
                },
                "value_number": {
                    "type": "number",
                    "description": "Configure value when get returns valueSchema.type=number."
                },
                "value_object": {
                    "type": "object",
                    "additionalProperties": true,
                    "description": "Configure value when get returns valueSchema.type=object."
                },
                "value_array": {
                    "type": "array",
                    "items": {},
                    "description": "Configure value when get returns valueSchema.type=array."
                },
                "value_null": {
                    "type": "boolean",
                    "description": "Set a nullable option to null; pass true."
                },
                "cursor": {
                    "type": "integer",
                    "minimum": 0,
                    "description": "Zero-based list/search cursor."
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 50,
                    "description": "Maximum results per page. Defaults to 50 for list and 20 for search; use nextCursor to continue."
                }
            }
        })
    }

    fn output_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "success": {"type": "boolean"},
                "action": {"type": "string", "enum": ["list", "search", "get", "open", "execute", "configure"]},
                "capabilities": {"type": "array", "items": {"type": "object", "additionalProperties": true}},
                "items": {"type": "array", "items": {"type": "object", "additionalProperties": true}},
                "operations": {"type": "array", "items": {"type": "object", "additionalProperties": true}},
                "options": {"type": "array", "items": {"type": "object", "additionalProperties": true}},
                "count": {"type": "integer"},
                "nextCursor": {"anyOf": [{"type": "integer"}, {"type": "null"}]},
                "capabilityId": {"type": "string"},
                "capability": {"type": "object", "additionalProperties": true},
                "toolInput": {"type": "object", "additionalProperties": true},
                "nextToolCalls": {"type": "object", "additionalProperties": true},
                "idNamespaceRules": {"type": "object", "additionalProperties": true},
                "value": {},
                "result": {},
                "message": {"type": "string"}
            },
            "additionalProperties": true
        })
    }

    async fn is_available_in_context(&self, _context: Option<&ToolUseContext>) -> bool {
        openbitfun_product_domains::product_control::catalog().is_ok()
    }

    fn is_readonly(&self) -> bool {
        false
    }

    fn is_concurrency_safe(&self, input: Option<&Value>) -> bool {
        let Some(input) = input else {
            return false;
        };
        match Self::action(input) {
            Some("list" | "search" | "get") => true,
            Some("execute") => Self::operation_is_readonly(input),
            _ => false,
        }
    }

    fn permission_intents(
        &self,
        input: &Value,
        _context: &ToolUseContext,
    ) -> OpenBitFunResult<Vec<PermissionIntent>> {
        let action = Self::action(input).unwrap_or("<missing-action>");
        if matches!(action, "list" | "search" | "get") {
            return Ok(Vec::new());
        }
        if action == "execute" && Self::operation_is_readonly(input) {
            return Ok(Vec::new());
        }
        let capability_id = Self::capability_id(input)
            .filter(|value| !value.is_empty())
            .unwrap_or("<missing-capability-id>");
        let target = match action {
            "execute" => Self::operation_id(input)
                .filter(|value| !value.is_empty())
                .map(|value| format!("{capability_id}:{value}"))
                .unwrap_or_else(|| capability_id.to_string()),
            "configure" => Self::option_id(input)
                .filter(|value| !value.is_empty())
                .map(|value| format!("{capability_id}:{value}"))
                .unwrap_or_else(|| capability_id.to_string()),
            "open" => Self::item_id(input)
                .filter(|value| !value.is_empty())
                .map(|value| format!("{capability_id}:{value}"))
                .unwrap_or_else(|| capability_id.to_string()),
            _ => capability_id.to_string(),
        };
        let scoped_target = match Self::target_device(input) {
            Some(device) if Self::targets_remote_device(Some(device)) => {
                format!("{device}/{target}")
            }
            _ => target,
        };
        Ok(vec![PermissionIntent::new(
            "openbitfun_control",
            vec![format!("{action}:{scoped_target}")],
        )])
    }

    async fn validate_input(
        &self,
        input: &Value,
        context: Option<&ToolUseContext>,
    ) -> ValidationResult {
        let invalid = |message: &str| ValidationResult {
            result: false,
            message: Some(message.to_string()),
            error_code: None,
            meta: None,
        };
        if !input.is_object() {
            return invalid("Input must be an object.");
        }
        if let Err(error) = Self::validate_input_aliases(input) {
            return invalid(&error);
        }
        let Some(action) = Self::action(input) else {
            return invalid("action is required.");
        };
        if !ACTIONS.contains(&action) {
            return invalid(
                "action must be one of list, search, get, open, execute, or configure.",
            );
        }
        if let Some(raw_target) = input.get("target") {
            let Some(target) = raw_target.as_str().map(str::trim).filter(|v| !v.is_empty()) else {
                return invalid("target must be a non-empty string when provided.");
            };
            if Self::targets_remote_device(Some(target))
                && !matches!(action, "get" | "configure" | "execute")
            {
                return invalid(
                    "remote target is only supported for get, configure, and execute; omit target for list/search/open.",
                );
            }
            if Self::targets_remote_device(Some(target))
                && action == "execute"
                && Self::capability_id(input)
                    == Some(openbitfun_product_domains::fleet_control::FLEET_CONTROL_CAPABILITY)
            {
                return invalid(
                    "feature.fleet already orchestrates remote devices from this controller; omit top-level target and pass target inside arguments instead.",
                );
            }
        }
        if action == "search"
            && !input
                .get("query")
                .and_then(Value::as_str)
                .is_some_and(|query| !query.trim().is_empty())
        {
            return invalid("query is required for search.");
        }
        if Self::requires_capability_id(action)
            && !Self::capability_id(input).is_some_and(|id| !id.is_empty())
        {
            return invalid(
                "capability_id is required for get, open, execute, and configure (capabilityId is accepted as a compatibility alias).",
            );
        }
        if Self::aliased_field(input, "item_id", "itemId").is_some_and(|value| {
            !value
                .as_str()
                .is_some_and(|item_id| !item_id.trim().is_empty())
        }) {
            return invalid("item_id must be a non-empty string when provided.");
        }
        if action == "execute" && !Self::operation_id(input).is_some_and(|id| !id.is_empty()) {
            return invalid("operation_id is required for execute.");
        }
        if input
            .get("arguments")
            .is_some_and(|arguments| !arguments.is_object())
        {
            return invalid("arguments must be an object when provided.");
        }
        if action == "configure" && !Self::option_id(input).is_some_and(|id| !id.is_empty()) {
            return invalid("option_id is required for configure.");
        }
        let configure_value = if action == "configure" {
            match Self::configure_value(input) {
                Ok(Some(value)) => Some(value),
                Ok(None) => {
                    return invalid("Exactly one typed value field is required for configure.")
                }
                Err(error) => return invalid(&error),
            }
        } else {
            None
        };
        if action != "configure" {
            match Self::configure_value(input) {
                Ok(None) => {}
                Ok(Some(_)) => return invalid("Typed value fields are only valid for configure."),
                Err(error) => return invalid(&error),
            }
        }
        if matches!(action, "get" | "open") {
            let capability_id = Self::capability_id(input).unwrap_or_default();
            if action == "open" {
                if let Err(error) = validate_open_target(capability_id, Self::item_id(input)) {
                    let valid_items = product_capability(capability_id)
                        .map(|capability| {
                            capability
                                .items
                                .iter()
                                .map(|item| item.id.as_str())
                                .collect::<Vec<_>>()
                                .join(", ")
                        })
                        .unwrap_or_default();
                    return invalid(&format!(
                        "{error}. Valid item_id values: [{valid_items}]. To open the capability root, call {{\"action\":\"open\",\"capability_id\":\"{capability_id}\"}} and omit item_id. destination.actionId is presentation metadata, not an item_id or operation_id."
                    ));
                }
            } else if product_capability(capability_id).is_err() {
                return invalid("capability_id does not identify a known OpenBitFun capability.");
            }
        }
        if action == "execute" {
            let capability_id = Self::capability_id(input).unwrap_or_default();
            let operation_id = Self::operation_id(input).unwrap_or_default();
            let Ok(capability) = product_capability(capability_id) else {
                return invalid("capability_id does not identify a known OpenBitFun capability.");
            };
            let Some(operation) = capability
                .operations
                .iter()
                .find(|operation| operation.id == operation_id)
            else {
                let valid_operations = capability
                    .operations
                    .iter()
                    .map(|operation| operation.id.as_str())
                    .collect::<Vec<_>>()
                    .join(", ");
                let delegated_tool = capability
                    .agent_control
                    .as_ref()
                    .map(|control| control.tool.as_str())
                    .unwrap_or("none");
                return invalid(&format!(
                    "operation_id is not exposed by this OpenBitFun capability. Valid operation_id values: [{valid_operations}]. The delegated Agent tool is {delegated_tool}. destination.actionId is presentation metadata and cannot be executed as an operation."
                ));
            };
            if let Err(error) =
                validate_operation_arguments(&operation.input_schema, input.get("arguments"))
            {
                return invalid(&error);
            }
        }
        if action == "configure" {
            let capability_id = Self::capability_id(input).unwrap_or_default();
            let option_id = Self::option_id(input).unwrap_or_default();
            let Ok(capability) = product_capability(capability_id) else {
                return invalid("capability_id does not identify a known OpenBitFun capability.");
            };
            let Some(option) = capability
                .options
                .iter()
                .find(|option| option.id == option_id)
            else {
                return invalid("option_id is not exposed by this OpenBitFun setting.");
            };
            if let Some(value) = configure_value.as_ref() {
                if let Err(error) = option.validate_value(value) {
                    return invalid(&error);
                }
            }
        }
        if input
            .get("cursor")
            .is_some_and(|value| value.as_u64().is_none())
        {
            return invalid("cursor must be a non-negative integer when provided.");
        }
        if input.get("limit").is_some_and(|value| {
            value
                .as_u64()
                .is_none_or(|limit| !(1..=50).contains(&limit))
        }) {
            return invalid("limit must be an integer between 1 and 50.");
        }
        if let Some(context) = context {
            if let Err(error) = Self::validate_operation_scope(input, context) {
                return invalid(&error);
            }
        }
        ValidationResult::default()
    }

    async fn call_impl(
        &self,
        input: &Value,
        context: &ToolUseContext,
    ) -> OpenBitFunResult<Vec<ToolResult>> {
        Self::validate_input_aliases(input).map_err(OpenBitFunError::tool)?;
        let action = Self::action(input)
            .ok_or_else(|| OpenBitFunError::tool("action is required".to_string()))?;
        let typed_action = Self::typed_action(action).ok_or_else(|| {
            OpenBitFunError::tool(format!("Unsupported OpenBitFunControl action: {action}"))
        })?;
        Self::validate_operation_scope(input, context).map_err(OpenBitFunError::tool)?;
        let mutating_control = matches!(action, "open" | "configure")
            || (action == "execute" && !Self::operation_is_readonly(input));
        if mutating_control && Self::agent_is_readonly(context) {
            return Err(OpenBitFunError::tool(
                "This read-only agent may discover OpenBitFun features and settings but cannot control them"
                    .to_string(),
            ));
        }

        let target = Self::target_device(input).map(str::to_string);
        let remote_target = Self::targets_remote_device(target.as_deref());
        let mut request = OpenBitFunControlHostRequest {
            action: typed_action,
            target,
            query: input
                .get("query")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string),
            capability_id: Self::capability_id(input)
                .filter(|value| !value.is_empty())
                .map(str::to_string),
            item_id: Self::item_id(input)
                .filter(|value| !value.is_empty())
                .map(str::to_string),
            operation_id: Self::operation_id(input)
                .filter(|value| !value.is_empty())
                .map(str::to_string),
            option_id: Self::option_id(input)
                .filter(|value| !value.is_empty())
                .map(str::to_string),
            arguments: input.get("arguments").cloned(),
            value: if typed_action == ProductControlAction::Configure {
                Self::configure_value(input).map_err(OpenBitFunError::tool)?
            } else {
                None
            },
            cursor: input
                .get("cursor")
                .and_then(Value::as_u64)
                .and_then(|value| usize::try_from(value).ok()),
            limit: input
                .get("limit")
                .and_then(Value::as_u64)
                .and_then(|value| usize::try_from(value).ok()),
            source: ProductControlSource::Agent,
        };

        if request.capability_id.as_deref() == Some("setting.application.appearance") {
            if let Some(value) = request.value.as_mut() {
                let option = request.option_id.as_deref();
                if matches!(option, Some("custom-theme" | "theme-icon")) {
                    self.prepare_skin_icons(
                        value,
                        context,
                        remote_target,
                        option == Some("theme-icon"),
                    )
                    .await?;
                }
                if matches!(option, Some("custom-theme" | "theme-media")) {
                    self.prepare_skin_media(
                        value,
                        context,
                        remote_target,
                        option == Some("theme-media"),
                    )
                    .await?;
                }
            }
        }

        let caller_model_id = (!context.primary_model_facts.model_id.trim().is_empty())
            .then(|| context.primary_model_facts.model_id.trim().to_string());

        let result = with_caller_model_id(caller_model_id, async {
            let result = match typed_action {
                ProductControlAction::List | ProductControlAction::Search => {
                    discover_product_capabilities(&request).map_err(OpenBitFunError::tool)?
                }
                ProductControlAction::Get => {
                    let capability_id = request.capability_id.as_deref().ok_or_else(|| {
                        OpenBitFunError::tool("capability_id is required".to_string())
                    })?;
                    let mut result = if openbitfun_control_host_available() {
                        match invoke_openbitfun_control(request.clone()).await {
                            Ok(result) => result,
                            Err(error) if remote_target => {
                                // Never fall back to local config when targeting a peer device.
                                return Err(OpenBitFunError::tool(error));
                            }
                            Err(error) => {
                                let mut result =
                                    self.inspect_shared_capability(capability_id).await?;
                                if let Some(object) = result.as_object_mut() {
                                    object.insert(
                                        "hostAdapterAvailability".to_string(),
                                        json!({
                                            "status": "degraded",
                                            "reason": error,
                                        }),
                                    );
                                }
                                result
                            }
                        }
                    } else if remote_target {
                        return Err(OpenBitFunError::tool(
                            "remote_target_unavailable: OpenBitFunControl host is unavailable to route to a peer device"
                                .to_string(),
                        ));
                    } else {
                        self.inspect_shared_capability(capability_id).await?
                    };
                    if let Some(object) = result.as_object_mut() {
                        let calls = Self::next_tool_calls(capability_id, object.get("capability").unwrap_or(&Value::Null));
                        object.insert(
                            "toolInput".to_string(),
                            json!({ "capability_id": capability_id }),
                        );
                        object.insert("nextToolCalls".to_string(), calls);
                        object.insert(
                            "idNamespaceRules".to_string(),
                            json!({
                                "destinationActionIdCallable": false,
                                "note": "capability.destination and item.destination are presentation metadata. Use only returned item, operation, and option IDs in their matching OpenBitFunControl fields.",
                            }),
                        );
                    }
                    result
                }
                ProductControlAction::Configure => {
                    if openbitfun_control_host_available() {
                        invoke_openbitfun_control(request)
                            .await
                            .map_err(OpenBitFunError::tool)?
                    } else if remote_target {
                        return Err(OpenBitFunError::tool(
                            "remote_target_unavailable: OpenBitFunControl host is unavailable to route configure to a peer device"
                                .to_string(),
                        ));
                    } else {
                        self.configure_shared_option(&request).await?
                    }
                }
                ProductControlAction::Open | ProductControlAction::Execute => {
                    if !openbitfun_control_host_available() {
                        return Err(OpenBitFunError::tool(Self::headless_unsupported(&request)));
                    }
                    invoke_openbitfun_control(request)
                        .await
                        .map_err(OpenBitFunError::tool)?
                }
            };
            Ok::<Value, OpenBitFunError>(result)
        })
        .await?;

        // Management runs on the requested host (or the CLI daemon). Show
        // bindings from the agent's own NotifyUser route even if that daemon
        // isn't running or the inspected host has no local bots.
        #[cfg(feature = "remote-connect")]
        let result = if Self::capability_id(input) == Some("feature.remote-connect")
            && (typed_action == ProductControlAction::Get
                || (typed_action == ProductControlAction::Execute
                    && Self::operation_id(input) == Some("status")))
        {
            let bots = match crate::service::remote_connect::bot::bot_fleet_port() {
                Some(port) => port.bots().await,
                None => None,
            };
            let mut result = result;
            Self::attach_account_im(&mut result, typed_action, bots.as_ref());
            result
        } else {
            result
        };

        // The model needs the IDs, schemas, availability, and effective values
        // to perform the second step. A prose success summary would hide the
        // structured payload because result_for_assistant is authoritative.
        let mut result = result;
        let images = Self::extract_tool_image_attachments(&mut result);
        let assistant = Self::assistant_payload(&result);
        if images.is_empty() {
            Ok(vec![ToolResult::ok(result, Some(assistant))])
        } else {
            Ok(vec![ToolResult::ok_with_images(
                result,
                Some(assistant),
                images,
            )])
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::PathManager;
    use crate::service::config::ConfigManagerSettings;
    use std::collections::HashMap;

    fn context() -> ToolUseContext {
        ToolUseContext {
            tool_call_id: None,
            agent_type: None,
            session_id: None,
            dialog_turn_id: None,
            workspace: None,
            loaded_deferred_tool_specs: Vec::new(),
            model_client: None,
            primary_model_facts: tool_runtime::context::PrimaryModelFacts::default(),
            custom_data: HashMap::new(),
            computer_use_host: None,
            runtime_tool_restrictions: Default::default(),
            runtime_handles: openbitfun_runtime_ports::ToolRuntimeHandles::default(),
        }
    }

    fn remote_context() -> ToolUseContext {
        let mut context = context();
        context.workspace = Some(crate::agentic::WorkspaceBinding::new_remote(
            None,
            std::path::PathBuf::from("/remote/workspace"),
            "connection-1".to_string(),
            "Remote".to_string(),
            crate::service::remote_ssh::workspace_state::WorkspaceSessionIdentity {
                workspace_kind: openbitfun_core_types::WorkspaceKind::Remote,
                hostname: "remote.example".to_string(),
                logical_workspace_path: "/remote/workspace".to_string(),
                remote_connection_id: Some("connection-1".to_string()),
            },
        ));
        context
    }

    async fn tool_with_temp_config(name: &str) -> (OpenBitFunControlTool, tempfile::TempDir) {
        let dir = tempfile::tempdir().expect("tempdir");
        let path_manager = Arc::new(PathManager::with_user_root_for_tests(dir.path().join(name)));
        let config_service = Arc::new(
            ConfigService::with_settings(ConfigManagerSettings {
                path_manager: Some(path_manager),
                auto_save: true,
                backup_count: 0,
            })
            .await
            .expect("config service"),
        );
        (
            OpenBitFunControlTool::with_config_service(config_service),
            dir,
        )
    }

    #[tokio::test]
    async fn description_keeps_the_catalog_out_of_the_prompt() {
        let description = OpenBitFunControlTool::new().description().await.unwrap();
        assert!(description.contains("two-step"));
        assert!(description.contains("list"));
        assert!(description.contains("search"));
        assert!(description.contains("get"));
        assert!(!description.contains("get_configs"));
        assert!(description.len() < 600);

        let schema = OpenBitFunControlTool::new().input_schema();
        assert_eq!(schema["properties"]["value_boolean"]["type"], "boolean");
        assert_eq!(schema["properties"]["value_integer"]["type"], "integer");
        assert_eq!(schema["properties"]["value_null"]["type"], "boolean");
        assert!(schema["properties"]["value_null"].get("enum").is_none());
        assert!(schema["properties"].get("value").is_none());
    }

    #[test]
    fn null_value_requires_true() {
        assert_eq!(
            OpenBitFunControlTool::configure_value(&json!({ "value_null": true })),
            Ok(Some(Value::Null))
        );
        for value in [json!(false), json!(null), json!("true"), json!(1)] {
            assert_eq!(
                OpenBitFunControlTool::configure_value(&json!({ "value_null": value })),
                Err("value_null must be true when used".to_string())
            );
        }
    }

    #[cfg(feature = "remote-connect")]
    #[tokio::test]
    async fn remote_connect_get_includes_account_scope_in_the_agent_payload() {
        let (tool, _temp) = tool_with_temp_config("account-im").await;
        let results = tool
            .call_impl(
                &json!({"action": "get", "capability_id": "feature.remote-connect"}),
                &remote_context(),
            )
            .await
            .unwrap();
        let ToolResult::Result {
            result_for_assistant: Some(text),
            ..
        } = &results[0]
        else {
            panic!("expected a structured Remote Connect result");
        };
        let visible: Value = serde_json::from_str(text).unwrap();
        let status = &visible["remoteConnect"];
        assert!(status["accountIm"]["boundChannels"].is_array());
        assert!(status["botsScope"]
            .as_str()
            .unwrap()
            .contains("Executing device only"));
    }

    #[cfg(feature = "remote-connect")]
    #[test]
    fn remote_connect_status_shows_remote_bindings_even_when_local_bots_are_unpaired() {
        use openbitfun_product_domains::fleet::{
            project_fleet_bots, BotNotificationAvailability, FleetBotChannel, FleetBotState,
            FleetDeviceFacts, FleetDeviceInput, FleetDeviceState, FleetDigest, FleetHostKind,
            CANONICAL_BOT_TYPES,
        };
        let device = FleetDeviceFacts {
            device_id: "private-id".into(),
            name: "Remote CLI".into(),
            host_kind: FleetHostKind::Cli,
            state: FleetDeviceState::Online,
            ..Default::default()
        };
        let listening = |kind: &str, availability| FleetBotChannel {
            bot_type: kind.into(),
            state: FleetBotState::Listening,
            configured: true,
            enabled: true,
            listener_running: true,
            paired: true,
            agent_notification: availability,
            pairing_code: Some("private-code".into()),
            chat_id: Some("private-chat".into()),
            bound_session_id: Some("private-session".into()),
            last_error: Some("private-provider-error".into()),
            ..Default::default()
        };
        let digest = FleetDigest {
            bots: Some(vec![
                listening(
                    "weixin",
                    BotNotificationAvailability::WeixinWindow {
                        last_inbound_ms: chrono::Utc::now().timestamp_millis(),
                    },
                ),
                listening("feishu", BotNotificationAvailability::Ready),
            ]),
            ..Default::default()
        };
        let view = project_fleet_bots(
            1,
            &[FleetDeviceInput {
                facts: &device,
                partition: Some(&digest),
                changed_revision: 1,
            }],
            &[],
            None,
        );
        let local: Vec<_> = CANONICAL_BOT_TYPES
            .iter()
            .map(|method| json!({"method": method, "paired": false}))
            .collect();
        let mut get = json!({"remoteConnect": {"host":{"kind":"desktop"}, "bots": local}});
        OpenBitFunControlTool::attach_account_im(&mut get, ProductControlAction::Get, Some(&view));
        let result = &get["remoteConnect"];
        assert_eq!(result["bots"], json!(local));
        assert_eq!(result["accountIm"]["status"], "ready");
        assert_eq!(result["accountIm"]["preferredChannel"], "feishu");
        let bindings = result["accountIm"]["boundChannels"].as_array().unwrap();
        assert_eq!(bindings.len(), 2);
        for method in ["weixin", "feishu"] {
            let binding = bindings.iter().find(|row| row["method"] == method).unwrap();
            assert_eq!(binding["deviceName"], "Remote CLI");
            assert_eq!(binding["notification"], "ready");
        }
        assert!(!result.to_string().contains("private-"));
        let mut cli = json!({"daemonRunning":false, "state":"unavailable"});
        OpenBitFunControlTool::attach_account_im(
            &mut cli,
            ProductControlAction::Execute,
            Some(&view),
        );
        assert_eq!(cli["accountIm"], result["accountIm"]);
        assert_eq!(cli["daemonRunning"], false);

        let mut unknown = json!({"bots":local});
        OpenBitFunControlTool::attach_account_im(&mut unknown, ProductControlAction::Execute, None);
        assert_eq!(unknown["accountIm"]["status"], "incomplete");
    }

    #[tokio::test]
    async fn remote_connect_management_preserves_permissions_and_remote_path_scope() {
        let tool = OpenBitFunControlTool::new();
        let status = json!({"action":"execute", "capability_id":"feature.remote-connect", "operation_id":"status"});
        assert!(tool.validate_input(&status, Some(&context())).await.result);
        assert!(tool
            .permission_intents(&status, &context())
            .unwrap()
            .is_empty());
        let start = json!({"action":"execute", "capability_id":"feature.remote-connect", "operation_id":"start", "arguments":{"method":"weixin"}});
        assert!(
            tool.validate_input(&start, Some(&remote_context()))
                .await
                .result
        );
        assert!(!tool
            .permission_intents(&start, &context())
            .unwrap()
            .is_empty());
        let credential_file = json!({"action":"execute", "capability_id":"feature.remote-connect", "operation_id":"configure-bot", "arguments":{"method":"telegram", "credentialsFile":"/host/private.json"}});
        assert!(
            tool.validate_input(&credential_file, Some(&context()))
                .await
                .result
        );
        let remote = tool
            .validate_input(&credential_file, Some(&remote_context()))
            .await;
        assert!(!remote.result);
        assert!(remote
            .message
            .unwrap()
            .contains("local OpenBitFun product-host path"));
    }

    #[tokio::test]
    async fn validates_the_discover_then_execute_contract() {
        let tool = OpenBitFunControlTool::new();
        assert!(
            tool.validate_input(&json!({ "action": "list" }), None)
                .await
                .result
        );
        assert!(
            !tool
                .validate_input(&json!({ "action": "search" }), None)
                .await
                .result
        );
        assert!(
            !tool
                .validate_input(&json!({ "action": "execute" }), None)
                .await
                .result
        );
        assert!(
            tool.validate_input(
                &json!({
                    "action": "execute",
                    "capability_id": "feature.ai-assistant",
                    "operation_id": "new-session"
                }),
                None,
            )
            .await
            .result
        );
        assert!(
            tool.validate_input(
                &json!({
                    "action": "configure",
                    "capabilityId": "setting.tools.execution",
                    "optionId": "deferred-tool-loading",
                    "value_boolean": false
                }),
                None,
            )
            .await
            .result
        );
        assert!(
            !tool
                .validate_input(
                    &json!({
                        "action": "get",
                        "capability_id": "setting.tools.execution",
                        "capabilityId": "feature.ai-assistant"
                    }),
                    None,
                )
                .await
                .result
        );
        assert!(
            tool.validate_input(
                &json!({
                    "action": "configure",
                    "capability_id": "setting.application.general",
                    "option_id": "auto-update",
                    "value": false
                }),
                None,
            )
            .await
            .result
        );
        assert!(
            !tool
                .validate_input(
                    &json!({
                        "action": "execute",
                        "capability_id": "setting.application.pet",
                        "operation_id": "use-pet",
                        "arguments": {}
                    }),
                    None,
                )
                .await
                .result
        );
        assert!(
            !tool
                .validate_input(
                    &json!({
                        "action": "open",
                        "capability_id": "setting.application.input",
                        "item_id": "removed-setting-row"
                    }),
                    None,
                )
                .await
                .result
        );
        assert!(
            !tool
                .validate_input(
                    &json!({
                        "action": "configure",
                        "capability_id": "setting.application.pet",
                        "option_id": "display-mode",
                        "value": "floating"
                    }),
                    None,
                )
                .await
                .result
        );
    }

    #[tokio::test]
    async fn invalid_presentation_ids_return_an_exact_recovery_call() {
        let tool = OpenBitFunControlTool::new();
        let invalid_item = tool
            .validate_input(
                &json!({
                    "action": "open",
                    "capability_id": "feature.browser",
                    "item_id": "surface.browser.open",
                }),
                None,
            )
            .await;
        assert!(!invalid_item.result);
        let item_message = invalid_item.message.unwrap_or_default();
        assert!(item_message.contains("omit item_id"));
        assert!(item_message.contains("\"capability_id\":\"feature.browser\""));
        assert!(item_message.contains("presentation metadata"));

        let invalid_operation = tool
            .validate_input(
                &json!({
                    "action": "execute",
                    "capability_id": "feature.browser",
                    "operation_id": "surface.browser.open",
                }),
                None,
            )
            .await;
        assert!(!invalid_operation.result);
        let operation_message = invalid_operation.message.unwrap_or_default();
        assert!(operation_message.contains("Valid operation_id values: []"));
        assert!(operation_message.contains("ControlHub"));
        assert!(operation_message.contains("cannot be executed as an operation"));
    }

    #[tokio::test]
    async fn discovery_payload_exposes_ids_to_the_model() {
        let tool = OpenBitFunControlTool::new();
        let results = tool
            .call_impl(
                &json!({
                    "action": "search",
                    "query": "延迟加载工具 deferred tool loading",
                    "limit": 20
                }),
                &context(),
            )
            .await
            .unwrap();
        let ToolResult::Result {
            data,
            result_for_assistant,
            ..
        } = &results[0]
        else {
            panic!("expected a structured product-control result");
        };
        assert!(data["items"].as_array().is_some_and(|items| items
            .iter()
            .any(|item| item["id"] == "setting.tools.execution")));
        let execution = data["items"]
            .as_array()
            .and_then(|items| {
                items
                    .iter()
                    .find(|item| item["capabilityId"] == "setting.tools.execution")
            })
            .expect("execution capability result");
        assert_eq!(execution["nextAction"]["action"], "get");
        assert_eq!(
            execution["nextAction"]["capabilityId"],
            "setting.tools.execution"
        );
        assert_eq!(execution["nextToolCall"]["action"], "get");
        assert_eq!(
            execution["nextToolCall"]["capability_id"],
            "setting.tools.execution"
        );
        let matched_item = execution["matchedItems"]
            .as_array()
            .and_then(|items| items.iter().find(|item| item["itemId"] == "deferred-tools"))
            .expect("deferred-tools match");
        assert_eq!(matched_item["capabilityId"], "setting.tools.execution");
        let assistant = result_for_assistant.as_deref().unwrap();
        assert!(assistant.contains("capabilityId"));
        assert!(assistant.contains("capability_id"));
        assert!(assistant.contains("itemId"));
        assert!(assistant.contains("setting.tools.execution"));
        assert!(assistant.contains("deferred-tools"));
        assert!(!assistant.contains("returned 1 item(s)"));
    }

    #[tokio::test]
    async fn headless_tool_configures_and_reads_back_shared_product_config() {
        assert!(!openbitfun_control_host_available());
        let (tool, _dir) = tool_with_temp_config("openbitfun-control-tool-round-trip").await;

        let configured = tool
            .call_impl(
                &json!({
                    "action": "configure",
                    "capabilityId": "setting.tools.execution",
                    "optionId": "deferred-tool-loading",
                    "value_boolean": false
                }),
                &context(),
            )
            .await
            .unwrap();
        let ToolResult::Result {
            data,
            result_for_assistant,
            ..
        } = &configured[0]
        else {
            panic!("expected a structured product-control result");
        };
        assert_eq!(data["effectiveValue"], false);
        assert_eq!(data["adapter"], "shared-config");
        assert!(result_for_assistant
            .as_deref()
            .is_some_and(|assistant| assistant.contains("effectiveValue")));

        let inspected = tool
            .call_impl(
                &json!({
                    "action": "get",
                    "capability_id": "setting.tools.execution"
                }),
                &context(),
            )
            .await
            .unwrap();
        let ToolResult::Result {
            data,
            result_for_assistant,
            ..
        } = &inspected[0]
        else {
            panic!("expected a structured product-control result");
        };
        assert_eq!(data["currentOptionValues"]["deferred-tool-loading"], false);
        assert_eq!(data["controlAvailability"]["adapter"], "shared-config");
        assert_eq!(
            data["toolInput"]["capability_id"],
            "setting.tools.execution"
        );
        let assistant = result_for_assistant.as_deref().unwrap();
        assert!(assistant.contains("deferred-tool-loading"));
        assert!(assistant.contains("currentOptionValues"));
    }

    #[test]
    fn older_peer_discovery_only_suggests_supported_appearance_options() {
        let calls = OpenBitFunControlTool::next_tool_calls(
            "setting.application.appearance",
            &json!({
                "options": [{"id":"theme"},{"id":"language"}]
            }),
        );
        assert_eq!(calls["validOptionIds"], json!(["theme", "language"]));
    }

    #[tokio::test]
    async fn sensitive_https_media_are_rejected_before_fleet_forwarding() {
        let tool = OpenBitFunControlTool::new();
        let context = remote_context();
        for pane in ["navigation", "auxiliary"] {
            let mut seed = json!({
                "name": "Signal", "scheme": "dark", "background": "#121212", "accent": "#ffee22",
                "skin": {pane: {"media": {"kind":"image","src":"https://example.org/sky.png"}}}
            });
            tool.prepare_skin_media(&mut seed, &context, true, false)
                .await
                .unwrap();
            for src in [
                "https://user:pass@example.org/a",
                "https://example.org/b?token=private",
            ] {
                seed["skin"][pane]["media"]["src"] = json!(src);
                assert!(tool
                    .prepare_skin_media(&mut seed, &context, true, false)
                    .await
                    .is_err());
            }
        }
    }

    #[tokio::test]
    async fn custom_theme_draws_and_imports_icons_on_the_executing_device() {
        let (tool, dir) = tool_with_temp_config("skin-icons").await;
        let mut context = remote_context();
        context.workspace.as_mut().unwrap().workspace_id = Some("work".into());
        context.agent_type = Some("Claw".into());
        context
            .custom_data
            .insert("__openbitfun_test_runtime_root".into(), json!(dir.path()));
        let upload = dir.path().join("attachments/icon-1");
        tokio::fs::create_dir_all(&upload).await.unwrap();
        let path = upload.join("mark.svg");
        tokio::fs::write(&path, r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 12L12 4L20 12Z"/></svg>"#).await.unwrap();
        let uri = "openbitfun://runtime/work/attachments/icon-1/mark.svg";
        let mut input = json!({
            "action":"configure","capability_id":"setting.application.appearance","option_id":"custom-theme",
            "value_object":{"name":"Ink","scheme":"dark","background":"#141415","accent":"#ffee23",
                "skin":{"icons":{"settings":{"path":"M4 12L12 4L20 12Z"}}, "navigation":{"icons":{"plus":{"src":uri}}}}}
        });
        let mut peer = input.clone();
        peer["target"] = json!("elsewhere");
        assert!(tool.call_impl(&peer, &context).await.is_err());
        for invalid in [
            path.display().to_string(),
            uri.replace("/work/", "/other/"),
            uri.replace("attachments", "secrets"),
            "https://example.org/mark.svg".into(),
        ] {
            let mut invalid_input = input.clone();
            invalid_input["value_object"]["skin"]["navigation"]["icons"]["plus"]["src"] =
                json!(invalid);
            assert!(tool.call_impl(&invalid_input, &context).await.is_err());
        }
        assert!(tool.validate_input(&input, Some(&context)).await.result);
        let result = tool.call_impl(&input, &context).await.unwrap();
        let ToolResult::Result { data, .. } = &result[0] else {
            panic!("expected theme")
        };
        let saved = &data["effectiveValue"];
        assert!(saved["skin"]["navigation"]["icons"]["plus"]["src"]
            .as_str()
            .unwrap()
            .starts_with("skin-icon:"));
        assert!(!saved.to_string().contains(uri));
        input["option_id"] = json!("theme-icon");
        input["value_object"] =
            json!({"id":saved["id"],"region":"session","name":"settings","icon":{"src":uri}});
        let edit = tool.call_impl(&input, &context).await.unwrap();
        let ToolResult::Result { data, .. } = &edit[0] else {
            panic!("expected icon edit")
        };
        let next = &data["effectiveValue"]["themeId"];
        assert_ne!(next, &saved["id"]);
        input["value_object"] =
            json!({"id":next,"region":"session","name":"settings","clear":true});
        tool.call_impl(&input, &context).await.unwrap();
        let result = tool
            .call_impl(
                &json!({"action":"get","capability_id":"setting.application.appearance"}),
                &context,
            )
            .await
            .unwrap();
        let ToolResult::Result { data, .. } = &result[0] else {
            panic!("expected updated catalog")
        };
        let skin = &data["currentOptionValues"]["custom-theme"]["skin"];
        assert!(skin["icons"]["settings"].is_null());
        assert_eq!(
            skin["navigation"]["icons"],
            saved["skin"]["navigation"]["icons"]
        );
    }

    #[tokio::test]
    async fn staged_skin_video_is_scoped_to_the_executing_workspace() {
        let (tool, dir) = tool_with_temp_config("skin-video").await;
        let mut context = remote_context();
        context.workspace.as_mut().unwrap().workspace_id = Some("work".into());
        context.agent_type = Some("Claw".into());
        context
            .custom_data
            .insert("__openbitfun_test_runtime_root".into(), json!(dir.path()));
        let upload = dir.path().join("attachments/test-1");
        tokio::fs::create_dir_all(&upload).await.unwrap();
        let video = b"\x1a\x45\xdf\xa3\x87\x42\x82\x84webm\x18\x53\x80\x67\xff\x16\x54\xae\x6b\x8c\xae\x8a\x83\x81\x01\x86\x85V_VP9\x1f\x43\xb6\x75\x87\xa3\x85\x81\0\0\x80\x01";
        let path = upload.join("loop.webm");
        tokio::fs::write(&path, video).await.unwrap();
        let uri = "openbitfun://runtime/work/attachments/test-1/loop.webm";
        let mut input = json!({
            "action":"configure","capability_id":"setting.application.appearance","option_id":"custom-theme",
            "value_object":{"name":"Loop","scheme":"dark","background":"#141415","accent":"#ffee23",
                "skin":{"workspaceMedia":{"kind":"video","src":uri}}}
        });
        let mut peer = input.clone();
        peer["target"] = json!("peer-device");
        assert!(tool.call_impl(&peer, &context).await.is_err());
        for invalid in [
            path.display().to_string(),
            uri.replace("/work/", "/elsewhere/"),
            uri.replace("/test-1/", "/test-1/../"),
            uri.replace("/attachments/", "/secrets/"),
            format!("skin-video:{}", "0".repeat(64)),
        ] {
            input["value_object"]["skin"]["workspaceMedia"]["src"] = json!(invalid);
            assert!(tool.call_impl(&input, &context).await.is_err());
        }
        input["value_object"]["skin"]["workspaceMedia"]["src"] = json!(uri);
        let result = tool.call_impl(&input, &context).await.unwrap();
        let ToolResult::Result { data, .. } = &result[0] else {
            panic!("expected a theme")
        };
        let value = &data["effectiveValue"];
        assert!(value["skin"]["workspaceMedia"]["src"]
            .as_str()
            .unwrap()
            .starts_with("skin-video:"));
        assert!(!data.to_string().contains(uri));
        input["option_id"] = json!("theme-media");
        input["value_object"] = json!({"id":value["id"],"region":"workspace","clear":true});
        let cleared = tool.call_impl(&input, &context).await.unwrap();
        let ToolResult::Result { data, .. } = &cleared[0] else {
            panic!("expected an edit")
        };
        let edited = &data["effectiveValue"]["themeId"];
        assert_ne!(edited, &value["id"]);
        input["value_object"] =
            json!({"id":edited,"region":"workspace","media":{"kind":"video","src":uri}});
        let restored = tool.call_impl(&input, &context).await.unwrap();
        let ToolResult::Result { data, .. } = &restored[0] else {
            panic!("expected an edit")
        };
        assert_eq!(data["effectiveValue"]["id"], value["id"]);
    }

    #[tokio::test]
    async fn skin_from_uploaded_image_only_persists_a_host_owned_reference() {
        use crate::agentic::image_analysis::attachments;
        let (tool, dir) = tool_with_temp_config("skin-control").await;
        let mut context = remote_context();
        context.agent_type = Some("Claw".into());
        context.session_id = Some("skin-test".into());
        context
            .custom_data
            .insert("__openbitfun_test_runtime_root".into(), json!(dir.path()));
        let mut images = [attachments::test_image()];
        attachments::prepare_inline_image_attachments(&mut images, &context)
            .await
            .unwrap();
        let upload = images[0].image_path.as_deref().unwrap();
        let mut input = json!({
            "action":"configure","capability_id":"setting.application.appearance","option_id":"custom-theme",
            "value_object":{"name":"Signal","scheme":"dark","background":"#141415","accent":"#ffee23",
                "skin":{"buttonShape":"cut","pattern":"grid","stripes":true,"motion":"scan",
                    "media":{"kind":"image","src":upload},
                    "navigation":{"selection":"#f4ef19","selectedShape":"cut","media":{"kind":"image","src":upload}},
                    "auxiliary":{"background":"#152733","glass":true,"pattern":"dots","media":{"kind":"image","src":upload}}}}
        });
        assert!(tool.validate_input(&input, Some(&context)).await.result);
        let mut forwarded = input.clone();
        forwarded["target"] = json!("peer-device");
        assert!(tool.call_impl(&forwarded, &context).await.is_err());
        let result = tool.call_impl(&input, &context).await.unwrap();
        let ToolResult::Result { data, .. } = &result[0] else {
            panic!("expected skin result")
        };
        let src = data["effectiveValue"]["skin"]["media"]["src"]
            .as_str()
            .unwrap();
        assert!(src.starts_with("skin-image:"));
        assert!(!data.to_string().contains(upload));
        for pane in ["navigation", "auxiliary"] {
            assert_eq!(data["effectiveValue"]["skin"][pane]["media"]["src"], src);
        }
        let get = json!({"action":"get","capability_id":"setting.application.appearance"});
        let inspected = tool.call_impl(&get, &context).await.unwrap();
        let ToolResult::Result { data, .. } = &inspected[0] else {
            panic!("expected appearance options")
        };
        assert_eq!(
            data["currentOptionValues"]["custom-theme"]["skin"]["media"]["src"],
            src
        );
        assert!(!data.to_string().contains("data:image/"));
        let same = &mut input["value_object"]["skin"];
        same["media"]["src"] = json!(src);
        same["motion"] = json!("pulse");
        assert!(tool.call_impl(&input, &context).await.is_ok());
        let mut invalid_pane = input.clone();
        invalid_pane["value_object"]["skin"]["auxiliary"]["media"]["src"] =
            json!(format!("skin-image:{}", "0".repeat(64)));
        assert!(tool.call_impl(&invalid_pane, &context).await.is_err());
        invalid_pane["value_object"]["skin"]["navigation"]["media"]["src"] =
            json!("file:///private");
        assert!(tool.call_impl(&invalid_pane, &context).await.is_err());
        let mut only_panes = input.clone();
        only_panes["value_object"]["skin"]
            .as_object_mut()
            .unwrap()
            .remove("media");
        only_panes["target"] = json!("peer-device");
        assert!(tool.call_impl(&only_panes, &context).await.is_err());
        for invalid in [
            "/tmp/private.png".to_string(),
            format!("skin-image:{}", "0".repeat(64)),
            "https://user:pass@example.org/hidden.png".to_string(),
        ] {
            input["value_object"]["skin"]["media"]["src"] = json!(invalid);
            assert!(tool.call_impl(&input, &context).await.is_err());
        }
        input["value_object"]["skin"]["media"] =
            json!({"kind":"video","src":"https://example.org/sky.mp4"});
        assert!(tool.call_impl(&input, &context).await.is_ok());
        input["value_object"]["skin"]["style"] = json!("background: url(file:///private)");
        assert!(!tool.validate_input(&input, Some(&context)).await.result);
    }

    #[tokio::test]
    async fn custom_theme_uses_the_configure_permission_and_executing_host_catalog() {
        let (tool, _dir) = tool_with_temp_config("theme-control-tool").await;
        let mut input = json!({
            "action":"configure", "capability_id":"setting.application.appearance",
            "option_id":"custom-theme", "value_object": {
                "name":"Forest", "scheme":"light", "background":"#f3fff0", "accent":"#195437",
                "skin":{"controls":{"menu":{"background":"#112233","shape":"cut"},
                    "menuItem":{"hover":"#228844","selection":"#FAE612","selectedShape":"pill"}}}
            }
        });
        let mut context = remote_context();
        context.agent_type = Some("Claw".into());
        assert!(tool.validate_input(&input, Some(&context)).await.result);
        assert!(!tool
            .permission_intents(&input, &context)
            .unwrap()
            .is_empty());
        let result = tool.call_impl(&input, &context).await.unwrap();
        let ToolResult::Result { data, .. } = &result[0] else {
            panic!("expected applied theme")
        };
        let id = &data["effectiveValue"]["id"];
        assert!(id.as_str().unwrap().starts_with("custom-"));
        let inspect = json!({"action": "get", "capability_id": "setting.application.appearance"});
        let result = tool.call_impl(&inspect, &context).await.unwrap();
        let ToolResult::Result {
            data,
            result_for_assistant: Some(response),
            ..
        } = &result[0]
        else {
            panic!("expected inspected themes")
        };
        assert_eq!(data["currentOptionValues"]["theme"], *id);
        // Refinements reuse the original inputs, never the generated text colors.
        assert_eq!(
            data["currentOptionValues"]["custom-theme"]["skin"]["controls"],
            input["value_object"]["skin"]["controls"]
        );
        assert_eq!(data["customThemes"][0]["name"], "Forest");
        assert!(data["nextToolCalls"]["validOptionIds"]
            .as_array()
            .unwrap()
            .contains(&json!("custom-theme")));
        let options = data["capability"]["options"].as_array().unwrap();
        let create = options
            .iter()
            .find(|option| option["id"] == "custom-theme")
            .unwrap();
        assert_eq!(create["valueSchema"]["properties"]["id"]["type"], "string");
        let model: Value = serde_json::from_str(response).unwrap();
        assert_eq!(model["currentOptionValues"], data["currentOptionValues"]);
        let schema = &model["capability"]["options"]
            .as_array()
            .unwrap()
            .iter()
            .find(|option| option["id"] == "custom-theme")
            .unwrap()["valueSchema"];
        let path = "/properties/skin/properties/controls/properties";
        let slots = schema.pointer(path).unwrap().as_object().unwrap();
        let full = create["valueSchema"]
            .pointer(path)
            .unwrap()
            .as_object()
            .unwrap();
        assert_eq!(slots.len(), full.len());
        for (slot, value) in slots {
            let style = value["$ref"]
                .as_str()
                .map(|reference| {
                    schema
                        .pointer(reference.strip_prefix('#').unwrap())
                        .unwrap()
                })
                .unwrap_or(value);
            assert_eq!(style, &full[slot]);
        }
        for region in ["navigation", "auxiliary"] {
            let path = format!("/properties/skin/properties/{region}/properties/icons");
            let reference = schema.pointer(&path).unwrap()["$ref"].as_str().unwrap();
            assert_eq!(
                schema.pointer(reference.strip_prefix('#').unwrap()),
                create["valueSchema"].pointer(&path)
            );
        }
        assert!(response.len() < data.to_string().len());
        input["value_object"] = data["currentOptionValues"]["custom-theme"].clone();
        assert!(tool.validate_input(&input, Some(&context)).await.result);
        let unchanged = tool.call_impl(&input, &context).await.unwrap();
        let ToolResult::Result { data: saved, .. } = &unchanged[0] else {
            panic!("expected editable theme")
        };
        assert_eq!(saved["effectiveValue"], input["value_object"]);
        let controls = &create["valueSchema"]["properties"]["skin"]["properties"]["controls"];
        assert_eq!(controls["additionalProperties"], false);
        assert_eq!(
            controls["properties"]["menuItem"]["properties"]["fillOpacity"]["maximum"],
            100
        );
        let theme = options
            .iter()
            .find(|option| option["id"] == "theme")
            .unwrap();
        assert!(theme["valueSchema"]["enum"]
            .as_array()
            .unwrap()
            .contains(id));
        for selection in [json!("system"), id.clone()] {
            let pick = json!({
                "action":"configure", "capability_id":"setting.application.appearance",
                "option_id":"theme", "value_string":selection,
            });
            assert!(tool.validate_input(&pick, Some(&context)).await.result);
            let result = tool.call_impl(&pick, &context).await.unwrap();
            let ToolResult::Result { data, .. } = &result[0] else {
                panic!("expected selected ID")
            };
            assert_eq!(data["effectiveValue"], selection);
        }
        let delete = options
            .iter()
            .find(|option| option["id"] == "delete-custom-theme")
            .unwrap();
        assert_eq!(delete["valueSchema"]["enum"], json!([id]));
        let remove = json!({
            "action":"configure", "capability_id":"setting.application.appearance",
            "option_id":"delete-custom-theme", "value_string":id,
        });
        assert!(tool.validate_input(&remove, Some(&context)).await.result);
        assert!(!tool
            .permission_intents(&remove, &context)
            .unwrap()
            .is_empty());
        let removed = tool.call_impl(&remove, &context).await.unwrap();
        let ToolResult::Result { data, .. } = &removed[0] else {
            panic!("expected deleted theme")
        };
        assert_eq!(
            data["effectiveValue"],
            json!({"id":"openbitfun-light","deletedId":id})
        );
        assert!(tool.call_impl(&remove, &context).await.is_err());
        // A stale read-back must not recreate the deleted theme.
        assert!(tool.call_impl(&input, &context).await.is_err());
        let after = tool.call_impl(&inspect, &context).await.unwrap();
        let ToolResult::Result { data, .. } = &after[0] else {
            panic!("expected updated catalog")
        };
        assert_eq!(data["customThemes"], json!([]));
        assert_eq!(data["currentOptionValues"]["theme"], "openbitfun-light");
        input["value_object"]["css"] = json!("url(file:///tmp/test)");
        assert!(!tool.validate_input(&input, Some(&context)).await.result);
        input["value_object"] = json!({"name":"Incomplete"});
        assert!(!tool.validate_input(&input, Some(&context)).await.result);
    }

    #[tokio::test]
    async fn headless_mutations_reject_invalid_values_and_serialize_concurrent_updates() {
        assert!(!openbitfun_control_host_available());
        let (tool, _dir) = tool_with_temp_config("openbitfun-control-tool-transaction").await;

        let invalid = tool
            .call_impl(
                &json!({
                    "action": "configure",
                    "capability_id": "setting.tools.execution",
                    "option_id": "subagent-max-concurrency",
                    "value_integer": 1000
                }),
                &context(),
            )
            .await
            .unwrap_err();
        assert!(invalid.to_string().contains("value must be at most 32"));

        let first_context = context();
        let second_context = context();
        let first_request = json!({
            "action": "configure",
            "capability_id": "setting.tools.execution",
            "option_id": "subagent-max-concurrency",
            "value_integer": 7
        });
        let second_request = json!({
            "action": "configure",
            "capability_id": "setting.tools.execution",
            "option_id": "subagent-max-concurrency",
            "value_integer": 9
        });
        let (first, second) = tokio::join!(
            tool.call_impl(&first_request, &first_context),
            tool.call_impl(&second_request, &second_context)
        );
        let mut outcomes = [first.unwrap(), second.unwrap()]
            .into_iter()
            .map(|results| match &results[0] {
                ToolResult::Result { data, .. } => (
                    data["revision"].as_u64().unwrap(),
                    data["effectiveValue"].as_u64().unwrap(),
                ),
                _ => panic!("expected product-control result"),
            })
            .collect::<Vec<_>>();
        outcomes.sort_by_key(|(revision, _)| *revision);
        assert_eq!(
            outcomes
                .iter()
                .map(|(revision, _)| *revision)
                .collect::<Vec<_>>(),
            vec![1, 2]
        );

        let inspected = tool
            .call_impl(
                &json!({
                    "action": "get",
                    "capability_id": "setting.tools.execution"
                }),
                &context(),
            )
            .await
            .unwrap();
        let ToolResult::Result { data, .. } = &inspected[0] else {
            panic!("expected a structured product-control result");
        };
        assert_eq!(
            data["currentOptionValues"]["subagent-max-concurrency"],
            outcomes[1].1
        );
        assert_eq!(data["revision"], 2);
    }

    #[test]
    fn discovery_is_permission_free_but_execution_is_scoped() {
        let tool = OpenBitFunControlTool::new();
        assert!(tool
            .permission_intents(&json!({ "action": "search", "query": "theme" }), &context())
            .unwrap()
            .is_empty());
        let intents = tool
            .permission_intents(
                &json!({
                    "action": "configure",
                    "capability_id": "setting.application.general",
                    "option_id": "auto-update",
                    "value": false
                }),
                &context(),
            )
            .unwrap();
        assert_eq!(intents[0].action, "openbitfun_control");
        assert_eq!(
            intents[0].resources,
            vec!["configure:setting.application.general:auto-update"]
        );

        let open_intents = tool
            .permission_intents(
                &json!({
                    "action": "open",
                    "capability_id": "setting.application.shortcuts",
                    "item_id": "shortcut-browser"
                }),
                &context(),
            )
            .unwrap();
        assert_eq!(
            open_intents[0].resources,
            vec!["open:setting.application.shortcuts:shortcut-browser"]
        );

        let read_operation = json!({
            "action": "execute",
            "capability_id": "setting.application.pet",
            "operation_id": "list-pets"
        });
        assert!(OpenBitFunControlTool::operation_is_readonly(
            &read_operation
        ));
        assert!(tool
            .permission_intents(&read_operation, &context())
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn headless_profiles_discover_contracts_and_degrade_control_explicitly() {
        assert!(!openbitfun_control_host_available());
        let tool = OpenBitFunControlTool::new();
        let results = tool
            .call_impl(
                &json!({
                    "action": "get",
                    "capability_id": "setting.application.pet"
                }),
                &context(),
            )
            .await
            .unwrap();
        let ToolResult::Result { data, .. } = &results[0] else {
            panic!("expected a structured product-control result");
        };
        assert_eq!(data["controlAvailability"]["status"], "unavailable");
        assert_eq!(data["controlAvailability"]["contractAvailable"], true);
        assert_eq!(
            data["nextToolCalls"]["openCapabilityRoot"]["action"],
            "open"
        );
        assert_eq!(
            data["nextToolCalls"]["openCapabilityRoot"]["capability_id"],
            "setting.application.pet"
        );
        assert_eq!(
            data["idNamespaceRules"]["destinationActionIdCallable"],
            false
        );

        let error = tool
            .call_impl(
                &json!({
                    "action": "execute",
                    "capability_id": "setting.application.pet",
                    "operation_id": "list-pets"
                }),
                &context(),
            )
            .await
            .unwrap_err();
        assert!(error.to_string().contains("unsupported[profile=headless]"));
    }

    #[tokio::test]
    async fn mcp_control_discovery_exposes_operations_and_headless_execution_refuses() {
        let (tool, _root) = tool_with_temp_config("mcp-control").await;
        let results = tool
            .call_impl(
                &json!({"action":"get", "capability_id":"setting.tools.mcp"}),
                &context(),
            )
            .await
            .unwrap();
        let ToolResult::Result {
            data,
            result_for_assistant,
            ..
        } = &results[0]
        else {
            panic!("structured result");
        };
        assert!(data["nextToolCalls"]["validOperationIds"]
            .as_array()
            .unwrap()
            .contains(&json!("configure-server")));
        assert!(result_for_assistant
            .as_deref()
            .unwrap()
            .contains("expectedFingerprint"));
        let read = json!({"action":"execute", "capability_id":"setting.tools.mcp", "operation_id":"list-servers"});
        assert!(tool
            .permission_intents(&read, &context())
            .unwrap()
            .is_empty());
        assert!(tool
            .call_impl(&read, &context())
            .await
            .unwrap_err()
            .to_string()
            .contains("unsupported[profile=headless]"));
        let write = json!({"action":"execute", "capability_id":"setting.tools.mcp", "operation_id":"configure-server",
            "arguments":{"serverId":"docs", "expectedFingerprint":"observed", "config":{"url":"https://example.test/mcp"}}});
        assert_eq!(
            tool.permission_intents(&write, &context()).unwrap().len(),
            1
        );
        assert!(
            tool.validate_input(&write, Some(&remote_context()))
                .await
                .result
        );
        let mut path_write = write;
        path_write["arguments"]["workingDirectory"] = json!("/remote/workspace");
        assert!(
            !tool
                .validate_input(&path_write, Some(&remote_context()))
                .await
                .result
        );
    }

    #[tokio::test]
    async fn remote_workspaces_reject_product_host_paths_but_allow_stable_ids() {
        let tool = OpenBitFunControlTool::new();
        let path_request = json!({
            "action": "execute",
            "capability_id": "setting.application.pet",
            "operation_id": "use-pet",
            "arguments": { "path": "/remote/workspace/petdex" }
        });
        let remote = remote_context();
        let validation = tool.validate_input(&path_request, Some(&remote)).await;
        assert!(!validation.result);
        assert!(validation
            .message
            .as_deref()
            .is_some_and(|message| message.contains("product-host path")));

        let id_request = json!({
            "action": "execute",
            "capability_id": "setting.application.pet",
            "operation_id": "use-pet",
            "arguments": { "id": "openbitfun" }
        });
        assert!(tool.validate_input(&id_request, Some(&remote)).await.result);
    }

    #[tokio::test]
    async fn rejects_top_level_remote_target_on_feature_fleet_execute() {
        let tool = OpenBitFunControlTool::new();
        let nested = json!({
            "action": "execute",
            "target": "Win Desktop",
            "capability_id": "feature.fleet",
            "operation_id": "run-command",
            "arguments": { "target": "Win Desktop", "command": "echo hi" }
        });
        let validation = tool.validate_input(&nested, None).await;
        assert!(!validation.result);
        assert!(validation
            .message
            .as_deref()
            .is_some_and(|msg| msg.contains("omit top-level target")));
    }

    #[tokio::test]
    async fn appearance_capture_preview_is_readonly_validates_bounds_and_refuses_headless() {
        let (tool, _root) = tool_with_temp_config("appearance-capture-preview").await;
        let get_results = tool
            .call_impl(
                &json!({"action": "get", "capability_id": "setting.application.appearance"}),
                &context(),
            )
            .await
            .unwrap();
        let ToolResult::Result { data, .. } = &get_results[0] else {
            panic!("structured result");
        };
        assert!(data["nextToolCalls"]["validOperationIds"]
            .as_array()
            .unwrap()
            .contains(&json!("capture-preview")));
        assert_eq!(
            data["operationAvailability"]["capture-preview"]["status"],
            "unavailable"
        );

        let execute = json!({
            "action": "execute",
            "capability_id": "setting.application.appearance",
            "operation_id": "capture-preview",
            "arguments": { "maxDimension": 1280 }
        });
        assert!(tool.validate_input(&execute, Some(&context())).await.result);
        assert!(tool.is_concurrency_safe(Some(&execute)));
        assert!(tool
            .permission_intents(&execute, &context())
            .unwrap()
            .is_empty());

        let too_small = json!({
            "action": "execute",
            "capability_id": "setting.application.appearance",
            "operation_id": "capture-preview",
            "arguments": { "maxDimension": 120 }
        });
        assert!(
            !tool
                .validate_input(&too_small, Some(&context()))
                .await
                .result
        );

        let error = tool.call_impl(&execute, &context()).await.unwrap_err();
        assert!(error.to_string().contains("unsupported[profile=headless]"));
    }

    #[test]
    fn extract_tool_image_attachments_strips_base64_from_assistant_payload() {
        let mut payload = json!({
            "capabilityId": "setting.application.appearance",
            "operationId": "capture-preview",
            "executed": true,
            "width": 1280,
            "height": 800,
            "toolImageAttachments": [
                { "mimeType": "image/png", "dataBase64": "iVBORw0KGgo=" },
                { "mimeType": "text/plain", "dataBase64": "ignored" },
                { "mimeType": "image/png", "dataBase64": "" }
            ]
        });

        let images = OpenBitFunControlTool::extract_tool_image_attachments(&mut payload);
        assert_eq!(images.len(), 1);
        assert_eq!(images[0].mime_type, "image/png");
        assert_eq!(images[0].data_base64, "iVBORw0KGgo=");
        assert!(payload.get("toolImageAttachments").is_none());
        assert_eq!(payload["imageAttached"], true);
        assert_eq!(payload["imageAttachmentCount"], 1);
        assert!(!OpenBitFunControlTool::assistant_payload(&payload).contains("iVBORw0KGgo="));
    }
}
