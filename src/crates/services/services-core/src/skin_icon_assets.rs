//! Static skin icon decoding. SVG files are rasterized without file, network,
//! font or embedded image access.
use image::{imageops, ImageFormat, ImageReader, RgbaImage};
use resvg::{tiny_skia, usvg};
use std::io::{BufReader, Cursor, Read};
use std::path::Path;

const SIDE: u32 = 128;
/// A normalized RGBA thumbnail plus ample space for PNG framing and deflate overhead.
pub const MAX_STORED_BYTES: u64 = (2 * SIDE * SIDE * 4) as u64;
// Bound the SVG scene graph and recursive render stack independently of file
// size and viewBox. Allow one node and four vector segments per output pixel.
const NODES: u32 = SIDE * SIDE;
const MAX_DEPTH: usize = 64;
const INVALID: &str = "Choose a valid PNG, ICO or static SVG icon";
const UNSUPPORTED: &str = "Use only static SVG shapes, paths and local gradients";
const COMPLEX: &str = "Simplify the SVG icon's groups and paths";

fn presentation(name: &str, value: &str) -> bool {
    match name {
        // The paint parser only accepts fragment identifiers for paint servers.
        "fill" | "stroke" | "color" | "stop-color" => svgtypes::Paint::from_str(value).is_ok(),
        "opacity" | "fill-opacity" | "fill-rule" | "stroke-opacity" | "stroke-width"
        | "stroke-linejoin" | "stroke-linecap" | "stroke-miterlimit" | "stop-opacity"
        | "display" | "visibility" | "vector-effect" => true,
        _ => false,
    }
}

fn svg_icon(source: &str) -> Result<RgbaImage, &'static str> {
    let options = usvg::roxmltree::ParsingOptions {
        allow_dtd: false,
        nodes_limit: NODES,
        ..Default::default()
    };
    let doc = usvg::roxmltree::Document::parse_with_options(source, options).map_err(|e| {
        if matches!(e, usvg::roxmltree::Error::NodesLimitReached) {
            COMPLEX
        } else {
            INVALID
        }
    })?;
    if doc.root_element().tag_name().name() != "svg" {
        return Err(INVALID);
    }
    let mut segments = (4 * NODES) as usize;
    for node in doc.descendants() {
        if node.is_pi() {
            return Err(UNSUPPORTED);
        }
        if !node.is_element() {
            continue;
        }
        if node.ancestors().nth(MAX_DEPTH).is_some() {
            return Err(COMPLEX);
        }
        let tag = node.tag_name();
        if !matches!(tag.namespace(), None | Some("http://www.w3.org/2000/svg"))
            || !matches!(
                tag.name(),
                "svg"
                    | "g"
                    | "defs"
                    | "title"
                    | "desc"
                    | "path"
                    | "rect"
                    | "line"
                    | "circle"
                    | "ellipse"
                    | "polygon"
                    | "polyline"
                    | "linearGradient"
                    | "radialGradient"
                    | "stop"
            )
        {
            return Err(UNSUPPORTED);
        }
        for attr in node.attributes() {
            let value = attr.value();
            match attr.name() {
                "id"
                | "class"
                | "version"
                | "role"
                | "focusable"
                | "aria-hidden"
                | "aria-label"
                | "viewBox"
                | "width"
                | "height"
                | "preserveAspectRatio"
                | "transform"
                | "x"
                | "y"
                | "x1"
                | "y1"
                | "x2"
                | "y2"
                | "cx"
                | "cy"
                | "r"
                | "rx"
                | "ry"
                | "fx"
                | "fy"
                | "fr"
                | "gradientUnits"
                | "gradientTransform"
                | "spreadMethod"
                | "offset" => {}
                "d" => {
                    for part in svgtypes::PathParser::from(value) {
                        part.map_err(|_| INVALID)?;
                        segments = segments.checked_sub(1).ok_or(COMPLEX)?;
                    }
                }
                "points" => {
                    let count = svgtypes::PointsParser::from(value)
                        .take(segments + 1)
                        .count();
                    segments = segments.checked_sub(count).ok_or(COMPLEX)?;
                }
                "style" => {
                    for entry in value.split(';').map(str::trim).filter(|s| !s.is_empty()) {
                        let (name, value) = entry.split_once(':').ok_or(UNSUPPORTED)?;
                        if !presentation(name.trim(), value.trim()) {
                            return Err(UNSUPPORTED);
                        }
                    }
                }
                name if presentation(name, value) => {}
                _ => return Err(UNSUPPORTED),
            }
        }
    }
    // Deny both filesystem and embedded image resolvers even if a future
    // change extends the allowlist. Parse the already DTD-free document.
    let options = usvg::Options {
        image_href_resolver: usvg::ImageHrefResolver {
            resolve_data: Box::new(|_, _, _| None),
            resolve_string: Box::new(|_, _| None),
        },
        ..Default::default()
    };
    let tree = usvg::Tree::from_xmltree(&doc, &options).map_err(|_| INVALID)?;
    let side = SIDE as f32;
    let size = tree.size();
    let scale = side / size.width().max(size.height());
    let transform = tiny_skia::Transform::from_scale(scale, scale).post_translate(
        (side - size.width() * scale) / 2.0,
        (side - size.height() * scale) / 2.0,
    );
    let mut surface = tiny_skia::Pixmap::new(SIDE, SIDE).ok_or(INVALID)?;
    resvg::render(&tree, transform, &mut surface.as_mut());
    RgbaImage::from_raw(SIDE, SIDE, surface.take_demultiplied()).ok_or(INVALID)
}

/// Decode an authorized file into a static, centered PNG. Call from a blocking worker.
pub fn normalize(path: &Path) -> Result<Vec<u8>, &'static str> {
    if !path.symlink_metadata().map_err(|_| INVALID)?.is_file() {
        return Err(INVALID);
    }
    let input = BufReader::new(std::fs::File::open(path).map_err(|_| INVALID)?);
    let reader = ImageReader::new(input)
        .with_guessed_format()
        .map_err(|_| INVALID)?;
    let icon = match reader.format() {
        Some(ImageFormat::Png | ImageFormat::Ico) => {
            // Keep the image crate's decoder allocation budget. The ICO
            // decoder picks the best available frame from the directory.
            let image = reader.decode().map_err(|_| INVALID)?;
            let scaled = image
                .resize(SIDE, SIDE, imageops::FilterType::Lanczos3)
                .into_rgba8();
            let mut icon = RgbaImage::new(SIDE, SIDE);
            imageops::replace(
                &mut icon,
                &scaled,
                ((SIDE - scaled.width()) / 2).into(),
                ((SIDE - scaled.height()) / 2).into(),
            );
            icon
        }
        None => {
            let mut xml = String::new();
            reader
                .into_inner()
                .read_to_string(&mut xml)
                .map_err(|_| INVALID)?;
            svg_icon(&xml)?
        }
        _ => return Err(INVALID),
    };
    if !icon.pixels().any(|pixel| pixel[3] != 0) {
        return Err("Choose an icon with visible content");
    }
    let mut png = Cursor::new(Vec::new());
    icon.write_to(&mut png, ImageFormat::Png)
        .map_err(|_| "Unable to encode the skin icon")?;
    Ok(png.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    const SVG: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 16">
        <defs><linearGradient id="paint"><stop stop-color="#ff0000"/><stop offset="1" stop-color="#00ff00"/></linearGradient></defs>
        <path d="M0 0H32V16H0Z" style="fill:url(#paint);opacity:0.5"/>
    </svg>"##;

    #[test]
    fn inputs_are_normalized_to_centered_transparent_png_icons() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("authorized-attachment");
        let mut fixtures = vec![SVG.as_bytes().to_vec()];
        for format in [ImageFormat::Png, ImageFormat::Ico] {
            let mut data = Cursor::new(Vec::new());
            RgbaImage::from_pixel(32, 16, Rgba([90, 130, 200, 128]))
                .write_to(&mut data, format)
                .unwrap();
            fixtures.push(data.into_inner());
        }
        for source in fixtures {
            std::fs::write(&path, source).unwrap();
            let png = normalize(&path).unwrap();
            assert!(png.len() as u64 <= MAX_STORED_BYTES);
            let icon = image::load_from_memory_with_format(&png, ImageFormat::Png)
                .unwrap()
                .into_rgba8();
            assert_eq!(icon.dimensions(), (SIDE, SIDE));
            assert_eq!(icon.get_pixel(64, 0)[3], 0);
            assert_eq!(icon.get_pixel(64, 127)[3], 0);
            assert!((127..=128).contains(&icon.get_pixel(64, 64)[3]));
            assert!(icon.get_pixel(2, 64)[3] > 0);
            assert_eq!(png, normalize(&path).unwrap());
        }
    }

    #[test]
    fn unsupported_or_invisible_input_cannot_replace_a_visible_icon() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("not-an-icon.png");
        for content in [
            &b"GIF89a"[..],
            &b"\x00\x00\x01\x00"[..],
            &b"<svg><rect width='10' height='10' fill='none'/></svg>"[..],
        ] {
            std::fs::write(&path, content).unwrap();
            assert!(normalize(&path).is_err());
        }
        assert!(normalize(root.path()).is_err());
    }

    #[test]
    fn svg_accepts_only_static_geometry_and_local_paint() {
        for forbidden in [
            r#"<image href="file:///private/image.png"/>"#,
            r#"<image href="data:image/png;base64,AAAA"/>"#,
            r#"<script>alert(1)</script>"#,
            r#"<g onload="doSomething()"/>"#,
            r#"<path fill="url(https://example.org/paint.svg)"/>"#,
            r#"<g style="stroke:url(https://example.org/a)"/>"#,
            r#"<foreignObject/>"#,
            r#"<filter id="filter"><feGaussianBlur stdDeviation="10"/></filter>"#,
            r#"<animate attributeName="x"/>"#,
            r#"<use href="https://example.org/icon.svg"/>"#,
            r#"<style>@import url(https://example.org/css);</style>"#,
        ] {
            assert!(
                svg_icon(&SVG.replace("</svg>", &format!("{forbidden}</svg>"))).is_err(),
                "{forbidden}"
            );
        }
        assert!(svg_icon(&format!("<!DOCTYPE svg [<!ENTITY item 'ink'>]>{SVG}")).is_err());
        assert!(svg_icon(&format!(
            "<svg>{}{}</svg>",
            "<g>".repeat(MAX_DEPTH),
            "</g>".repeat(MAX_DEPTH)
        ))
        .is_err());
        assert!(svg_icon(&format!(
            r#"<svg><path d="M0 0 {}"/></svg>"#,
            "L1 1 ".repeat((4 * NODES) as usize)
        ))
        .is_err());
    }
}
