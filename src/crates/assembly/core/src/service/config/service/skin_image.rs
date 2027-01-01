//! Image validation is file backed. Keep the image crate's built-in resource
//! safeguards and require a complete decode before publishing a new asset.

use super::skin_media::StoredMedia;
use super::ConfigService;
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use image::{ImageFormat, ImageReader};
use std::io::{BufRead, Seek};
use std::path::PathBuf;

pub(super) fn validate_image(
    reader: impl BufRead + Seek,
    format: ImageFormat,
    decode: bool,
) -> OpenBitFunResult<&'static str> {
    if !matches!(
        format,
        ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::WebP
    ) {
        return Err(OpenBitFunError::validation(
            "Use a PNG, JPEG or WebP skin image",
        ));
    }
    let reader = ImageReader::with_format(reader, format);
    if decode {
        reader
            .decode()
            .map_err(|_| OpenBitFunError::validation("Invalid skin image data"))?;
    } else {
        reader
            .into_dimensions()
            .map_err(|_| OpenBitFunError::validation("Invalid skin image header"))?;
    }
    Ok(format.to_mime_type())
}

impl ConfigService {
    pub async fn save_skin_image(&self, bytes: Vec<u8>) -> OpenBitFunResult<String> {
        StoredMedia::Image.save(self, bytes).await
    }

    pub async fn save_skin_image_file(&self, path: PathBuf) -> OpenBitFunResult<String> {
        self.import_skin_file(path, Some(StoredMedia::Image))
            .await
            .map(|(_, src)| src)
    }

    pub(crate) async fn require_skin_image(&self, src: &str) -> OpenBitFunResult<PathBuf> {
        StoredMedia::Image.require(self, src).await
    }

    /// Older clients expect a single data URL. Reuse verified, base64-aligned
    /// chunks so only the final response has to span the full image.
    pub(super) async fn selected_skin_image(&self, digest: &str) -> OpenBitFunResult<String> {
        let src = format!("skin-image:{digest}");
        let mut data = String::new();
        let mut offset = 0;
        loop {
            let (mime, chunk, next, _) = self.read_skin_chunk(&src, offset).await?;
            if offset == 0 {
                data = format!("data:{mime};base64,");
            }
            data.push_str(&chunk);
            match next {
                Some(next) => offset = next,
                None => return Ok(data),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::test_service;
    use super::*;
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use openbitfun_config_contracts::{custom_theme::skin_image_digest, AppearanceConfig};
    use serde_json::json;
    use sha2::Digest;
    use std::io::Cursor;
    use tokio::fs;

    fn png(width: u32) -> Vec<u8> {
        let mut cursor = Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(width, 8)
            .write_to(&mut cursor, ImageFormat::Png)
            .unwrap();
        cursor.into_inner()
    }

    #[tokio::test]
    async fn selected_skin_image_is_private_read_only_and_checked_on_every_read() {
        let (service, _root) = test_service("skin-images").await;
        let bytes = png(16);
        let src = service.save_skin_image(bytes.clone()).await.unwrap();
        assert_eq!(src, service.save_skin_image(bytes.clone()).await.unwrap());
        let digest = skin_image_digest(&src).unwrap();
        let path = format!("appearance.skin_image.{digest}");
        assert!(service.get_config::<String>(Some(&path)).await.is_err());
        let mut preferences = AppearanceConfig::default();
        preferences
            .save_custom_theme(&json!({
                "name":"Storm", "scheme":"dark", "background":"#112233", "accent":"#eeff44",
                "skin":{"media":{"kind":"image", "src":src}}
            }))
            .unwrap();
        service
            .set_config("appearance", &preferences)
            .await
            .unwrap();
        service.reload().await.unwrap();
        let data: String = service.get_config(Some(&path)).await.unwrap();
        assert_eq!(
            data,
            format!("data:image/png;base64,{}", STANDARD.encode(&bytes))
        );
        assert!(service.set_config(&path, "replacement").await.is_err());
        assert!(service
            .get_config::<String>(Some("appearance.skin_image../config"))
            .await
            .is_err());
        let (peer, _other_root) = test_service("skin-image-peer").await;
        peer.set_config("appearance", &preferences).await.unwrap();
        assert!(peer
            .get_config::<String>(Some(&path))
            .await
            .unwrap_err()
            .to_string()
            .contains(StoredMedia::Image.unavailable()));
        let stored = service.require_skin_image(&src).await.unwrap();
        fs::write(stored, png(24)).await.unwrap();
        assert!(service
            .get_config::<String>(Some(&path))
            .await
            .unwrap_err()
            .to_string()
            .contains("integrity"));
        service.save_skin_image(bytes).await.unwrap();
        service
            .set_config("appearance.selection", "system")
            .await
            .unwrap();
        assert!(service.get_config::<String>(Some(&path)).await.is_err());
    }

    #[tokio::test]
    async fn only_the_current_skins_side_panel_images_are_readable() {
        let (service, _root) = test_service("skin-panes").await;
        let left = service.save_skin_image(png(32)).await.unwrap();
        let right = service.save_skin_image(png(48)).await.unwrap();
        let key = |src: &str| format!("appearance.skin_image.{}", skin_image_digest(src).unwrap());
        let mut preferences = AppearanceConfig::default();
        preferences
            .save_custom_theme(&json!({
                "name":"Side panels", "scheme":"dark", "background":"#151719", "accent":"#f4ef19",
                "skin":{"navigation":{"media":{"kind":"image","src":left}},
                        "auxiliary":{"media":{"kind":"image","src":right}}}
            }))
            .unwrap();
        service
            .set_config("appearance", &preferences)
            .await
            .unwrap();
        service.reload().await.unwrap();
        for (src, width) in [(&left, 32), (&right, 48)] {
            let data: String = service.get_config(Some(&key(src))).await.unwrap();
            assert_eq!(
                data,
                format!("data:image/png;base64,{}", STANDARD.encode(png(width)))
            );
        }
        preferences
            .save_custom_theme(&json!({
                "name":"Desk", "scheme":"dark", "background":"#141617", "accent":"#f4ef19",
                "skin":{"auxiliary":{"media":{"kind":"image","src":left}}}
            }))
            .unwrap();
        service
            .set_config("appearance", &preferences)
            .await
            .unwrap();
        assert!(service
            .get_config::<String>(Some(&key(&left)))
            .await
            .is_ok());
        assert!(service
            .get_config::<String>(Some(&key(&right)))
            .await
            .is_err());
    }

    #[tokio::test]
    async fn large_picker_image_supports_native_paths_and_verified_chunks() {
        use image::codecs::png::{CompressionType, FilterType, PngEncoder};
        use image::{ExtendedColorType, ImageEncoder};
        let (service, root) = test_service("large-skin-image").await;
        let source = root.path().join("picker-result");
        // One grayscale fixture exceeds all three retired product limits.
        PngEncoder::new_with_quality(
            std::fs::File::create(&source).unwrap(),
            CompressionType::Uncompressed,
            FilterType::NoFilter,
        )
        .write_image(&vec![0; 9000 * 1400], 9000, 1400, ExtendedColorType::L8)
        .unwrap();
        assert!(source.metadata().unwrap().len() > 4 * 1024 * 1024);
        let media = service
            .import_skin_media_file(source.clone())
            .await
            .unwrap();
        let src = media["src"].as_str().unwrap();
        assert_eq!(media["kind"], "image");
        assert!(service.selected_skin_media_path(src).await.is_err());
        let mut preferences = AppearanceConfig::default();
        preferences
            .save_custom_theme(&json!({
                "name":"Wide","scheme":"dark","background":"#111213","accent":"#ffcf65",
                "skin":{"workspaceMedia":media}
            }))
            .unwrap();
        service
            .set_config("appearance", &preferences)
            .await
            .unwrap();
        let (stored, mime) = service.selected_skin_media_path(src).await.unwrap();
        assert_ne!(stored, source);
        assert_eq!(mime, "image/png");
        let mut offset = 0;
        let mut digest = sha2::Sha256::new();
        loop {
            let (mime, chunk, next, _) = service.read_skin_chunk(src, offset).await.unwrap();
            assert_eq!(mime, "image/png");
            digest.update(STANDARD.decode(chunk).unwrap());
            let Some(next) = next else {
                break;
            };
            offset = next;
        }
        assert!(offset > 4 * 1024 * 1024);
        assert_eq!(
            src,
            format!("skin-image:{}", hex::encode(digest.finalize()))
        );
        fs::write(&stored, png(33)).await.unwrap();
        assert!(service.selected_skin_media_path(src).await.is_err());
    }

    #[tokio::test]
    async fn invalid_skin_images_are_never_published() {
        let (service, _root) = test_service("invalid-skin-images").await;
        for bytes in [b"<svg/>".to_vec(), png(16)[..32].to_vec()] {
            assert!(service.save_skin_image(bytes).await.is_err());
        }
        assert!(!service.user_data_dir().await.join("skin-images").exists());
    }
}
