//! Skin icons are always static, centered RGBA thumbnails. Neither an SVG
//! document nor the original attachment path reaches config or the renderer.

use super::{skin_media::StoredMedia, ConfigService};
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use openbitfun_config_contracts::custom_theme::skin_icon_digest;
use openbitfun_services_core::skin_icon_assets::{normalize, MAX_STORED_BYTES};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use tokio::io::AsyncReadExt;

impl ConfigService {
    /// The caller must resolve an authorized local attachment before import.
    pub async fn save_skin_icon_file(&self, path: PathBuf) -> OpenBitFunResult<String> {
        let png = tokio::task::spawn_blocking(move || normalize(&path))
            .await
            .map_err(|_| OpenBitFunError::io("Unable to prepare the skin icon"))?
            .map_err(OpenBitFunError::validation)?;
        StoredMedia::Icon.save(self, png).await
    }

    pub(crate) async fn require_skin_icon(&self, src: &str) -> OpenBitFunResult<PathBuf> {
        StoredMedia::Icon.require(self, src).await
    }

    async fn check_selected_icon(&self, src: &str) -> OpenBitFunResult<()> {
        let manager = self.manager.read().await;
        self.skin_media
            .check_selection(&manager.get_config().appearance, |skin| skin.uses_icon(src))
            .await
    }

    pub(super) async fn selected_skin_icon(&self, digest: &str) -> OpenBitFunResult<String> {
        let src = format!("skin-icon:{digest}");
        skin_icon_digest(&src)
            .ok_or_else(|| OpenBitFunError::validation("Invalid skin icon ID"))?;
        self.check_selected_icon(&src).await?;
        let path = self.require_skin_icon(&src).await?;
        let invalid = || OpenBitFunError::io("Saved skin icon failed its integrity check");
        // Our encoder only writes a 128-square thumbnail. Reject oversized
        // replacements before allocating memory for untrusted on-disk bytes.
        let mut bytes = Vec::new();
        tokio::fs::File::open(path)
            .await
            .map_err(|_| invalid())?
            .take(MAX_STORED_BYTES + 1)
            .read_to_end(&mut bytes)
            .await
            .map_err(|_| invalid())?;
        if bytes.len() as u64 > MAX_STORED_BYTES || hex::encode(Sha256::digest(&bytes)) != digest {
            return Err(invalid());
        }
        self.check_selected_icon(&src).await?;
        Ok(format!("data:image/png;base64,{}", STANDARD.encode(bytes)))
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::test_service;
    use super::*;
    use openbitfun_config_contracts::AppearanceConfig;
    use serde_json::json;
    use tokio::fs;

    const SVG: &str = r#"<svg viewBox="0 0 8 8"><circle cx="4" cy="4" r="3" /></svg>"#;

    #[tokio::test]
    async fn only_selected_icons_are_readable_and_background_grants_stay_separate() {
        let (service, root) = test_service("skin-icon-access").await;
        let input = root.path().join("original.svg");
        fs::write(&input, SVG).await.unwrap();
        let src = service.save_skin_icon_file(input.clone()).await.unwrap();
        let digest = skin_icon_digest(&src).unwrap();
        let path = format!("appearance.skin_icon.{digest}");
        let background = format!("appearance.skin_image.{digest}");
        let file = service.require_skin_icon(&src).await.unwrap();
        let png = fs::read(&file).await.unwrap();
        let image = service.save_skin_image(png.clone()).await.unwrap();
        assert_eq!(image, format!("skin-image:{digest}"));
        assert!(service.require_skin_icon(&image).await.is_err());
        assert!(service.require_skin_image(&src).await.is_err());
        assert!(service.get_config::<String>(Some(&path)).await.is_err());
        assert!(service.set_config(&path, "overwrite").await.is_err());
        assert!(service
            .get_config::<String>(Some("appearance.skin_icon.../other"))
            .await
            .is_err());

        let mut prefs = AppearanceConfig::default();
        let seed = |skin| json!({"name":"Icon", "scheme":"dark", "background":"#132134", "accent":"#EEFF88", "skin":skin});
        prefs
            .save_custom_theme(&seed(
                json!({"navigation":{"icons":{"folder":{"src":src}}}}),
            ))
            .unwrap();
        service.set_config("appearance", &prefs).await.unwrap();
        service.reload().await.unwrap();
        let data: String = service.get_config(Some(&path)).await.unwrap();
        assert_eq!(
            data,
            format!("data:image/png;base64,{}", STANDARD.encode(&png))
        );
        assert!(service
            .get_config::<String>(Some(&background))
            .await
            .is_err());
        assert!(service.selected_skin_media_path(&src).await.is_err());
        assert!(service.read_skin_chunk(&src, 0).await.is_err());

        let (peer, _peer_root) = test_service("skin-icon-peer").await;
        peer.set_config("appearance", &prefs).await.unwrap();
        assert!(peer.get_config::<String>(Some(&path)).await.is_err());
        fs::write(&file, b"invalid").await.unwrap();
        assert!(service.get_config::<String>(Some(&path)).await.is_err());
        assert_eq!(service.save_skin_icon_file(input).await.unwrap(), src);

        prefs
            .save_custom_theme(&seed(json!({"media":{"kind":"image", "src":image}})))
            .unwrap();
        service.set_config("appearance", &prefs).await.unwrap();
        assert_eq!(
            service
                .get_config::<String>(Some(&background))
                .await
                .unwrap(),
            data
        );
        assert!(service.get_config::<String>(Some(&path)).await.is_err());
    }
}
