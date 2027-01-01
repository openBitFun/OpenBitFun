import { signal } from "nsh";
import { expect, open, test } from "nsh/test";
import { backendConnection, installBackendConnection } from "../src/bridge";
import { customThemes, type CustomTheme, type Skin, type SkinMediaRegion } from "../src/theme";
import { setCustomThemeMedia } from "../src/themeStore";
import { createBackend, fleetDeviceRow, fleetObpHost } from "./support";

const base = { mediaOpacity: 30, patternOpacity: 5, spacing: 24 };
const pane = { ...base, isLight: false, palette: {} };
const theme: CustomTheme = {
  id: "custom-dusk", label: "Dusk", isLight: false, palette: {}, canSetMedia: true,
  skin: { ...base, auxiliary: pane, navigation: { ...pane, media: { kind: "image", src: "skin-image:" + "e".repeat(64) } } },
};
const video = { kind: "video" as const, src: "skin-video:" + "a".repeat(64) };
const edit = "id:appearance-media-" + theme.id;
const pick = "id:appearance-media-pick";
const save = "id:appearance-media-save";
const clear = "id:appearance-media-clear";
const workspace = "id:appearance-media-workspace";
const storageKey = "openbitfun.nsh.appearance-id.v1";
const chunk = 384 * 1024;

function themeHost(active = false) {
  const backend = createBackend();
  const state = { theme, selection: active ? theme.id : "openbitfun-light", refuse: false, wrongOffset: false,
    finish: undefined as Promise<void> | undefined };
  const transfers: unknown[] = [];
  const edits: unknown[] = [];
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const { action, request } = data as { action: string; request: {
      path?: string; action?: string; optionId?: string; offset: number; contentBase64: string;
      value: { id: string; region: SkinMediaRegion; media?: Skin["media"]; clear?: boolean };
    } };
    if (action === "get_config" && request.path === "appearance.selection") return { ok: true, value: state.selection };
    if (action === "get_config" && request.path === "appearance.custom_themes") return { ok: true, value: [state.theme] };
    if (action === "theme_media_transfer") {
      transfers.push(request);
      if (request.action === "begin") return { ok: true, value: { uploadId: "upload-1" } };
      if (request.action === "append") {
        const offset = request.offset + atob(request.contentBase64).length;
        return { ok: true, value: { offset: state.wrongOffset ? offset - 1 : offset } };
      }
      if (request.action === "cancel") return { ok: true, value: {} };
      if (request.action === "finish") {
        const result = { ok: true, value: video };
        return state.finish ? state.finish.then(() => result) : result;
      }
    }
    if (action !== "product_control_invoke" || request.optionId !== "theme-media") return invoke(data);
    edits.push(request.value);
    if (state.refuse) return { ok: false, error: "Theme is read-only" };
    const { id, region, media } = request.value;
    const existing = state.theme.skin!;
    const skin: Skin = region === "workspace" ? { ...existing, workspaceMedia: media }
      : region === "session" ? { ...existing, media }
      : { ...existing, [region]: { ...existing[region], media } };
    state.theme = { ...state.theme, id: id === theme.id ? "custom-updated" : "custom-restored", skin };
    if (id === state.selection) state.selection = state.theme.id;
    return { ok: true, value: { configured: true, effectiveValue: { id: state.selection, themeId: state.theme.id } } };
  };
  return { backend, state, transfers, edits };
}

test("choosing and cancelling files stays local, then Save uploads only the selected region without activating the theme", async () => {
  const { backend, state, transfers, edits } = themeHost();
  const app = await open("./fixtures/windowsCaptionApp.tsx", {
    width: 1440, height: 900, platform: "windows", host: { handlers: backend.handlers },
  });
  await app.press("Settings");
  await app.press("nav-settings-page-appearance");
  expect(app.shows("id:appearance-delete-" + theme.id)).toBe(false);
  await app.press(edit);
  await app.waitFor("Background for “Dusk”");
  expect(app.shows(workspace)).toBe(false);
  expect(app.accessibility("id:appearance-media-session")?.selected).toBe(true);
  await app.waitFor("Choose a file and save to cache it on this device only. The file won’t sync to other devices.");
  expect(app.enabled(save)).toBe(false);
  expect(app.shows(clear)).toBe(false);
  await app.press(pick); // No picker handler means cancel.
  expect(app.enabled(save)).toBe(false);
  app.onPick(() => [{ name: "night.webm", data: new TextEncoder().encode("clip") }]);
  await app.press(pick);
  await app.waitFor("night.webm · 4 B");
  await app.press("id:appearance-media-cancel");
  expect(transfers).toEqual([]);
  await app.press(edit);
  await app.press("id:appearance-media-auxiliary");
  expect(app.enabled(save)).toBe(false);
  // Non-ASCII bytes and a short, distinct tail exercise the actual slice boundary.
  const bytes = new Uint8Array(chunk + 4).fill(0xff);
  bytes.set(new TextEncoder().encode("clip"), chunk);
  app.onPick(() => [{ name: "night.webm", data: bytes }]);
  await app.press(pick);
  expect(app.picks().at(-1)).toMatchObject({ kind: "files", multiple: false,
    filters: [{ name: "Dusk · Tools", extensions: ["mp4", "webm", "webp", "png", "jpg", "jpeg"] }] });
  expect(transfers).toEqual([]);
  let finish!: () => void;
  state.finish = new Promise<void>(resolve => { finish = resolve; });
  await app.press(save);
  await app.waitFor("id:appearance-media-progress");
  expect(app.enabled(save)).toBe(false);
  expect(app.enabled(pick)).toBe(false);
  finish();
  await app.waitFor("Updated the Tools background for “Dusk”.");
  expect(transfers).toEqual([
    { action: "begin", totalBytes: bytes.length },
    { action: "append", uploadId: "upload-1", offset: 0, contentBase64: btoa("\xff".repeat(chunk)) },
    { action: "append", uploadId: "upload-1", offset: chunk, contentBase64: btoa("clip") },
    { action: "finish", uploadId: "upload-1" },
  ]);
  expect(edits).toEqual([{ id: theme.id, region: "auxiliary", media: video }]);
  expect(app.shows("id:appearance-media-custom-updated")).toBe(true);
  expect(app.storage()[storageKey]).toBe("openbitfun-light");
});

test("a native desktop keeps the selected path local and imports it on Save without a byte transfer", async () => {
  const { backend, state, transfers, edits } = themeHost();
  state.theme = { ...theme, canImportLocalMedia: true, canSetWorkspaceMedia: true };
  const path = "C:\\Private\\skyline.MP4";
  const dialogs: unknown[] = [];
  const imports: unknown[] = [];
  let finish!: () => void;
  const imported = new Promise<void>(resolve => { finish = resolve; });
  const app = await open("./fixtures/nativeApp.tsx", {
    width: 1440, height: 900, platform: "windows", host: { handlers: {
      "openbitfun.wireReady": () => JSON.stringify({ version: "9.8.7", platform: "windows", dataDir: null }),
      "openbitfun.wirePickFileDialog": (options: unknown) => {
        dialogs.push(options);
        return JSON.stringify(dialogs.length === 1 ? null : path);
      },
      "openbitfun.wireInvoke": async (data: unknown) => {
        const { command, argsJson } = data as { command: string; argsJson: string };
        const args = JSON.parse(argsJson);
        if (command === "theme_media_local") {
          imports.push(args.request);
          await imported;
          return JSON.stringify(video);
        }
        const result = await backend.handlers["openbitfun.invoke"]({ action: command, ...args }) as {
          ok: boolean; value?: unknown; error?: string;
        };
        if (!result.ok) throw new Error(result.error);
        return JSON.stringify(result.value ?? null);
      },
    } },
  });
  await app.press("Settings");
  await app.press("nav-settings-page-appearance");
  await app.press(edit);
  await app.press(pick);
  expect(app.enabled(save)).toBe(false);
  await app.press(pick);
  await app.waitFor("skyline.MP4");
  expect(app.shows(path)).toBe(false);
  expect(dialogs[1]).toMatchObject({ mode: "open", multiple: false, title: "Dusk · Global",
    filters: [{ extensions: ["mp4", "webm", "webp", "png", "jpg", "jpeg"] }] });
  expect(app.picks()).toEqual([]);
  expect(imports).toEqual([]);
  await app.press(save);
  await app.waitFor("Importing background…");
  expect(app.enabled(pick)).toBe(false);
  expect(app.enabled(save)).toBe(false);
  expect(edits).toEqual([]);
  finish();
  await app.waitFor("Updated the Global background for “Dusk”.");
  expect(imports).toEqual([{ action: "import", path }]);
  expect(transfers).toEqual([]);
  expect(edits).toEqual([{ id: theme.id, region: "workspace", media: video }]);
});

test("global reuses the chat image in one click and removing it restores each area's original background", async () => {
  const { backend, state, transfers, edits } = themeHost();
  const image = { kind: "image" as const, src: "skin-image:" + "b".repeat(64) };
  const skin = { ...theme.skin!, media: image, auxiliary: { ...pane, media: video } };
  state.theme = { ...theme, skin, canSetWorkspaceMedia: true };
  const app = await open("./fixtures/windowsCaptionApp.tsx", {
    width: 1440, height: 900, platform: "windows", host: { handlers: backend.handlers },
  });
  await app.press("Settings");
  await app.press("nav-settings-page-appearance");
  await app.press(edit);
  expect(app.accessibility(workspace)?.selected).toBe(true);
  await app.waitFor("One image or video spans all three areas. It covers their backgrounds without deleting them.");
  expect(app.shows("id:appearance-media-reuse-navigation")).toBe(true);
  expect(app.shows("id:appearance-media-reuse-auxiliary")).toBe(true);
  await app.press("id:appearance-media-reuse-session");
  await app.waitFor("Updated the Global background for “Dusk”.");
  expect(edits).toEqual([{ id: theme.id, region: "workspace", media: image }]);
  expect(state.theme.skin).toEqual({ ...skin, workspaceMedia: image });
  await app.press("id:appearance-media-custom-updated");
  expect(app.shows("id:appearance-media-reuse-session")).toBe(false);
  await app.press("id:appearance-media-auxiliary");
  await app.waitFor("The global background covers this area. Remove it under Global to see this background.");
  await app.waitFor("Video background");
  await app.press(workspace);
  await app.press(clear);
  await app.waitFor("Save to remove the global background and restore each area’s own background.");
  expect(edits).toHaveLength(1);
  await app.press(save);
  await app.waitFor("Removed the Global background from “Dusk”.");
  expect(edits[1]).toEqual({ id: "custom-updated", region: "workspace", clear: true });
  expect(state.theme.skin).toEqual({ ...skin, workspaceMedia: undefined });
  expect(app.storage()[storageKey]).toBe("openbitfun-light");
  expect(transfers).toEqual([]);
  expect(app.picks()).toEqual([]);
});

test("a phone still uploads its own global video when the host offers local imports", async () => {
  const { backend, state, transfers, edits } = themeHost();
  state.theme = { ...theme, canSetWorkspaceMedia: true, canImportLocalMedia: true };
  const app = await open("../App.tsx", { width: 360, height: 800, platform: "ios", host: { handlers: backend.handlers } });
  await app.press("phone-account");
  await app.press("settings-compact-page-appearance");
  await app.press(edit);
  expect(app.accessibility(workspace)?.selected).toBe(true);
  for (const key of ["workspace", "session", "navigation", "auxiliary"]) {
    const frame = app.layout("id:appearance-media-" + key)!;
    expect(frame.x).toBeGreaterThanOrEqual(0);
    expect(frame.x + frame.width).toBeLessThanOrEqual(360);
    expect(frame.width).toBeGreaterThanOrEqual(44);
  }
  app.onPick(() => [{ name: "wall.mp4", data: new TextEncoder().encode("clip") }]);
  await app.press(pick);
  expect(app.picks()[0]?.filters[0]?.name).toBe("Dusk · Global");
  expect(transfers).toEqual([]);
  await app.press(save);
  await app.waitFor("Updated the Global background for “Dusk”.");
  expect(edits).toEqual([{ id: theme.id, region: "workspace", media: video }]);
  expect(transfers).toHaveLength(3);
  expect(state.theme.skin?.navigation).toEqual(theme.skin?.navigation);
});

test("a wrong chunk acknowledgement cancels the upload without publishing a theme edit", async () => {
  const { backend, state, transfers, edits } = themeHost();
  state.wrongOffset = true;
  const app = await open("./fixtures/windowsCaptionApp.tsx", {
    width: 1440, height: 900, platform: "windows", host: { handlers: backend.handlers },
  });
  await app.press("Settings");
  await app.press("nav-settings-page-appearance");
  await app.press(edit);
  app.onPick(() => [{ name: "dusk.mp4", data: new Uint8Array(chunk + 1) }]);
  await app.press(pick);
  await app.press(save);
  await app.waitFor("Couldn’t update the background. The settings host returned an unexpected upload offset.");
  expect(transfers).toHaveLength(3);
  expect(transfers[2]).toEqual({ action: "cancel", uploadId: "upload-1" });
  expect(edits).toEqual([]);
  expect(app.enabled(save)).toBe(true);
});

test("switching entries during the first chunk sends neither more bytes nor the upload handle to the replacement", async () => {
  const original = backendConnection();
  const saved = customThemes();
  const entry = signal({ deviceId: "dev-a", protocol: 1 as const, cursorState: {} });
  const requests: string[] = [];
  installBackendConnection({
    ...original, kind: "websocket", fleet: entry,
    ready: async () => ({ version: null, platform: null, dataDir: null, fleet: entry() }),
    invoke: async (_, args) => {
      const call = args?.request as { target: string; command: string; args: { request: { action: string } } };
      const action = call.args.request.action;
      requests.push([call.target, call.command, action].join("/"));
      if (action === "begin") return { uploadId: "private-upload" };
      if (action === "append") {
        entry.set({ ...entry(), deviceId: "dev-b" });
        return { offset: chunk };
      }
      throw new Error("Unexpected command after entry failover");
    },
  });
  try {
    customThemes.set([theme]);
    const file = new File([new Uint8Array(chunk + 1)], "dusk.mp4");
    await expect(setCustomThemeMedia(theme, "session", file)).rejects.toThrow("The settings connection changed.");
    expect(requests).toEqual(["dev-a/theme_media_transfer/begin", "dev-a/theme_media_transfer/append"]);
  } finally {
    customThemes.set(saved);
    installBackendConnection(original);
  }
});

test("a phone names the receiving entry and can retry removing only the active navigation background", async () => {
  const { backend, state, transfers, edits } = themeHost(true);
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: { revision: 1, full: true, removedDeviceIds: [],
      devices: [fleetDeviceRow("dev-a", "Lab Mac", [], { isClientDevice: true })] },
  });
  const app = await open("./fixtures/obpApp.tsx", {
    width: 390, height: 844, platform: "ios", host: { handlers: host.handlers },
  });
  await app.press("phone-account");
  await app.press("settings-compact-page-appearance");
  await app.press(edit);
  await app.waitFor("Saving sends the file you choose to Lab Mac. Only that device caches the file. It won’t sync to other devices.");
  await app.press("id:appearance-media-navigation");
  await app.waitFor("Image background");
  await app.press(clear);
  expect(edits).toEqual([]);
  state.refuse = true;
  await app.press(save);
  await app.waitFor("Couldn’t update the background. Theme is read-only");
  expect(app.storage()[storageKey]).toBe(theme.id);
  state.refuse = false;
  await app.press(save);
  await app.waitFor("Removed the Sidebar background from “Dusk”.");
  expect(app.storage()[storageKey]).toBe("custom-updated");
  expect(edits).toEqual([0, 1].map(() => ({ id: theme.id, region: "navigation", clear: true })));
  expect(transfers).toEqual([]);
  expect(app.picks()).toEqual([]);
});

test("the picker accepts large media, rejects empty or unsupported files and discards a draft if the capability disappears", async () => {
  const { backend, state, transfers, edits } = themeHost();
  const app = await open("./fixtures/windowsCaptionApp.tsx", {
    width: 1440, height: 900, platform: "windows", host: { handlers: backend.handlers },
  });
  await app.press("Settings");
  await app.press("nav-settings-page-appearance");
  await app.press(edit);
  app.onPick(() => [{ name: "notes.txt", data: new Uint8Array(1) }]);
  await app.press(pick);
  await app.waitFor("Choose a nonempty MP4, WebM, WebP, PNG or JPEG file.");
  expect(app.enabled(save)).toBe(false);
  app.onPick(() => [{ name: "wallpaper.WEBP", data: new Uint8Array(6 * 1024 * 1024) }]);
  await app.press(pick);
  expect(app.enabled(save)).toBe(true);
  app.onPick(() => [{ name: "empty.mp4", data: new Uint8Array(0) }]);
  await app.press(pick);
  await app.waitFor("Choose a nonempty MP4, WebM, WebP, PNG or JPEG file.");
  expect(app.enabled(save)).toBe(false);
  app.onPick(() => [{ name: "wallpaper.mp4", data: new Uint8Array(34 * 1024 * 1024) }]);
  await app.press(pick);
  expect(app.enabled(save)).toBe(true);
  state.theme = { ...theme, canSetMedia: undefined, canDelete: true };
  await app.host.send("openbitfun.event", {
    event: "agentic://openbitfun-control-applied", payload: { capabilityId: "setting.application.appearance", optionId: "custom-theme" },
  });
  await app.waitFor("id:appearance-delete-" + theme.id);
  expect(app.shows(edit)).toBe(false);
  expect(app.shows(save)).toBe(false);
  expect(transfers).toEqual([]);
  expect(edits).toEqual([]);
});
