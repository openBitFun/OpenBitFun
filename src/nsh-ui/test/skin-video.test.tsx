import { expect, open, test } from "nsh/test";
import type { CustomTheme } from "../src/theme";
import { createBackend } from "./support";

const scene = "./fixtures/skinRegions.tsx";
const web = { width: 1080, height: 740, platform: "web" as const };
const src = "skin-video:" + "a".repeat(64);
const surface = { mediaOpacity: 25, patternOpacity: 9, spacing: 32,
  pattern: "grid" as const, media: { kind: "video" as const, src } };

function host(workspace = false) {
  const theme: CustomTheme = { id: "custom-local", palette: {}, isLight: false, label: "Video", skin: {
    ...surface, workspaceMedia: workspace ? { kind: "video", src: "skin-video:" + "c".repeat(64) } : undefined,
    navigation: { ...surface, palette: {}, isLight: false },
  } };
  const backend = createBackend({ configs: { appearance: { custom_themes: [theme] } } });
  const invoke = backend.handlers["openbitfun.invoke"];
  const reads: unknown[] = [];
  const pending: Array<(next: number | null) => void> = [];
  const state = { selection: theme.id as string };
  backend.handlers["openbitfun.invoke"] = data => {
    const { action, request } = data as { action: string; request: { path: string } };
    if (action === "get_config" && request.path === "appearance.selection") return { ok: true, value: state.selection };
    if (action !== "theme_media_transfer") return invoke(data);
    reads.push(request);
    return new Promise(resolve => pending.push(nextOffset => resolve({
      ok: true, value: { mime: "video/webm", contentBase64: btoa("abc"), nextOffset },
    })));
  };
  return { bridge: { handlers: backend.handlers }, reads, pending, state };
}

test("a browser uses one chunk transfer for both panes, retires the video on selection change", async () => {
  const { bridge, reads, pending, state } = host();
  const app = await open(scene, { ...web, host: bridge });
  await app.waitUntil(() => pending.length > 0);
  expect(app.shows("id:skin-allow-media")).toBe(false);
  expect(app.shows("id:skin-video-navigation")).toBe(false);
  pending[0](3);
  await app.waitUntil(() => pending.length > 1);
  expect(reads).toEqual([{ action: "read", src, offset: 0 }, { action: "read", src, offset: 3 }]);
  pending[1](null);
  await app.waitFor("id:skin-video");
  await app.waitFor("id:skin-video-navigation");
  expect(app.viewStyle("id:skin-video")?.opacity).toBe(0.25);
  await app.setLifecycle("background");
  await app.setLifecycle("active");
  await app.press("Toggle navigation");
  expect(app.shows("id:skin-video-navigation")).toBe(false);
  await app.press("Toggle navigation");
  await app.waitFor("id:skin-video-navigation");
  expect(reads.length).toBe(2);
  state.selection = "system";
  await app.press("Reload");
  await app.waitUntil(() => !app.shows("id:skin-video"));
  expect(app.shows("id:skin-video-navigation")).toBe(false);
});

for (const platform of ["macos", "ios"] as const) {
  test(`${platform} wallpaper pauses when hidden and follows platform focus behavior`, async () => {
    const { bridge } = host(true);
    const app = await open(scene, { ...web, platform, host: bridge });
    await app.waitFor("Playback enabled");
    await app.setLifecycle("inactive");
    await app.waitFor(platform === "macos" ? "Playback enabled" : "Playback paused");
    await app.setLifecycle("background");
    await app.waitFor("Playback paused");
    await app.setLifecycle("active");
    await app.waitFor("Playback enabled");
  });
}

test("a late chunk cannot fetch the rest of a local video from a new entry", async () => {
  const { bridge, reads, pending } = host();
  const app = await open(scene, { ...web, host: bridge });
  await app.waitUntil(() => pending.length > 0);
  await app.press("Change entry");
  await app.waitUntil(() => pending.length === 2);
  pending[0](3);
  pending[1](null);
  await app.waitFor("id:skin-video-navigation");
  expect(reads).toEqual([{ action: "read", src, offset: 0 }, { action: "read", src, offset: 0 }]);
});

test("reduced motion skips private video transfers entirely and keeps the pattern", async () => {
  const { bridge, reads } = host();
  const app = await open(scene, { ...web, host: bridge, reducedMotion: true });
  await app.waitFor("id:skin-decoration-navigation");
  expect(app.shows("id:skin-video")).toBe(false);
  expect(app.shows("id:skin-video-navigation")).toBe(false);
  expect(reads).toEqual([]);
});

test("a non-advancing video offset stops the transfer and leaves the skin in place", async () => {
  const { bridge, reads, pending } = host();
  const app = await open(scene, { ...web, host: bridge });
  await app.waitUntil(() => pending.length > 0);
  pending[0](0);
  await app.press("Toggle navigation");
  expect(app.shows("id:skin-video")).toBe(false);
  expect(app.shows("id:skin-decoration")).toBe(true);
  expect(reads.length).toBe(1);
});

test("a workspace video spans all visible columns and survives opening and closing a sidebar", async () => {
  const { bridge, reads, pending } = host(true);
  const app = await open(scene, { ...web, host: bridge });
  await app.waitUntil(() => pending.length > 0);
  pending[0](null);
  await app.waitFor("id:skin-video-workspace");
  expect(app.shows("id:skin-video")).toBe(false);
  expect(app.shows("id:skin-video-navigation")).toBe(false);
  expect(app.shows("id:skin-decoration-navigation")).toBe(true);
  expect(app.viewStyle("id:skin-video-workspace")?.opacity).toBe(0.25);
  await app.press("Toggle navigation");
  await app.press("Toggle navigation");
  await app.waitFor("id:skin-decoration-navigation");
  expect(app.shows("id:skin-video-workspace")).toBe(true);
  expect(reads).toEqual([{ action: "read", src: "skin-video:" + "c".repeat(64), offset: 0 }]);
});
