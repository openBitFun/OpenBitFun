pub(crate) mod api;
// Not routed yet: the app-server schema has no dispatch methods (see the NOTE
// on `AppState`).
#[allow(dead_code)]
pub(crate) mod dispatch;
pub(crate) mod external_sources;
/// Routes module
///
/// Contains all HTTP and WebSocket routes
pub(crate) mod websocket;
pub(crate) mod ws_transport;
