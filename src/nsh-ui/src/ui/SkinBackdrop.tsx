import {
  Animated, Canvas, cleanup, context, createAnimatedValue, Image, lifecycle, platform, signal, Video, View, type ViewStyle,
} from "nsh";
import { tr } from "../i18n";
import { customThemes, palette, resolvedAppearanceId, space, type Palette, type Skin, type SkinRegion } from "../theme";
import { skinMediaRevision, useLocalSkinMedia } from "../themeStore";
import { isHeadlessMotionSync, MOTION_DURATION, motionReduced } from "./motion";
import { pushToast } from "./overlays";
import { EmbeddedMediaPlayer, wallpaperPaused } from "./FileMediaPlayer";
import { useSkinTransfer, useWallpaper } from "./skinMedia";

type Frame = { session?: boolean; navigation?: boolean; auxiliary?: "left" | "right" | "bottom" };
export const BackdropFrame = context<() => Frame>(() => ({}));

export function previewFrame(skin?: Skin): Frame {
  return { session: skin?.corners, navigation: skin?.navigation?.corners,
    auxiliary: skin?.auxiliary?.corners ? "right" : undefined };
}

/** Adjacent marked panes share one frame. Floating panes and drawers stand alone. */
export function frameCorner(frame: Frame, region: SkinRegion, left: boolean, top: boolean): boolean {
  const { navigation, session, auxiliary } = frame;
  if (region === "navigation") return !navigation || left || (!session && !auxiliary);
  if (region === "session") {
    if (left && (navigation || auxiliary === "left")) return false;
    if (!left && auxiliary === "right") return false;
    return top || auxiliary !== "bottom";
  }
  if (!auxiliary) return true;
  if (left && navigation) return false;
  if (!session) return true;
  return auxiliary === "bottom" ? !top : auxiliary === "left" ? left : !left;
}

const layer = {
  position: "absolute", left: 0, top: 0, width: "100%", height: "100%", pointerEvents: "none",
} as const;

type WallpaperProps = {
  kind: "video" | "image"; src: string; testID: string; style: ViewStyle; onError: (reason?: "unsupported") => void;
};

function Wallpaper(props: WallpaperProps) {
  const image = props.kind === "image";
  const managed = props.src.startsWith(image ? "skin-image:" : "skin-video:");
  const desktop = managed && useLocalSkinMedia();
  const chunked = managed && !desktop &&
    (!image || customThemes()?.find(item => item.id === resolvedAppearanceId())?.canImportLocalMedia);
  const transfer = chunked ? useSkinTransfer(props.src) : undefined;
  const embedded = signal(!!transfer && !image && platform.os !== "web");
  const url = managed && !transfer ? useWallpaper(props.src) : signal(transfer ? "" : props.src);
  if (transfer && !embedded()) {
    let mounted = true;
    cleanup(() => { mounted = false; });
    void transfer.url().then(src => {
      if (!mounted) return;
      if (src) url.set(src);
      else embedded.set(true);
    }, () => props.onError());
  }
  const direct = () => desktop && (image ? url()?.includes("/large/") : platform.os === "macos" && url()?.endsWith(".webm"));
  const onError = () => desktop ? embedded.set(true) : props.onError(transfer && !image ? "unsupported" : undefined);
  // Native NSH's JS engine cannot give OS decoders a Blob URL. The isolated
  // player consumes oversized remote images and videos one slice at a time.
  if (transfer) return <If when={embedded()} else={
    <If when={url()}>{src => <NativeWallpaper {...props} src={src()} onError={onError} />}</If>
  }>
    <EmbeddedMediaPlayer background kind={props.kind} testID={props.testID} style={props.style}
      read={transfer.next} onError={props.onError} />
  </If>;
  return <If when={url()}>
    {src => <If when={embedded() || direct()} else={
      <NativeWallpaper {...props} src={src()} onError={onError} />
    }>
      {/* Desktop WebKit can stream large images and WebM missing in AVPlayer
          from the same local lease without copying their bytes into JS. */}
      <EmbeddedMediaPlayer background kind={props.kind} testID={props.testID} style={props.style}
        streamUrl={src()} onError={props.onError} />
    </If>}
  </If>;
}

function NativeWallpaper(props: WallpaperProps) {
  return props.kind === "image"
    ? <Image testID={props.testID} src={props.src} fadeDuration={0} style={props.style} onError={() => props.onError()} />
    : <Video testID={props.testID} src={props.src} muted volume={0} controls={false} repeat
        paused={wallpaperPaused()} style={props.style} onError={() => props.onError()} />;
}

/** Keyed by source. A late error from a retired player must not affect a replacement. */
function SkinMedia(props: { media: NonNullable<Skin["media"]>; opacity: number; suffix: string }) {
  const failedAt = signal<number>();
  // A repaired private file keeps its digest. Retry only a failed player,
  // leaving healthy movies and external URL permissions untouched.
  const visible = () => failedAt() === undefined ||
    (props.media.src.startsWith("skin-") && failedAt() !== skinMediaRevision());
  let mounted = true;
  cleanup(() => { mounted = false; });
  const onError = (reason?: "unsupported") => {
    if (!mounted || !visible()) return;
    failedAt.set(skinMediaRevision());
    pushToast(tr(reason === "unsupported" ? "settings.appearance.skinVideoUnsupported" : "settings.appearance.skinMediaUnavailable"), "warning");
  };
  const style = () => ({ ...layer, objectFit: "cover" as const, opacity: props.opacity / 100 });
  return <If when={visible()}>
    <Wallpaper kind={props.media.kind} src={props.media.src} testID={"skin-" + props.media.kind + props.suffix}
      style={style()} onError={onError} />
  </If>;
}

/** Animated numbers are bound directly to native drawing operations. Keep the
 * static grid and frames on a separate canvas so they never redraw per frame. */
function SkinMotion(props: { kind: NonNullable<Skin["motion"]>; ink: string; canvas: string; suffix: string }) {
  const phase = createAnimatedValue(0);
  const animation = Animated.loop(Animated.timing(phase, {
    toValue: 1, duration: MOTION_DURATION.loop * (props.kind === "particles" ? 28 : 12), easing: "linear",
  }));
  if (!isHeadlessMotionSync()) void animation.start();
  cleanup(() => animation.stop());
  return <Canvas testID={`skin-motion-${props.kind}${props.suffix}`} style={layer} draw={(ctx, { width, height }) => {
    if (!width || !height) return;
    ctx.fillStyle = props.ink;
    if (props.kind === "scan") {
      ctx.translate(0, phase.mul(height + space.x3l * 2).sub(space.x3l));
      const tail = ctx.createLinearGradient(0, -space.x3l, 0, 0);
      tail.addColorStop(0, props.canvas);
      tail.addColorStop(1, props.ink);
      ctx.globalAlpha = 0.06;
      ctx.fillStyle = tail;
      ctx.fillRect(0, -space.x3l, width, space.x3l);
      ctx.globalAlpha = 0.19;
      ctx.fillStyle = props.ink;
      ctx.fillRect(0, 0, width, 1);
    } else if (props.kind === "pulse") {
      const x = width * 0.38, y = height * 0.4;
      const light = ctx.createRadialGradient(x, y, 0, x, y, Math.max(width, height) * 0.64);
      light.addColorStop(0, props.ink);
      light.addColorStop(1, props.canvas);
      ctx.globalAlpha = phase.interpolate({ inputRange: [0, 0.5, 1], outputRange: [0, 0.12, 0] });
      ctx.fillStyle = light;
      ctx.fillRect(0, 0, width, height);
    } else {
      // Uniformly distributed motes. Wrap each at a different phase to avoid a visible seam.
      for (let i = 1; i <= 24; i++) {
        const t = Animated.modulo(phase.add((i * 0.618) % 1), 1);
        const x = (i * 0.4142 % 1) * width;
        const size = i % 3 === 0 ? 2 : 1;
        ctx.globalAlpha = t.interpolate({ inputRange: [0, 0.35, 0.7, 1], outputRange: [0, 0.36, 0.18, 0] });
        ctx.fillRect(x, t.mul(-height).add(height), size, size);
      }
    }
  }} />;
}

/** A skin lives behind its scene. Gallery swatches use their own palette and
 * never fetch artwork, mount a player, or schedule animation. */
export function SkinBackdrop(props: { skin: Skin; preview?: boolean; colors?: Palette; region?: SkinRegion; workspace?: boolean; overlay?: boolean }) {
  const frame = BackdropFrame();
  const colors = () => props.colors ?? palette();
  const pane = () => !!props.region && props.region !== "session";
  const suffix = () => props.workspace ? "-workspace" : pane() ? "-" + props.region : "";
  const glass = () => pane() && props.skin.glass && !props.preview;
  const media = () => {
    const source = props.skin.media;
    return !source || props.preview || (source.kind === "video" && motionReduced()) ? [] : [source];
  };
  const motion = () => {
    const kind = props.skin.motion;
    return !kind || props.preview || motionReduced() || lifecycle() !== "active" ? [] : [kind];
  };
  return <View testID={props.preview ? "skin-backdrop-preview" : "skin-backdrop" + suffix()} accessibilityElementsHidden
    style={{ ...layer, overflow: "hidden", backgroundColor: props.overlay ? "transparent" : glass() && !props.skin.media ? colors().glassSurface : colors().canvas }}>
    <If when={props.skin.gradient}>
      {color => <View testID={"skin-gradient" + suffix()} style={{ ...layer, opacity: 0.36,
        backgroundImage: `linear-gradient(130deg, ${color()}, ${colors().canvas} 86%)` }} />}
    </If>
    <Each of={media()} key={source => source.src}>
      {source => <SkinMedia media={source()} opacity={props.skin.mediaOpacity} suffix={suffix()} />}
    </Each>
    <Each of={motion()} key={kind => kind}>
      {kind => <SkinMotion kind={kind()} ink={colors().accent} canvas={colors().canvas} suffix={suffix()} />}
    </Each>
    <If when={glass()}>
      <View testID={"skin-glass" + suffix()} style={{ ...layer, backgroundColor: colors().surfaceSubtle,
        backdropFilter: `blur(${space.xs}px)` }} />
    </If>
    <If when={props.skin.pattern || props.skin.corners || props.skin.stripes}>
      <Canvas testID={"skin-decoration" + suffix()} style={layer} draw={(ctx, { width, height }) => {
        if (!width || !height) return;
        const { pattern, patternOpacity, spacing, stripes, corners } = props.skin;
        if (pattern) {
          // Dashed rows keep even a dense dot field to a single path and one stroke.
          const pitch = Math.max(space.sm, props.preview ? Math.round(spacing / 3) : spacing);
          ctx.save();
          ctx.strokeStyle = colors().text;
          ctx.globalAlpha = patternOpacity / 100;
          ctx.lineWidth = pattern === "dots" ? 1.5 : 1;
          if (pattern === "dots") {
            ctx.lineCap = "round";
            ctx.setLineDash([0.5, pitch - 0.5]);
          }
          ctx.beginPath();
          if (pattern === "grid" || pattern === "diagonal") {
            const shift = pattern === "diagonal" ? height : 0;
            for (let x = 0.5; x < width + shift; x += pitch) {
              ctx.moveTo(x, 0);
              ctx.lineTo(x - shift, height);
            }
          }
          if (pattern !== "diagonal") {
            const step = pattern === "scanlines" ? Math.max(3, Math.round(pitch / 6)) : pitch;
            for (let y = 0.5; y < height; y += step) {
              ctx.moveTo(0, y);
              ctx.lineTo(width, y);
            }
          }
          ctx.stroke();
          ctx.restore();
        }
        if (stripes) {
          const band = props.preview ? space.hair : space.xs;
          ctx.fillStyle = colors().accent;
          ctx.globalAlpha = 0.48;
          ctx.beginPath();
          for (const y of [0, height - band]) {
            for (let x = -band; x < width; x += band * 5) {
              ctx.moveTo(x + band, y);
              ctx.lineTo(x + band * 3, y);
              ctx.lineTo(x + band * 2, y + band);
              ctx.lineTo(x, y + band);
              ctx.closePath();
            }
          }
          ctx.fill();
        }
        if (corners) {
          const inset = (props.preview ? space.hair : space.xs) + 0.5;
          const arm = Math.min(props.preview ? space.xs : space.sm, Math.min(width, height) / 8);
          const edges = frame();
          ctx.strokeStyle = colors().accent;
          ctx.globalAlpha = 0.34;
          ctx.lineWidth = 1;
          ctx.beginPath();
          for (const dx of [1, -1]) {
            for (const dy of [1, -1]) {
              if (!frameCorner(edges, props.region ?? "session", dx === 1, dy === 1)) continue;
              const x = dx === 1 ? inset : width - inset;
              const y = dy === 1 ? inset : height - inset;
              ctx.moveTo(x + dx * arm, y);
              ctx.lineTo(x, y);
              ctx.lineTo(x, y + dy * arm);
            }
          }
          ctx.stroke();
        }
      }} />
    </If>
  </View>;
}
