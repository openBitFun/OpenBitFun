//! Silent in-process capture of this application's own visible main window.
//!
//! Used by the desktop shell channel (`window.capture`) so agents inspecting
//! OpenBitFun's own appearance/skin can receive a PNG snapshot without invoking
//! OS-wide Computer Use automation, showing a floating overlay, or requesting
//! macOS Screen Recording permission.

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};

const DEFAULT_MAX_DIMENSION: u32 = 1440;
const MIN_MAX_DIMENSION: u32 = 320;
const MAX_MAX_DIMENSION: u32 = 1920;

#[derive(Debug, Clone, Copy, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct BoundsHint {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct CaptureWindowOptions {
    max_dimension: Option<u32>,
    bounds: Option<BoundsHint>,
    content_bounds: Option<BoundsHint>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CaptureWindowResult {
    mime_type: &'static str,
    data_base64: String,
    width: u32,
    height: u32,
    source_width: u32,
    source_height: u32,
    scale_factor: f64,
    capture_method: &'static str,
}

struct CapturedImage {
    png: Vec<u8>,
    width: u32,
    height: u32,
    source_width: u32,
    source_height: u32,
    scale_factor: f64,
    capture_method: &'static str,
}

fn clamped_max_dimension(requested: Option<u32>) -> u32 {
    requested
        .unwrap_or(DEFAULT_MAX_DIMENSION)
        .clamp(MIN_MAX_DIMENSION, MAX_MAX_DIMENSION)
}

fn fit_dimensions(src_w: u32, src_h: u32, max_dimension: u32) -> (u32, u32) {
    if src_w == 0 || src_h == 0 {
        return (0, 0);
    }
    let cap = max_dimension.clamp(MIN_MAX_DIMENSION, MAX_MAX_DIMENSION);
    let longest = src_w.max(src_h);
    if longest <= cap {
        return (src_w, src_h);
    }
    let scale = f64::from(cap) / f64::from(longest);
    let dst_w = (f64::from(src_w) * scale)
        .round()
        .clamp(1.0, f64::from(cap)) as u32;
    let dst_h = (f64::from(src_h) * scale)
        .round()
        .clamp(1.0, f64::from(cap)) as u32;
    (dst_w, dst_h)
}

fn rect_delta(a: BoundsHint, b: BoundsHint) -> f64 {
    (a.x - b.x).abs() + (a.y - b.y).abs() + (a.width - b.width).abs() + (a.height - b.height).abs()
}

fn size_delta(a: BoundsHint, b: BoundsHint) -> f64 {
    (a.width - b.width).abs() + (a.height - b.height).abs()
}

#[cfg(any(windows, test))]
fn downscale_rgba_bilinear(src: &[u8], src_w: u32, src_h: u32, dst_w: u32, dst_h: u32) -> Vec<u8> {
    if dst_w == src_w && dst_h == src_h {
        return src.to_vec();
    }
    let mut dst = vec![0u8; (dst_w as usize) * (dst_h as usize) * 4];
    let scale_x = f64::from(src_w) / f64::from(dst_w);
    let scale_y = f64::from(src_h) / f64::from(dst_h);
    let max_x = (src_w - 1) as usize;
    let max_y = (src_h - 1) as usize;
    let src_stride = (src_w as usize) * 4;
    for y in 0..dst_h as usize {
        let sy = ((y as f64 + 0.5) * scale_y - 0.5).clamp(0.0, max_y as f64);
        let y0 = sy.floor() as usize;
        let y1 = (y0 + 1).min(max_y);
        let wy = sy - y0 as f64;
        for x in 0..dst_w as usize {
            let sx = ((x as f64 + 0.5) * scale_x - 0.5).clamp(0.0, max_x as f64);
            let x0 = sx.floor() as usize;
            let x1 = (x0 + 1).min(max_x);
            let wx = sx - x0 as f64;
            let i00 = y0 * src_stride + x0 * 4;
            let i10 = y0 * src_stride + x1 * 4;
            let i01 = y1 * src_stride + x0 * 4;
            let i11 = y1 * src_stride + x1 * 4;
            let out = (y * (dst_w as usize) + x) * 4;
            for c in 0..4 {
                let top = f64::from(src[i00 + c]) * (1.0 - wx) + f64::from(src[i10 + c]) * wx;
                let bot = f64::from(src[i01 + c]) * (1.0 - wx) + f64::from(src[i11 + c]) * wx;
                let val = top * (1.0 - wy) + bot * wy;
                dst[out + c] = val.round().clamp(0.0, 255.0) as u8;
            }
        }
    }
    dst
}

/// Scores a candidate visible top-level window of this process; higher wins.
fn score_window_candidate(
    bounds_hint: Option<BoundsHint>,
    content_bounds_hint: Option<BoundsHint>,
    candidate_bounds: BoundsHint,
    candidate_content: BoundsHint,
    primary_focus: bool,
) -> (u8, i64, i64) {
    let area =
        (candidate_content.width.max(0.0) * candidate_content.height.max(0.0)).round() as i64;
    let focus_tier = u8::from(primary_focus);

    if let Some(hint) = content_bounds_hint {
        let delta = rect_delta(hint, candidate_content);
        if delta <= 12.0 {
            return (4, -(delta.round() as i64), area);
        }
        let s_delta = size_delta(hint, candidate_content);
        if s_delta <= 8.0 {
            return (3, -(s_delta.round() as i64), area);
        }
    }

    if let Some(hint) = bounds_hint {
        let delta = rect_delta(hint, candidate_bounds);
        if delta <= 12.0 {
            return (4, -(delta.round() as i64), area);
        }
        let s_delta = size_delta(hint, candidate_bounds);
        if s_delta <= 8.0 {
            return (2, -(s_delta.round() as i64), area);
        }
    }

    (focus_tier, 0, area)
}

/// Captures the app's own visible main window and returns a JSON payload with
/// base64 PNG bytes and geometry metadata.
pub(crate) async fn capture_window(options_json: &str) -> Result<String, String> {
    let options: CaptureWindowOptions = if options_json.trim().is_empty() {
        CaptureWindowOptions::default()
    } else {
        serde_json::from_str(options_json)
            .map_err(|error| format!("Invalid window capture options: {error}"))?
    };
    let max_dimension = clamped_max_dimension(options.max_dimension);

    let captured = capture_platform(options, max_dimension).await?;
    if captured.png.is_empty() || captured.width == 0 || captured.height == 0 {
        return Err("Captured window image was empty".to_string());
    }
    let payload = CaptureWindowResult {
        mime_type: "image/png",
        data_base64: STANDARD.encode(&captured.png),
        width: captured.width,
        height: captured.height,
        source_width: captured.source_width,
        source_height: captured.source_height,
        scale_factor: captured.scale_factor,
        capture_method: captured.capture_method,
    };
    serde_json::to_string(&payload)
        .map_err(|error| format!("Failed to serialize window capture result: {error}"))
}

#[cfg(target_os = "macos")]
async fn capture_platform(
    options: CaptureWindowOptions,
    max_dimension: u32,
) -> Result<CapturedImage, String> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    dispatch::Queue::main().exec_async(move || {
        let _ = sender.send(macos::capture_on_main_thread(options, max_dimension));
    });
    receiver
        .await
        .map_err(|_| "Main thread dropped window capture request".to_string())?
}

#[cfg(windows)]
async fn capture_platform(
    options: CaptureWindowOptions,
    max_dimension: u32,
) -> Result<CapturedImage, String> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    std::thread::Builder::new()
        .name("openbitfun-window-capture".into())
        .spawn(move || {
            let _ = sender.send(windows_impl::capture(options, max_dimension));
        })
        .map_err(|error| format!("Failed to start window capture worker: {error}"))?;
    receiver
        .await
        .map_err(|_| "Window capture worker closed without an answer".to_string())?
}

#[cfg(all(target_os = "linux", not(target_env = "ohos")))]
async fn capture_platform(
    options: CaptureWindowOptions,
    max_dimension: u32,
) -> Result<CapturedImage, String> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    gtk4::glib::MainContext::default().invoke(move || {
        let _ = sender.send(linux_impl::capture_on_main_thread(options, max_dimension));
    });
    receiver
        .await
        .map_err(|_| "GTK main thread dropped window capture request".to_string())?
}

#[cfg(not(any(
    target_os = "macos",
    windows,
    all(target_os = "linux", not(target_env = "ohos"))
)))]
async fn capture_platform(
    _options: CaptureWindowOptions,
    _max_dimension: u32,
) -> Result<CapturedImage, String> {
    Err(format!(
        "{}: capture_window",
        crate::UNSUPPORTED_IN_NATIVE_HOST
    ))
}

#[cfg(target_os = "macos")]
mod macos {
    use super::{
        fit_dimensions, score_window_candidate, BoundsHint, CaptureWindowOptions, CapturedImage,
    };
    use objc2::rc::Retained;
    use objc2::{AnyThread, MainThreadMarker, Message};
    use objc2_app_kit::{
        NSApplication, NSBitmapImageFileType, NSBitmapImageRep, NSBitmapImageRepPropertyKey,
        NSCompositingOperation, NSGraphicsContext, NSScreen, NSView, NSWindow,
    };
    use objc2_core_foundation::{CFArray, CFRetained, CGPoint, CGRect, CGSize};
    use objc2_core_graphics::{
        CGBitmapContextCreate, CGBitmapContextCreateImage, CGColorSpace, CGColorSpaceModel,
        CGContext, CGDataProvider, CGImage, CGImageAlphaInfo, CGImageByteOrderInfo,
        CGInterpolationQuality,
    };
    use objc2_foundation::{NSDictionary, NSRect};

    /// `CGWindowListCreateImageFromArray`: resolved dynamically because macOS 15
    /// SDK headers removed the declaration while the framework still exports it.
    type CreateImageFromArray = unsafe extern "C" fn(CGRect, *const CFArray, u32) -> *mut CGImage;

    /// `kCGWindowImageBestResolution`.
    const IMAGE_BEST_RESOLUTION: u32 = 1 << 3;

    pub(super) fn capture_on_main_thread(
        options: CaptureWindowOptions,
        max_dimension: u32,
    ) -> Result<CapturedImage, String> {
        let mtm = MainThreadMarker::new()
            .ok_or_else(|| "Window capture must run on the macOS main thread".to_string())?;
        let primary_height = NSScreen::screens(mtm)
            .firstObject()
            .map(|screen| screen.frame().size.height)
            .ok_or_else(|| "No active display is available for window capture".to_string())?;

        let window = select_main_window(mtm, primary_height, &options).ok_or_else(|| {
            "No visible OpenBitFun main window is available to capture".to_string()
        })?;

        let scale_factor = window.backingScaleFactor().max(1.0);
        let (cg_image, capture_method) = match composited(&window, primary_height) {
            Ok(image) => (image, "macos-window-server"),
            Err(reason) => {
                log::warn!("Window-server capture fell back to in-process AppKit render: {reason}");
                (drawn(&window)?, "macos-appkit-drawn")
            }
        };

        let src_w = CGImage::width(Some(&cg_image)) as u32;
        let src_h = CGImage::height(Some(&cg_image)) as u32;
        if src_w == 0 || src_h == 0 {
            return Err("Captured window image had zero dimensions".to_string());
        }
        let (dst_w, dst_h) = fit_dimensions(src_w, src_h, max_dimension);
        let png = encode_cg_image_png(&cg_image, src_w, src_h, dst_w, dst_h)?;

        Ok(CapturedImage {
            png,
            width: dst_w,
            height: dst_h,
            source_width: src_w,
            source_height: src_h,
            scale_factor,
            capture_method,
        })
    }

    fn to_top_left_bounds(rect: NSRect, primary_height: f64) -> BoundsHint {
        BoundsHint {
            x: rect.origin.x,
            y: primary_height - rect.origin.y - rect.size.height,
            width: rect.size.width,
            height: rect.size.height,
        }
    }

    fn select_main_window(
        mtm: MainThreadMarker,
        primary_height: f64,
        options: &CaptureWindowOptions,
    ) -> Option<Retained<NSWindow>> {
        let app = NSApplication::sharedApplication(mtm);
        let mut best: Option<((u8, i64, i64), Retained<NSWindow>)> = None;

        for window in app.windows().to_vec() {
            if !window.isVisible() || window.isMiniaturized() {
                continue;
            }
            if window.isSheet() || window.parentWindow().is_some() {
                continue;
            }
            // Skip floating overlays (desktop pet, cards, popups); normal app windows sit at level 0.
            if window.level() != 0 {
                continue;
            }
            let Some(content_view) = window.contentView() else {
                continue;
            };
            let content_bounds = content_view.bounds();
            if content_bounds.size.width <= 0.0 || content_bounds.size.height <= 0.0 {
                continue;
            }
            let outer = to_top_left_bounds(window.frame(), primary_height);
            let content_screen =
                window.convertRectToScreen(content_view.convertRect_toView(content_bounds, None));
            let content = to_top_left_bounds(content_screen, primary_height);
            let primary_focus = window.isMainWindow() || window.isKeyWindow();
            let score = score_window_candidate(
                options.bounds,
                options.content_bounds,
                outer,
                content,
                primary_focus,
            );
            if best
                .as_ref()
                .is_none_or(|(best_score, _)| score > *best_score)
            {
                best = Some((score, window));
            }
        }

        best.map(|(_, window)| window)
    }

    fn front_to_back(window: &NSWindow, windows: &mut Vec<Retained<NSWindow>>) {
        if let Some(sheet) = window.attachedSheet() {
            front_to_back(&sheet, windows);
        }
        if let Some(children) = window.childWindows() {
            for child in children.to_vec().iter().rev() {
                if child.isVisible() {
                    front_to_back(child, windows);
                }
            }
        }
        if !windows
            .iter()
            .any(|existing| std::ptr::eq(&**existing, window))
        {
            windows.push(window.retain());
        }
    }

    fn composited(window: &NSWindow, primary_height: f64) -> Result<CFRetained<CGImage>, String> {
        // SAFETY: `dlsym` with `RTLD_DEFAULT` and a static C string only looks up an exported symbol.
        let symbol = unsafe {
            libc::dlsym(
                libc::RTLD_DEFAULT,
                c"CGWindowListCreateImageFromArray".as_ptr(),
            )
        };
        if symbol.is_null() {
            return Err("CGWindowListCreateImageFromArray symbol is unavailable".to_string());
        }
        // SAFETY: the resolved CoreGraphics symbol matches this exact C signature.
        let create: CreateImageFromArray = unsafe { std::mem::transmute(symbol) };
        let view = window
            .contentView()
            .ok_or_else(|| "The window has no content view".to_string())?;
        let frame = window.convertRectToScreen(view.convertRect_toView(view.bounds(), None));
        let rect = CGRect::new(
            CGPoint::new(
                frame.origin.x,
                primary_height - frame.origin.y - frame.size.height,
            ),
            CGSize::new(frame.size.width, frame.size.height),
        );

        let mut windows = Vec::new();
        front_to_back(window, &mut windows);
        let mut ids: Vec<u32> = Vec::new();
        for id in windows.iter().map(|w| w.windowNumber() as u32) {
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
        let mut values: Vec<*const std::ffi::c_void> = ids
            .iter()
            .map(|&id| id as usize as *const std::ffi::c_void)
            .collect();
        // SAFETY: `CGWindowListCreateImageFromArray` expects a `CFArray` storing raw
        // `CGWindowID` integers with null callbacks; `values` remains alive for `CFArray::new`.
        let array = unsafe {
            CFArray::new(
                None,
                values.as_mut_ptr(),
                values.len() as isize,
                std::ptr::null(),
            )
        }
        .ok_or_else(|| "Failed to allocate CoreGraphics window list".to_string())?;

        // SAFETY: passes a valid rect, CFArray of this process's own window IDs, and options.
        // Returns a +1 retained `CGImage` or null.
        let raw_image = unsafe { create(rect, &*array, IMAGE_BEST_RESOLUTION) };
        let image_ptr = std::ptr::NonNull::new(raw_image)
            .ok_or_else(|| "Window server returned no image for the main window".to_string())?;
        // SAFETY: `raw_image` was created with the Create Rule (+1 ownership transferred here).
        let image = unsafe { CFRetained::from_raw(image_ptr) };

        if is_blank(&image) {
            return Err("Window server returned a blank image".to_string());
        }
        Ok(image)
    }

    fn drawn(window: &NSWindow) -> Result<CFRetained<CGImage>, String> {
        let (view, rep) = drawn_content(window)?;
        let mut windows = Vec::new();
        front_to_back(window, &mut windows);
        let over: Vec<_> = windows
            .iter()
            .rev()
            .filter(|candidate| !std::ptr::eq(&***candidate, window))
            .filter_map(|candidate| {
                let (child_view, picture) = drawn_content(candidate).ok()?;
                Some((picture, screen_rect(candidate, &child_view)))
            })
            .collect();
        if !over.is_empty() {
            let origin = screen_rect(window, &view).origin;
            let layers: Vec<_> = over
                .iter()
                .map(|(picture, rect)| {
                    let mut adjusted = *rect;
                    adjusted.origin.x -= origin.x;
                    adjusted.origin.y -= origin.y;
                    (&**picture, adjusted)
                })
                .collect();
            draw_over(&rep, &layers)?;
        }
        let cg_image = rep
            .CGImage()
            .ok_or_else(|| "Failed to obtain CGImage from rendered window bitmap".to_string())?;
        Ok(cg_image.into())
    }

    fn drawn_content(
        window: &NSWindow,
    ) -> Result<(Retained<NSView>, Retained<NSBitmapImageRep>), String> {
        let view = window
            .contentView()
            .ok_or_else(|| "The window has no content view".to_string())?;
        let bounds = view.bounds();
        let rep = view
            .bitmapImageRepForCachingDisplayInRect(bounds)
            .ok_or_else(|| "Failed to allocate bitmap representation for window".to_string())?;
        view.cacheDisplayInRect_toBitmapImageRep(bounds, &rep);
        Ok((view, rep))
    }

    fn screen_rect(window: &NSWindow, view: &NSView) -> NSRect {
        window.convertRectToScreen(view.convertRect_toView(view.bounds(), None))
    }

    fn draw_over(
        base: &NSBitmapImageRep,
        layers: &[(&NSBitmapImageRep, NSRect)],
    ) -> Result<(), String> {
        let context = NSGraphicsContext::graphicsContextWithBitmapImageRep(base)
            .ok_or_else(|| "Failed to create AppKit graphics context".to_string())?;
        NSGraphicsContext::saveGraphicsState_class();
        NSGraphicsContext::setCurrentContext(Some(&context));
        for (picture, rect) in layers {
            // SAFETY: draws each child bitmap into the active graphics context created above.
            unsafe {
                picture.drawInRect_fromRect_operation_fraction_respectFlipped_hints(
                    *rect,
                    NSRect::ZERO,
                    NSCompositingOperation::SourceOver,
                    1.0,
                    false,
                    None,
                );
            }
        }
        context.flushGraphics();
        NSGraphicsContext::restoreGraphicsState_class();
        Ok(())
    }

    fn encode_cg_image_png(
        image: &CGImage,
        src_w: u32,
        src_h: u32,
        dst_w: u32,
        dst_h: u32,
    ) -> Result<Vec<u8>, String> {
        let resized: Option<CFRetained<CGImage>> = if dst_w == src_w && dst_h == src_h {
            None
        } else {
            let space = CGColorSpace::new_device_rgb()
                .ok_or_else(|| "Failed to create RGB color space".to_string())?;
            let width = dst_w as usize;
            let height = dst_h as usize;
            let stride = width
                .checked_mul(4)
                .ok_or_else(|| "Target image dimensions overflowed".to_string())?;
            let byte_len = stride
                .checked_mul(height)
                .ok_or_else(|| "Target image buffer size overflowed".to_string())?;
            let mut pixels = vec![0u8; byte_len];
            // SAFETY: `pixels` holds `height * stride` writable bytes and outlives `context`.
            let context = unsafe {
                CGBitmapContextCreate(
                    pixels.as_mut_ptr().cast(),
                    width,
                    height,
                    8,
                    stride,
                    Some(&space),
                    CGImageAlphaInfo::PremultipliedLast.0 | CGImageByteOrderInfo::Order32Big.0,
                )
            }
            .ok_or_else(|| "Failed to create CoreGraphics downscale context".to_string())?;
            CGContext::set_interpolation_quality(Some(&context), CGInterpolationQuality::High);
            CGContext::draw_image(
                Some(&context),
                CGRect::new(
                    CGPoint::ZERO,
                    CGSize::new(f64::from(dst_w), f64::from(dst_h)),
                ),
                Some(image),
            );
            Some(
                CGBitmapContextCreateImage(Some(&context))
                    .ok_or_else(|| "Failed to snapshot downscaled CGImage".to_string())?,
            )
        };
        let target: &CGImage = resized.as_deref().unwrap_or(image);

        let rep =
            NSBitmapImageRep::initWithCGImage(<NSBitmapImageRep as AnyThread>::alloc(), target);
        let properties =
            NSDictionary::<NSBitmapImageRepPropertyKey, objc2::runtime::AnyObject>::new();
        // SAFETY: an empty properties dictionary is valid for PNG encoding.
        let data = unsafe {
            rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &properties)
        };
        Ok(data
            .ok_or_else(|| "Failed to encode captured window as PNG".to_string())?
            .to_vec())
    }

    fn is_blank(image: &CGImage) -> bool {
        blank_bytes(image).unwrap_or_else(|| blank_drawn(image))
    }

    fn blank_bytes(image: &CGImage) -> Option<bool> {
        let width = CGImage::width(Some(image));
        let height = CGImage::height(Some(image));
        if width == 0 || height == 0 {
            return Some(true);
        }
        if CGImage::bits_per_component(Some(image)) != 8
            || CGImage::bits_per_pixel(Some(image)) != 32
            || !CGImage::decode(Some(image)).is_null()
        {
            return None;
        }
        let color_space = CGImage::color_space(Some(image))?;
        if CGColorSpace::model(Some(&color_space)) != CGColorSpaceModel::RGB {
            return None;
        }
        let (alpha_mask, rgb_mask) = pixel_masks(
            CGImage::alpha_info(Some(image)),
            CGImage::byte_order_info(Some(image)),
        )?;
        let provider = CGImage::data_provider(Some(image))?;
        let data = CGDataProvider::data(Some(&provider))?;

        let stride = CGImage::bytes_per_row(Some(image));
        let row_bytes = width.saturating_mul(4);
        let needed = height
            .checked_sub(1)?
            .checked_mul(stride)?
            .checked_add(row_bytes)?;
        let len = data.len();
        let ptr = data.byte_ptr();
        let bytes = if len == 0 || ptr.is_null() {
            &[]
        } else {
            // SAFETY: `CFData` exposes an immutable byte buffer valid while `data` is alive.
            unsafe { std::slice::from_raw_parts(ptr, len) }
        };
        if stride < row_bytes || bytes.len() < needed {
            return None;
        }
        Some((0..height).all(|y| {
            let row = &bytes[y * stride..y * stride + row_bytes];
            row.as_chunks::<4>().0.iter().all(|&px| {
                let word = u32::from_ne_bytes(px);
                (alpha_mask != 0 && (word & alpha_mask) == 0) || (word & rgb_mask) == 0
            })
        }))
    }

    fn pixel_masks(alpha: CGImageAlphaInfo, order: CGImageByteOrderInfo) -> Option<(u32, u32)> {
        let big = match order {
            CGImageByteOrderInfo::Order32Big | CGImageByteOrderInfo::OrderDefault => true,
            CGImageByteOrderInfo::Order32Little => false,
            _ => return None,
        };
        let (alpha_first, has_alpha) = match alpha {
            CGImageAlphaInfo::PremultipliedFirst | CGImageAlphaInfo::First => (true, true),
            CGImageAlphaInfo::PremultipliedLast | CGImageAlphaInfo::Last => (false, true),
            CGImageAlphaInfo::NoneSkipFirst => (true, false),
            CGImageAlphaInfo::NoneSkipLast => (false, false),
            _ => return None,
        };
        let a_byte = if alpha_first == big { 0 } else { 3 };
        let mut a_bytes = [0u8; 4];
        a_bytes[a_byte] = 0xff;
        let mut rgb_bytes = [0xffu8; 4];
        rgb_bytes[a_byte] = 0;
        let alpha_mask = if has_alpha {
            u32::from_ne_bytes(a_bytes)
        } else {
            0
        };
        Some((alpha_mask, u32::from_ne_bytes(rgb_bytes)))
    }

    fn blank_drawn(image: &CGImage) -> bool {
        const SIDE: usize = 32;
        let Some(space) = CGColorSpace::new_device_rgb() else {
            return false;
        };
        let mut pixels = [0u8; SIDE * SIDE * 4];
        // SAFETY: `pixels` backs the RGBA bitmap context for its entire lifetime.
        let Some(context) = (unsafe {
            CGBitmapContextCreate(
                pixels.as_mut_ptr().cast(),
                SIDE,
                SIDE,
                8,
                SIDE * 4,
                Some(&space),
                CGImageAlphaInfo::PremultipliedLast.0 | CGImageByteOrderInfo::Order32Big.0,
            )
        }) else {
            return false;
        };
        CGContext::draw_image(
            Some(&context),
            CGRect::new(CGPoint::ZERO, CGSize::new(SIDE as f64, SIDE as f64)),
            Some(image),
        );
        pixels
            .as_chunks::<4>()
            .0
            .iter()
            .all(|px| px[3] == 0 || px[..3] == [0, 0, 0])
    }
}

#[cfg(windows)]
mod windows_impl {
    use super::{
        fit_dimensions, score_window_candidate, BoundsHint, CaptureWindowOptions, CapturedImage,
    };
    use windows::core::BOOL;
    use windows::Win32::{
        Foundation::{HWND, LPARAM, POINT, RECT},
        Graphics::Gdi::{
            ClientToScreen, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC,
            ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
        },
        Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS},
        UI::{
            HiDpi::GetDpiForWindow,
            WindowsAndMessaging::{
                EnumWindows, GetClientRect, GetForegroundWindow, GetWindow, GetWindowLongPtrW,
                GetWindowRect, GetWindowThreadProcessId, IsIconic, IsWindowVisible, GWL_EXSTYLE,
                GW_OWNER, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
            },
        },
    };

    struct Candidate {
        hwnd: HWND,
        scale: f64,
        score: (u8, i64, i64),
    }

    struct EnumState<'a> {
        pid: u32,
        foreground: HWND,
        options: &'a CaptureWindowOptions,
        best: Option<Candidate>,
    }

    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        // SAFETY: `lparam` points to the stack-pinned `EnumState` passed to `EnumWindows`.
        let state = unsafe { &mut *(lparam.0 as *mut EnumState<'_>) };
        let mut pid = 0u32;
        // SAFETY: standard Win32 window queries on the enumerated handle.
        unsafe {
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if pid != state.pid {
                return BOOL::from(true);
            }
            if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
                return BOOL::from(true);
            }
            if GetWindow(hwnd, GW_OWNER).is_ok_and(|owner| !owner.is_invalid()) {
                return BOOL::from(true);
            }
            let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
            if (ex_style & (WS_EX_TOOLWINDOW.0 | WS_EX_TOPMOST.0)) != 0 {
                return BOOL::from(true);
            }
            let mut client = RECT::default();
            if GetClientRect(hwnd, &mut client).is_err() {
                return BOOL::from(true);
            }
            let client_w = client.right - client.left;
            let client_h = client.bottom - client.top;
            if client_w <= 0 || client_h <= 0 {
                return BOOL::from(true);
            }
            let mut outer = RECT::default();
            let _ = GetWindowRect(hwnd, &mut outer);
            let mut origin = POINT { x: 0, y: 0 };
            let _ = ClientToScreen(hwnd, &mut origin);
            let dpi = GetDpiForWindow(hwnd);
            let scale = if dpi > 0 { f64::from(dpi) / 96.0 } else { 1.0 };
            let outer_bounds = BoundsHint {
                x: f64::from(outer.left) / scale,
                y: f64::from(outer.top) / scale,
                width: f64::from(outer.right - outer.left) / scale,
                height: f64::from(outer.bottom - outer.top) / scale,
            };
            let content_bounds = BoundsHint {
                x: f64::from(origin.x) / scale,
                y: f64::from(origin.y) / scale,
                width: f64::from(client_w) / scale,
                height: f64::from(client_h) / scale,
            };
            let score = score_window_candidate(
                state.options.bounds,
                state.options.content_bounds,
                outer_bounds,
                content_bounds,
                hwnd == state.foreground,
            );
            if state
                .best
                .as_ref()
                .is_none_or(|existing| score > existing.score)
            {
                state.best = Some(Candidate { hwnd, scale, score });
            }
        }
        BOOL::from(true)
    }

    pub(super) fn capture(
        options: CaptureWindowOptions,
        max_dimension: u32,
    ) -> Result<CapturedImage, String> {
        // SAFETY: `GetForegroundWindow` is a side-effect-free query.
        let foreground = unsafe { GetForegroundWindow() };
        let mut state = EnumState {
            pid: std::process::id(),
            foreground,
            options: &options,
            best: None,
        };
        // SAFETY: `state` stays pinned on this stack frame for the duration of `EnumWindows`.
        let _ = unsafe {
            EnumWindows(
                Some(enum_proc),
                LPARAM((&mut state as *mut EnumState<'_>) as isize),
            )
        };

        let candidate = state.best.ok_or_else(|| {
            "No visible OpenBitFun main window is available to capture".to_string()
        })?;

        let (rgba, src_w, src_h) = print_window_rgba(candidate.hwnd)?;
        let (dst_w, dst_h) = fit_dimensions(src_w, src_h, max_dimension);
        let final_rgba = if dst_w == src_w && dst_h == src_h {
            rgba
        } else {
            super::downscale_rgba_bilinear(&rgba, src_w, src_h, dst_w, dst_h)
        };
        let mut png = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut png, dst_w, dst_h);
            encoder.set_color(png::ColorType::Rgba);
            encoder.set_depth(png::BitDepth::Eight);
            let mut writer = encoder
                .write_header()
                .map_err(|error| format!("Failed to write PNG header: {error}"))?;
            writer
                .write_image_data(&final_rgba)
                .map_err(|error| format!("Failed to encode captured window as PNG: {error}"))?;
        }

        Ok(CapturedImage {
            png,
            width: dst_w,
            height: dst_h,
            source_width: src_w,
            source_height: src_h,
            scale_factor: candidate.scale,
            capture_method: "win32-print-window",
        })
    }

    fn print_window_rgba(hwnd: HWND) -> Result<(Vec<u8>, u32, u32), String> {
        // PW_CLIENTONLY | PW_RENDERFULLCONTENT
        const FLAGS: u32 = 0x1 | 0x2;
        let mut rect = RECT::default();
        // SAFETY: GDI resources created here are released before returning, and
        // the DIB section pixels are copied while the bitmap is still selected and alive.
        unsafe {
            if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
                return Err("The OpenBitFun main window is hidden or minimized".to_string());
            }
            GetClientRect(hwnd, &mut rect)
                .map_err(|error| format!("Failed to query window bounds: {error}"))?;
            let (w, h) = (rect.right - rect.left, rect.bottom - rect.top);
            if w <= 0 || h <= 0 {
                return Err("The OpenBitFun main window has no client area".to_string());
            }
            let screen = GetDC(None);
            let dc = CreateCompatibleDC(Some(screen));
            let info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: w,
                    biHeight: -h,
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let mut bits = std::ptr::null_mut();
            let bitmap = CreateDIBSection(Some(dc), &info, DIB_RGB_COLORS, &mut bits, None, 0);
            let result = match bitmap {
                Ok(bitmap) => {
                    let old = SelectObject(dc, bitmap.into());
                    let printed = PrintWindow(hwnd, dc, PRINT_WINDOW_FLAGS(FLAGS)).as_bool();
                    let byte_len = (w as usize)
                        .checked_mul(h as usize)
                        .and_then(|pixels| pixels.checked_mul(4))
                        .ok_or_else(|| "Captured window dimensions overflowed".to_string());
                    let output = match (printed, byte_len) {
                        (true, Ok(len)) if !bits.is_null() => {
                            let mut rgba =
                                std::slice::from_raw_parts(bits as *const u8, len).to_vec();
                            for px in rgba.as_chunks_mut::<4>().0 {
                                px.swap(0, 2);
                                px[3] = 255;
                            }
                            Ok((rgba, w as u32, h as u32))
                        }
                        (false, _) => Err("PrintWindow failed to capture the window".to_string()),
                        (_, Err(err)) => Err(err),
                        _ => Err("CreateDIBSection returned a null pixel buffer".to_string()),
                    };
                    SelectObject(dc, old);
                    let _ = DeleteObject(bitmap.into());
                    output
                }
                Err(error) => Err(format!("CreateDIBSection failed: {error}")),
            };
            let _ = DeleteDC(dc);
            ReleaseDC(None, screen);
            result
        }
    }
}

#[cfg(all(target_os = "linux", not(target_env = "ohos")))]
mod linux_impl {
    use super::{
        fit_dimensions, score_window_candidate, BoundsHint, CaptureWindowOptions, CapturedImage,
    };
    use gtk4::{self as gtk, gdk, prelude::*};

    pub(super) fn capture_on_main_thread(
        options: CaptureWindowOptions,
        max_dimension: u32,
    ) -> Result<CapturedImage, String> {
        let window = select_main_window(&options).ok_or_else(|| {
            "No visible OpenBitFun main window is available to capture".to_string()
        })?;
        let child = window
            .child()
            .ok_or_else(|| "The OpenBitFun main window has no content".to_string())?;

        window.allocate(window.width(), window.height(), -1, None);
        let (w, h) = (child.width(), child.height());
        if w <= 0 || h <= 0 {
            return Err("The OpenBitFun main window has no visible layout area".to_string());
        }

        let scale = f64::from(window.scale_factor().max(1));
        let src_w = (f64::from(w) * scale).round().max(1.0) as u32;
        let src_h = (f64::from(h) * scale).round().max(1.0) as u32;
        let (dst_w, dst_h) = fit_dimensions(src_w, src_h, max_dimension);
        let render_scale = scale * (f64::from(dst_w) / f64::from(src_w));

        let snapshot = gtk::Snapshot::new();
        snapshot.scale(render_scale as f32, render_scale as f32);
        let origin = child
            .compute_point(&window, &gtk::graphene::Point::zero())
            .unwrap_or_else(gtk::graphene::Point::zero);
        snapshot.translate(&gtk::graphene::Point::new(-origin.x(), -origin.y()));
        window.snapshot_child(&child, &snapshot);

        let bounds = gtk::graphene::Rect::new(0.0, 0.0, dst_w as f32, dst_h as f32);
        let node = snapshot
            .to_node()
            .unwrap_or_else(|| gtk::gsk::ColorNode::new(&gdk::RGBA::TRANSPARENT, &bounds).upcast());
        let renderer = window
            .renderer()
            .ok_or_else(|| "The OpenBitFun main window has no GTK renderer".to_string())?;
        let texture = renderer.render_texture(&node, Some(&bounds));
        let png = texture.save_to_png_bytes().to_vec();

        Ok(CapturedImage {
            png,
            width: dst_w,
            height: dst_h,
            source_width: src_w,
            source_height: src_h,
            scale_factor: scale,
            capture_method: "gtk4-snapshot",
        })
    }

    fn select_main_window(options: &CaptureWindowOptions) -> Option<gtk::Window> {
        let mut best: Option<((u8, i64, i64), gtk::Window)> = None;
        for widget in gtk::Window::list_toplevels() {
            let Ok(window) = widget.downcast::<gtk::Window>() else {
                continue;
            };
            if !window.is_visible() || window.transient_for().is_some() || window.child().is_none()
            {
                continue;
            }
            let (w, h) = (window.width(), window.height());
            if w <= 0 || h <= 0 {
                continue;
            }
            let rect = BoundsHint {
                x: 0.0,
                y: 0.0,
                width: f64::from(w),
                height: f64::from(h),
            };
            let score = score_window_candidate(
                options.bounds,
                options.content_bounds,
                rect,
                rect,
                window.is_active(),
            );
            if best
                .as_ref()
                .is_none_or(|(best_score, _)| score > *best_score)
            {
                best = Some((score, window));
            }
        }
        best.map(|(_, window)| window)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fit_dimensions_preserves_aspect_ratio_and_caps_longest_side() {
        assert_eq!(fit_dimensions(2880, 1800, 1440), (1440, 900));
        assert_eq!(fit_dimensions(1200, 800, 1440), (1200, 800));
        assert_eq!(fit_dimensions(900, 2700, 1440), (480, 1440));
        assert_eq!(fit_dimensions(2000, 1000, 100), (320, 160));
        assert_eq!(fit_dimensions(4000, 2000, 5000), (1920, 960));
        assert_eq!(fit_dimensions(0, 800, 1440), (0, 0));
    }

    #[test]
    fn score_window_candidate_prefers_matching_bounds_over_larger_window() {
        let hint = BoundsHint {
            x: 100.0,
            y: 80.0,
            width: 1280.0,
            height: 820.0,
        };
        let exact = BoundsHint {
            x: 100.0,
            y: 81.0,
            width: 1280.0,
            height: 820.0,
        };
        let bigger_other = BoundsHint {
            x: 0.0,
            y: 0.0,
            width: 1920.0,
            height: 1080.0,
        };
        assert!(
            score_window_candidate(None, Some(hint), exact, exact, false)
                > score_window_candidate(None, Some(hint), bigger_other, bigger_other, true)
        );
    }

    #[test]
    fn score_window_candidate_falls_back_to_focus_and_area_without_hints() {
        let main = BoundsHint {
            x: 0.0,
            y: 0.0,
            width: 1440.0,
            height: 900.0,
        };
        let small = BoundsHint {
            x: 0.0,
            y: 0.0,
            width: 400.0,
            height: 300.0,
        };
        assert!(
            score_window_candidate(None, None, main, main, true)
                > score_window_candidate(None, None, main, main, false)
        );
        assert!(
            score_window_candidate(None, None, main, main, false)
                > score_window_candidate(None, None, small, small, false)
        );
    }

    #[test]
    fn downscale_rgba_bilinear_preserves_solid_colors_and_averages_quadrants() {
        let solid = vec![12u8, 34, 56, 255].repeat(16);
        let resized = downscale_rgba_bilinear(&solid, 4, 4, 2, 2);
        assert_eq!(resized, vec![12u8, 34, 56, 255].repeat(4));

        // 2x2 image: [0, 200] / [0, 200] -> 1x1 averages to 100.
        let split = vec![
            0, 0, 0, 255, 200, 100, 50, 255, 0, 0, 0, 255, 200, 100, 50, 255,
        ];
        let avg = downscale_rgba_bilinear(&split, 2, 2, 1, 1);
        assert_eq!(avg, vec![100, 50, 25, 255]);
    }
}
