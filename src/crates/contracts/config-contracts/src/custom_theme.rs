//! A generated appearance overlays the existing light or dark palette. Skin
//! settings are declarative, with no raw CSS, executable content or file paths.

pub use openbitfun_product_domains::product_control::SKIN_ICON_NAMES;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use url::Url;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomTheme {
    pub id: String,
    pub label: String,
    pub is_light: bool,
    /// Older hosts omit this capability. It is never part of the saved seed.
    pub can_delete: bool,
    pub can_set_media: bool,
    pub can_set_workspace_media: bool,
    pub can_import_local_media: bool,
    pub can_style_controls: bool,
    pub can_set_icons: bool,
    pub palette: BTreeMap<&'static str, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skin: Option<Skin>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Seed<'a> {
    name: &'a str,
    scheme: &'a str,
    background: &'a str,
    accent: &'a str,
    sidebar: Option<&'a str>,
    foreground: Option<&'a str>,
    skin: Option<Skin>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Shape {
    Square,
    Rounded,
    Pill,
    Cut,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Font {
    Sans,
    Mono,
    Serif,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum IconStyle {
    Thin,
    Bold,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Pattern {
    Grid,
    Dots,
    Diagonal,
    Scanlines,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Motion {
    Scan,
    Pulse,
    Particles,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaKind {
    Image,
    Video,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Media {
    pub kind: MediaKind,
    pub src: String,
}

/// One theme-tinted SVG path in a 24×24 view box, or a processed image
/// owned by the executing device. Raw SVG documents are never persisted.
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum SkinIcon {
    Path {
        path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        fill: Option<bool>,
    },
    Source {
        src: String,
    },
}

impl SkinIcon {
    pub fn validate(&self) -> Result<(), String> {
        use svgtypes::{PathParser, PathSegment};
        match self {
            Self::Source { src } => skin_icon_digest(src)
                .map(|_| ())
                .ok_or_else(|| "Expected a saved skin-icon reference".into()),
            Self::Path { path, .. } => {
                let mut draws = false;
                for segment in PathParser::from(path.as_str()) {
                    match segment.map_err(|_| "Expected SVG path data in a 24×24 view box")? {
                        PathSegment::MoveTo { .. } | PathSegment::ClosePath { .. } => {}
                        PathSegment::EllipticalArc { rx, ry, .. } if rx < 0.0 || ry < 0.0 => {
                            return Err("SVG arc radii cannot be negative".into());
                        }
                        _ => draws = true,
                    }
                }
                if !draws || path.trim_end().ends_with(',') {
                    return Err("Expected a complete SVG path with a drawing command".into());
                }
                Ok(())
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Skin {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shape: Option<Shape>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub button_shape: Option<Shape>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub composer_shape: Option<Shape>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bubble_shape: Option<Shape>,
    #[serde(flatten)]
    pub effects: Effects,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media: Option<Media>,
    /// One continuous background across all panes. Per-region media stays
    /// in the seed so removing this layer restores the previous arrangement.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_media: Option<Media>,
    #[serde(flatten)]
    pub backdrop: Backdrop,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub navigation: Option<Pane>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auxiliary: Option<Pane>,
    // Sort by slot, so input key order cannot change the saved identity.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub controls: Option<BTreeMap<ControlSlot, ControlStyle>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ControlSlot {
    Menu,
    MenuItem,
    Picker,
    PickerItem,
    TabBar,
    Tab,
    Dialog,
    Field,
    Badge,
    Tooltip,
    Toast,
    Toolbar,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ControlStyle {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shape: Option<Shape>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selected_shape: Option<Shape>,
    #[serde(skip_serializing_if = "Option::is_none")]
    background: Option<SkinColor>,
    #[serde(skip_serializing_if = "Option::is_none")]
    foreground: Option<SkinColor>,
    #[serde(skip_serializing_if = "Option::is_none")]
    border: Option<SkinColor>,
    #[serde(skip_serializing_if = "Option::is_none")]
    hover: Option<SkinColor>,
    #[serde(skip_serializing_if = "Option::is_none")]
    selection: Option<SkinColor>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fill_opacity: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub outline: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub glass: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub glow: Option<bool>,
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub selection_text: Option<String>,
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub hover_text: Option<String>,
}

impl ControlStyle {
    fn composite(&self, backdrop: Rgb, color: SkinColor) -> Rgb {
        backdrop.mix(color.0, self.fill_opacity.unwrap_or(100).into())
    }

    fn project(&mut self, backdrop: Rgb) {
        // Contrast depends on the visible fill, including the parent showing
        // through translucent rows, rather than the opaque seed color.
        if let Some(color) = self.background {
            let bg = self.composite(backdrop, color);
            let ink = bg.ink();
            let text = self.foreground.map_or(ink, |color| color.0);
            self.foreground = Some(SkinColor(text.readable(bg, ink)));
        }
        self.selection_text = self
            .selection
            .map(|color| self.composite(backdrop, color).ink().hex());
        self.hover_text = self
            .hover
            .map(|color| self.composite(backdrop, color).ink().hex());
    }
}

/// A pane never contains another pane, a composer or message bubbles.
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Pane {
    #[serde(skip_serializing_if = "Option::is_none")]
    background: Option<SkinColor>,
    #[serde(skip_serializing_if = "Option::is_none")]
    foreground: Option<SkinColor>,
    #[serde(skip_serializing_if = "Option::is_none")]
    accent: Option<SkinColor>,
    #[serde(skip_serializing_if = "Option::is_none")]
    border: Option<SkinColor>,
    #[serde(skip_serializing_if = "Option::is_none")]
    selection: Option<SkinColor>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shape: Option<Shape>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub button_shape: Option<Shape>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selected_shape: Option<Shape>,
    #[serde(flatten)]
    pub effects: Effects,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media: Option<Media>,
    #[serde(flatten)]
    pub backdrop: Backdrop,
    #[serde(skip_deserializing, flatten)]
    pub paint: Option<PanePaint>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PanePaint {
    pub palette: BTreeMap<&'static str, String>,
    pub is_light: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selection_text: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Effects {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub card_shape: Option<Shape>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub outline: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub glow: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub glass: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub font: Option<Font>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon_style: Option<IconStyle>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icons: Option<BTreeMap<String, SkinIcon>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gradient: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pattern: Option<Pattern>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub corners: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stripes: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub motion: Option<Motion>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Backdrop {
    #[serde(default = "media_opacity")]
    pub media_opacity: u8,
    #[serde(default = "pattern_opacity")]
    pub pattern_opacity: u8,
    #[serde(default = "pattern_spacing")]
    pub spacing: u8,
}

fn media_opacity() -> u8 {
    25
}

fn pattern_opacity() -> u8 {
    8
}

fn pattern_spacing() -> u8 {
    36
}

impl Media {
    pub fn validate(&mut self) -> Result<(), String> {
        let saved = match self.kind {
            MediaKind::Image => skin_image_digest(&self.src),
            MediaKind::Video => skin_video_digest(&self.src),
        };
        if saved.is_none() {
            self.src = media_url(&self.src).ok_or(
                "Use saved skin media or a public HTTPS media URL without credentials, query, fragment or custom port",
            )?;
        }
        Ok(())
    }
}

impl Skin {
    pub fn uses_image(&self, src: &str) -> bool {
        self.uses_media(MediaKind::Image, src)
    }

    pub fn uses_video(&self, src: &str) -> bool {
        self.uses_media(MediaKind::Video, src)
    }

    pub fn uses_icon(&self, src: &str) -> bool {
        [
            Some(&self.effects),
            self.navigation.as_ref().map(|pane| &pane.effects),
            self.auxiliary.as_ref().map(|pane| &pane.effects),
        ]
        .into_iter()
        .flatten()
        .filter_map(|effects| effects.icons.as_ref())
        .flat_map(BTreeMap::values)
        .any(|icon| matches!(icon, SkinIcon::Source { src: saved } if saved == src))
    }

    fn uses_media(&self, kind: MediaKind, src: &str) -> bool {
        // Only the visible source can authorize reads of private host assets.
        if let Some(media) = &self.workspace_media {
            return media.kind == kind && media.src == src;
        }
        [
            self.media.as_ref(),
            self.navigation
                .as_ref()
                .and_then(|pane| pane.media.as_ref()),
            self.auxiliary.as_ref().and_then(|pane| pane.media.as_ref()),
        ]
        .into_iter()
        .flatten()
        .any(|media| media.kind == kind && media.src == src)
    }

    fn validated(mut self) -> Result<Self, String> {
        self.backdrop.validate(&mut self.effects, &mut self.media)?;
        if let Some(media) = &mut self.workspace_media {
            media.validate()?;
        }
        for pane in [&mut self.navigation, &mut self.auxiliary]
            .into_iter()
            .flatten()
        {
            pane.backdrop.validate(&mut pane.effects, &mut pane.media)?;
        }
        if let Some(controls) = &self.controls {
            if controls
                .values()
                .any(|style| style.fill_opacity.is_some_and(|opacity| opacity > 100))
            {
                return Err("Control fillOpacity must be between 0 and 100".into());
            }
        }
        Ok(self)
    }
}

impl Backdrop {
    fn validate(&self, effects: &mut Effects, media: &mut Option<Media>) -> Result<(), String> {
        for (key, value, min, max) in [
            ("mediaOpacity", self.media_opacity, 5, 60),
            ("patternOpacity", self.pattern_opacity, 2, 30),
            ("spacing", self.spacing, 12, 96),
        ] {
            if !(min..=max).contains(&value) {
                return Err(format!("Skin {key} must be between {min} and {max}"));
            }
        }
        if let Some(color) = &mut effects.gradient {
            *color = Rgb::parse("skin.gradient", color)?.hex();
        }
        if let Some(icons) = &effects.icons {
            for (name, icon) in icons {
                if !SKIN_ICON_NAMES.contains(&name.as_str()) {
                    return Err(format!("Unknown skin icon {name}"));
                }
                icon.validate()
                    .map_err(|error| format!("Icon {name}: {error}"))?;
            }
        }
        if let Some(media) = media {
            media.validate()?;
        }
        Ok(())
    }
}

/// Persisted media is addressed by its SHA-256 digest. Session attachment
/// references must be resolved by the executing host before configuration.
pub fn skin_image_digest(src: &str) -> Option<&str> {
    media_digest(src.strip_prefix("skin-image:")?)
}

pub fn skin_video_digest(src: &str) -> Option<&str> {
    media_digest(src.strip_prefix("skin-video:")?)
}

pub fn skin_icon_digest(src: &str) -> Option<&str> {
    media_digest(src.strip_prefix("skin-icon:")?)
}

fn media_digest(digest: &str) -> Option<&str> {
    (digest.len() == 64
        && digest
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
    .then_some(digest)
}

/// Syntactic checks only. A saved theme must not contain a local path,
/// literal address, or URL credentials. The client controls media loading.
fn media_url(src: &str) -> Option<String> {
    if src.chars().count() > 2048
        || src.contains(['\\', '?', '#'])
        || src.contains(|c: char| c.is_control() || c.is_whitespace())
    {
        return None;
    }
    let authority = src.strip_prefix("https://")?.split('/').next()?;
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    let url = Url::parse(src).ok()?;
    let domain = url.domain()?;
    if url.port().is_some()
        || !domain.contains('.')
        || domain.len() > 253
        || domain.split('.').any(|label| {
            label.is_empty()
                || label.len() > 63
                || label.starts_with('-')
                || label.ends_with('-')
                || !label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
        || matches!(
            domain.rsplit('.').next()?,
            "localhost"
                | "local"
                | "internal"
                | "lan"
                | "home"
                | "arpa"
                | "onion"
                | "invalid"
                | "test"
        )
    {
        return None;
    }
    Some(url.into())
}

/// Skin inputs hash their normalized hex form, only the original theme seed
/// represents RGB as bytes in its stable pre-skin identity.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize, Serialize)]
#[serde(try_from = "String", into = "String")]
struct SkinColor(Rgb);

impl TryFrom<String> for SkinColor {
    type Error = String;
    fn try_from(color: String) -> Result<Self, Self::Error> {
        Rgb::parse("skin color", &color).map(Self)
    }
}

impl From<SkinColor> for String {
    fn from(color: SkinColor) -> Self {
        color.0.hex()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
struct Rgb([u8; 3]);

const BLACK: Rgb = Rgb([0; 3]);
const WHITE: Rgb = Rgb([255; 3]);

impl Rgb {
    fn parse(field: &str, value: &str) -> Result<Self, String> {
        let mut bytes = [0; 3];
        if !value.starts_with('#') || hex::decode_to_slice(&value[1..], &mut bytes).is_err() {
            return Err(format!("Theme {field} must be a #RRGGBB color"));
        }
        Ok(Self(bytes))
    }

    fn hex(self) -> String {
        format!("#{}", hex::encode(self.0))
    }

    fn rgba(self, opacity: f32) -> String {
        let [r, g, b] = self.0;
        format!("rgba({r}, {g}, {b}, {opacity})")
    }

    fn mix(self, other: Self, percent: u16) -> Self {
        Self(std::array::from_fn(|i| {
            let a = u16::from(self.0[i]);
            let b = u16::from(other.0[i]);
            ((a * (100 - percent) + b * percent + 50) / 100) as u8
        }))
    }

    fn luminance(self) -> f64 {
        let [r, g, b] = self.0.map(|c| {
            let v = f64::from(c) / 255.0;
            if v <= 0.04045 {
                v / 12.92
            } else {
                ((v + 0.055) / 1.055).powf(2.4)
            }
        });
        0.2126 * r + 0.7152 * g + 0.0722 * b
    }

    fn ink(self) -> Self {
        if self.contrast(BLACK) > self.contrast(WHITE) {
            BLACK
        } else {
            WHITE
        }
    }

    fn contrast(self, other: Self) -> f64 {
        let a = self.luminance();
        let b = other.luminance();
        (a.max(b) + 0.05) / (a.min(b) + 0.05)
    }

    /// Find the smallest adjustment toward the high-contrast ink that
    /// reaches 4.5:1, testing the rounded sRGB values the UI will receive.
    fn readable(self, surface: Self, ink: Self) -> Self {
        let base = surface.luminance() + 0.05;
        let readable = |color: Self| {
            let value = color.luminance() + 0.05;
            if ink == WHITE {
                value >= 4.5 * base
            } else {
                base >= 4.5 * value
            }
        };
        if readable(self) {
            return self;
        }
        let (mut low, mut high) = (0, 100);
        while high - low > 1 {
            let mid = (low + high) / 2;
            if readable(self.mix(ink, mid)) {
                high = mid;
            } else {
                low = mid;
            }
        }
        self.mix(ink, high)
    }
}

impl CustomTheme {
    pub fn generate(value: &Value) -> Result<Self, String> {
        if !value.is_object() {
            return Err("Theme must be an object".into());
        }
        // Serde can also decode structs from positional sequences. Reject them
        // on disk just as the tool's closed object schema does on the wire.
        if let Some(skin) = value.get("skin") {
            if let Some(controls) = skin.get("controls") {
                let slots = controls
                    .as_object()
                    .ok_or("Skin controls must be an object")?;
                for style in slots.values() {
                    let fields = style.as_object().ok_or("Control style must be an object")?;
                    if fields.values().any(Value::is_null) {
                        return Err(
                            "Omit unspecified control style fields instead of using null".into(),
                        );
                    }
                }
            }
            for layer in [Some(skin), skin.get("navigation"), skin.get("auxiliary")]
                .into_iter()
                .flatten()
            {
                if let Some(icons) = layer.get("icons") {
                    let icons = icons.as_object().ok_or("Skin icons must be an object")?;
                    if icons.values().any(|icon| {
                        !icon.is_object() || icon.get("fill").is_some_and(Value::is_null)
                    }) {
                        return Err("Expected an icon object with a path or source".into());
                    }
                }
                if !layer.is_object()
                    || ["media", "workspaceMedia"]
                        .iter()
                        .any(|key| layer.get(*key).is_some_and(|media| !media.is_object()))
                {
                    return Err("Theme skin, pane and media must be objects".into());
                }
            }
        }
        let seed = Seed::deserialize(value).map_err(|error| format!("Invalid theme: {error}"))?;
        let label = seed.name.trim();
        if label.is_empty()
            || seed.name.chars().count() > 48
            || seed.name.contains(char::is_control)
        {
            return Err("Theme name must be 1–48 characters on one line".into());
        }
        let (is_light, ink) = match seed.scheme {
            "light" => (true, BLACK),
            "dark" => (false, WHITE),
            _ => return Err("Theme scheme must be light or dark".into()),
        };
        let bg = Rgb::parse("background", seed.background)?;
        let color = Rgb::parse("accent", seed.accent)?;
        let sidebar = seed.sidebar.map(|s| Rgb::parse("sidebar", s)).transpose()?;
        let foreground = seed
            .foreground
            .map(|s| Rgb::parse("foreground", s))
            .transpose()?;
        let mut skin = seed.skin.map(Skin::validated).transpose()?;

        // Base identity on the normalized input. Palette refinements must
        // leave saved selections and retried requests pointing at the same ID.
        let base = (label, is_light, bg, color, sidebar, foreground);
        let bytes = match &skin {
            Some(skin) => serde_json::to_vec(&(base, skin)),
            None => serde_json::to_vec(&base),
        }
        .map_err(|error| error.to_string())?;
        let id = format!("custom-{}", hex::encode(&Sha256::digest(bytes)[..12]));

        // Check the most tinted surface on each plane. A light theme can
        // have a dark navigation bar (and vice versa).
        let sidebar = sidebar.unwrap_or_else(|| bg.mix(BLACK, if is_light { 4 } else { 25 }));
        let canvas = Plane::new(bg, ink, foreground, color).ok_or_else(|| {
            format!(
                "Choose a more clearly {} background for readable text",
                seed.scheme
            )
        })?;
        let chrome_ink = sidebar.ink();
        let chrome = Plane::new(
            sidebar,
            chrome_ink,
            (chrome_ink == ink).then_some(canvas.text),
            color,
        )
        .ok_or("Choose a lighter or darker sidebar for readable text")?;
        // Only normalized inputs contribute to identity. Derived palette changes
        // can ship without invalidating a saved skin selection.
        if let Some(skin) = &mut skin {
            if let Some(pane) = &mut skin.navigation {
                pane.project(chrome, color)?;
            }
            if let Some(pane) = &mut skin.auxiliary {
                pane.project(canvas, color)?;
            }
            if let Some(controls) = &mut skin.controls {
                let surface = |slot| {
                    controls.get(&slot).map(|style| {
                        style
                            .background
                            .map_or(bg, |color| style.composite(bg, color))
                    })
                };
                let menu = surface(ControlSlot::Menu).unwrap_or(bg);
                let picker = surface(ControlSlot::Picker).unwrap_or(menu);
                let tabs = surface(ControlSlot::TabBar).unwrap_or(bg);
                for (slot, style) in controls {
                    style.project(match slot {
                        ControlSlot::MenuItem => menu,
                        ControlSlot::PickerItem => picker,
                        ControlSlot::Tab => tabs,
                        _ => bg,
                    });
                }
            }
        }
        let palette = canvas.palette(chrome);
        Ok(Self {
            id,
            label: label.to_owned(),
            is_light,
            can_delete: true,
            can_set_media: true,
            can_set_workspace_media: true,
            can_import_local_media: true,
            can_style_controls: true,
            can_set_icons: true,
            palette,
            skin,
        })
    }
}

/// The same contrast model and control colors serve canvas, chrome and
/// independent panes, even when adjacent surfaces use opposite schemes.
#[derive(Clone, Copy)]
struct Plane {
    bg: Rgb,
    ink: Rgb,
    text: Rgb,
    accent: Rgb,
}

impl Plane {
    fn new(bg: Rgb, ink: Rgb, foreground: Option<Rgb>, color: Rgb) -> Option<Self> {
        let tinted = bg.mix(ink, 10);
        if tinted.contrast(ink) < 4.5 {
            return None;
        }
        let text = foreground
            .unwrap_or_else(|| bg.mix(ink, 90))
            .readable(tinted, ink);
        Some(Self {
            bg,
            ink,
            text,
            accent: color.readable(tinted, ink),
        })
    }

    fn palette(self, chrome: Self) -> BTreeMap<&'static str, String> {
        let Self {
            bg,
            ink,
            text,
            accent,
        } = self;
        let Self {
            bg: sidebar,
            ink: chrome_ink,
            text: chrome_text,
            ..
        } = chrome;
        let is_light = ink == BLACK;
        let paper = if is_light { WHITE } else { BLACK };
        let active = sidebar.mix(chrome_ink, 10);
        let tinted = bg.mix(ink, 10);
        let muted = text.mix(bg, 36).readable(tinted, ink);
        let hover = accent.mix(ink, 10);
        let raised = bg.mix(WHITE, if is_light { 45 } else { 4 });
        let elevated = bg.mix(WHITE, if is_light { 70 } else { 6 });
        BTreeMap::from([
            ("chromeBg", sidebar.hex()),
            ("chromeText", chrome_text.hex()),
            (
                "chromeTextMuted",
                chrome_text
                    .mix(sidebar, 32)
                    .readable(active, chrome_ink)
                    .hex(),
            ),
            ("chromeHover", chrome_ink.rgba(0.06)),
            ("chromeActive", chrome_ink.rgba(0.10)),
            ("chromeBorder", chrome_ink.rgba(0.12)),
            ("chromeInputBg", sidebar.mix(chrome_ink, 5).hex()),
            ("chromeAccent", chrome.accent.hex()),
            ("canvas", bg.hex()),
            (
                "canvasSubtle",
                bg.mix(BLACK, if is_light { 3 } else { 12 }).hex(),
            ),
            ("panel", sidebar.hex()),
            ("panelRaised", raised.hex()),
            ("panelHover", bg.mix(ink, 6).hex()),
            (
                "surfaceTertiary",
                bg.mix(BLACK, if is_light { 5 } else { 18 }).hex(),
            ),
            ("surfaceElevated", elevated.hex()),
            ("popoverBg", elevated.hex()),
            ("inputBg", bg.hex()),
            ("glassSurface", elevated.rgba(0.92)),
            ("glassChromeBg", sidebar.rgba(0.92)),
            ("glassOverlayBg", elevated.rgba(0.97)),
            ("userBubble", bg.mix(accent, 10).hex()),
            ("userBubbleText", text.hex()),
            ("chip", bg.mix(ink, 7).hex()),
            ("text", text.hex()),
            (
                "textSecondary",
                text.mix(bg, 19).readable(tinted, ink).hex(),
            ),
            ("textMuted", muted.hex()),
            ("textElevatedMuted", muted.hex()),
            ("accent", accent.hex()),
            ("accentHover", hover.hex()),
            ("accentSoft", accent.rgba(0.10)),
            ("accentBorder", accent.rgba(0.30)),
            ("borderFocus", accent.hex()),
            ("fieldFocusBorder", accent.hex()),
            ("brandWarm", accent.hex()),
            ("brandWarmFg", paper.hex()),
            ("actionPrimaryBg", accent.hex()),
            ("actionPrimaryHover", hover.hex()),
            ("actionPrimaryPressed", accent.mix(ink, 20).hex()),
            ("actionPrimaryFg", paper.hex()),
            ("actionSolid", accent.hex()),
            ("actionSolidHover", hover.hex()),
            ("actionSolidFg", paper.hex()),
            ("switchOn", accent.readable(WHITE, BLACK).hex()),
        ])
    }
}

impl Pane {
    fn project(&mut self, inherited: Plane, accent: Rgb) -> Result<(), String> {
        let bg = self.background.map_or(inherited.bg, |color| color.0);
        let ink = bg.ink();
        let foreground = self
            .foreground
            .map(|color| color.0)
            .or_else(|| (ink == inherited.ink).then_some(inherited.text));
        let accent = self.accent.map_or(accent, |color| color.0);
        let pane = Plane::new(bg, ink, foreground, accent)
            .ok_or("Choose a lighter or darker pane background for readable text")?;
        let mut palette = pane.palette(pane);
        if let Some(border) = self.border {
            for key in ["border", "borderSubtle", "chromeBorder"] {
                palette.insert(key, border.0.hex());
            }
        }
        self.paint = Some(PanePaint {
            palette,
            is_light: ink == BLACK,
            // Small status icons and timestamps share the selected label ink.
            selection_text: self.selection.map(|selection| selection.0.ink().hex()),
        });
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn normalized_input_has_a_stable_id_and_only_supplies_palette_overrides() {
        let mut input = json!({
            "name": " 深海 ", "scheme": "dark", "background": "#0B1E32",
            "accent": "#63E6BE", "sidebar": "#102A43", "foreground": "#E6F4FF"
        });
        let theme = CustomTheme::generate(&input).unwrap();
        // IDs from before skin support must survive in-place upgrades.
        assert_eq!(theme.id, "custom-047810055a84edc14b0442cf");
        assert_eq!(theme.label, "深海");
        let wire = serde_json::to_value(&theme).unwrap();
        assert!(wire.get("skin").is_none());
        assert_eq!(wire["isLight"], false);
        assert_eq!(wire["canDelete"], true);
        assert_eq!(wire["canSetWorkspaceMedia"], true);
        assert_eq!(wire["canStyleControls"], true);
        assert_eq!(wire["palette"]["canvas"], "#0b1e32");
        assert_eq!(wire["palette"]["chromeBg"], "#102a43");
        assert_eq!(wire["palette"]["text"], "#e6f4ff");
        assert_eq!(wire["palette"]["accent"], "#63e6be");
        input["name"] = json!("深海");
        input["accent"] = json!("#63e6be");
        assert_eq!(theme, CustomTheme::generate(&input).unwrap());
        input["accent"] = json!("#daabff");
        assert_ne!(theme.id, CustomTheme::generate(&input).unwrap().id);
    }

    #[test]
    fn skin_is_normalized_for_display_and_persists_as_a_compact_seed() {
        let mut input = json!({
            "name": "Signal", "scheme": "dark", "background": "#141414", "accent": "#F6EF12",
            "skin": {
                "shape": "cut", "buttonShape": "square", "bubbleShape": "pill",
                "composerShape": "cut", "cardShape": "rounded", "font": "mono", "iconStyle": "thin",
                "outline": true, "glow": true, "glass": true, "gradient": "#454011",
                "pattern": "grid", "corners": true, "stripes": true, "motion": "scan",
                "media": {"kind":"video", "src":"https://media.example.com/signal.mp4"}
            }
        });
        let mut preferences = crate::AppearanceConfig::default();
        preferences.save_custom_theme(&input).unwrap();
        let saved = json!(preferences);
        assert_eq!(saved["generated_themes"][0], input);
        let restored: crate::AppearanceConfig = serde_json::from_value(saved).unwrap();
        let theme = restored.custom_themes().next().unwrap();
        assert_eq!(theme.id, restored.selection);
        assert_eq!(theme.id, "custom-cc533875bdc54945da6575b3");
        input["skin"]["spacing"] = json!(36);
        input["skin"]["mediaOpacity"] = json!(25);
        input["skin"]["patternOpacity"] = json!(8);
        assert_eq!(json!(theme)["skin"], input["skin"]);
        assert_eq!(CustomTheme::generate(&input).unwrap(), theme);
        input["skin"]["buttonShape"] = json!("pill");
        assert_ne!(CustomTheme::generate(&input).unwrap().id, theme.id);
        input["skin"]["media"] = json!({"kind":"image", "src":"https://media.example.com/bg.jpg"});
        assert!(CustomTheme::generate(&input).is_ok());
    }

    #[test]
    fn control_overrides_keep_a_stable_seed_and_project_readable_state_colors() {
        let mut seed = json!({
            "name":"Tide","scheme":"dark","background":"#101315","accent":"#ffdf33",
            "skin":{"shape":"cut","navigation":{"pattern":"grid"},"controls":{
                "badge":{"fillOpacity":0},
                "tabBar":{"background":"#0B0C0D"},
                "menuItem":{"selectedShape":"cut","hover":"#121314","selection":"#F5EB17"},
                "menu":{"shape":"rounded","background":"#FFFFFF","foreground":"#EEEEEE",
                    "border":"#AABBCC","fillOpacity":100,"outline":false,"glass":true,"glow":false}
            }}
        });
        let mut preferences = crate::AppearanceConfig::default();
        preferences.save_custom_theme(&seed).unwrap();
        let restored: crate::AppearanceConfig = serde_json::from_value(json!(preferences)).unwrap();
        let theme = restored.custom_themes().next().unwrap();
        assert_eq!(restored.generated_themes[0], seed);
        assert_eq!(theme.id, restored.selection);
        assert_eq!(theme.id, "custom-4f572b5c9310ba8589299ab9");
        let wire = json!(theme);
        assert_eq!(wire["canStyleControls"], true);
        let controls = &wire["skin"]["controls"];
        let menu = &controls["menu"];
        assert_eq!(menu["border"], "#aabbcc");
        assert_eq!(menu["outline"], false);
        assert_eq!(menu["fillOpacity"], 100);
        let text = Rgb::parse("text", menu["foreground"].as_str().unwrap()).unwrap();
        assert!(text.contrast(WHITE) >= 4.5);
        assert_eq!(controls["menuItem"]["hoverText"], "#ffffff");
        assert_eq!(controls["menuItem"]["selectionText"], "#000000");
        assert!(controls["menuItem"].get("foreground").is_none());
        assert_eq!(controls["tabBar"]["foreground"], "#ffffff");
        assert_eq!(controls["badge"], json!({"fillOpacity":0}));
        assert!(controls.get("picker").is_none());
        assert!(wire["skin"]["navigation"].get("controls").is_none());
        seed["skin"]["controls"]["menu"]["border"] = json!("#aabbcc");
        assert_eq!(CustomTheme::generate(&seed).unwrap(), theme);
        seed["skin"]["controls"]["menu"]["shape"] = json!("pill");
        assert_ne!(CustomTheme::generate(&seed).unwrap().id, theme.id);
    }

    #[test]
    fn translucent_rows_use_the_visible_parent_for_contrast() {
        let seed = json!({
            "name":"Glass", "scheme":"dark", "background":"#101315", "accent":"#ffdf33",
            "skin":{"controls":{
                "menu":{"background":"#ffffff"},
                "menuItem":{"hover":"#000000","fillOpacity":5},
                "picker":{"background":"#ffffff","fillOpacity":10},
                "pickerItem":{"selection":"#ffffff","fillOpacity":10},
                "tabBar":{"background":"#ffffff"},
                "tab":{"background":"#000000","fillOpacity":0}
            }}
        });
        let wire = serde_json::to_value(CustomTheme::generate(&seed).unwrap()).unwrap();
        let controls = &wire["skin"]["controls"];
        assert_eq!(controls["menuItem"]["hoverText"], "#000000");
        assert_eq!(controls["pickerItem"]["selectionText"], "#ffffff");
        assert_eq!(controls["tab"]["foreground"], "#000000");
    }

    #[test]
    fn controls_are_root_only_and_reject_unknown_or_derived_styles() {
        let mut seed = json!({
            "name":"Ink","scheme":"dark","background":"#101315","accent":"#ffdf33",
            "skin":{"controls":{
                "menu":{}, "menuItem":{}, "picker":{}, "pickerItem":{}, "tabBar":{}, "tab":{},
                "dialog":{}, "field":{}, "badge":{}, "tooltip":{}, "toast":{}, "toolbar":{}
            }}
        });
        let wire = json!(CustomTheme::generate(&seed).unwrap());
        assert_eq!(wire["skin"]["controls"], seed["skin"]["controls"]);
        for invalid in [
            json!(null),
            json!([]),
            json!({"menu":[]}),
            json!({"picker":null}),
            json!({"menu_item":{}}),
            json!({"panel":{}}),
            json!({"field":{"shape":null}}),
            json!({"tab":{"selectedShape":"star"}}),
            json!({"dialog":{"controls":{}}}),
            json!({"badge":{"glow":"true"}}),
            json!({"menu":{"css":"color:red"}}),
            json!({"tab":{"foreground":"#ABC"}}),
            json!({"field":{"hover":"#gggggg"}}),
            json!({"menu":{"selection":"url()"}}),
            json!({"menuItem":{"selectionText":"#FFFFFF"}}),
            json!({"tab":{"hoverText":"#FFFFFF"}}),
            json!({"tabBar":{"fillOpacity":101}}),
            json!({"picker":{"fillOpacity":-1}}),
            json!({"tooltip":{"fillOpacity":1.5}}),
        ] {
            seed["skin"]["controls"] = invalid;
            assert!(CustomTheme::generate(&seed).is_err(), "{seed}");
        }
        for pane in ["navigation", "auxiliary"] {
            seed["skin"] = json!({pane:{"controls":{"menu":{}}}});
            assert!(CustomTheme::generate(&seed).is_err(), "{seed}");
        }
    }

    #[test]
    fn pane_styles_are_independent_and_only_inputs_affect_the_saved_selection() {
        let src = format!("skin-image:{}", "0123abcd".repeat(8));
        let mut seed = json!({
            "name":"Signal", "scheme":"dark", "background":"#121212", "accent":"#E3FF96",
            "skin":{
                "navigation":{"background":"#F8F8F4", "foreground":"#EAEAEA", "accent":"#115588",
                    "border":"#789ABC", "selection":"#322C71", "shape":"cut", "selectedShape":"pill",
                    "media":{"kind":"image", "src":src}, "motion":"scan", "spacing":44},
                "auxiliary":{"background":"#081122", "accent":"#EEFF66", "font":"mono",
                    "pattern":"grid", "media":{"kind":"video","src":"https://media.example.com/aux.mp4"}}
            }
        });
        let mut preferences = crate::AppearanceConfig::default();
        preferences.save_custom_theme(&seed).unwrap();
        let theme = preferences.custom_themes().next().unwrap();
        assert_eq!(preferences.generated_themes[0], seed);
        assert_eq!(theme.id, preferences.selection);
        assert_eq!(theme.palette["canvas"], "#121212");
        assert_eq!(theme.palette["accent"], "#e3ff96");
        assert!(theme.skin.as_ref().unwrap().uses_image(&src));
        let wire = json!(theme);
        let nav = &wire["skin"]["navigation"];
        let aux = &wire["skin"]["auxiliary"];
        assert_eq!(nav["isLight"], true);
        assert_eq!(nav["palette"]["canvas"], "#f8f8f4");
        assert_eq!(nav["palette"]["chromeBg"], "#f8f8f4");
        assert_eq!(nav["palette"]["chromeAccent"], "#115588");
        for border in ["border", "borderSubtle", "chromeBorder"] {
            assert_eq!(nav["palette"][border], "#789abc");
        }
        assert_eq!(nav["selectedShape"], "pill");
        assert_eq!(nav["selection"], "#322c71");
        let rgb = |v: &Value| Rgb::parse("test", v.as_str().unwrap()).unwrap();
        assert_eq!(nav["selectionText"], "#ffffff");
        for key in ["text", "textMuted", "chromeText", "chromeTextMuted"] {
            assert!(rgb(&nav["palette"][key]).contrast(rgb(&nav["background"])) >= 4.5);
        }
        assert_eq!(aux["isLight"], false);
        assert_eq!(aux["palette"]["canvas"], "#081122");
        assert_eq!(aux["palette"]["accent"], "#eeff66");
        assert_eq!(aux["spacing"], 36);
        assert_eq!(aux["patternOpacity"], 8);
        assert_eq!(aux["mediaOpacity"], 25);
        assert!(aux.get("selectionText").is_none());
        assert!(aux.get("selection").is_none());
        seed["skin"]["navigation"]["background"] = json!("#f8f8f4");
        assert_eq!(CustomTheme::generate(&seed).unwrap().id, theme.id);
        seed["skin"]["auxiliary"]["shape"] = json!("cut");
        assert_ne!(CustomTheme::generate(&seed).unwrap().id, theme.id);
    }

    #[test]
    fn partial_pane_styles_inherit_their_own_plane_and_cannot_inject_paint() {
        let mut seed = json!({
            "name":"Studio", "scheme":"light", "background":"#f0f0f0", "accent":"#a40e40",
            "sidebar":"#091a2a", "skin":{"navigation":{"shape":"cut"}, "auxiliary":{"motion":"pulse"}}
        });
        let theme = json!(CustomTheme::generate(&seed).unwrap());
        let nav = &theme["skin"]["navigation"];
        let aux = &theme["skin"]["auxiliary"];
        assert_eq!(nav["isLight"], false);
        assert_eq!(aux["isLight"], true);
        for key in ["chromeBg", "chromeAccent", "chromeText", "chromeTextMuted"] {
            assert_eq!(nav["palette"][key], theme["palette"][key]);
        }
        for key in ["canvas", "text", "accent", "textMuted"] {
            assert_eq!(aux["palette"][key], theme["palette"][key]);
        }
        for invalid in [
            json!({"palette":{}}),
            json!({"selectionText":"#111111"}),
            json!({"isLight":true}),
            json!({"navigation":{}}),
            json!({"auxiliary":{}}),
            json!({"composerShape":"cut"}),
            json!({"background":"#123"}),
            json!({"selection":"url()"}),
            json!({"spacing":1}),
            json!({"media":{"kind":"image", "src":"file:///tmp/art.png"}}),
            json!([]),
        ] {
            seed["skin"]["navigation"] = invalid;
            assert!(CustomTheme::generate(&seed).is_err(), "{seed}");
        }
    }

    #[test]
    fn icons_are_scoped_to_named_slots_and_remove_without_changing_other_skin_fields() {
        let seed = json!({"name":"Tide","scheme":"dark","background":"#101315","accent":"#ffdf33",
            "skin":{"shape":"cut","navigation":{"pattern":"grid"}}});
        let mut appearance = crate::AppearanceConfig::default();
        appearance.save_custom_theme(&seed).unwrap();
        let original = appearance.selection.clone();
        assert_eq!(original, "custom-5615354b405e6a778e6a5d07");
        let plane = json!({"path":"M3 3L22 12L3 21L7 12Z M7 12H22","fill":true});
        let first = appearance
            .set_theme_icon(&original, "session", "arrow-up", Some(plane.clone()))
            .unwrap();
        assert_ne!(first, original);
        assert_eq!(appearance.selection, first);
        assert!(appearance
            .set_theme_icon(&original, "session", "arrow-up", None)
            .is_err());
        assert!(appearance
            .set_theme_icon(&first, "workspace", "folder", None)
            .is_err());
        assert!(appearance
            .set_theme_icon(&first, "session", "typo", None)
            .is_err());
        assert!(appearance
            .set_theme_icon(&first, "session", "folder", Some(json!({"path":"M0"})))
            .is_err());
        assert_eq!(
            appearance
                .set_theme_icon(&first, "auxiliary", "folder", None)
                .unwrap(),
            first
        );
        assert_eq!(appearance.selection, first);
        appearance.selection = "system".into();
        for region in ["session", "navigation", "auxiliary"] {
            let src = format!("skin-icon:{}", "a".repeat(64));
            let next = appearance
                .set_theme_icon(&first, region, "folder", Some(json!({"src":src})))
                .unwrap();
            let restored: crate::AppearanceConfig =
                serde_json::from_value(json!(appearance)).unwrap();
            let theme = restored.custom_themes().next().unwrap();
            assert_eq!(theme.id, next);
            assert_eq!(json!(theme)["canSetIcons"], true);
            assert_eq!(json!(theme)["skin"]["icons"]["arrow-up"], plane);
            let skin = theme.skin.unwrap();
            assert!(skin.uses_icon(&src));
            assert!(!skin.uses_icon(&format!("skin-icon:{}", "b".repeat(64))));
            assert_eq!(
                appearance
                    .set_theme_icon(&next, region, "folder", None)
                    .unwrap(),
                first
            );
            assert_eq!(appearance.selection, "system");
        }
        assert_eq!(
            appearance
                .set_theme_icon(&first, "session", "arrow-up", None)
                .unwrap(),
            original
        );
        assert_eq!(appearance.generated_themes, [seed]);
    }

    #[test]
    fn icon_data_is_only_svg_geometry_or_a_host_owned_digest() {
        let mut seed =
            json!({"name":"Orbit","scheme":"dark","background":"#121212","accent":"#FEE851"});
        let digest = "a2".repeat(32);
        assert_eq!(
            skin_icon_digest(&format!("skin-icon:{digest}")),
            Some(digest.as_str())
        );
        for invalid in [
            "skin-icon:abc".to_string(),
            format!("skin-image:{digest}"),
            format!("skin-icon:{}", digest.to_uppercase()),
            format!("skin-icon:{digest}/file"),
        ] {
            assert!(skin_icon_digest(&invalid).is_none());
        }
        seed["skin"] =
            json!({"icons":{"settings":{"path":"M12 2a10 10 0 1 1-1 0z M3 3q2.5 1 2 3"}}});
        assert!(CustomTheme::generate(&seed).is_ok());
        for invalid in [
            json!({"path":"M1 1Z"}),
            json!({"path":"L3 3"}),
            json!({"path":"M3 3L4"}),
            json!({"path":"M0 0L1e999 1"}),
            json!({"path":"M1 1A-3 3 0 0 0 6 6"}),
            json!({"path":"<svg><script/></svg>"}),
            json!({"path":"M2 2L4 4\" onload=\"x"}),
            json!({"path":"M2 2L4 4","fill":null}),
            json!({"path":"M2 2L4 4","fill":"red"}),
            json!({"src":format!("skin-icon:{digest}"),"path":"M1 1L2 2"}),
            json!({"src":format!("skin-icon:{digest}"),"fill":false}),
            json!({"src":"file:///tmp/asset.svg"}),
            json!({"src":"https://example.org/icon.png"}),
            json!({"src":"openbitfun://runtime/files/upload/icon.ico"}),
            json!(["M2 2L3 3"]),
            json!({}),
            Value::Null,
        ] {
            seed["skin"] = json!({"auxiliary":{"icons":{"terminal":invalid}}});
            assert!(CustomTheme::generate(&seed).is_err(), "{seed}");
        }
        for invalid in [json!({"unknown":{"path":"M0 0H1"}}), json!([]), Value::Null] {
            seed["skin"] = json!({"icons":invalid});
            assert!(CustomTheme::generate(&seed).is_err(), "{seed}");
        }
    }

    #[test]
    fn background_edits_preserve_other_regions_and_the_current_selection() {
        let seed = json!({"name":"Tide","scheme":"dark","background":"#101315","accent":"#ffdf33",
            "skin":{"shape":"cut","navigation":{"pattern":"grid"}}});
        let mut appearance = crate::AppearanceConfig::default();
        appearance.save_custom_theme(&seed).unwrap();
        let original = appearance.selection.clone();
        assert_eq!(original, "custom-5615354b405e6a778e6a5d07");
        let src = format!("skin-video:{}", "a".repeat(64));
        let video = json!({"kind":"video","src":src});
        let edited = appearance
            .set_theme_media(&original, "auxiliary", Some(video.clone()))
            .unwrap();
        assert_ne!(edited, original);
        assert_eq!(appearance.selection, edited);
        let theme = appearance.custom_themes().next().unwrap();
        assert!(theme.can_set_media && theme.skin.unwrap().uses_video(&src));
        assert!(appearance
            .set_theme_media(&original, "session", None)
            .is_err());
        assert!(appearance.set_theme_media(&edited, "other", None).is_err());
        for invalid in [
            json!({"kind":"image","src":src}),
            json!({"kind":"video","src":"file:///user/video.mp4"}),
            json!({"kind":"video","src":"skin-video:abcd"}),
        ] {
            assert!(appearance
                .set_theme_media(&edited, "session", Some(invalid))
                .is_err());
        }
        appearance.selection = "system".into();
        assert_eq!(
            appearance
                .set_theme_media(&edited, "auxiliary", None)
                .unwrap(),
            original
        );
        assert_eq!(appearance.selection, "system");
        assert_eq!(appearance.generated_themes, [seed]);
        let updated = appearance
            .set_theme_media(&original, "navigation", Some(video))
            .unwrap();
        assert_eq!(
            appearance
                .set_theme_media(&updated, "navigation", None)
                .unwrap(),
            original
        );
    }

    #[test]
    fn workspace_media_temporarily_overrides_all_three_regions() {
        let image = |c: &str| format!("skin-image:{}", c.repeat(64));
        let video = |c: &str| format!("skin-video:{}", c.repeat(64));
        let seed = json!({
            "name":"Tide","scheme":"dark","background":"#101315","accent":"#ffdf33",
            "skin":{
                "mediaOpacity":37, "media":{"kind":"image","src":image("a")},
                "navigation":{"media":{"kind":"video","src":video("b")}},
                "auxiliary":{"media":{"kind":"image","src":image("c")}}
            }
        });
        let mut appearance = crate::AppearanceConfig::default();
        appearance.save_custom_theme(&seed).unwrap();
        let original = appearance.selection.clone();
        for media in [
            json!({"kind":"image","src":image("d")}),
            json!({"kind":"video","src":video("e")}),
        ] {
            let id = appearance
                .set_theme_media(&original, "workspace", Some(media.clone()))
                .unwrap();
            assert_ne!(id, original);
            appearance = serde_json::from_value(json!(appearance)).unwrap();
            let theme = appearance.custom_themes().next().unwrap();
            assert_eq!(theme.id, id);
            assert_eq!(appearance.selection, id);
            assert_eq!(json!(theme)["skin"]["workspaceMedia"], media);
            let skin = theme.skin.unwrap();
            assert_eq!(skin.backdrop.media_opacity, 37);
            assert_eq!(skin.uses_image(&image("d")), media["kind"] == "image");
            assert_eq!(skin.uses_video(&video("e")), media["kind"] == "video");
            assert!(!skin.uses_image(&image("a")));
            assert!(!skin.uses_video(&video("b")));
            assert!(!skin.uses_image(&image("c")));
            assert_eq!(
                appearance.set_theme_media(&id, "workspace", None).unwrap(),
                original
            );
            assert_eq!(appearance.generated_themes, std::slice::from_ref(&seed));
            let restored = appearance.custom_themes().next().unwrap().skin.unwrap();
            assert!(restored.uses_image(&image("a")));
            assert!(restored.uses_video(&video("b")));
            assert!(restored.uses_image(&image("c")));
        }
    }

    #[test]
    fn workspace_media_is_root_only_and_uses_the_same_source_validation() {
        let mut seed = json!({
            "name":"Ice","scheme":"light","background":"#ffffff","accent":"#2288cc",
            "skin":{"workspaceMedia":{"kind":"video","src":"https://CDN.example.org/ice.webm"}}
        });
        let theme = CustomTheme::generate(&seed).unwrap();
        let skin = theme.skin.unwrap();
        assert!(skin.uses_video("https://cdn.example.org/ice.webm"));
        assert_eq!(skin.backdrop.media_opacity, 25);
        seed["skin"]["navigation"] = json!({"workspaceMedia":seed["skin"]["workspaceMedia"]});
        assert!(CustomTheme::generate(&seed).is_err());
        for invalid in [
            json!(null),
            json!(["video", "https://cdn.example.org/ice.webm"]),
            json!({"kind":"image","src":format!("skin-video:{}", "1".repeat(64))}),
            json!({"kind":"image","src":"file:///tmp/ice.jpg"}),
            json!({"kind":"video","src":"https://cdn.example.org/ice.webm?secret=1"}),
            json!({"kind":"video","src":"https://cdn.example.org/ice.webm","script":"run"}),
        ] {
            seed["skin"] = json!({"workspaceMedia":invalid});
            assert!(CustomTheme::generate(&seed).is_err(), "{seed}");
        }
    }

    #[test]
    fn saved_skin_images_round_trip_by_digest_only() {
        let digest = "01abcdef".repeat(8);
        let src = format!("skin-image:{digest}");
        assert_eq!(skin_image_digest(&src), Some(digest.as_str()));
        let mut seed = json!({
            "name":"Signal", "scheme":"dark", "background":"#141414", "accent":"#F6EF12",
            "skin":{"media":{"kind":"image", "src":src}}
        });
        let mut preferences = crate::AppearanceConfig::default();
        preferences.save_custom_theme(&seed).unwrap();
        let restored: crate::AppearanceConfig = serde_json::from_value(json!(preferences)).unwrap();
        let saved = restored.custom_themes().next().unwrap();
        assert_eq!(saved.id, restored.selection);
        assert_eq!(json!(saved)["skin"]["media"], seed["skin"]["media"]);

        seed["skin"]["media"]["kind"] = json!("video");
        assert!(CustomTheme::generate(&seed).is_err());
        seed["skin"]["media"]["kind"] = json!("image");
        for invalid in [
            format!("skin-image:{}", digest.to_uppercase()),
            format!("skin-image:{}", &digest[..63]),
            format!("skin-image:{digest}0"),
            format!("skin-image:../{digest}"),
            format!("skin-image:{digest}.jpg"),
            format!("skin-image:{}z", &digest[..63]),
            format!("openbitfun://current-session/attachments/images/{digest}.jpg"),
            digest,
        ] {
            assert_eq!(skin_image_digest(&invalid), None);
            seed["skin"]["media"]["src"] = json!(invalid);
            assert!(CustomTheme::generate(&seed).is_err(), "{invalid}");
        }
    }

    #[test]
    fn invalid_skin_fields_and_local_or_credentialed_media_are_rejected() {
        let mut seed =
            json!({"name":"Fog","scheme":"light","background":"#ffffff","accent":"#123456"});
        for skin in [
            json!([]),
            json!({"shape":"url()"}),
            json!({"gradient":"#abc"}),
            json!({"css":"body{}"}),
            json!({"motion":"script"}),
            json!({"mediaOpacity":61}),
            json!({"patternOpacity":1}),
            json!({"spacing":11}),
            json!({"media":["image", "https://media.example.com/image.jpg"]}),
            json!({"media":{"kind":"image","src":"https://media.example.com/a", "script":"run"}}),
        ] {
            seed["skin"] = skin;
            assert!(CustomTheme::generate(&seed).is_err(), "{seed}");
        }
        for src in [
            "data:image/png;base64,abc",
            "file:///home/skin.jpg",
            "http://example.com/bg",
            "https://user:key@example.com/bg",
            "https://example.com/bg?token=secret",
            "https://example.com/bg#secret",
            "https://example.com:8031/bg",
            "https://127.0.0.1/bg",
            "https://[::1]/bg",
            "https://127.1/bg",
            "https://localhost/bg",
            "https://desk.local/bg",
            "https://desk.local./bg",
            "https://%31%32%37.0.0.1/bg",
            "https://desk/bg",
            "https://desk.lan/bg",
        ] {
            seed["skin"] = json!({"media":{"kind":"image", "src":src}});
            assert!(CustomTheme::generate(&seed).is_err(), "{src}");
        }
    }

    #[test]
    fn low_contrast_input_is_adjusted_on_both_planes_and_actions() {
        for (scheme, background, sidebar) in [
            ("dark", "#102a30", "#fffbe4"),
            ("light", "#fffbe4", "#102a30"),
        ] {
            let theme = CustomTheme::generate(&json!({
                "name": "Mist", "scheme": scheme, "background": background,
                "sidebar": sidebar, "accent": background, "foreground": background
            }))
            .unwrap();
            let color = |key: &str| Rgb::parse(key, &theme.palette[key]).unwrap();
            let check = |fg: &str, bg: &str| {
                assert!(
                    color(fg).contrast(color(bg)) >= 4.5,
                    "{scheme}: {fg} on {bg}"
                );
            };
            for fg in ["text", "textSecondary", "textMuted", "accent"] {
                for bg in ["canvas", "panelRaised", "surfaceElevated", "panelHover"] {
                    check(fg, bg);
                }
            }
            for fg in ["chromeText", "chromeTextMuted", "chromeAccent"] {
                check(fg, "chromeBg");
                check(fg, "chromeInputBg");
            }
            for bg in [
                "actionPrimaryBg",
                "actionPrimaryHover",
                "actionPrimaryPressed",
            ] {
                check("actionPrimaryFg", bg);
            }
            check("userBubbleText", "userBubble");
            assert_ne!(theme.palette["userBubble"], theme.palette["canvas"]);
            check("actionSolidFg", "actionSolidHover");
            assert!(WHITE.contrast(color("switchOn")) >= 4.5);
        }
    }

    #[test]
    fn older_appearance_and_unknown_theme_records_round_trip() {
        let legacy = json!({"selection":"openbitfun-light","content_width":880});
        let mut preferences: crate::AppearanceConfig =
            serde_json::from_value(legacy.clone()).unwrap();
        assert_eq!(serde_json::to_value(&preferences).unwrap(), legacy);
        let future = json!({"name":"Forest","scheme":"future","style":{"version":2}});
        preferences.generated_themes.push(future.clone());
        preferences
            .save_custom_theme(&json!({
                "name":"Forest", "scheme":"dark", "background":"#162313", "accent":"#cfe899"
            }))
            .unwrap();
        let restored: crate::AppearanceConfig = serde_json::from_value(json!(preferences)).unwrap();
        assert_eq!(restored.generated_themes[0], future);
        assert_eq!(restored.custom_themes().count(), 1);
        assert_eq!(
            restored.custom_themes().next().unwrap().id,
            restored.selection
        );
        assert_eq!(restored.content_width, Some(880));
    }

    #[test]
    fn deleting_the_active_theme_preserves_unreadable_records_and_its_scheme() {
        for (scheme, background) in [("dark", "#162313"), ("light", "#fcffee")] {
            let mut preferences = crate::AppearanceConfig::default();
            let seed = json!({
                "name":"Forest", "scheme":scheme, "background":background, "accent":"#cfe899"
            });
            preferences.save_custom_theme(&seed).unwrap();
            let id = preferences.selection.clone();
            let future = json!({"id":id, "name":"Forest", "scheme":"future"});
            preferences
                .generated_themes
                .extend([future.clone(), Value::Null]);
            preferences.delete_custom_theme(&id).unwrap();
            assert_eq!(preferences.selection, format!("openbitfun-{scheme}"));
            assert_eq!(preferences.generated_themes, [future, Value::Null]);
            assert!(preferences.delete_custom_theme(&id).is_err());
        }
    }

    #[test]
    fn deleting_an_inactive_theme_requires_its_exact_current_id() {
        let mut preferences = crate::AppearanceConfig::default();
        let mut seed = json!({
            "name":"Forest", "scheme":"dark", "background":"#162313", "accent":"#cfe899"
        });
        preferences.save_custom_theme(&seed).unwrap();
        let stale = preferences.selection.clone();
        seed["skin"] = json!({"shape":"cut"});
        preferences.save_custom_theme(&seed).unwrap();
        let current = preferences.selection.clone();
        seed["name"] = json!("Grove");
        preferences.save_custom_theme(&seed).unwrap();
        let active = preferences.selection.clone();
        let before = json!(preferences);
        for invalid in [
            stale.as_str(),
            "system",
            "openbitfun-dark",
            "openbitfun-light",
            "Forest",
            "custom-000000000000000000000000",
            &format!(" {current}"),
        ] {
            assert!(preferences.delete_custom_theme(invalid).is_err());
            assert_eq!(json!(preferences), before);
        }
        preferences.delete_custom_theme(&current).unwrap();
        assert_eq!(preferences.selection, active);
        assert_eq!(preferences.generated_themes, [seed]);
    }

    #[test]
    fn rejects_unsafe_or_inconsistent_seeds() {
        let seed = json!({"name":"Fog","scheme":"light","background":"#ffffff","accent":"#123456"});
        assert!(CustomTheme::generate(&seed).is_ok());
        for (field, value) in [
            ("name", "  "),
            ("name", "A\nB"),
            ("scheme", "system"),
            ("scheme", "dark"),
            ("accent", "#abc"),
            ("background", "#778899aa"),
            ("sidebar", "url(file://x)"),
            ("foreground", "#\u{ff03}abc"),
            ("id", "openbitfun-dark"),
            ("css", "body{}"),
        ] {
            let mut bad = seed.clone();
            bad[field] = json!(value);
            assert!(CustomTheme::generate(&bad).is_err(), "{bad}");
        }
    }
}
