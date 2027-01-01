import { expect, open, test } from "nsh/test";
import { getAppearancePreset, type CustomTheme, type Skin } from "../src/theme";
import { createBackend } from "./support";

const scene = "./fixtures/skinRegions.tsx";
const desktop = { width: 1440, height: 800, platform: "windows" as const };
const base = { mediaOpacity: 25, patternOpacity: 8, spacing: 36 };
const colors = getAppearancePreset("openbitfun-midnight").palette;
const right = getAppearancePreset("openbitfun-light").palette;
const video = (file: string) => ({ kind: "video" as const, src: "https://media.example.org/" + file });
const panels: Skin = {
  ...base, pattern: "grid", motion: "scan", media: video("center.mp4"),
  navigation: { ...base, palette: { canvas: colors.canvas }, isLight: false, glass: true, pattern: "dots",
    motion: "pulse", media: video("left.mp4") },
  auxiliary: { ...base, palette: { canvas: right.canvas }, isLight: true, spacing: 18, stripes: true,
    motion: "particles", media: video("right.mp4") },
};

function host(skin: Skin) {
  const theme: CustomTheme = { id: "custom-panels", palette: {}, isLight: false, label: "Panels", skin };
  const state = { selection: theme.id as string };
  const backend = createBackend({ configs: { appearance: { custom_themes: [theme] } } });
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const { action, request } = data as { action: string; request: { path: string } };
    if (action === "get_config" && request.path === "appearance.selection") return { ok: true, value: state.selection };
    return invoke(data);
  };
  return { backend, state };
}

test("simultaneous pane media approvals and dismissals follow the exact URL and entry", async () => {
  const { backend, state } = host(panels);
  const app = await open(scene, { ...desktop, host: { handlers: backend.handlers } });
  await app.waitFor("id:skin-allow-media-navigation");
  expect(app.accessibility("id:skin-allow-media-navigation")?.label).toContain("media.example.org");
  expect(app.shows("id:skin-motion-scan")).toBe(true);
  expect(app.shows("id:skin-motion-pulse-navigation")).toBe(true);
  expect(app.shows("id:skin-motion-particles-auxiliary")).toBe(true);
  expect(app.shows("id:skin-glass-navigation")).toBe(true);
  expect(app.viewStyle("id:skin-backdrop-auxiliary")?.backgroundColor).toBe(right.canvas + "ff");
  await app.press("id:skin-allow-media-navigation");
  await app.waitFor("id:skin-video-navigation");
  expect(app.shows("id:skin-video")).toBe(false);
  expect(app.shows("id:skin-video-auxiliary")).toBe(false);
  await app.press("id:skin-hide-media");
  await app.press("id:skin-allow-media-auxiliary");
  await app.waitFor("id:skin-video-auxiliary");
  expect(app.shows("id:skin-video-navigation")).toBe(true);
  expect(app.shows("id:skin-allow-media")).toBe(false);
  await app.press("Toggle navigation");
  expect(app.shows("id:skin-video-navigation")).toBe(false);
  await app.press("Toggle navigation");
  expect(app.shows("id:skin-video-navigation")).toBe(true);
  await app.press("Change entry");
  await app.waitFor("id:skin-allow-media");
  expect(app.shows("id:skin-allow-media-navigation")).toBe(true);
  expect(app.shows("id:skin-video-auxiliary")).toBe(false);
  state.selection = "system";
  await app.press("Reload");
  await app.waitUntil(() => !app.shows("id:skin-backdrop"));
  expect(app.shows("id:skin-decoration-navigation")).toBe(false);
  expect(app.shows("id:skin-allow-media-auxiliary")).toBe(false);
});

test("one approval covers identical media on two panes without authorizing a sibling path", async () => {
  const { backend } = host({ ...panels, navigation: { ...panels.navigation!, media: panels.media } });
  const app = await open(scene, { ...desktop, host: { handlers: backend.handlers } });
  await app.press("id:skin-allow-media");
  await app.waitFor("id:skin-video-navigation");
  expect(app.shows("id:skin-video")).toBe(true);
  expect(app.shows("id:skin-allow-media-navigation")).toBe(false);
  expect(app.shows("id:skin-allow-media-auxiliary")).toBe(true);
});

test("manual selection repaints before persistence but private wallpaper waits for the host", async () => {
  const digest = "c".repeat(64);
  const { backend, state } = host({ ...base,
    navigation: { ...panels.navigation!, media: { kind: "image", src: "skin-image:" + digest } },
  });
  state.selection = "system";
  const invoke = backend.handlers["openbitfun.invoke"];
  let commit: (() => void) | undefined;
  const reads: string[] = [];
  backend.handlers["openbitfun.invoke"] = data => {
    const { action, request } = data as { action: string; request: { path: string; value: string } };
    if (action === "set_config" && request.path === "appearance.selection") {
      return new Promise(resolve => {
        commit = () => {
          state.selection = request.value;
          resolve({ ok: true, value: null });
        };
      });
    }
    if (action === "get_config" && request.path === "appearance.skin_image." + digest) {
      reads.push(state.selection);
      return { ok: true, value: "data:image/png;base64," + btoa("test") };
    }
    return invoke(data);
  };
  const app = await open("./fixtures/windowsCaptionApp.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await app.press("Settings");
  await app.press("nav-settings-page-appearance");
  await app.press("id:appearance-builtin-theme-select");
  await app.press("appearance-theme-custom-panels");
  await app.waitFor("id:skin-decoration-navigation");
  await app.waitUntil(() => !!commit);
  expect(reads).toEqual([]);
  commit!();
  await app.waitFor("id:skin-image-navigation");
  expect(reads).toEqual(["custom-panels"]);
});

test("selected panes share one image read, and a stale reply never restores pixels from another entry", async () => {
  const digest = "b".repeat(64);
  const media = { kind: "image" as const, src: "skin-image:" + digest };
  const { backend, state } = host({ ...base, media,
    navigation: { ...panels.navigation!, media }, auxiliary: { ...panels.auxiliary!, media },
  });
  const pending: Array<() => void> = [];
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const { action, request } = data as { action: string; request: { path: string } };
    if (action !== "get_config" || request.path !== "appearance.skin_image." + digest) return invoke(data);
    return new Promise(resolve => pending.push(() => resolve({ ok: true, value: "data:image/png;base64," + btoa("test") })));
  };
  const app = await open(scene, { ...desktop, host: { handlers: backend.handlers } });
  await app.waitFor("id:skin-backdrop-auxiliary");
  await app.waitUntil(() => pending.length > 0);
  expect(pending.length).toBe(1);
  await app.press("Change entry");
  await app.waitUntil(() => pending.length > 1);
  pending[0]();
  await app.press("Toggle navigation");
  expect(pending.length).toBe(2);
  expect(app.shows("id:skin-image")).toBe(false);
  expect(app.shows("id:skin-image-auxiliary")).toBe(false);
  pending[1]();
  await app.waitFor("id:skin-image-auxiliary");
  expect(app.shows("id:skin-image")).toBe(true);
  await app.press("Toggle navigation");
  await app.waitFor("id:skin-image-navigation");
  expect(pending.length).toBe(2);
  state.selection = "openbitfun-light";
  await app.press("Reload");
  await app.waitUntil(() => !app.shows("id:skin-image-navigation"));
  expect(app.shows("id:skin-image-auxiliary")).toBe(false);
});

test("one approval covers the workspace layer without loading any of the three region sources", async () => {
  const { backend, state } = host({ ...panels, workspaceMedia: video("shared.mp4") });
  const app = await open(scene, { ...desktop, host: { handlers: backend.handlers } });
  await app.waitFor("id:skin-allow-media");
  expect(app.shows("id:skin-allow-media-navigation")).toBe(false);
  expect(app.shows("id:skin-allow-media-auxiliary")).toBe(false);
  expect(app.shows("id:skin-video-workspace")).toBe(false);
  await app.press("id:skin-allow-media");
  await app.waitFor("id:skin-video-workspace");
  for (const suffix of ["", "-auxiliary", "-navigation"]) {
    expect(app.shows("id:skin-video" + suffix)).toBe(false);
    expect(app.shows("id:skin-decoration" + suffix)).toBe(true);
  }
  await app.press("Change entry");
  await app.waitFor("id:skin-allow-media");
  expect(app.shows("id:skin-video-workspace")).toBe(false);
  state.selection = "openbitfun-dark";
  await app.press("Reload");
  await app.waitUntil(() => !app.shows("id:skin-backdrop-workspace"));
  expect(app.shows("id:skin-allow-media")).toBe(false);
});
