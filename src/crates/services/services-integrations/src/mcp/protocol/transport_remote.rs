//! Remote MCP transport (Streamable HTTP)
//!
//! Uses the official `rmcp` Rust SDK to implement the MCP Streamable HTTP client transport.

use super::types::{
    InitializeResult as OpenBitFunInitializeResult, MCPToolResult, PromptsGetResult,
    PromptsListResult, ResourcesListResult, ResourcesReadResult, ToolsListResult,
};
use crate::mcp::auth::{build_authorization_manager, has_stored_oauth_credentials};
use crate::mcp::config::normalize_mcp_authorization_value;
use crate::mcp::protocol::{
    create_mcp_client_info, map_rmcp_initialize_result, map_rmcp_prompt, map_rmcp_prompt_message,
    map_rmcp_resource, map_rmcp_resource_content, map_rmcp_tool, map_rmcp_tool_result,
};
use crate::mcp::{MCPRuntimeError, MCPRuntimeResult};
use futures::StreamExt;
use log::{debug, error, info, warn};
use reqwest::header::{
    HeaderMap, HeaderName, HeaderValue, ACCEPT, CONTENT_TYPE, USER_AGENT, WWW_AUTHENTICATE,
};
use rmcp::model::{
    CallToolRequestParams, ClientInfo, GetPromptRequestParams, JsonObject, LoggingLevel,
    LoggingMessageNotificationParam, PaginatedRequestParams, ReadResourceRequestParams,
    RequestNoParam, ServerJsonRpcMessage,
};
use rmcp::service::RunningService;
use rmcp::transport::auth::AuthorizationManager;
use rmcp::transport::common::client_side_sse::SseRetryPolicy;
use rmcp::transport::common::http_header::{
    EVENT_STREAM_MIME_TYPE, HEADER_LAST_EVENT_ID, HEADER_SESSION_ID, JSON_MIME_TYPE,
};
use rmcp::transport::streamable_http_client::StreamableHttpClientTransportConfig;
use rmcp::transport::streamable_http_client::{
    AuthRequiredError, SseError, StreamableHttpClient, StreamableHttpError,
    StreamableHttpPostResponse,
};
use rmcp::transport::StreamableHttpClientTransport;
use rmcp::ClientHandler;
use rmcp::RoleClient;
use serde_json::Value;
use std::borrow::Cow;
use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::str::FromStr;
use std::sync::Arc as StdArc;
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::sync::{watch, Mutex};

use sse_stream::{Sse, SseStream};

#[derive(Clone)]
struct OpenBitFunRmcpClientHandler {
    info: ClientInfo,
}

impl ClientHandler for OpenBitFunRmcpClientHandler {
    fn get_info(&self) -> ClientInfo {
        self.info.clone()
    }

    async fn on_logging_message(
        &self,
        params: LoggingMessageNotificationParam,
        _context: rmcp::service::NotificationContext<RoleClient>,
    ) {
        let LoggingMessageNotificationParam {
            level,
            logger,
            data,
        } = params;
        let logger = logger.as_deref();
        match level {
            LoggingLevel::Critical | LoggingLevel::Error => {
                error!(
                    "MCP server log message: level={:?} logger={:?} data={}",
                    level, logger, data
                );
            }
            LoggingLevel::Warning => {
                warn!(
                    "MCP server log message: level={:?} logger={:?} data={}",
                    level, logger, data
                );
            }
            LoggingLevel::Notice | LoggingLevel::Info => {
                info!(
                    "MCP server log message: level={:?} logger={:?} data={}",
                    level, logger, data
                );
            }
            LoggingLevel::Debug => {
                debug!(
                    "MCP server log message: level={:?} logger={:?} data={}",
                    level, logger, data
                );
            }
            // Keep a default arm in case rmcp adds new levels.
            _ => {
                info!(
                    "MCP server log message: level={:?} logger={:?} data={}",
                    level, logger, data
                );
            }
        }
    }
}

#[derive(Debug, Clone)]
struct BoundedSseBackoff {
    base_duration: Duration,
    max_duration: Duration,
    max_times: usize,
}

impl Default for BoundedSseBackoff {
    fn default() -> Self {
        Self {
            base_duration: Duration::from_secs(1),
            max_duration: Duration::from_secs(30),
            max_times: 10,
        }
    }
}

impl SseRetryPolicy for BoundedSseBackoff {
    fn retry(&self, current_times: usize) -> Option<Duration> {
        if current_times >= self.max_times {
            return None;
        }
        let shift = (current_times as u32).min(10);
        let factor = 1u32 << shift;
        Some(
            self.base_duration
                .saturating_mul(factor)
                .min(self.max_duration),
        )
    }
}

fn shared_remote_mcp_http_client() -> reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            crate::build_reqwest_client(|builder| {
                builder
                    .connect_timeout(Duration::from_secs(10))
                    .pool_idle_timeout(Duration::from_secs(30))
                    .pool_max_idle_per_host(4)
                    .danger_accept_invalid_certs(false)
                    .tls_backend_rustls()
            })
            .unwrap_or_else(|e| {
                warn!("Failed to create HTTP client, using default config: {}", e);
                crate::reqwest_client()
            })
        })
        .clone()
}

enum ClientState {
    Connecting {
        transport: Option<StreamableHttpClientTransport<OpenBitFunStreamableHttpClient>>,
    },
    Ready {
        service: Arc<RunningService<RoleClient, OpenBitFunRmcpClientHandler>>,
    },
    Closed,
}

#[derive(Clone)]
struct OpenBitFunStreamableHttpClient {
    client: reqwest::Client,
    default_headers: HeaderMap,
    oauth_manager: Option<Arc<Mutex<AuthorizationManager>>>,
    cancel_rx: watch::Receiver<bool>,
}

impl OpenBitFunStreamableHttpClient {
    fn is_cancelled(&self) -> bool {
        *self.cancel_rx.borrow()
    }

    async fn await_cancellable<T>(
        &self,
        future: impl Future<Output = T>,
    ) -> Result<T, StreamableHttpError<reqwest::Error>> {
        if self.is_cancelled() {
            return Err(StreamableHttpError::TransportChannelClosed);
        }
        let mut cancel_rx = self.cancel_rx.clone();
        tokio::select! {
            biased;
            _ = async {
                loop {
                    if *cancel_rx.borrow() {
                        break;
                    }
                    if cancel_rx.changed().await.is_err() {
                        break;
                    }
                }
            } => Err(StreamableHttpError::TransportChannelClosed),
            output = future => Ok(output),
        }
    }

    fn apply_default_headers(
        &self,
        mut request_builder: reqwest::RequestBuilder,
        custom_headers: &HashMap<HeaderName, HeaderValue>,
        skip_authorization: bool,
        skip_headers: &[&str],
    ) -> reqwest::RequestBuilder {
        for (name, value) in &self.default_headers {
            if skip_authorization && *name == reqwest::header::AUTHORIZATION {
                continue;
            }
            if custom_headers.contains_key(name) {
                continue;
            }
            if skip_headers
                .iter()
                .any(|skip| name.as_str().eq_ignore_ascii_case(skip))
            {
                continue;
            }
            request_builder = request_builder.header(name, value);
        }
        request_builder
    }

    async fn resolve_auth_token(
        &self,
        auth_token: Option<String>,
    ) -> Result<Option<String>, StreamableHttpError<reqwest::Error>> {
        if auth_token.is_some() {
            return Ok(auth_token);
        }

        let Some(oauth_manager) = &self.oauth_manager else {
            return Ok(None);
        };

        let token = oauth_manager.lock().await.get_access_token().await?;
        Ok(Some(token))
    }
}

fn apply_custom_headers(
    mut request_builder: reqwest::RequestBuilder,
    custom_headers: HashMap<HeaderName, HeaderValue>,
) -> Result<reqwest::RequestBuilder, StreamableHttpError<reqwest::Error>> {
    for (name, value) in custom_headers {
        if matches!(
            name.as_str().to_ascii_lowercase().as_str(),
            "accept" | "mcp-session-id" | "last-event-id"
        ) {
            return Err(StreamableHttpError::ReservedHeaderConflict(
                name.to_string(),
            ));
        }
        request_builder = request_builder.header(name, value);
    }
    Ok(request_builder)
}

fn extract_scope_from_www_authenticate(header: &str) -> Option<String> {
    let header_lower = header.to_ascii_lowercase();
    let start = header_lower.find("scope=")? + "scope=".len();
    let value = &header[start..];
    if let Some(value) = value.strip_prefix('"') {
        return value.find('"').map(|end| value[..end].to_string());
    }
    let end = value
        .find(|character: char| character == ',' || character == ';' || character.is_whitespace())
        .unwrap_or(value.len());
    (end > 0).then(|| value[..end].to_string())
}

fn auth_error_from_response(
    response: &reqwest::Response,
) -> Result<Option<StreamableHttpError<reqwest::Error>>, StreamableHttpError<reqwest::Error>> {
    let status = response.status();
    let Some(header) = response.headers().get(WWW_AUTHENTICATE) else {
        return Ok(None);
    };
    let header = header.to_str().map_err(|_| {
        StreamableHttpError::UnexpectedServerResponse(Cow::from(
            "invalid www-authenticate header value",
        ))
    })?;

    if matches!(
        status,
        reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::BAD_REQUEST
    ) {
        return Ok(Some(StreamableHttpError::AuthRequired(
            AuthRequiredError::new(header.to_string()),
        )));
    }
    if status == reqwest::StatusCode::FORBIDDEN {
        return Ok(Some(StreamableHttpError::InsufficientScope(
            rmcp::transport::streamable_http_client::InsufficientScopeError::new(
                header.to_string(),
                extract_scope_from_www_authenticate(header),
            ),
        )));
    }
    Ok(None)
}

fn parse_json_rpc_error(body: &str) -> Option<ServerJsonRpcMessage> {
    let message = serde_json::from_str(body).ok()?;
    matches!(message, ServerJsonRpcMessage::Error(_)).then_some(message)
}

impl StreamableHttpClient for OpenBitFunStreamableHttpClient {
    type Error = reqwest::Error;

    async fn get_stream(
        &self,
        uri: StdArc<str>,
        session_id: StdArc<str>,
        last_event_id: Option<String>,
        auth_token: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> Result<
        futures::stream::BoxStream<'static, Result<Sse, SseError>>,
        StreamableHttpError<Self::Error>,
    > {
        let auth_token = self.resolve_auth_token(auth_token).await?;
        let has_auth_token = auth_token.is_some();
        let mut request_builder = self
            .client
            .get(uri.as_ref())
            .header(ACCEPT, [EVENT_STREAM_MIME_TYPE, JSON_MIME_TYPE].join(", "))
            .header(HEADER_SESSION_ID, session_id.as_ref());
        if let Some(last_event_id) = last_event_id {
            request_builder = request_builder.header(HEADER_LAST_EVENT_ID, last_event_id);
        }
        if let Some(auth_header) = auth_token {
            request_builder = request_builder.bearer_auth(auth_header);
        }
        request_builder = self.apply_default_headers(
            request_builder,
            &custom_headers,
            has_auth_token,
            &["accept", HEADER_SESSION_ID, HEADER_LAST_EVENT_ID],
        );
        request_builder = apply_custom_headers(request_builder, custom_headers)?;

        let response = self
            .await_cancellable(request_builder.send())
            .await?
            .map_err(StreamableHttpError::Client)?;
        if let Some(error) = auth_error_from_response(&response)? {
            return Err(error);
        }
        if response.status() == reqwest::StatusCode::METHOD_NOT_ALLOWED {
            return Err(StreamableHttpError::ServerDoesNotSupportSse);
        }
        let response = response
            .error_for_status()
            .map_err(StreamableHttpError::Client)?;

        match response.headers().get(CONTENT_TYPE) {
            Some(ct) => {
                if !ct.as_bytes().starts_with(EVENT_STREAM_MIME_TYPE.as_bytes())
                    && !ct.as_bytes().starts_with(JSON_MIME_TYPE.as_bytes())
                {
                    return Err(StreamableHttpError::UnexpectedContentType(Some(
                        String::from_utf8_lossy(ct.as_bytes()).to_string(),
                    )));
                }
            }
            None => {
                return Err(StreamableHttpError::UnexpectedContentType(None));
            }
        }

        let event_stream = SseStream::from_bytes_stream(response.bytes_stream()).boxed();
        Ok(event_stream)
    }

    async fn delete_session(
        &self,
        uri: StdArc<str>,
        session: StdArc<str>,
        auth_token: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> Result<(), StreamableHttpError<Self::Error>> {
        let auth_token = self.resolve_auth_token(auth_token).await?;
        let has_auth_token = auth_token.is_some();
        let mut request_builder = self.client.delete(uri.as_ref());
        if let Some(auth_header) = auth_token {
            request_builder = request_builder.bearer_auth(auth_header);
        }
        request_builder = self.apply_default_headers(
            request_builder,
            &custom_headers,
            has_auth_token,
            &[HEADER_SESSION_ID],
        );
        request_builder = apply_custom_headers(request_builder, custom_headers)?;
        let response = self
            .await_cancellable(
                request_builder
                    .header(HEADER_SESSION_ID, session.as_ref())
                    .send(),
            )
            .await?
            .map_err(StreamableHttpError::Client)?;
        if let Some(error) = auth_error_from_response(&response)? {
            return Err(error);
        }

        if response.status() == reqwest::StatusCode::METHOD_NOT_ALLOWED {
            return Ok(());
        }
        let _ = response
            .error_for_status()
            .map_err(StreamableHttpError::Client)?;
        Ok(())
    }

    async fn post_message(
        &self,
        uri: StdArc<str>,
        message: rmcp::model::ClientJsonRpcMessage,
        session_id: Option<StdArc<str>>,
        auth_token: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> Result<StreamableHttpPostResponse, StreamableHttpError<Self::Error>> {
        let auth_token = self.resolve_auth_token(auth_token).await?;
        let has_auth_token = auth_token.is_some();
        let session_was_attached = session_id.is_some();
        let mut request = self
            .client
            .post(uri.as_ref())
            .header(ACCEPT, [EVENT_STREAM_MIME_TYPE, JSON_MIME_TYPE].join(", "));
        if let Some(auth_header) = auth_token {
            request = request.bearer_auth(auth_header);
        }
        if let Some(session_id) = session_id {
            request = request.header(HEADER_SESSION_ID, session_id.as_ref());
        }
        request = self.apply_default_headers(
            request,
            &custom_headers,
            has_auth_token,
            &["accept", "content-type", HEADER_SESSION_ID],
        );
        request = apply_custom_headers(request, custom_headers)?;

        let response = self
            .await_cancellable(request.json(&message).send())
            .await?
            .map_err(StreamableHttpError::Client)?;

        if let Some(error) = auth_error_from_response(&response)? {
            return Err(error);
        }

        let status = response.status();

        if matches!(
            status,
            reqwest::StatusCode::ACCEPTED | reqwest::StatusCode::NO_CONTENT
        ) {
            return Ok(StreamableHttpPostResponse::Accepted);
        }

        if status == reqwest::StatusCode::NOT_FOUND && session_was_attached {
            return Err(StreamableHttpError::SessionExpired);
        }

        let response_session_id = response
            .headers()
            .get(HEADER_SESSION_ID)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string());

        let content_type = response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|ct| ct.to_str().ok())
            .map(|s| s.to_string());

        let content_length = response.content_length();
        if !status.is_success() {
            let body = self
                .await_cancellable(response.text())
                .await?
                .unwrap_or_else(|_| "<failed to read response body>".to_string());
            if content_type
                .as_deref()
                .is_some_and(|value| value.starts_with(JSON_MIME_TYPE))
            {
                if let Some(message) = parse_json_rpc_error(&body) {
                    return Ok(StreamableHttpPostResponse::Json(
                        message,
                        response_session_id,
                    ));
                }
            }
            return Err(StreamableHttpError::UnexpectedServerResponse(Cow::Owned(
                format!("HTTP {status}: {body}"),
            )));
        }

        if status.is_success()
            && content_length == Some(0)
            && matches!(
                message,
                rmcp::model::ClientJsonRpcMessage::Notification(_)
                    | rmcp::model::ClientJsonRpcMessage::Response(_)
                    | rmcp::model::ClientJsonRpcMessage::Error(_)
            )
        {
            return Ok(StreamableHttpPostResponse::Accepted);
        }

        match content_type.as_deref() {
            Some(ct) if ct.as_bytes().starts_with(EVENT_STREAM_MIME_TYPE.as_bytes()) => {
                let event_stream = SseStream::from_bytes_stream(response.bytes_stream()).boxed();
                Ok(StreamableHttpPostResponse::Sse(
                    event_stream,
                    response_session_id,
                ))
            }
            Some(ct) if ct.as_bytes().starts_with(JSON_MIME_TYPE.as_bytes()) => {
                match self
                    .await_cancellable(response.json::<ServerJsonRpcMessage>())
                    .await?
                {
                    Ok(message) => Ok(StreamableHttpPostResponse::Json(
                        message,
                        response_session_id,
                    )),
                    Err(error) => {
                        warn!("Could not parse JSON response as MCP message, treating as accepted: {error}");
                        Ok(StreamableHttpPostResponse::Accepted)
                    }
                }
            }
            _ => {
                // Compatibility: some servers return 200 with an empty body but omit Content-Type.
                // Treat this as Accepted for notifications (e.g. notifications/initialized).
                let bytes = self
                    .await_cancellable(response.bytes())
                    .await?
                    .map_err(StreamableHttpError::Client)?;
                let trimmed = bytes
                    .iter()
                    .copied()
                    .skip_while(|b| b.is_ascii_whitespace())
                    .collect::<Vec<_>>();

                if trimmed.is_empty() {
                    return Ok(StreamableHttpPostResponse::Accepted);
                }

                if let Ok(message) = serde_json::from_slice::<ServerJsonRpcMessage>(&bytes) {
                    return Ok(StreamableHttpPostResponse::Json(
                        message,
                        response_session_id,
                    ));
                }

                Err(StreamableHttpError::UnexpectedContentType(content_type))
            }
        }
    }
}

/// Remote MCP transport backed by Streamable HTTP.
pub struct RemoteMCPTransport {
    url: String,
    default_headers: HeaderMap,
    oauth_manager: Option<Arc<Mutex<AuthorizationManager>>>,
    request_timeout: Option<Duration>,
    cancel_tx: watch::Sender<bool>,
    state: Mutex<ClientState>,
}

struct CancelTransportOnDrop<'a> {
    cancel_tx: &'a watch::Sender<bool>,
    armed: bool,
}

impl<'a> CancelTransportOnDrop<'a> {
    fn new(cancel_tx: &'a watch::Sender<bool>) -> Self {
        Self {
            cancel_tx,
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for CancelTransportOnDrop<'_> {
    fn drop(&mut self) {
        if self.armed {
            let _ = self.cancel_tx.send(true);
        }
    }
}

impl RemoteMCPTransport {
    fn build_default_headers(headers: &HashMap<String, String>) -> HeaderMap {
        let mut header_map = HeaderMap::new();

        for (name, value) in headers {
            let Ok(header_name) = HeaderName::from_str(name) else {
                warn!(
                    "Invalid HTTP header name in MCP config (skipping): {}",
                    name
                );
                continue;
            };

            let header_value_str = if header_name == reqwest::header::AUTHORIZATION {
                match normalize_mcp_authorization_value(value) {
                    Some(v) => v,
                    None => continue,
                }
            } else {
                value.trim().to_string()
            };

            let Ok(header_value) = HeaderValue::from_str(&header_value_str) else {
                warn!(
                    "Invalid HTTP header value in MCP config (skipping): header={}",
                    name
                );
                continue;
            };

            header_map.insert(header_name, header_value);
        }

        if !header_map.contains_key(USER_AGENT) {
            header_map.insert(
                USER_AGENT,
                HeaderValue::from_static("OpenBitFun-MCP-Client/1.0"),
            );
        }

        header_map
    }

    /// Creates a new streamable HTTP remote transport instance.
    pub async fn new(
        data_dir: impl Into<PathBuf>,
        server_id: &str,
        url: String,
        headers: HashMap<String, String>,
        request_timeout: Option<Duration>,
        oauth_enabled: bool,
    ) -> MCPRuntimeResult<Self> {
        let default_headers = Self::build_default_headers(&headers);
        let data_dir = data_dir.into();
        let oauth_manager = if oauth_enabled
            && !default_headers.contains_key(reqwest::header::AUTHORIZATION)
        {
            // Avoid constructing an rmcp AuthorizationManager (and its internal HTTP client)
            // when no OAuth credentials have been stored for this server yet.
            if has_stored_oauth_credentials(&data_dir, server_id).await? {
                let (manager, initialized) =
                    build_authorization_manager(data_dir, server_id, &url).await?;
                if initialized {
                    Some(Arc::new(Mutex::new(manager)))
                } else {
                    None
                }
            } else {
                info!(
                    "Remote MCP OAuth configured but credentials are not authorized yet: server_id={}",
                    server_id
                );
                None
            }
        } else {
            None
        };

        let http_client = shared_remote_mcp_http_client();
        let (cancel_tx, cancel_rx) = watch::channel(false);

        let mut transport_config = StreamableHttpClientTransportConfig::with_uri(url.clone());
        transport_config.retry_config = Arc::new(BoundedSseBackoff::default());

        let transport = StreamableHttpClientTransport::with_client(
            OpenBitFunStreamableHttpClient {
                client: http_client,
                default_headers: default_headers.clone(),
                oauth_manager: oauth_manager.clone(),
                cancel_rx,
            },
            transport_config,
        );

        Ok(Self {
            url,
            default_headers,
            oauth_manager,
            request_timeout,
            cancel_tx,
            state: Mutex::new(ClientState::Connecting {
                transport: Some(transport),
            }),
        })
    }

    /// Cancels any active HTTP requests, SSE streams, and the underlying RMCP service.
    pub async fn close(&self) {
        let _ = self.cancel_tx.send(true);
        let previous = {
            let mut guard = self.state.lock().await;
            std::mem::replace(&mut *guard, ClientState::Closed)
        };
        if let ClientState::Ready { service } = previous {
            service.cancellation_token().cancel();
        }
    }

    async fn await_with_optional_timeout<F, T>(
        timeout: Option<Duration>,
        future: F,
        timeout_message: impl Into<String>,
    ) -> MCPRuntimeResult<T>
    where
        F: Future<Output = T>,
    {
        if let Some(timeout) = timeout {
            tokio::time::timeout(timeout, future)
                .await
                .map_err(|_| MCPRuntimeError::timeout(timeout_message.into()))
        } else {
            Ok(future.await)
        }
    }

    /// Returns the auth token header value (if present).
    pub async fn get_auth_token(&self) -> Option<String> {
        if let Some(value) = self
            .default_headers
            .get(reqwest::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string())
        {
            return Some(value);
        }

        let oauth_manager = self.oauth_manager.as_ref()?;
        oauth_manager
            .lock()
            .await
            .get_access_token()
            .await
            .ok()
            .map(|token| format!("Bearer {}", token))
    }

    async fn service(
        &self,
    ) -> MCPRuntimeResult<Arc<RunningService<RoleClient, OpenBitFunRmcpClientHandler>>> {
        let guard = self.state.lock().await;
        match &*guard {
            ClientState::Ready { service } => Ok(Arc::clone(service)),
            ClientState::Connecting { .. } => Err(MCPRuntimeError::mcp(
                "Remote MCP client not initialized".to_string(),
            )),
            ClientState::Closed => {
                Err(MCPRuntimeError::mcp("Remote MCP client closed".to_string()))
            }
        }
    }

    /// Initializes the remote connection (Streamable HTTP handshake).
    pub async fn initialize(
        &self,
        client_name: &str,
        client_version: &str,
    ) -> MCPRuntimeResult<OpenBitFunInitializeResult> {
        let mut guard = self.state.lock().await;
        match &mut *guard {
            ClientState::Closed => {
                Err(MCPRuntimeError::mcp("Remote MCP client closed".to_string()))
            }
            ClientState::Ready { service } => {
                let info = service.peer().peer_info().ok_or_else(|| {
                    MCPRuntimeError::mcp("Handshake succeeded but server info missing".to_string())
                })?;
                Ok(map_rmcp_initialize_result(&info))
            }
            ClientState::Connecting { transport } => {
                let Some(transport) = transport.take() else {
                    return Err(MCPRuntimeError::mcp(
                        "Remote MCP client already initializing".to_string(),
                    ));
                };

                let handler = OpenBitFunRmcpClientHandler {
                    info: create_mcp_client_info(client_name, client_version),
                };

                drop(guard);

                // If handshake fails or is cancelled/timed out by the caller, immediately
                // cancel the transport so in-flight HTTP POSTs cannot hang in the background.
                let mut cancel_guard = CancelTransportOnDrop::new(&self.cancel_tx);

                let transport_fut = rmcp::serve_client(handler.clone(), transport);
                let service = Self::await_with_optional_timeout(
                    self.request_timeout,
                    transport_fut,
                    format!("Timed out handshaking with MCP server: {}", self.url),
                )
                .await?
                .map_err(|e| MCPRuntimeError::mcp(format!("Handshake failed: {}", e)))?;

                let service = Arc::new(service);
                let info = service.peer().peer_info().ok_or_else(|| {
                    MCPRuntimeError::mcp("Handshake succeeded but server info missing".to_string())
                })?;

                let mut guard = self.state.lock().await;
                if matches!(*guard, ClientState::Closed) {
                    service.cancellation_token().cancel();
                    return Err(MCPRuntimeError::mcp(
                        "Remote MCP client closed during initialization".to_string(),
                    ));
                }
                *guard = ClientState::Ready {
                    service: Arc::clone(&service),
                };
                cancel_guard.disarm();

                Ok(map_rmcp_initialize_result(&info))
            }
        }
    }

    /// Sends `ping` (heartbeat check).
    pub async fn ping(&self) -> MCPRuntimeResult<()> {
        let service = self.service().await?;
        let fut = service.send_request(rmcp::model::ClientRequest::PingRequest(
            RequestNoParam::default(),
        ));
        let result = Self::await_with_optional_timeout(
            self.request_timeout,
            fut,
            "MCP ping timeout".to_string(),
        )
        .await?;

        let result = match result {
            // Some reachable HTTP servers (including Huawei Developer Knowledge)
            // omit ping. Verify a supported read-only operation instead of
            // putting an otherwise usable connection into a reconnect loop.
            Err(rmcp::service::ServiceError::McpError(error))
                if error.code == rmcp::model::ErrorCode::METHOD_NOT_FOUND
                    && service
                        .peer()
                        .peer_info()
                        .is_some_and(|info| info.capabilities.tools.is_some()) =>
            {
                debug!("MCP server does not implement ping; checking tools/list");
                self.list_tools(None).await.map_err(|error| {
                    MCPRuntimeError::mcp(format!("MCP health check tools/list failed: {}", error))
                })?;
                return Ok(());
            }
            other => other
                .map_err(|error| MCPRuntimeError::mcp(format!("MCP ping failed: {}", error)))?,
        };

        match result {
            rmcp::model::ServerResult::EmptyResult(_) => Ok(()),
            other => Err(MCPRuntimeError::mcp(format!(
                "Unexpected ping response: {:?}",
                other
            ))),
        }
    }

    pub async fn list_resources(
        &self,
        cursor: Option<String>,
    ) -> MCPRuntimeResult<ResourcesListResult> {
        let service = self.service().await?;
        let fut = service
            .peer()
            .list_resources(Some(PaginatedRequestParams::default().with_cursor(cursor)));
        let result = Self::await_with_optional_timeout(
            self.request_timeout,
            fut,
            "MCP resources/list timeout".to_string(),
        )
        .await?
        .map_err(|e| MCPRuntimeError::mcp(format!("MCP resources/list failed: {}", e)))?;
        Ok(ResourcesListResult {
            resources: result
                .resources
                .into_iter()
                .map(map_rmcp_resource)
                .collect(),
            next_cursor: result.next_cursor,
        })
    }

    pub async fn read_resource(&self, uri: &str) -> MCPRuntimeResult<ResourcesReadResult> {
        let service = self.service().await?;
        let fut = service
            .peer()
            .read_resource(ReadResourceRequestParams::new(uri.to_string()));
        let result = Self::await_with_optional_timeout(
            self.request_timeout,
            fut,
            "MCP resources/read timeout".to_string(),
        )
        .await?
        .map_err(|e| MCPRuntimeError::mcp(format!("MCP resources/read failed: {}", e)))?;
        Ok(ResourcesReadResult {
            contents: result
                .contents
                .into_iter()
                .map(map_rmcp_resource_content)
                .collect(),
        })
    }

    pub async fn list_prompts(
        &self,
        cursor: Option<String>,
    ) -> MCPRuntimeResult<PromptsListResult> {
        let service = self.service().await?;
        let fut = service
            .peer()
            .list_prompts(Some(PaginatedRequestParams::default().with_cursor(cursor)));
        let result = Self::await_with_optional_timeout(
            self.request_timeout,
            fut,
            "MCP prompts/list timeout".to_string(),
        )
        .await?
        .map_err(|e| MCPRuntimeError::mcp(format!("MCP prompts/list failed: {}", e)))?;
        Ok(PromptsListResult {
            prompts: result.prompts.into_iter().map(map_rmcp_prompt).collect(),
            next_cursor: result.next_cursor,
        })
    }

    pub async fn get_prompt(
        &self,
        name: &str,
        arguments: Option<HashMap<String, String>>,
    ) -> MCPRuntimeResult<PromptsGetResult> {
        let service = self.service().await?;

        let arguments = arguments.map(|args| {
            let mut obj = JsonObject::new();
            for (k, v) in args {
                obj.insert(k, Value::String(v));
            }
            obj
        });

        let mut params = GetPromptRequestParams::new(name.to_string());
        if let Some(arguments) = arguments {
            params = params.with_arguments(arguments);
        }
        let fut = service.peer().get_prompt(params);
        let result = Self::await_with_optional_timeout(
            self.request_timeout,
            fut,
            "MCP prompts/get timeout".to_string(),
        )
        .await?
        .map_err(|e| MCPRuntimeError::mcp(format!("MCP prompts/get failed: {}", e)))?;

        Ok(PromptsGetResult {
            description: result.description,
            messages: result
                .messages
                .into_iter()
                .map(map_rmcp_prompt_message)
                .collect(),
        })
    }

    pub async fn list_tools(&self, cursor: Option<String>) -> MCPRuntimeResult<ToolsListResult> {
        let service = self.service().await?;
        let fut = service
            .peer()
            .list_tools(Some(PaginatedRequestParams::default().with_cursor(cursor)));
        let result = Self::await_with_optional_timeout(
            self.request_timeout,
            fut,
            "MCP tools/list timeout".to_string(),
        )
        .await?
        .map_err(|e| MCPRuntimeError::mcp(format!("MCP tools/list failed: {}", e)))?;

        Ok(ToolsListResult {
            tools: result.tools.into_iter().map(map_rmcp_tool).collect(),
            next_cursor: result.next_cursor,
        })
    }

    pub async fn call_tool(
        &self,
        name: &str,
        arguments: Option<Value>,
    ) -> MCPRuntimeResult<MCPToolResult> {
        let service = self.service().await?;

        let arguments = match arguments {
            None => None,
            Some(Value::Object(map)) => Some(map),
            Some(other) => {
                return Err(MCPRuntimeError::validation(format!(
                    "MCP tool arguments must be an object, got: {}",
                    other
                )));
            }
        };

        let mut params = CallToolRequestParams::new(name.to_string());
        if let Some(arguments) = arguments {
            params = params.with_arguments(arguments);
        }
        let fut = service.peer().call_tool(params);
        let result = Self::await_with_optional_timeout(
            self.request_timeout,
            fut,
            "MCP tools/call timeout".to_string(),
        )
        .await?
        .map_err(|e| MCPRuntimeError::mcp(format!("MCP tools/call failed: {}", e)))?;

        Ok(map_rmcp_tool_result(result))
    }
}

impl Drop for RemoteMCPTransport {
    fn drop(&mut self) {
        let _ = self.cancel_tx.send(true);
        if let Ok(mut guard) = self.state.try_lock() {
            let previous = std::mem::replace(&mut *guard, ClientState::Closed);
            if let ClientState::Ready { service } = previous {
                service.cancellation_token().cancel();
            }
        }
    }
}
