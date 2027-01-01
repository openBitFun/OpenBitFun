import { cleanup, effect, lifecycle, platform, signal, Video, WebView, type ViewStyle, type WebViewRef } from "nsh";
import { mediaMimeOf } from "../mediaFormats";
import { palette } from "../theme";

type MediaKind = "audio" | "video";
type MediaPart = { contentBase64: string; mime: string; nextOffset: number | null };
type PlayerSource =
  | { kind: MediaKind | "image"; read: (offset: number) => MediaPart | Promise<MediaPart>; streamUrl?: never }
  | { kind: "image" | "video"; streamUrl: string; read?: never };
const SLICE_CHARS = 128 * 1024;

// Desktop windows can stay visible while a different window has focus.
// Keep the decoder running in that state, including during native dialogs.
export function wallpaperPaused(): boolean {
  const state = lifecycle();
  return platform.os === "macos" || platform.os === "windows" || platform.os === "linux"
    ? state === "background" : state !== "active";
}

// WKWebView's hardware video layer can be absent from a translucent NSH
// surface even while the decoder is running. Composite each presented frame
// in WebKit itself. Never send pixels or per-frame events through the bridge.
const appleWallpaper = `
// Some WebKit WebM decoders reach the exact duration while reporting
// playing, without seeking back or emitting ended on the second loop.
player.addEventListener("timeupdate", () => {
  if (!player.paused && !player.seeking && player.duration > 0 && player.currentTime >= player.duration) {
    player.currentTime = 0;
  }
});
const surface = document.createElement("canvas");
surface.style.cssText = "position:absolute;inset:0;width:100%;height:100%;object-fit:cover";
document.body.append(surface);
const context = surface.getContext("2d");
player.addEventListener("loadeddata", () => {
  function paint() {
    // Changing the canvas dimensions clears it. During a seek or resize,
    // keep the last frame until the decoder has a replacement.
    if (player.seeking || player.readyState < 2 || !player.videoWidth || !player.videoHeight ||
        !innerWidth || !innerHeight) return;
    const w = Math.max(1, innerWidth * devicePixelRatio), h = Math.max(1, innerHeight * devicePixelRatio);
    const scale = Math.max(w / player.videoWidth, h / player.videoHeight);
    const sw = w / scale, sh = h / scale;
    const width = Math.max(1, Math.round(Math.min(w, sw)));
    const height = Math.max(1, Math.round(Math.min(h, sh)));
    if (surface.width !== width) surface.width = width;
    if (surface.height !== height) surface.height = height;
    context.drawImage(player, (player.videoWidth - sw) / 2, (player.videoHeight - sh) / 2,
      sw, sh, 0, 0, width, height);
  }
  window.addEventListener("resize", paint);
  function draw() {
    paint();
    player.requestVideoFrameCallback?.(draw);
  }
  if (!player.requestVideoFrameCallback) player.ontimeupdate = draw;
  draw();
}, { once: true });
`;

function playerPage(kind: PlayerSource["kind"], background: boolean, streamUrl?: string): string {
  // The stream URL itself crosses the message channel, never the HTML. Only
  // allow media from the precise loopback port issued by the local backend.
  const media = streamUrl ? "http://127.0.0.1:" + new URL(streamUrl).port : "blob:";
  const image = kind === "image";
  const element = image ? '<img alt="">' :
    `<${kind} ${background ? "muted loop disablepictureinpicture disableremoteplayback" : "controls"} playsinline preload="${background ? "auto" : "metadata"}"></${kind}>`;
  return `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; ${image ? "img" : "media"}-src ${media}; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>html,body{height:100%;margin:0;color-scheme:light dark}body{display:grid;place-items:center}video,img,audio{width:100%;max-height:100%}video,img{height:100%;object-fit:${background ? "cover" : "contain"}}</style>
${element}
<script>
const player = document.querySelector('img,audio,video');
const chunks = [];
window.addEventListener("pagehide", () => {
  player.pause?.();
  if (player.src.startsWith("blob:")) URL.revokeObjectURL(player.src);
});
${background && !image && (platform.os === "macos" || platform.os === "ios") ? appleWallpaper : ""}
player.onerror = () => window.nsh.postMessage(player.error?.code === 4 ? 'unsupported' : 'failed');
function playback(paused) {
  player.muted = true;
  if (paused) player.pause();
  else player.play().catch(error => { if (error.name !== "AbortError") window.nsh.postMessage('failed'); });
}
window.addEventListener('message', event => {
  try {
    const message = JSON.parse(event.data);
    if (message.chunk) {
      const bytes = atob(message.chunk);
      const part = new Uint8Array(bytes.length);
      for (let i = 0; i < bytes.length; i++) part[i] = bytes.charCodeAt(i);
      chunks.push(part);
      window.nsh.postMessage("next");
    } else {
      if (message.streamUrl) {
        player.src = message.streamUrl;
      } else if (message.mime) {
        player.src = URL.createObjectURL(new Blob(chunks, {type: message.mime}));
        chunks.length = 0;
      }
      if (typeof message.paused === "boolean") playback(message.paused);
    }
  } catch { window.nsh.postMessage('failed'); }
});
</script>`;
}

/** The isolated player reads from the desktop loopback server directly or
 * receives one acknowledged slice at a time from a remote controller. */
export function EmbeddedMediaPlayer(props: {
  testID: string;
  accessibilityLabel?: string;
  style: ViewStyle;
  background?: boolean;
  onError: (reason?: "unsupported") => void;
} & PlayerSource) {
  let frame: WebViewRef | undefined;
  let part: MediaPart | undefined;
  let cursor = 0;
  let started = false;
  let finished = false;
  let mounted = true;
  cleanup(() => { mounted = false; frame = undefined; part = undefined; });
  const paused = () => props.background && props.kind === "video" ? wallpaperPaused() : undefined;
  effect(() => {
    const value = paused();
    if (finished && value !== undefined) frame?.postMessage(JSON.stringify({ paused: value }));
  });
  async function sendNext() {
    if (!mounted || finished) return;
    if (!props.read) {
      finished = true;
      frame?.postMessage(JSON.stringify({ streamUrl: props.streamUrl, paused: paused() }));
      return;
    }
    if (!part || cursor === part.contentBase64.length) {
      if (part?.nextOffset === null) {
        finished = true;
        frame?.postMessage(JSON.stringify({ mime: part.mime, paused: paused() }));
        part = undefined;
        return;
      }
      const next = await props.read(part?.nextOffset ?? 0);
      if (!mounted) return;
      if (!next.contentBase64) throw new Error("Empty media response");
      part = next;
      cursor = 0;
    }
    const chunk = part.contentBase64.slice(cursor, cursor + SLICE_CHARS);
    cursor += chunk.length;
    frame?.postMessage(JSON.stringify({ chunk }));
  }
  function advance() {
    void sendNext().catch(() => { if (mounted) props.onError(); });
  }
  return <WebView ref={ref => { frame = ref; }} testID={props.testID} accessibilityLabel={props.accessibilityLabel}
    html={playerPage(props.kind, !!props.background, props.streamUrl)} incognito javaScriptEnabled allowNavigation={[]}
    scrollable={!props.background} onLoad={() => { if (!started) { started = true; advance(); } }}
    onMessage={event => {
      if (event.data === "next") advance();
      if (event.data === "failed") props.onError();
      if (event.data === "unsupported") props.onError("unsupported");
    }} onError={() => props.onError()} style={props.style} />;
}

/** Mounted per open-file revision so closing or switching a tab stops playback. */
export function FileMediaPlayer(props: { kind: MediaKind; path: string; src: string; onError: (reason?: "unsupported") => void; blockInput?: boolean }) {
  const embedded = signal(["windows", "linux", "macos", "ios"].includes(platform.os));
  const style = () => props.kind === "audio" ? { width: "100%" as const, height: 64 } : { flex: 1, minHeight: 0 };
  return <If when={embedded()} else={
    <Video accessibilityLabel={`file-${props.kind}-player`} src={props.src} controls paused
      onError={() => platform.os === "web" ? props.onError() : embedded.set(true)} style={style()} />
  }>
    <EmbeddedMediaPlayer testID="file-media-webview" accessibilityLabel={`file-${props.kind}-player`}
      kind={props.kind} onError={props.onError} read={offset => {
        const start = offset || props.src.indexOf(",") + 1;
        const end = start + SLICE_CHARS;
        return { contentBase64: props.src.slice(start, end), mime: mediaMimeOf(props.path),
          nextOffset: end < props.src.length ? end : null };
      }} style={{ ...style(), backgroundColor: palette().canvas, pointerEvents: props.blockInput ? "none" : "auto" }} />
  </If>;
}
