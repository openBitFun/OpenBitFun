import { expect, open, test } from "nsh/test";
import type { CustomTheme, Skin } from "../src/theme";
import { composerValue, createBackend, openSession, openSessionToolTab, openToolScene } from "./support";

const desktop = { width: 1440, height: 900, platform: "macos" as const };
const surface = { spacing: 32, mediaOpacity: 30, patternOpacity: 8 };
const pane = { ...surface, isLight: false, palette: {} };
const digest = "d".repeat(64);
const image = { kind: "image" as const, src: "skin-image:" + digest };
const video = { kind: "video" as const, src: "https://media.example.org/shared.webm" };
const decorated: Skin = {
  ...surface, workspaceMedia: image, pattern: "grid",
  navigation: { ...pane, pattern: "dots" }, auxiliary: { ...pane, corners: true },
};

function workspace(skin: Skin) {
  const theme: CustomTheme = { id: "custom-shared", label: "Shared", isLight: false, palette: {}, skin };
  const backend = createBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  const reads: string[] = [];
  backend.handlers["openbitfun.invoke"] = data => {
    const { action, request } = data as { action: string; request?: { path?: string } };
    if (action === "get_config") {
      if (request?.path === "appearance.selection") return { ok: true, value: theme.id };
      if (request?.path === "appearance.custom_themes") return { ok: true, value: [theme] };
      if (request?.path === "appearance.skin_image." + digest) {
        reads.push(request.path);
        return { ok: true, value: "data:image/png;base64," + btoa("pixels") };
      }
    }
    return invoke(data);
  };
  return { host: { handlers: backend.handlers }, reads };
}

test("a single wallpaper spans the session and both docks through panel moves and resizing", async () => {
  const { host, reads } = workspace(decorated);
  const app = await open("../App.tsx", { ...desktop, host });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "Retain this draft");
  await openSessionToolTab(app, "files");
  await app.waitFor("aux-split-handle-right");
  await app.waitFor("id:skin-image-workspace");
  expect(app.layout("id:skin-image-workspace")?.width).toBe(desktop.width);
  for (const id of ["docked-sidebar", "shell-canvas", "primary-session-pane", "aux-pane-surface",
    "skin-backdrop-navigation", "skin-backdrop", "skin-backdrop-auxiliary"]) {
    expect(app.viewStyle("id:" + id)!.backgroundColor).toBeUndefined();
  }
  for (const suffix of ["-navigation", "", "-auxiliary"]) {
    expect(app.shows("id:skin-decoration" + suffix)).toBe(true);
    expect(app.shows("id:skin-image" + suffix)).toBe(false);
  }
  await app.drag("aux-split-handle-right", { x: -60, y: 0 });
  await app.press("aux-dock-toggle");
  await app.waitFor("aux-split-handle-bottom");
  expect(app.layout("id:skin-image-workspace")?.width).toBe(desktop.width);
  expect(reads.length).toBe(1);
  expect(composerValue(app)).toBe("Retain this draft");
  await app.press("Settings");
  await app.waitFor("id:settings-scene");
  expect(app.count("id:skin-image-workspace")).toBe(1);
  for (const id of ["shell-canvas", "docked-sidebar", "settings-scene"]) {
    expect(app.viewStyle("id:" + id)!.backgroundColor).toBeUndefined();
  }
  await app.press("settings-exit-back");
  await app.waitFor("composer");
  expect(app.count("id:skin-image-workspace")).toBe(1);
  expect(composerValue(app)).toBe("Retain this draft");
  expect(reads.length).toBe(1);
});

for (const region of ["session", "workspace"] as const) {
  test(`native ${region} video keeps one lease across sync, theme edits, focus and workbench tabs until the source changes`, async () => {
    const media = { kind: "video" as const, src: "skin-video:" + digest };
    const theme: CustomTheme = {
      id: "custom-film", label: "Film", isLight: false, palette: {}, canSetMedia: true, canImportLocalMedia: true,
      skin: region === "workspace" ? { ...surface, workspaceMedia: media } : { ...surface, media },
    };
    const backend = createBackend({ configs: { appearance: {
      selection: theme.id, custom_themes: [theme],
      sidebar_pinned_items: ["builtin.overview", "builtin.task-board", "builtin.library"],
    } } });
    const requests: unknown[] = [];
    let catalogReads = 0;
    let catalog = theme;
    const url = "http://127.0.0.1:9911/wallpaper.mp4";
    const app = await open("./fixtures/nativeApp.tsx", { ...desktop, host: { handlers: {
      "openbitfun.wireReady": () => JSON.stringify({ version: "9.8.7", platform: "macos", dataDir: null }),
      "openbitfun.wireInvoke": async (data: unknown) => {
        const { command, argsJson } = data as { command: string; argsJson: string };
        const args = JSON.parse(argsJson);
        if (command === "theme_media_local") {
          requests.push(args.request);
          return JSON.stringify(args.request.action === "open" ? url : null);
        }
        const result = await backend.handlers["openbitfun.invoke"]({ action: command, ...args }) as {
          ok: boolean; value?: unknown; error?: string;
        };
        if (!result.ok) throw new Error(result.error);
        if (command === "get_config" && args.request.path === "appearance.custom_themes") {
          catalogReads++;
          return JSON.stringify([catalog]);
        }
        return JSON.stringify(result.value ?? null);
      },
    } } });
    const player = region === "workspace" ? "id:skin-video-workspace" : "id:skin-video";
    const opened = { action: "open", src: media.src };
    // The headless player exposes its view and host lease, not decoded frames or playback state.
    const expectMounted = () => {
      expect(app.count(player)).toBe(1);
      expect(app.count("id:skin-video") + app.count("id:skin-video-workspace")).toBe(1);
      expect(app.viewStyle(player)!.effectiveOpacity).toBeGreaterThan(0);
      expect(requests).toEqual([opened]);
    };
    await openSession(app, "NSH skeleton");
    await app.waitFor(player);
    expectMounted();
    const firstTab = "id:workbench-session-/session-1";
    const frame = app.layout(player);
    await app.press("nav-library");
    await app.waitFor("library-tab-assistants");
    expectMounted();
    expect(app.layout(player)).toEqual(frame);
    for (const section of ["assistants", "agents", "skills", "spaces"]) {
      await app.press("library-tab-" + section);
      await app.waitFor("id:" + section + "-scene");
      for (const id of ["library-scene", "library-caption-drag-strip", section + "-scene"]) {
        expect(app.viewStyle("id:" + id)!.backgroundColor).toBeUndefined();
      }
      expectMounted();
    }
    await app.press(firstTab);
    await app.waitFor("Port the session list.");
    expectMounted();
    for (const id of ["primary-session-pane", "session-header"]) {
      expect(app.viewStyle("id:" + id)!.backgroundColor).toBeUndefined();
    }
    await app.press("toggle-drawer");
    await app.waitFor("id:session-header >> topbar-nav-back");
    const expanded = app.layout(player);
    await app.press("id:workbench-library-spaces");
    await app.waitFor("id:spaces-scene");
    expect(app.layout(player)).toEqual(expanded);
    expectMounted();
    await app.press("toggle-drawer");
    await app.press("nav-overview");
    await app.waitFor("id:personal-overview");
    expectMounted();
    await app.press("nav-task-board");
    await app.waitFor("routines-toolbar");
    expect(app.viewStyle("id:task-board-scene")!.backgroundColor).toBeUndefined();
    expectMounted();
    await openToolScene(app, "files");
    await app.waitFor("id:tool-pane-header");
    expect(app.viewStyle("id:tool-pane-header")!.backgroundColor).toBeUndefined();
    expectMounted();
    await app.press(firstTab);
    await app.waitFor("composer");
    expectMounted();
    const initialReads = catalogReads;
    const keybindingReads = () => backend.calls.filter(call => call.action === "get_config"
      && (call.request as { path?: string })?.path === "app.keybindings").length;
    const before = keybindingReads();
    await app.host.send("openbitfun.wireEvents", JSON.stringify([{
      seq: 1, event: "account://settings-applied", payload: { keys: ["appearance.selection", "appearance.generated_themes", "app.keybindings"] },
    }]));
    await app.waitUntil(() => keybindingReads() > before);
    expect(catalogReads).toBe(initialReads);
    expectMounted();
    await app.setLifecycle("inactive");
    expectMounted();
    // Apply the same serialized theme again while unfocused and wait for the presenter's acknowledgement.
    const requestId = "repeat-" + region;
    await app.host.send("openbitfun.wireEvents", JSON.stringify([{
      seq: 2, event: "agentic://openbitfun-control-effect",
      payload: { requestId, phase: "commit", optionId: "custom-theme", changedPaths: ["appearance.selection"], value: theme.id },
    }]));
    await app.waitUntil(() => !!backend.controlReports?.some(report => report.requestId === requestId && report.success));
    expectMounted();
    for (const state of ["active", "background", "active"] as const) {
      await app.setLifecycle(state);
      expectMounted();
    }
    // A Claw refinement replaces the old seed and ID, but the media is identical.
    catalog = { ...theme, id: "custom-revised", skin: { ...theme.skin!, shape: "cut", mediaOpacity: 50 } };
    const editId = "refine-" + region;
    await app.host.send("openbitfun.wireEvents", JSON.stringify([{
      seq: 3, event: "agentic://openbitfun-control-effect",
      payload: { requestId: editId, phase: "commit", optionId: "custom-theme", changedPaths: ["appearance.selection"], value: catalog.id },
    }]));
    await app.waitUntil(() => !!backend.controlReports?.some(report => report.requestId === editId && report.success));
    await app.waitFor(player);
    expect(app.viewStyle(player)?.opacity).toBe(0.5);
    expectMounted();
    // Refresh a replacement catalog from a committed edit on this host.
    catalog = theme;
    await app.host.send("openbitfun.wireEvents", JSON.stringify([{
      seq: 4, event: "agentic://openbitfun-control-applied", payload: { capabilityId: "setting.application.appearance", optionId: "custom-theme" },
    }]));
    await app.waitUntil(() => (app.viewStyle(player)?.opacity ?? 1) < 0.4);
    expectMounted();
    await app.press("Settings");
    await app.waitFor("id:settings-scene");
    expect(app.viewStyle("id:settings-scene")!.backgroundColor).toBeUndefined();
    expectMounted();
    await app.press("nav-settings-page-appearance");
    await app.waitFor("id:skin-preview");
    expectMounted();
    await app.press("settings-exit-back");
    await app.waitFor("composer");
    expectMounted();
    await app.press("nav-settings-button");
    await app.press("id:appearance-builtin-theme-select");
    await app.press("appearance-theme-openbitfun-dark");
    await app.waitFor(player, { state: "gone" });
    await app.waitUntil(() => requests.length > 1);
    expect(requests).toEqual([opened, { action: "release", url }]);
    expect(app.shows("id:skin-backdrop")).toBe(false);
    expect(app.viewStyle("id:shell-canvas")!.backgroundColor).not.toBeUndefined();
  });
}

test("a workspace video needs one approval and is never duplicated by a dock without a pane skin", async () => {
  const { host } = workspace({ ...surface, workspaceMedia: video });
  const app = await open("../App.tsx", { ...desktop, host });
  await openSession(app, "NSH skeleton");
  await app.press("id:skin-allow-media");
  await app.waitFor("id:skin-video-workspace");
  await openSessionToolTab(app, "files");
  await app.waitFor("aux-split-handle-right");
  expect(app.viewStyle("id:aux-pane-header")?.backgroundColor).toBeUndefined();
  expect(app.shows("id:skin-video")).toBe(false);
  expect(app.shows("id:skin-video-navigation")).toBe(false);
  expect(app.shows("id:skin-video-auxiliary")).toBe(false);
  expect(app.layout("id:skin-video-workspace")?.width).toBe(desktop.width);
});

test("the phone retains a single image between the session list, Settings, chat and fullscreen tools", async () => {
  const { host, reads } = workspace(decorated);
  const app = await open("../App.tsx", { width: 390, height: 844, platform: "ios", host });
  await app.waitFor("session-list-scene");
  await app.waitFor("id:skin-image-workspace");
  expect(app.layout("id:skin-image-workspace")?.width).toBe(390);
  await app.press("phone-tab-library");
  await app.waitFor("library-tab-assistants");
  expect(app.count("id:skin-image-workspace")).toBe(1);
  expect(app.viewStyle("phone-top-bar")!.backgroundColor).toBeUndefined();
  await app.press("phone-tab-task-board");
  await app.waitFor("routines-toolbar");
  expect(app.count("id:skin-image-workspace")).toBe(1);
  await app.press("phone-tab-all-sessions");
  await app.waitFor("session-list-scene");
  await app.press("phone-account");
  await app.waitFor("id:settings-scene");
  expect(app.count("id:skin-image-workspace")).toBe(1);
  expect(app.viewStyle("id:settings-scene")!.backgroundColor).toBeUndefined();
  await app.press("phone-back");
  await app.waitFor("session-list-scene");
  await openSession(app, "NSH skeleton");
  await app.waitFor("id:skin-decoration");
  expect(app.shows("id:skin-image")).toBe(false);
  await app.press("id:session-tools-toggle");
  await app.waitFor("id:skin-decoration-auxiliary");
  expect(app.shows("id:skin-image-workspace")).toBe(true);
  expect(reads.length).toBe(1);
});

test("a phone conversation can authorize a shared external video", async () => {
  const { host } = workspace({ ...surface, workspaceMedia: video });
  const app = await open("../App.tsx", { width: 390, height: 844, platform: "ios", host });
  await openSession(app, "NSH skeleton");
  await app.waitFor("id:skin-allow-media");
  expect(app.shows("id:skin-video-workspace")).toBe(false);
  await app.press("id:skin-allow-media");
  await app.waitFor("id:skin-video-workspace");
  expect(app.shows("id:skin-video")).toBe(false);
});
