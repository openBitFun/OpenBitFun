//! Local media for the native shell. Give the decoder a short-lived, unguessable
//! URL for exactly one selected asset. It can seek without buffering a movie in JS.
use axum::{
    body::Body,
    extract::{Request, State},
    http::{header, HeaderValue, StatusCode},
    response::Response,
    routing::get,
    Router,
};
use openbitfun_core::service::config::ConfigService;
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{Arc, Mutex, Weak},
};
use tokio::{net::TcpListener, sync::oneshot};
use tower_http::services::ServeFile;
use uuid::Uuid;

static PLAYERS: Mutex<BTreeMap<String, oneshot::Sender<()>>> = Mutex::new(BTreeMap::new());

#[derive(Clone)]
struct Asset {
    service: Weak<ConfigService>,
    src: String,
    path: PathBuf,
    mime: String,
    authority: String,
    length: u64,
    modified: std::time::SystemTime,
}

async fn serve(State(asset): State<Asset>, request: Request) -> Result<Response, StatusCode> {
    let missing = StatusCode::NOT_FOUND;
    if request
        .headers()
        .get(header::HOST)
        .and_then(|h| h.to_str().ok())
        != Some(asset.authority.as_str())
    {
        return Err(missing);
    }
    let service = asset.service.upgrade().ok_or(missing)?;
    service
        .check_selected_skin_media(&asset.src)
        .await
        .map_err(|_| missing)?;
    let parent = asset.path.parent().ok_or(missing)?;
    let directory = tokio::fs::symlink_metadata(parent)
        .await
        .map_err(|_| missing)?;
    let meta = tokio::fs::symlink_metadata(&asset.path)
        .await
        .map_err(|_| missing)?;
    if !directory.is_dir()
        || !meta.is_file()
        || meta.len() != asset.length
        || meta.modified().ok() != Some(asset.modified)
    {
        return Err(missing);
    }
    let mut file = ServeFile::new_with_mime(&asset.path, &asset.mime.parse().map_err(|_| missing)?);
    let mut response = file
        .try_call(request)
        .await
        .map_err(|_| missing)?
        .map(Body::new);
    let headers = response.headers_mut();
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    Ok(response)
}

pub(super) async fn open(service: &Arc<ConfigService>, src: &str) -> Result<String, String> {
    let (path, mime) = service
        .selected_skin_media_path(src)
        .await
        .map_err(|error| error.to_string())?;
    let extension = match mime.as_str() {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
        "video/mp4" => "mp4",
        "video/webm" => "webm",
        _ => return Err("Unsupported skin media format".into()),
    };
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|error| error.to_string())?;
    let authority = listener
        .local_addr()
        .map_err(|error| error.to_string())?
        .to_string();
    let meta = tokio::fs::symlink_metadata(&path)
        .await
        .map_err(|e| e.to_string())?;
    let length = meta.len();
    let modified = meta.modified().map_err(|e| e.to_string())?;
    // NSH Image's HTTP loader rejects >64 MiB. Route larger images straight
    // to the system decoder without a failed first download.
    let decoder = if mime.starts_with("image/") && length > 64 * 1024 * 1024 {
        "large/"
    } else {
        ""
    };
    let route = format!("/{}/{decoder}asset.{extension}", Uuid::new_v4().simple());
    let url = format!("http://{authority}{route}");
    let asset = Asset {
        service: Arc::downgrade(service),
        src: src.into(),
        path,
        mime,
        authority,
        length,
        modified,
    };
    let router = Router::new().route(&route, get(serve)).with_state(asset);
    let (shutdown, closed) = oneshot::channel();
    PLAYERS
        .lock()
        .map_err(|_| "Media player registry unavailable")?
        .insert(url.clone(), shutdown);
    let key = url.clone();
    tokio::spawn(async move {
        let _ = axum::serve(listener, router)
            .with_graceful_shutdown(async {
                let _ = closed.await;
            })
            .await;
        release(&key);
    });
    Ok(url)
}

pub(super) fn release(url: &str) {
    if let Ok(mut players) = PLAYERS.lock() {
        // Dropping the sender also shuts down the listener on client cleanup.
        players.remove(url);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use openbitfun_core::infrastructure::PathManager;
    use openbitfun_core::service::config::{AppearanceConfig, ConfigManagerSettings};
    use serde_json::json;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn request(url: &str, method: &str, extra: &str) -> Vec<u8> {
        let (host, path) = url
            .strip_prefix("http://")
            .unwrap()
            .split_once('/')
            .unwrap();
        let mut socket = tokio::net::TcpStream::connect(host).await.unwrap();
        let message = format!(
            "{method} /{path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n{extra}\r\n"
        );
        socket.write_all(message.as_bytes()).await.unwrap();
        let mut reply = Vec::new();
        socket.read_to_end(&mut reply).await.unwrap();
        reply
    }

    #[tokio::test]
    async fn decoder_can_seek_only_the_selected_file_until_released() {
        let dir = tempfile::tempdir().unwrap();
        let service = Arc::new(
            ConfigService::with_settings(ConfigManagerSettings {
                path_manager: Some(Arc::new(PathManager::with_user_root_for_tests(
                    dir.path().join("profile"),
                ))),
                auto_save: true,
                backup_count: 0,
            })
            .await
            .unwrap(),
        );
        let path = dir.path().join("image.png");
        image::RgbImage::new(2, 2).save(&path).unwrap();
        let media = service.import_skin_media_file(path).await.unwrap();
        let src = media["src"].as_str().unwrap();
        assert!(open(&service, src).await.is_err());
        let mut appearance = AppearanceConfig::default();
        appearance
            .save_custom_theme(&json!({
                "name":"Player","scheme":"dark","background":"#121212","accent":"#fefe55",
                "skin":{"workspaceMedia":media}
            }))
            .unwrap();
        service.set_config("appearance", &appearance).await.unwrap();
        let url = open(&service, src).await.unwrap();
        let head = request(&url, "HEAD", "").await;
        assert!(head.starts_with(b"HTTP/1.1 200"));
        assert!(head.ends_with(b"\r\n\r\n"));
        let bytes = request(&url, "GET", "Range: bytes=1-3\r\n").await;
        assert!(bytes.starts_with(b"HTTP/1.1 206"));
        assert!(String::from_utf8_lossy(&bytes)
            .to_lowercase()
            .contains("content-range: bytes 1-3/"));
        assert!(bytes.ends_with(b"\r\n\r\nPNG"));
        let other = url.replace("asset.png", "other.png");
        assert!(request(&other, "GET", "")
            .await
            .starts_with(b"HTTP/1.1 404"));
        service
            .set_config("appearance.selection", "system")
            .await
            .unwrap();
        assert!(request(&url, "GET", "").await.starts_with(b"HTTP/1.1 404"));
        release(&url);
        assert!(!PLAYERS.lock().unwrap().contains_key(&url));
    }
}
