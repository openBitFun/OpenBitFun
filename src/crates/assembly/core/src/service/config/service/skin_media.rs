//! The executing host owns skin assets. Only their content addresses travel
//! in settings. Uploads and verified reads use fixed-size buffers.

use super::ConfigService;
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use openbitfun_config_contracts::custom_theme::{
    skin_icon_digest, skin_image_digest, skin_video_digest, CustomTheme, Skin,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::fs;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::sync::Mutex;
use tokio::task::spawn_blocking;

// Divisible by three so the legacy image response can concatenate base64 slices.
const CHUNK: usize = 384 * 1024;
const UPLOAD_IDLE: Duration = Duration::from_secs(120);
const UNKNOWN_UPLOAD: &str = "Unknown or expired skin media upload";
const INVALID_VIDEO: &str = "Choose a valid MP4 or WebM video with a video track";
const INVALID_OFFSET: &str = "Invalid skin media chunk offset";
const INTEGRITY: &str = "Saved skin media failed its integrity check";
const SAVE_FAILED: &str = "Unable to save skin media";

#[derive(Serialize, Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum SkinMediaTransferRequest {
    Begin {
        total_bytes: u64,
    },
    Append {
        upload_id: String,
        offset: u64,
        content_base64: String,
    },
    Finish {
        upload_id: String,
    },
    Cancel {
        upload_id: String,
    },
    Read {
        src: String,
        offset: u64,
    },
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum StoredMedia {
    Icon,
    Image,
    Video,
}

impl StoredMedia {
    pub(super) const fn unavailable(self) -> &'static str {
        match self {
            Self::Icon => "The selected skin icon is unavailable on this device",
            Self::Image => "The selected skin image is unavailable on this device",
            Self::Video => "The selected skin video is unavailable on this device",
        }
    }

    fn kind(self) -> &'static str {
        match self {
            Self::Icon => "icon",
            Self::Image => "image",
            Self::Video => "video",
        }
    }

    fn parse(src: &str) -> OpenBitFunResult<(Self, &str)> {
        skin_image_digest(src)
            .map(|s| (Self::Image, s))
            .or_else(|| skin_video_digest(src).map(|s| (Self::Video, s)))
            .or_else(|| skin_icon_digest(src).map(|s| (Self::Icon, s)))
            .ok_or_else(|| OpenBitFunError::validation("Invalid skin media ID"))
    }

    async fn directory(self, service: &ConfigService, create: bool) -> OpenBitFunResult<PathBuf> {
        let dir = service
            .user_data_dir()
            .await
            .join(format!("skin-{}s", self.kind()));
        if create {
            fs::create_dir_all(&dir)
                .await
                .map_err(|_| OpenBitFunError::io(SAVE_FAILED))?;
        }
        if !fs::symlink_metadata(&dir)
            .await
            .is_ok_and(|meta| meta.is_dir())
        {
            return Err(OpenBitFunError::io(self.unavailable()));
        }
        Ok(dir)
    }

    pub(super) async fn require(
        self,
        service: &ConfigService,
        src: &str,
    ) -> OpenBitFunResult<PathBuf> {
        let (kind, digest) = Self::parse(src)?;
        if self != kind {
            return Err(OpenBitFunError::validation("Invalid skin media type"));
        }
        let path = self.directory(service, false).await?.join(digest);
        if !fs::symlink_metadata(&path)
            .await
            .is_ok_and(|m| m.is_file() && m.len() > 0)
        {
            return Err(OpenBitFunError::io(self.unavailable()));
        }
        Ok(path)
    }

    pub(super) async fn save(
        self,
        service: &ConfigService,
        bytes: Vec<u8>,
    ) -> OpenBitFunResult<String> {
        let mut stage = Staged::new(service).await?;
        stage
            .file
            .write_all(&bytes)
            .await
            .map_err(|_| OpenBitFunError::io(SAVE_FAILED))?;
        drop(bytes);
        stage.publish(service, Some(self)).await.map(|(_, src)| src)
    }
}

// A private staging path is on the destination filesystem for atomic rename.
// Closing a transfer, including cancellation, timeout and validation failure,
// releases the file before this guard removes its path.
struct PendingFile(PathBuf);

impl Drop for PendingFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

struct Staged {
    file: fs::File,
    path: PendingFile,
}

impl Staged {
    async fn new(service: &ConfigService) -> OpenBitFunResult<Self> {
        let root = service.user_data_dir().await;
        fs::create_dir_all(&root)
            .await
            .map_err(|_| OpenBitFunError::io(SAVE_FAILED))?;
        let path = root.join(format!(".skin-upload-{}.part", uuid::Uuid::new_v4()));
        let mut options = fs::OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        options.mode(0o600);
        let file = options
            .open(&path)
            .await
            .map_err(|_| OpenBitFunError::io(SAVE_FAILED))?;
        Ok(Self {
            file,
            path: PendingFile(path),
        })
    }

    async fn publish(
        mut self,
        service: &ConfigService,
        expected: Option<StoredMedia>,
    ) -> OpenBitFunResult<(StoredMedia, String)> {
        self.file
            .flush()
            .await
            .map_err(|_| OpenBitFunError::io(SAVE_FAILED))?;
        self.file
            .sync_all()
            .await
            .map_err(|_| OpenBitFunError::io(SAVE_FAILED))?;
        drop(self.file);
        let index = MediaIndex::inspect(self.path.0.clone(), None, false).await?;
        let (kind, digest) = StoredMedia::parse(&index.src)?;
        // Only the icon normalizer can publish a PNG in the icon namespace.
        // Ordinary image uploads, even of identical bytes, stay backgrounds.
        let kind = match expected {
            Some(StoredMedia::Icon) if index.mime == "image/png" => StoredMedia::Icon,
            Some(required) if kind != required => {
                return Err(OpenBitFunError::validation("Unexpected skin media type"));
            }
            _ => kind,
        };
        let path = kind.directory(service, true).await?.join(digest);
        // Publish without replacing a concurrent winner. The staging guard
        // unlinks our temporary name, leaving the fully synced file in place.
        if fs::hard_link(&self.path.0, &path).await.is_err() {
            // Desktop playback pins mtime across Range requests. Preserve an
            // existing file only after verifying the bytes at its content ID.
            let reusable = fs::symlink_metadata(&path)
                .await
                .is_ok_and(|meta| meta.is_file() && meta.len() == index.len)
                && MediaIndex::inspect(path.clone(), Some(index.src.clone()), false)
                    .await
                    .is_ok();
            if !reusable {
                // Repair damaged content, or publish on filesystems without
                // hard links. Never expose a partially copied asset.
                fs::rename(&self.path.0, path)
                    .await
                    .map_err(|_| OpenBitFunError::io(SAVE_FAILED))?;
            }
        }
        Ok((kind, format!("skin-{}:{digest}", kind.kind())))
    }
}

struct Upload {
    total: u64,
    offset: u64,
    stage: Staged,
    last_activity: Instant,
}

#[derive(Default)]
struct Uploads {
    active: BTreeMap<String, Upload>,
    sweeping: bool,
}

// A range or chunk read verifies the selection twice. Keep only the current
// validated projection, keyed by both selection and the exact persisted seed.
// A legacy partial sync may have removed a seed before updating the selection.
struct SelectedSkin {
    id: String,
    index: usize,
    seed: Value,
    skin: Skin,
}

#[derive(Default)]
pub(super) struct Transfers {
    selected: Mutex<Option<SelectedSkin>>,
    uploads: Arc<Mutex<Uploads>>,
    indexes: Mutex<VecDeque<MediaIndex>>,
}

impl Transfers {
    async fn check_access(
        &self,
        preferences: &openbitfun_config_contracts::AppearanceConfig,
        src: &str,
    ) -> OpenBitFunResult<()> {
        self.check_selection(preferences, |skin| {
            skin.uses_image(src) || skin.uses_video(src)
        })
        .await
    }

    pub(super) async fn check_selection(
        &self,
        preferences: &openbitfun_config_contracts::AppearanceConfig,
        matches: impl FnOnce(&Skin) -> bool,
    ) -> OpenBitFunResult<()> {
        let mut selected = self.selected.lock().await;
        let seeds = &preferences.generated_themes;
        let id = &preferences.selection;
        if !selected
            .as_ref()
            .is_some_and(|held| held.id == *id && seeds.get(held.index) == Some(&held.seed))
        {
            *selected = seeds.iter().enumerate().find_map(|(index, seed)| {
                let theme = CustomTheme::generate(seed).ok()?;
                if theme.id != *id {
                    return None;
                }
                Some(SelectedSkin {
                    id: theme.id,
                    index,
                    seed: seed.clone(),
                    skin: theme.skin?,
                })
            });
        }
        if !selected.as_ref().is_some_and(|held| matches(&held.skin)) {
            return Err(OpenBitFunError::validation(
                "Only the current skin's media can be read",
            ));
        }
        Ok(())
    }

    async fn begin(&self, service: &ConfigService, total: u64) -> OpenBitFunResult<Value> {
        if total == 0 {
            return Err(OpenBitFunError::validation("Choose a nonempty file"));
        }
        let mut uploads = self.uploads.lock().await;
        // Bound open handles, never the size of a selected file.
        if uploads.active.len() >= 3 {
            return Err(OpenBitFunError::validation(
                "Finish or cancel another skin media upload first",
            ));
        }
        let stage = Staged::new(service).await?;
        let id = uuid::Uuid::new_v4().to_string();
        uploads.active.insert(
            id.clone(),
            Upload {
                total,
                offset: 0,
                stage,
                last_activity: Instant::now(),
            },
        );
        if !uploads.sweeping {
            uploads.sweeping = true;
            let weak = Arc::downgrade(&self.uploads);
            tokio::spawn(async move {
                loop {
                    tokio::time::sleep(UPLOAD_IDLE).await;
                    let Some(pool) = weak.upgrade() else {
                        return;
                    };
                    let mut uploads = pool.lock().await;
                    uploads
                        .active
                        .retain(|_, entry| entry.last_activity.elapsed() < UPLOAD_IDLE);
                    if uploads.active.is_empty() {
                        uploads.sweeping = false;
                        return;
                    }
                }
            });
        }
        Ok(json!({"uploadId":id}))
    }

    async fn append(&self, id: &str, offset: u64, encoded: &str) -> OpenBitFunResult<Value> {
        if encoded.is_empty() || encoded.len() > CHUNK * 4 / 3 {
            return Err(OpenBitFunError::validation(
                "Send a skin media chunk of 1 byte to 384 KiB",
            ));
        }
        let bytes = STANDARD
            .decode(encoded)
            .map_err(|_| OpenBitFunError::validation("Invalid base64 skin media chunk"))?;
        let mut uploads = self.uploads.lock().await;
        let entry = uploads
            .active
            .get_mut(id)
            .ok_or_else(|| OpenBitFunError::validation(UNKNOWN_UPLOAD))?;
        if offset != entry.offset || bytes.len() as u64 > entry.total - entry.offset {
            return Err(OpenBitFunError::validation(
                "Skin media upload offset or length mismatch",
            ));
        }
        if entry.stage.file.write_all(&bytes).await.is_err()
            || entry.stage.file.flush().await.is_err()
        {
            uploads.active.remove(id);
            return Err(OpenBitFunError::io(SAVE_FAILED));
        }
        entry.offset += bytes.len() as u64;
        entry.last_activity = Instant::now();
        Ok(json!({"offset":entry.offset}))
    }
}

impl ConfigService {
    pub(crate) async fn require_skin_video(&self, src: &str) -> OpenBitFunResult<PathBuf> {
        StoredMedia::Video.require(self, src).await
    }

    pub async fn save_skin_video(&self, bytes: Vec<u8>) -> OpenBitFunResult<String> {
        StoredMedia::Video.save(self, bytes).await
    }

    pub async fn save_skin_video_file(&self, path: PathBuf) -> OpenBitFunResult<String> {
        self.import_skin_file(path, Some(StoredMedia::Video))
            .await
            .map(|(_, src)| src)
    }

    /// Called only with a host-authorized picker result or attachment. No
    /// upload or playback request accepts an arbitrary filesystem path.
    pub async fn import_skin_media_file(&self, path: PathBuf) -> OpenBitFunResult<Value> {
        let (kind, src) = self.import_skin_file(path, None).await?;
        Ok(json!({"kind":kind.kind(),"src":src}))
    }

    pub(super) async fn import_skin_file(
        &self,
        path: PathBuf,
        kind: Option<StoredMedia>,
    ) -> OpenBitFunResult<(StoredMedia, String)> {
        let invalid = || OpenBitFunError::validation("Choose a readable, nonempty media file");
        let meta = fs::symlink_metadata(&path).await.map_err(|_| invalid())?;
        if !meta.is_file() || meta.len() == 0 {
            return Err(invalid());
        }
        let input = fs::File::open(path).await.map_err(|_| invalid())?;
        let mut stage = Staged::new(self).await?;
        let copied = tokio::io::copy(&mut input.take(meta.len()), &mut stage.file)
            .await
            .map_err(|_| OpenBitFunError::io(SAVE_FAILED))?;
        if copied != meta.len() {
            return Err(invalid());
        }
        stage.publish(self, kind).await
    }

    pub async fn check_selected_skin_media(&self, src: &str) -> OpenBitFunResult<()> {
        let manager = self.manager.read().await;
        let preferences = &manager.get_config().appearance;
        self.skin_media.check_access(preferences, src).await
    }

    /// Remove local skin image, video, and icon files that were referenced
    /// before a committed appearance edit and are no longer referenced by any
    /// remaining saved theme. Walks raw JSON so unrecognized future-schema
    /// theme seeds also protect their assets, and ignores newly staged files
    /// that were never in `previous_appearance`.
    pub async fn prune_unreferenced_skin_assets(&self, previous_appearance: &Value) {
        let Some(previous_themes) = previous_appearance.get("generated_themes") else {
            return;
        };
        let mut candidates = BTreeSet::new();
        collect_skin_asset_refs(previous_themes, &mut candidates);
        if candidates.is_empty() {
            return;
        }
        let live_refs = {
            let manager = self.manager.read().await;
            let mut live = BTreeSet::new();
            for seed in &manager.get_config().appearance.generated_themes {
                collect_skin_asset_refs(seed, &mut live);
            }
            live
        };
        let stale: Vec<(StoredMedia, String)> = candidates
            .into_iter()
            .filter(|asset| !live_refs.contains(asset))
            .collect();
        if stale.is_empty() {
            return;
        }
        {
            let mut indexes = self.skin_media.indexes.lock().await;
            indexes.retain(|entry| {
                !stale
                    .iter()
                    .any(|(kind, digest)| entry.src == format!("skin-{}:{digest}", kind.kind()))
            });
        }
        for (kind, digest) in stale {
            let Ok(dir) = kind.directory(self, false).await else {
                continue;
            };
            let path = dir.join(&digest);
            match fs::remove_file(&path).await {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => {
                    log::debug!(
                        "Failed to prune unreferenced skin asset: kind={}, digest={}, error={}",
                        kind.kind(),
                        digest,
                        error
                    );
                }
            }
        }
    }

    async fn selected_path(&self, src: &str) -> OpenBitFunResult<PathBuf> {
        let (kind, _) = StoredMedia::parse(src)?;
        self.check_selected_skin_media(src).await?;
        kind.require(self, src).await
    }

    /// Native host only. Never return the path on the wire.
    pub async fn selected_skin_media_path(&self, src: &str) -> OpenBitFunResult<(PathBuf, String)> {
        let path = self.selected_path(src).await?;
        let index = MediaIndex::inspect(path.clone(), Some(src.to_owned()), false).await?;
        self.check_selected_skin_media(src).await?;
        Ok((path, index.mime.into()))
    }

    pub async fn skin_media_transfer(
        &self,
        request: SkinMediaTransferRequest,
    ) -> OpenBitFunResult<Value> {
        use SkinMediaTransferRequest::*;
        match request {
            Begin { total_bytes } => self.skin_media.begin(self, total_bytes).await,
            Append {
                upload_id,
                offset,
                content_base64,
            } => {
                self.skin_media
                    .append(&upload_id, offset, &content_base64)
                    .await
            }
            Finish { upload_id } => {
                let upload = self
                    .skin_media
                    .uploads
                    .lock()
                    .await
                    .active
                    .remove(&upload_id)
                    .ok_or_else(|| OpenBitFunError::validation(UNKNOWN_UPLOAD))?;
                if upload.offset != upload.total {
                    return Err(OpenBitFunError::validation(
                        "Skin media upload is incomplete",
                    ));
                }
                let (kind, src) = upload.stage.publish(self, None).await?;
                Ok(json!({"kind":kind.kind(), "src":src}))
            }
            Cancel { upload_id } => {
                self.skin_media
                    .uploads
                    .lock()
                    .await
                    .active
                    .remove(&upload_id);
                Ok(json!({}))
            }
            Read { src, offset } => {
                let (mime, content, next, total) = self.read_skin_chunk(&src, offset).await?;
                Ok(
                    json!({"mime":mime,"contentBase64":content,"nextOffset":next,"totalBytes":total}),
                )
            }
        }
    }
}

// Stream the digest and optional per-chunk proofs directly from the file.
// A playback session caches 32 bytes per chunk, never the asset itself.
struct MediaIndex {
    src: String,
    mime: &'static str,
    len: u64,
    hashes: Vec<[u8; 32]>,
}

impl MediaIndex {
    async fn inspect(
        path: PathBuf,
        expected: Option<String>,
        index: bool,
    ) -> OpenBitFunResult<Self> {
        spawn_blocking(move || Self::inspect_file(&path, expected.as_deref(), index))
            .await
            .map_err(|_| OpenBitFunError::io("Could not inspect skin media"))?
    }

    fn inspect_file(path: &Path, expected: Option<&str>, index: bool) -> OpenBitFunResult<Self> {
        let invalid = |_| OpenBitFunError::io(INTEGRITY);
        let mut file = std::fs::File::open(path).map_err(invalid)?;
        let len = file.metadata().map_err(invalid)?.len();
        let mut buffer = vec![0; CHUNK];
        let mut hash = Sha256::new();
        let mut hashes = Vec::new();
        let mut remaining = len;
        while remaining > 0 {
            let part = &mut buffer[..remaining.min(CHUNK as u64) as usize];
            file.read_exact(part).map_err(invalid)?;
            hash.update(&*part);
            if index {
                hashes.push(Sha256::digest(&*part).into());
            }
            remaining -= part.len() as u64;
        }
        let digest = hex::encode(hash.finalize());
        if let Some(src) = expected {
            if StoredMedia::parse(src)?.1 != digest {
                return Err(OpenBitFunError::io(INTEGRITY));
            }
        }
        file.rewind().map_err(invalid)?;
        let mut reader = BufReader::new(file);
        let format = image::ImageReader::new(&mut reader)
            .with_guessed_format()
            .map_err(invalid)?
            .format();
        let (kind, mime) = match format {
            Some(format) => (
                StoredMedia::Image,
                super::skin_image::validate_image(reader, format, expected.is_none())?,
            ),
            None => (StoredMedia::Video, video_mime(&mut reader, len)?),
        };
        let src = format!("skin-{}:{digest}", kind.kind());
        if expected.is_some_and(|value| value != src) {
            return Err(OpenBitFunError::io(INTEGRITY));
        }
        Ok(Self {
            src,
            mime,
            len,
            hashes,
        })
    }
}

impl ConfigService {
    pub(super) async fn read_skin_chunk(
        &self,
        src: &str,
        offset: u64,
    ) -> OpenBitFunResult<(&'static str, String, Option<u64>, u64)> {
        if !offset.is_multiple_of(CHUNK as u64) {
            return Err(OpenBitFunError::validation(INVALID_OFFSET));
        }
        let path = self.selected_path(src).await?;
        let (mime, len, expected) = {
            let mut indexes = self.skin_media.indexes.lock().await;
            if !indexes.iter().any(|entry| entry.src == src) {
                let index = MediaIndex::inspect(path.clone(), Some(src.to_owned()), true).await?;
                indexes.push_front(index);
                indexes.truncate(3);
            }
            let index = indexes
                .iter()
                .find(|entry| entry.src == src)
                .expect("just inserted");
            let expected = usize::try_from(offset / CHUNK as u64)
                .ok()
                .and_then(|i| index.hashes.get(i))
                .copied()
                .ok_or_else(|| OpenBitFunError::validation(INVALID_OFFSET))?;
            (index.mime, index.len, expected)
        };
        let invalid = |_| OpenBitFunError::io(INTEGRITY);
        let mut file = fs::File::open(path).await.map_err(invalid)?;
        if file.metadata().await.map_err(invalid)?.len() != len {
            return Err(OpenBitFunError::io(INTEGRITY));
        }
        file.seek(SeekFrom::Start(offset)).await.map_err(invalid)?;
        let mut bytes = vec![0; (len - offset).min(CHUNK as u64) as usize];
        file.read_exact(&mut bytes).await.map_err(invalid)?;
        if <[u8; 32]>::from(Sha256::digest(&bytes)) != expected {
            return Err(OpenBitFunError::io(INTEGRITY));
        }
        self.check_selected_skin_media(src).await?;
        let end = offset + bytes.len() as u64;
        Ok((
            mime,
            STANDARD.encode(bytes),
            (end < len).then_some(end),
            len,
        ))
    }
}

// Only read framing and track metadata. Box lengths come from an untrusted
// file, so every nested range is checked and sample payloads are skipped.
struct Container<'a, R> {
    reader: &'a mut R,
    webm: bool,
}

fn tag(bytes: &[u8]) -> u32 {
    bytes.iter().fold(0, |n, b| n << 8 | u32::from(*b))
}

impl<R: Read + Seek> Container<'_, R> {
    fn at<const N: usize>(&mut self, offset: u64) -> Option<[u8; N]> {
        let mut bytes = [0; N];
        self.reader.seek(SeekFrom::Start(offset)).ok()?;
        self.reader.read_exact(&mut bytes).ok()?;
        Some(bytes)
    }

    fn next(&mut self, range: &mut Range<u64>) -> Option<(u32, Range<u64>)> {
        let start = range.start;
        if start >= range.end {
            return None;
        }
        let (id, header, end) = if self.webm {
            let id_len = self.at::<1>(start)?[0].leading_zeros() as usize + 1;
            if id_len > 4 {
                return None;
            }
            let id = tag(&self.at::<4>(start)?[..id_len]);
            let size_offset = start.checked_add(id_len as u64)?;
            let width = self.at::<1>(size_offset)?[0].leading_zeros() as usize + 1;
            if width > 8 {
                return None;
            }
            let mut size = [0u8; 8];
            self.reader.seek(SeekFrom::Start(size_offset)).ok()?;
            self.reader.read_exact(&mut size[8 - width..]).ok()?;
            let mask = (1u64 << (7 * width)) - 1;
            let len = u64::from_be_bytes(size) & mask;
            let header = (id_len + width) as u64;
            let end = if len == mask && matches!(id, 0x18538067 | 0x1f43b675) {
                range.end
            } else {
                start.checked_add(header)?.checked_add(len)?
            };
            (id, header, end)
        } else {
            let bytes = self.at::<8>(start)?;
            let (header, end) = match tag(&bytes[..4]) {
                0 => (8, range.end),
                1 => (
                    16,
                    start.checked_add(u64::from_be_bytes(self.at(start.checked_add(8)?)?))?,
                ),
                len => (8, start.checked_add(u64::from(len))?),
            };
            (tag(&bytes[4..]), header, end)
        };
        let body = start.checked_add(header)?;
        if body > end || end > range.end {
            return None;
        }
        range.start = end;
        Some((id, body..end))
    }

    fn contains(
        &mut self,
        mut range: Range<u64>,
        wanted: u32,
        matches: impl Fn(&mut Self, Range<u64>) -> bool,
    ) -> bool {
        while let Some((id, body)) = self.next(&mut range) {
            if id == wanted && matches(self, body) {
                return true;
            }
        }
        false
    }

    fn mp4(&mut self, mut file: Range<u64>) -> Option<()> {
        let (id, brands) = self.next(&mut file)?;
        let len = brands.end - brands.start;
        if id != tag(b"ftyp") || len < 8 || len % 4 != 0 {
            return None;
        }
        let mut known = false;
        for pos in brands.clone().step_by(4) {
            if pos == brands.start + 4 {
                continue;
            } // minor version
            if matches!(
                &self.at::<4>(pos)?,
                b"isom"
                    | b"iso2"
                    | b"iso3"
                    | b"iso4"
                    | b"iso5"
                    | b"iso6"
                    | b"mp41"
                    | b"mp42"
                    | b"M4V "
                    | b"avc1"
                    | b"av01"
                    | b"dash"
            ) {
                known = true;
                break;
            }
        }
        if !known {
            return None;
        }
        let mut video = false;
        let mut samples = false;
        while !file.is_empty() {
            let (id, body) = self.next(&mut file)?;
            if id == tag(b"moov") {
                video |= self.contains(body, tag(b"trak"), |r, track| {
                    r.contains(track, tag(b"mdia"), |r, media| {
                        r.contains(media, tag(b"hdlr"), |r, h| {
                            h.end - h.start >= 24 && r.at(h.start + 8) == Some(*b"vide")
                        })
                    })
                });
            } else if id == tag(b"mdat") {
                samples |= !body.is_empty();
            }
        }
        (video && samples).then_some(())
    }

    fn webm(&mut self, mut file: Range<u64>) -> Option<()> {
        let (id, header) = self.next(&mut file)?;
        if id != 0x1a45dfa3
            || !self.contains(header, 0x4282, |r, kind| {
                kind.end - kind.start == 4 && r.at(kind.start) == Some(*b"webm")
            })
        {
            return None;
        }
        let (id, mut segment) = self.next(&mut file)?;
        if id != 0x18538067 {
            return None;
        }
        let mut video = false;
        let mut samples = false;
        while !segment.is_empty() {
            let (id, body) = self.next(&mut segment)?;
            match id {
                // Tracks / TrackEntry / TrackType, CodecID
                0x1654ae6b => {
                    video |= self.contains(body, 0xae, |r, track| {
                        r.contains(track.clone(), 0x83, |r, kind| {
                            kind.end - kind.start == 1 && r.at(kind.start) == Some([1])
                        }) && r.contains(track, 0x86, |r, codec| {
                            codec.end - codec.start == 5
                                && r.at::<5>(codec.start)
                                    .is_some_and(|v| matches!(&v, b"V_VP8" | b"V_VP9" | b"V_AV1"))
                        })
                    })
                }
                // Cluster / SimpleBlock or BlockGroup / Block
                0x1f43b675 => {
                    samples |= self.contains(body.clone(), 0xa3, |_, b| b.end - b.start > 4)
                        || self.contains(body, 0xa0, |r, group| {
                            r.contains(group, 0xa1, |_, b| b.end - b.start > 4)
                        })
                }
                _ => {}
            }
        }
        (video && samples).then_some(())
    }
}

fn video_mime(reader: &mut (impl Read + Seek), len: u64) -> OpenBitFunResult<&'static str> {
    let mut stream = Container {
        reader,
        webm: false,
    };
    if stream.mp4(0..len).is_some() {
        return Ok("video/mp4");
    }
    stream.webm = true;
    if stream.webm(0..len).is_some() {
        return Ok("video/webm");
    }
    Err(OpenBitFunError::validation(INVALID_VIDEO))
}

fn collect_skin_asset_refs(value: &Value, refs: &mut BTreeSet<(StoredMedia, String)>) {
    match value {
        Value::String(text) => {
            if let Ok((kind, digest)) = StoredMedia::parse(text) {
                refs.insert((kind, digest.to_owned()));
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_skin_asset_refs(item, refs);
            }
        }
        Value::Object(map) => {
            for entry in map.values() {
                collect_skin_asset_refs(entry, refs);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::test_service;
    use super::*;
    use openbitfun_config_contracts::AppearanceConfig;

    fn boxed(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let size = ((payload.len() + 8) as u32).to_be_bytes();
        [size.as_slice(), kind, payload].concat()
    }

    // Structural fixtures exercise container framing. They are not codec tests.
    fn movie(handler: &[u8; 4]) -> Vec<u8> {
        let mut header = [0; 24];
        header[8..12].copy_from_slice(handler);
        let track = boxed(b"trak", &boxed(b"mdia", &boxed(b"hdlr", &header)));
        [
            boxed(b"ftyp", b"mp42\0\0\0\0"),
            boxed(b"moov", &track),
            boxed(b"mdat", &vec![1; CHUNK]),
        ]
        .concat()
    }

    #[test]
    fn containers_must_have_a_video_track_and_sample_data() {
        let video_mime =
            |bytes: &[u8]| super::video_mime(&mut std::io::Cursor::new(bytes), bytes.len() as u64);
        let mp4 = movie(b"vide");
        let webm = b"\x1a\x45\xdf\xa3\x87\x42\x82\x84webm\x18\x53\x80\x67\xff\x16\x54\xae\x6b\x8c\xae\x8a\x83\x81\x01\x86\x85V_VP9\x1f\x43\xb6\x75\x87\xa3\x85\x81\0\0\x80\x01";
        assert_eq!(video_mime(&mp4).unwrap(), "video/mp4");
        assert_eq!(video_mime(webm).unwrap(), "video/webm");
        assert!(video_mime(&movie(b"soun")).is_err());
        for bytes in [
            &mp4[..mp4.len() - 1],
            &webm[..webm.len() - 1],
            b"movie.mp4 ftyp",
            b"\x1a\x45\xdf\xa3webm",
            b"\0\0\0\x01ftyp\xff\xff\xff\xff\xff\xff\xff\xff",
        ] {
            assert!(video_mime(bytes).is_err());
        }
    }

    async fn call(service: &ConfigService, body: Value) -> OpenBitFunResult<Value> {
        let request: SkinMediaTransferRequest = serde_json::from_value(body.clone()).unwrap();
        assert_eq!(serde_json::to_value(&request).unwrap(), body);
        service.skin_media_transfer(request).await
    }

    async fn upload(service: &ConfigService, bytes: &[u8]) -> OpenBitFunResult<Value> {
        let begin = call(service, json!({"action":"begin","totalBytes":bytes.len()})).await?;
        let id = &begin["uploadId"];
        for (n, part) in bytes.chunks(CHUNK).enumerate() {
            let offset = n * CHUNK;
            let progress = call(service,json!({"action":"append","uploadId":id,"offset":offset,"contentBase64":STANDARD.encode(part)})).await?;
            assert_eq!(progress["offset"], offset + part.len());
        }
        call(service, json!({"action":"finish","uploadId":id})).await
    }

    #[tokio::test]
    async fn upload_is_bounded_host_local_and_can_be_cancelled() {
        let (service, _root) = test_service("skin-media-limits").await;
        let (peer, _peer_root) = test_service("skin-media-other").await;
        assert!(serde_json::from_value::<SkinMediaTransferRequest>(json!({
            "action":"begin","totalBytes":1,"path":"/tmp/file"
        }))
        .is_err());
        assert!(service.skin_media.begin(&service, 0).await.is_err());
        let one = service.skin_media.begin(&service, 2).await.unwrap();
        let id = one["uploadId"].as_str().unwrap();
        assert!(peer.skin_media.append(id, 0, "YQ==").await.is_err());
        for (offset, value) in [(1, "YQ=="), (0, ""), (0, "@@@@"), (0, "AAAA")] {
            assert!(service.skin_media.append(id, offset, value).await.is_err());
        }
        assert!(service
            .skin_media
            .append(id, 0, &"A".repeat(CHUNK * 4 / 3 + 4))
            .await
            .is_err());
        service.skin_media.append(id, 0, "YQ==").await.unwrap();
        assert!(call(&service, json!({"action":"finish","uploadId":id}))
            .await
            .is_err());
        for _ in 0..3 {
            service.skin_media.begin(&service, 1).await.unwrap();
        }
        assert!(service.skin_media.begin(&service, 1).await.is_err());
        let (id, temp_path) = {
            let uploads = service.skin_media.uploads.lock().await;
            let (id, transfer) = uploads.active.first_key_value().unwrap();
            (id.clone(), transfer.stage.path.0.clone())
        };
        assert!(temp_path.is_file());
        assert_eq!(
            call(&service, json!({"action":"cancel","uploadId":id}))
                .await
                .unwrap(),
            json!({})
        );
        assert!(service.skin_media.append(&id, 0, "YQ==").await.is_err());
        assert!(!temp_path.exists());
        assert!(upload(&service, b"<svg/>").await.is_err());
        assert!(!service.user_data_dir().await.join("skin-videos").exists());
    }

    #[tokio::test]
    async fn uploaded_images_use_the_same_validated_store() {
        let (service, _root) = test_service("skin-media-image").await;
        let mut cursor = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(8, 8)
            .write_to(&mut cursor, image::ImageFormat::Png)
            .unwrap();
        let bytes = cursor.into_inner();
        let result = upload(&service, &bytes).await.unwrap();
        assert_eq!(result["kind"], "image");
        assert_eq!(result["src"], service.save_skin_image(bytes).await.unwrap());
        assert!(service
            .require_skin_video(result["src"].as_str().unwrap())
            .await
            .is_err());
    }

    #[tokio::test]
    async fn reimport_preserves_a_live_video_and_repairs_tampered_bytes() {
        let (service, root) = test_service("skin-media-reimport").await;
        let bytes = movie(b"vide");
        let input = root.path().join("loop.mp4");
        fs::write(&input, &bytes).await.unwrap();
        let src = service.save_skin_video_file(input.clone()).await.unwrap();
        let path = service.require_skin_video(&src).await.unwrap();
        // The desktop player pins the file's length and modification time for
        // every Range request. Set a distinct time even on coarse filesystems.
        std::fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(1_600_000_000))
            .unwrap();
        let modified = path.metadata().unwrap().modified().unwrap();
        assert_eq!(service.save_skin_video_file(input).await.unwrap(), src);
        assert_eq!(upload(&service, &bytes).await.unwrap()["src"], src);
        assert_eq!(path.metadata().unwrap().modified().unwrap(), modified);

        // Same length, container and filename alone do not establish identity.
        let mut damaged = bytes.clone();
        damaged[CHUNK] ^= 1;
        fs::write(&path, damaged).await.unwrap();
        assert_eq!(service.save_skin_video(bytes.clone()).await.unwrap(), src);
        assert_eq!(fs::read(path).await.unwrap(), bytes);
    }

    #[tokio::test]
    #[cfg(unix)]
    async fn reimport_never_reuses_a_symlink_to_matching_bytes() {
        let (service, root) = test_service("skin-media-reimport-link").await;
        let bytes = movie(b"vide");
        let src = service.save_skin_video(bytes.clone()).await.unwrap();
        let path = service.require_skin_video(&src).await.unwrap();
        let outside = root.path().join("elsewhere.mp4");
        fs::rename(&path, &outside).await.unwrap();
        std::os::unix::fs::symlink(&outside, &path).unwrap();
        assert_eq!(service.save_skin_video(bytes.clone()).await.unwrap(), src);
        assert!(fs::symlink_metadata(&path).await.unwrap().is_file());
        assert_eq!(fs::read(&outside).await.unwrap(), bytes);
    }

    #[tokio::test]
    async fn large_video_streams_to_disk_and_reads_past_the_old_limit() {
        let (service, _root) = test_service("large-skin-video").await;
        let size = 90 * CHUNK as u64;
        assert!(size > 32 * 1024 * 1024);
        let start = service.skin_media.begin(&service, size).await.unwrap();
        let id = start["uploadId"].as_str().unwrap();
        let mut first = movie(b"vide");
        // ISO box size 0 extends the sample payload to the end of the file.
        let mdat = first.len() - CHUNK - 8;
        first[mdat..mdat + 4].fill(0);
        let body = STANDARD.encode(vec![0; CHUNK]);
        for offset in (0..size).step_by(CHUNK) {
            let slice = if offset == 0 {
                &STANDARD.encode(&first[..CHUNK])
            } else {
                &body
            };
            service.skin_media.append(id, offset, slice).await.unwrap();
        }
        let uploaded = call(&service, json!({"action":"finish","uploadId":id}))
            .await
            .unwrap();
        let src = uploaded["src"].as_str().unwrap();
        assert!(service.selected_skin_media_path(src).await.is_err());
        let mut preferences = AppearanceConfig::default();
        preferences
            .save_custom_theme(&json!({
                "name":"Large","scheme":"dark","background":"#121212","accent":"#fefe55",
                "skin":{"workspaceMedia":uploaded}
            }))
            .unwrap();
        service
            .set_config("appearance", &preferences)
            .await
            .unwrap();
        let (path, mime) = service.selected_skin_media_path(src).await.unwrap();
        assert_eq!(mime, "video/mp4");
        assert_eq!(path.metadata().unwrap().len(), size);
        let (_, last, next, total) = service
            .read_skin_chunk(src, size - CHUNK as u64)
            .await
            .unwrap();
        assert_eq!(total, size);
        assert_eq!(last, body);
        assert!(next.is_none());
    }

    #[tokio::test]
    async fn media_access_rechecks_the_seed_even_if_selection_sync_lags() {
        let transfers = Transfers::default();
        let video = format!("skin-video:{}", "b".repeat(64));
        let mut preferences = AppearanceConfig::default();
        preferences
            .save_custom_theme(&json!({
                "name":"Fog", "scheme":"dark", "background":"#132034", "accent":"#fefe55",
                "skin":{"media":{"kind":"video", "src":video}}
            }))
            .unwrap();
        transfers.check_access(&preferences, &video).await.unwrap();
        // Moving the record does not revoke access. Replacing the same slot
        // under a stale selection must revoke it, even for the same file.
        preferences.generated_themes.insert(0, Value::Null);
        transfers.check_access(&preferences, &video).await.unwrap();
        preferences.generated_themes[1]["name"] = json!("Other");
        assert!(transfers.check_access(&preferences, &video).await.is_err());
    }

    #[tokio::test]
    async fn selected_pane_video_round_trips_and_every_chunk_is_checked() {
        let (service, _root) = test_service("skin-media-video").await;
        let mut bytes = movie(b"vide");
        let result = upload(&service, &bytes).await.unwrap();
        let src = result["src"].as_str().unwrap();
        assert_eq!(result["kind"], "video");
        assert_eq!(
            src,
            format!("skin-video:{}", hex::encode(Sha256::digest(&bytes)))
        );
        let read = |offset: usize| json!({"action":"read","src":src,"offset":offset});
        assert!(call(&service, read(0)).await.is_err());
        let mut preferences = AppearanceConfig::default();
        preferences
            .save_custom_theme(&json!({
                "name":"Storm","scheme":"dark","background":"#132034","accent":"#fefe55",
                "skin":{"navigation":{"media":{"kind":"video", "src":src}}}
            }))
            .unwrap();
        service
            .set_config("appearance", &preferences)
            .await
            .unwrap();
        service.reload().await.unwrap();
        let (peer, _peer_root) = test_service("skin-media-video-peer").await;
        peer.set_config("appearance", &preferences).await.unwrap();
        let unavailable = call(&peer, read(0)).await.unwrap_err();
        assert!(unavailable
            .to_string()
            .contains(StoredMedia::Video.unavailable()));
        let first = call(&service, read(0)).await.unwrap();
        assert_eq!(first["mime"], "video/mp4");
        assert_eq!(first["nextOffset"], CHUNK);
        assert_eq!(first["totalBytes"], bytes.len());
        assert_eq!(first["contentBase64"], STANDARD.encode(&bytes[..CHUNK]));
        let second = call(&service, read(CHUNK)).await.unwrap();
        assert_eq!(second["nextOffset"], Value::Null);
        assert_eq!(second["contentBase64"], STANDARD.encode(&bytes[CHUNK..]));
        assert!(call(&service, read(CHUNK * 2)).await.is_err());
        assert!(call(&service, read(1)).await.is_err());
        let path = service.require_skin_video(src).await.unwrap();
        bytes[CHUNK] ^= 1;
        fs::write(&path, &bytes).await.unwrap();
        assert!(call(&service, read(CHUNK))
            .await
            .unwrap_err()
            .to_string()
            .contains(INTEGRITY));
        service.skin_media.indexes.lock().await.clear();
        assert!(call(&service, read(0))
            .await
            .unwrap_err()
            .to_string()
            .contains(INTEGRITY));
        service
            .set_config("appearance.selection", "system")
            .await
            .unwrap();
        assert!(call(&service, read(CHUNK))
            .await
            .unwrap_err()
            .to_string()
            .contains("current skin"));
        assert!(service
            .require_skin_video("skin-video:../config")
            .await
            .is_err());
    }

    #[tokio::test]
    async fn prune_unreferenced_skin_assets_removes_orphans_while_preserving_shared_future_and_staged_files(
    ) {
        let (service, root) = test_service("skin-media-prune").await;
        let distinct_video = |tag: u8| {
            let mut bytes = movie(b"vide");
            *bytes.last_mut().unwrap() = tag;
            bytes
        };
        let orphan_video = service.save_skin_video(distinct_video(1)).await.unwrap();
        let shared_video = service.save_skin_video(distinct_video(2)).await.unwrap();
        let future_video = service.save_skin_video(distinct_video(3)).await.unwrap();
        let staged_video = service.save_skin_video(distinct_video(4)).await.unwrap();
        let icon_file = root.path().join("orphan.svg");
        fs::write(
            &icon_file,
            r#"<svg viewBox="0 0 8 8"><circle cx="4" cy="4" r="3" /></svg>"#,
        )
        .await
        .unwrap();
        let orphan_icon = service.save_skin_icon_file(icon_file).await.unwrap();

        let mut preferences = openbitfun_config_contracts::AppearanceConfig::default();
        preferences
            .save_custom_theme(&json!({
                "name": "Alpha", "scheme": "dark", "background": "#101820", "accent": "#f0e060",
                "skin": {
                    "workspaceMedia": {"kind": "video", "src": orphan_video},
                    "navigation": {"media": {"kind": "video", "src": shared_video}},
                    "icons": {"plus": {"src": orphan_icon}}
                }
            }))
            .unwrap();
        let alpha_id = preferences.selection.clone();
        preferences
            .save_custom_theme(&json!({
                "name": "Beta", "scheme": "dark", "background": "#121822", "accent": "#60e0f0",
                "skin": {
                    "media": {"kind": "video", "src": shared_video}
                }
            }))
            .unwrap();
        // Simulate a future-schema record whose fields this build cannot parse.
        preferences.generated_themes.push(json!({
            "name": "Future", "scheme": "dark", "background": "#111111", "accent": "#ffffff",
            "skin": {"futureSlot": {"media": {"kind": "video", "src": future_video}}}
        }));
        service
            .set_config("appearance", &preferences)
            .await
            .unwrap();
        let previous: Value = service.get_config(Some("appearance")).await.unwrap();

        preferences.delete_custom_theme(&alpha_id).unwrap();
        service
            .set_config("appearance", &preferences)
            .await
            .unwrap();
        service.prune_unreferenced_skin_assets(&previous).await;

        assert!(service.require_skin_video(&orphan_video).await.is_err());
        assert!(service.require_skin_icon(&orphan_icon).await.is_err());
        assert!(service.require_skin_video(&shared_video).await.is_ok());
        assert!(service.require_skin_video(&future_video).await.is_ok());
        assert!(service.require_skin_video(&staged_video).await.is_ok());
    }
}
