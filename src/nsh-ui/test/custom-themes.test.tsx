import { signal } from "nsh";
import { expect, open, test } from "nsh/test";
import { backendConnection, installBackendConnection } from "../src/bridge";
import { appearancePresets, customThemes, getAppearancePreset, isAppearanceId, skinPaint, type CustomTheme } from "../src/theme";
import { chooseAppearancePreset, currentAppearanceSelection, loadAppearance, syncAppearanceFromHost } from "../src/themeStore";
import { composerValue, createBackend, fleetDeviceRow, fleetObpHost, openSession } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "windows" as const };
const theme: CustomTheme = {
  id: "custom-harbor",
  label: "Quiet Harbor",
  isLight: false,
  palette: {
    canvas: getAppearancePreset("openbitfun-midnight").palette.canvas,
    chromeBg: getAppearancePreset("openbitfun-tokyo-night").palette.chromeBg,
  },
};

/** The config projection is read-only. Simulate the host regenerating it after a commit. */
function appearanceHost(selection: string, themes: CustomTheme[] | null) {
  const backend = createBackend();
  const appearance = { "appearance.selection": selection, "appearance.custom_themes": themes };
  const invoke = backend.handlers["openbitfun.invoke"];
  const reads: string[] = [];
  backend.handlers["openbitfun.invoke"] = data => {
    const { action, request } = data as { action?: string; request?: { path?: string } };
    const path = request?.path;
    if (action === "get_config" && (path === "appearance.selection" || path === "appearance.custom_themes")) {
      reads.push(path);
      if (appearance[path] === null) return { ok: false, error: "The theme collection is unavailable." };
      return { ok: true, value: appearance[path], transport: "dev" };
    }
    return invoke(data);
  };
  return { backend, appearance, reads };
}

test("an Agent appearance effect loads the new palette before acknowledging, and supports rollback", async () => {
  const { backend, appearance, reads } = appearanceHost("system", []);
  const app = await open("./fixtures/windowsCaptionApp.tsx", {
    ...DESKTOP, colorScheme: "light", host: { handlers: backend.handlers },
  });
  await app.waitFor("id:shell-canvas");
  await app.waitUntil(() => reads.includes("appearance.custom_themes"));
  const effect = (requestId: string, value: string, phase = "commit") => app.host.send("openbitfun.event", {
    event: "agentic://openbitfun-control-effect",
    payload: { requestId, phase, optionId: "custom-theme", changedPaths: ["appearance.selection"], value },
  });
  appearance["appearance.custom_themes"] = [theme];
  appearance["appearance.selection"] = theme.id;
  await effect("create", theme.id);
  await app.waitUntil(() => backend.controlReports?.length === 1);
  expect(backend.controlReports?.[0]).toMatchObject({ requestId: "create", success: true, result: { status: "applied" } });
  expect(app.viewStyle("id:shell-canvas")?.backgroundColor).toBe(theme.palette.canvas + "ff");
  expect(app.viewStyle("id:docked-sidebar")?.backgroundColor).toBe(theme.palette.chromeBg + "ff");
  expect(app.storage()["openbitfun.nsh.appearance-id.v1"]).toBe(theme.id);

  await effect("missing", "custom-missing");
  await app.waitUntil(() => backend.controlReports?.length === 2);
  expect(backend.controlReports?.[1]).toMatchObject({ requestId: "missing", success: false });
  expect(app.viewStyle("id:shell-canvas")?.backgroundColor).toBe(theme.palette.canvas + "ff");

  appearance["appearance.selection"] = "system";
  appearance["appearance.custom_themes"] = [];
  await effect("restore", "system", "rollback");
  await app.waitUntil(() => backend.controlReports?.length === 3);
  expect(backend.controlReports?.[2]).toMatchObject({ requestId: "restore", success: true });
  expect(app.viewStyle("id:shell-canvas")?.backgroundColor).toBe(getAppearancePreset("openbitfun-light").palette.canvas + "ff");
  expect(backend.settingsWrites.some(write => write.path === "appearance.selection")).toBe(false);
  await app.press("Settings");
  await app.press("nav-settings-page-appearance");
  await app.press("id:appearance-builtin-theme-select");
  expect(app.shows(`appearance-theme-${theme.id}`)).toBe(false);
  appearance["appearance.custom_themes"] = [theme];
  appearance["appearance.selection"] = theme.id;
  await app.host.send("openbitfun.event", { event: "backend://events-dropped", payload: {} });
  await app.waitUntil(() => app.viewStyle("id:shell-canvas")?.backgroundColor === theme.palette.canvas + "ff");

  appearance["appearance.custom_themes"] = null;
  await effect("restore-builtin", "openbitfun-light", "rollback");
  await app.waitUntil(() => backend.controlReports?.length === 4);
  expect(backend.controlReports?.[3]).toMatchObject({ requestId: "restore-builtin", success: true });
  expect(app.storage()["openbitfun.nsh.appearance-id.v1"]).toBe("openbitfun-light");
  await app.waitFor("Choose a built-in theme");
});

test("a saved custom theme survives startup and appears above built-in themes in the desktop dropdown", async () => {
  const secondTheme: CustomTheme = { ...theme, id: "custom-cedar", label: "Warm Cedar", isLight: true };
  const backend = createBackend({ configs: { appearance: { selection: theme.id, custom_themes: [theme, secondTheme] } } });
  const app = await open("./fixtures/windowsCaptionApp.tsx", {
    ...DESKTOP, host: { handlers: backend.handlers },
    storage: { "openbitfun.nsh.appearance-id.v1": theme.id, "openbitfun.nsh.appearance.v1": "dark" },
  });
  await app.waitUntil(() => app.viewStyle("id:shell-canvas")?.backgroundColor === theme.palette.canvas + "ff");
  await app.press("Settings");
  await app.press("nav-settings-page-appearance");
  await app.waitFor(theme.label);
  await app.waitFor("Choose a theme or ask Claw to create one.");
  await app.press("id:appearance-builtin-theme-select");
  const firstCustom = app.layout(`appearance-theme-${theme.id}`)!;
  const secondCustom = app.layout(`appearance-theme-${secondTheme.id}`)!;
  const systemRow = app.layout("appearance-theme-system")!;
  const darkRow = app.layout("appearance-theme-openbitfun-dark")!;
  expect(firstCustom.y).toBeLessThan(secondCustom.y);
  expect(secondCustom.y).toBeLessThan(systemRow.y);
  expect(systemRow.y).toBeLessThan(darkRow.y);
  await app.press("appearance-theme-openbitfun-light");
  await app.waitUntil(() => backend.settingsWrites.some(write => write.path === "appearance.selection" && write.value === "openbitfun-light"));
  await app.press("id:appearance-builtin-theme-select");
  await app.press(`appearance-theme-${theme.id}`);
  await app.waitUntil(() => backend.settingsWrites.some(write => write.path === "appearance.selection" && write.value === theme.id));
  expect(app.viewStyle("id:shell-canvas")?.backgroundColor).toBe(theme.palette.canvas + "ff");
});

test("an older host keeps built-ins and never receives a cached custom theme's fallback scheme", async () => {
  const backend = createBackend({ configs: { appearance: { selection: "system" } } });
  const app = await open("./fixtures/windowsCaptionApp.tsx", {
    ...DESKTOP, colorScheme: "light", host: { handlers: backend.handlers },
    storage: { "openbitfun.nsh.appearance-id.v1": theme.id, "openbitfun.nsh.appearance.v1": "dark" },
  });
  await app.press("Settings");
  await app.press("nav-settings-page-appearance");
  await app.waitFor("Choose a built-in theme");
  await app.waitUntil(() => app.storage()["openbitfun.nsh.appearance.v1"] === "system");
  expect(backend.settingsWrites.some(write => write.path === "appearance.selection")).toBe(false);
  await app.press("id:appearance-builtin-theme-select");
  await app.press("appearance-theme-openbitfun-dark");
  await app.waitUntil(() => backend.settingsWrites.some(write => write.value === "openbitfun-dark"));
});

test("connected views load custom themes only from their fleet entry and refresh same-id colors", async () => {
  const { backend, appearance } = appearanceHost("system", []);
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: {
      revision: 1, full: true, removedDeviceIds: [],
      devices: [fleetDeviceRow("dev-a", "Entry", [], { isClientDevice: true }), fleetDeviceRow("dev-b", "Peer", [])],
    },
  });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, colorScheme: "light", host: { handlers: host.handlers } });
  await app.press("Settings");
  await app.press("nav-settings-page-appearance");
  await app.waitFor("appearance-follow-system");
  appearance["appearance.custom_themes"] = [theme];
  appearance["appearance.selection"] = theme.id;
  const count = host.fleetCalls.length;
  const applied = (origin: string) => JSON.stringify({ jsonrpc: "2.0", method: "event", params: {
    seq: 1, origin, originInstance: origin + "-1", event: "agentic://openbitfun-control-applied",
    payload: { capabilityId: "setting.application.appearance", optionId: "custom-theme" },
  } });
  await app.host.send("openbitfun.obpFrames", [applied("dev-b"), applied("dev-a")]);
  await app.waitFor(`appearance-swatch-${theme.id}`);
  expect(app.accessibility(`appearance-swatch-${theme.id}`)?.selected).toBe(true);
  const customSwatch = app.layout(`appearance-swatch-${theme.id}`)!;
  const darkSwatch = app.layout("appearance-swatch-openbitfun-dark")!;
  expect(customSwatch.y).toBeLessThanOrEqual(darkSwatch.y);
  expect(customSwatch.x).toBeLessThan(darkSwatch.x);
  const reads = host.fleetCalls.slice(count).filter(call => call.command === "get_config"
    && (call.args.request as { path?: string })?.path === "appearance.custom_themes");
  expect(reads.map(call => call.target)).toEqual(["dev-a"]);
  expect(backend.actions()).not.toContain("report_openbitfun_control_result");
  appearance["appearance.custom_themes"] = [{ ...theme, isLight: true, palette: {} }];
  await app.host.send("openbitfun.obpFrames", [JSON.stringify({ jsonrpc: "2.0", method: "event", params: {
    seq: 2, origin: "dev-a", originInstance: "dev-a-1", event: "agentic://openbitfun-control-applied",
    payload: { capabilityId: "setting.application.appearance", optionId: "custom-theme" },
  } })]);
  await app.waitFor("Showing the light scheme");
  await app.press("appearance-swatch-openbitfun-dark");
  await app.press(`appearance-swatch-${theme.id}`);
  await app.waitFor("Showing the light scheme");
});

test("entry failover replaces the theme list even if all event cursors resume", async () => {
  const original = backendConnection();
  const entry = signal({ deviceId: "dev-a", protocol: 1 as const, cursorState: {} });
  const reads: string[] = [];
  const writes: string[] = [];
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  installBackendConnection({
    ...original,
    kind: "websocket",
    fleet: entry,
    ready: async () => ({ version: null, platform: null, dataDir: null, fleet: entry() }),
    invoke: async (_, args) => {
      const call = args?.request as { target: string; command: string; args: { request: { path: string } } };
      if (call.command === "set_config") return writes.push(call.target);
      const path = call.args.request.path;
      if (path === "appearance.selection") return call.target === "dev-a" ? theme.id : "system";
      if (path !== "appearance.custom_themes") return null;
      reads.push(call.target);
      if (call.target === "dev-a") return [theme];
      throw new Error("Config path not found");
    },
  });
  try {
    await loadAppearance();
    await syncAppearanceFromHost({ initial: true });
    expect(currentAppearanceSelection()).toBe(theme.id);
    entry.set({ ...entry() });
    await settle();
    expect(reads).toEqual(["dev-a"]);
    chooseAppearancePreset(theme.id); // A selection queued while the old entry was active.
    entry.set({ ...entry(), deviceId: "dev-b" });
    await settle();
    expect(reads).toEqual(["dev-a", "dev-b"]);
    expect(currentAppearanceSelection()).toBe("system");
    expect(isAppearanceId(theme.id)).toBe(false);
    chooseAppearancePreset(theme.id); // An old menu can no longer select the retired item.
    await settle();
    expect(writes).toEqual([]);
  } finally {
    installBackendConnection(original);
  }
});

const industrial: CustomTheme = {
  ...theme, id: "custom-industrial", label: "Industrial",
  skin: {
    shape: "cut", font: "mono", iconStyle: "bold", pattern: "grid", stripes: true, corners: true,
    gradient: getAppearancePreset("openbitfun-cyber").palette.accent,
    patternOpacity: 8, spacing: 36, mediaOpacity: 25, motion: "scan",
    media: { kind: "video", src: "https://cdn.example.com/background.mp4" },
  },
};

test("duplicate sync keeps live paint and draft identity but applies a changed same-ID projection", async () => {
  const original = backendConnection();
  let rows = [industrial];
  installBackendConnection({
    ...original,
    invoke: async (_, args) => {
      const { path } = args?.request as { path: string };
      return path === "appearance.selection" ? industrial.id : JSON.parse(JSON.stringify(rows));
    },
  });
  try {
    await syncAppearanceFromHost();
    const catalog = customThemes()!;
    const selected = getAppearancePreset(industrial.id);
    const paint = skinPaint("menu");
    expect(paint.style?.clipPath).toContain("polygon(");
    await syncAppearanceFromHost();
    expect(customThemes() === catalog).toBe(true);
    expect(skinPaint("menu") === paint).toBe(true);
    rows = [theme, industrial];
    await syncAppearanceFromHost();
    expect(customThemes()?.[1] === catalog[0]).toBe(true);
    expect(appearancePresets().slice(0, 3).map(preset => preset.id)).toEqual([
      theme.id, industrial.id, "openbitfun-dark",
    ]);
    expect(getAppearancePreset(industrial.id) === selected).toBe(true);
    rows = [{ ...industrial, skin: { ...industrial.skin!, shape: "square" } }];
    await syncAppearanceFromHost();
    expect(skinPaint("menu").style?.clipPath).toBeUndefined();
    expect(skinPaint("menu").style?.borderRadius).toBe(0);
    rows = [{ ...rows[0], canDelete: true }];
    await syncAppearanceFromHost();
    expect(customThemes()?.[0]?.canDelete).toBe(true);
  } finally {
    installBackendConnection(original);
  }
});

test("a saved skin draws immediately but asks before contacting an external media host", async () => {
  const { backend } = appearanceHost(industrial.id, [industrial]);
  const app = await open("./fixtures/windowsCaptionApp.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await app.waitFor("id:skin-backdrop");
  await app.waitFor("id:skin-decoration");
  await app.waitFor("id:skin-allow-media");
  expect(app.shows("id:skin-video")).toBe(false);
  await app.press("id:skin-allow-media");
  await app.waitFor("id:skin-video");
  expect(app.shows("id:skin-allow-media")).toBe(false);
  await app.press("Settings");
  await app.press("nav-settings-page-appearance");
  await app.waitFor("id:skin-preview");
  await app.waitFor("id:skin-backdrop-preview");
  expect(app.count("id:skin-video")).toBe(1);
  expect(app.shows("id:skin-preview >> id:skin-video")).toBe(false);
  await app.press("skin-external-media");
  await app.waitFor("id:skin-video", { state: "gone" });
  await app.press("id:appearance-builtin-theme-select");
  await app.press("appearance-theme-openbitfun-dark");
  expect(app.shows("id:skin-preview")).toBe(false);
  expect(app.shows("skin-external-media")).toBe(false);
});

test("a saved wallpaper is read only when its skin is selected and stale pixels cannot replace a new selection", async () => {
  const digest = "a".repeat(64);
  const wallpaper: CustomTheme = { ...industrial, skin: {
    ...industrial.skin!, media: { kind: "image", src: "skin-image:" + digest },
  } };
  const { backend, appearance, reads } = appearanceHost("system", [wallpaper]);
  const invoke = backend.handlers["openbitfun.invoke"];
  const path = "appearance.skin_image." + digest;
  let finish = () => {};
  backend.handlers["openbitfun.invoke"] = data => {
    const call = data as { action?: string; request?: { path?: string } };
    if (call.action !== "get_config" || call.request?.path !== path) return invoke(data);
    reads.push(path);
    return new Promise(resolve => { finish = () => resolve({ ok: true, value: "data:image/png;base64," + btoa("pixels") }); });
  };
  const app = await open("./fixtures/windowsCaptionApp.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await app.waitUntil(() => reads.includes("appearance.custom_themes"));
  expect(reads.includes(path)).toBe(false);
  const apply = async (selection: string) => {
    appearance["appearance.selection"] = selection;
    await app.host.send("openbitfun.event", { event: "agentic://openbitfun-control-applied",
      payload: { capabilityId: "setting.application.appearance", optionId: "custom-theme" } });
  };
  await apply(wallpaper.id);
  await app.waitUntil(() => reads.includes(path));
  await apply("openbitfun-light");
  await app.waitUntil(() => !app.shows("id:skin-backdrop"));
  finish();
  expect(app.shows("id:skin-image")).toBe(false);
  await apply(wallpaper.id);
  await app.waitUntil(() => reads.filter(p => p === path).length === 2);
  finish();
  await app.waitFor("id:skin-image");
  expect(app.shows("id:skin-allow-media")).toBe(false);
});

const left = getAppearancePreset("openbitfun-cyber").palette;
const right = getAppearancePreset("openbitfun-light").palette;
const panelDefaults = { spacing: 22, patternOpacity: 8, mediaOpacity: 20 };
const panels: CustomTheme = {
  ...industrial, id: "custom-panels", label: "Dockyard",
  skin: {
    ...panelDefaults, pattern: "grid",
    navigation: {
      ...panelDefaults, palette: { canvas: left.chromeBg, chromeBg: left.chromeBg }, isLight: false,
      pattern: "diagonal", selection: left.accent, selectionText: left.actionPrimaryFg, selectedShape: "cut",
    },
    auxiliary: {
      ...panelDefaults, palette: { canvas: right.canvas }, isLight: true, glass: true, stripes: true,
      selection: right.accent, selectionText: right.actionPrimaryFg, selectedShape: "pill",
    },
  },
};

test("a live skin update repaints all three regions, follows the tool pane and restores without losing a draft", async () => {
  const { backend, appearance } = appearanceHost(theme.id, [theme, panels]);
  const app = await open("../App.tsx", { ...DESKTOP, platform: "macos", host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Port the session list.");
  await app.type("composer", "Keep this draft");
  await app.press("id:session-tools-toggle");
  await app.waitFor("aux-split-handle-right");
  const select = async (value: string) => {
    appearance["appearance.selection"] = value;
    await app.host.send("openbitfun.event", {
      event: "agentic://openbitfun-control-effect",
      payload: { requestId: value, phase: "commit", optionId: "custom-theme", changedPaths: ["appearance.selection"], value },
    });
    await app.waitUntil(() => !!backend.controlReports?.some(r => r.requestId === value && r.success));
  };
  await select(panels.id);
  await app.waitFor("id:skin-decoration-navigation");
  await app.waitFor("id:skin-decoration");
  await app.waitFor("id:skin-decoration-auxiliary");
  expect(app.viewStyle("id:docked-sidebar")?.backgroundColor).toBe(left.chromeBg + "ff");
  expect(app.spanStyle("id:docked-sidebar >> text:NSH skeleton >> nth=0").color).toBe(left.actionPrimaryFg + "ff");
  expect(app.viewStyle("id:shell-canvas")?.backgroundColor).toBe(panels.palette.canvas + "ff");
  expect(app.viewStyle("id:aux-pane-surface")?.backgroundColor).toBe(right.canvas + "ff");
  expect(app.viewStyle("id:aux-tab-selection-capsule")?.backgroundColor).toBe(right.accent + "ff");
  await app.press("aux-dock-toggle");
  await app.waitFor("aux-split-handle-bottom");
  await app.drag("aux-dock-drag-handle", { x: -450, y: -300 });
  await app.waitFor("aux-split-handle-left");
  expect(app.viewStyle("id:aux-pane-surface")?.backgroundColor).toBe(right.canvas + "ff");
  expect(app.shows("id:skin-glass-auxiliary")).toBe(true);
  await select(theme.id);
  expect(app.viewStyle("id:docked-sidebar")?.backgroundColor).toBe(theme.palette.chromeBg + "ff");
  expect(app.viewStyle("id:aux-pane-surface")?.backgroundColor).toBe(theme.palette.canvas + "ff");
  expect(app.shows("id:skin-backdrop-navigation")).toBe(false);
  expect(app.shows("id:skin-backdrop-auxiliary")).toBe(false);
  expect(composerValue(app)).toBe("Keep this draft");
});

test("settings preview both panels without fetching wallpapers and expose each media source", async () => {
  const wallpaper: CustomTheme = { ...panels, skin: {
    ...panels.skin!,
    navigation: { ...panels.skin!.navigation!, media: { kind: "image", src: "https://nav.example.org/a.png" } },
    auxiliary: { ...panels.skin!.auxiliary!, media: { kind: "image", src: "https://tools.example.org/b.png" } },
  } };
  const { backend } = appearanceHost(wallpaper.id, [wallpaper]);
  const app = await open("./fixtures/windowsCaptionApp.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await app.waitFor("id:skin-allow-media-navigation");
  await app.press("Settings");
  await app.press("nav-settings-page-appearance");
  await app.waitFor("id:skin-preview-navigation");
  await app.waitFor("id:skin-preview-auxiliary");
  expect(app.shows("id:skin-image-navigation")).toBe(false);
  expect(app.shows("id:skin-image-auxiliary")).toBe(false);
  await app.press("skin-external-media-navigation");
  await app.waitFor("id:skin-image-navigation");
  expect(app.shows("skin-external-media-auxiliary")).toBe(true);
  await app.press("skin-external-media-navigation");
  expect(app.shows("id:skin-image-navigation")).toBe(false);
});

test("the phone sessions tab uses the navigation skin, not the conversation or tool panel skin", async () => {
  const { backend } = appearanceHost(panels.id, [panels]);
  const app = await open("../App.tsx", { width: 390, height: 844, platform: "ios", host: { handlers: backend.handlers } });
  await app.waitFor("session-list-scene");
  await app.waitFor("id:skin-decoration-navigation");
  expect(app.viewStyle("id:skin-backdrop-navigation")?.backgroundColor).toBe(left.chromeBg + "ff");
  expect(app.shows("id:skin-backdrop-auxiliary")).toBe(false);
  await openSession(app, "NSH skeleton");
  await app.waitFor("id:skin-decoration");
  await app.waitFor("id:skin-backdrop-navigation", { state: "gone" });
  await app.press("id:session-tools-toggle");
  await app.waitFor("id:skin-backdrop-auxiliary");
  await app.press("aux-tab-git");
  expect(app.viewStyle("aux-tab-git")?.backgroundColor).toBe(right.accent + "ff");
  expect(app.layout("aux-tab-git")!.width).toBeGreaterThanOrEqual(44);
  await app.press("aux-close");
  await app.waitFor("id:skin-backdrop-auxiliary", { state: "gone" });
});

test("medium windows scope skin layers to the open navigation drawer and auxiliary sheet", async () => {
  const { backend } = appearanceHost(panels.id, [panels]);
  const app = await open("../App.tsx", { width: 840, height: 900, platform: "macos", host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("id:skin-decoration");
  await app.press("toggle-drawer");
  await app.waitFor("overlay-sidebar >> id:skin-decoration-navigation");
  expect(app.spanStyle("overlay-sidebar >> text:NSH skeleton >> nth=0").color).toBe(left.actionPrimaryFg + "ff");
  await app.press("overlay-sidebar-scrim");
  await app.waitFor("id:skin-backdrop-navigation", { state: "gone" });
  await app.press("id:session-tools-toggle");
  await app.waitFor("aux-pane-sheet >> id:skin-decoration-auxiliary");
  expect(app.viewStyle("id:aux-pane-surface")?.backgroundColor).toBe(right.canvas + "ff");
  await app.press("aux-pane-sheet-scrim");
  await app.waitFor("id:skin-backdrop-auxiliary", { state: "gone" });
});
