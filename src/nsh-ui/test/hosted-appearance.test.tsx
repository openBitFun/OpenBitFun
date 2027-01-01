import { expect, open, test } from "nsh/test";
import { APPEARANCE_ID_STORAGE_KEY, APPEARANCE_STORAGE_KEY, getAppearancePreset, type CustomTheme } from "../src/theme";
import { createBackend, fleetDeviceRow, fleetObpHost } from "./support";

const controller = {
  api: "https://super.openbitfun.com/obp/api/v1", gateway: "wss://super.openbitfun.com/obp",
  uiBundleId: "a".repeat(64), bundlePage: true,
};
const theme: CustomTheme = {
  id: "custom-remote", label: "Device theme", canSetMedia: true, canDelete: true, isLight: false,
  palette: { canvas: getAppearancePreset("openbitfun-tokyo-night").palette.canvas },
};
const selection = "appearance.selection";
const catalog = "appearance.custom_themes";
const swatch = "appearance-swatch-" + theme.id;
const remove = "id:appearance-delete-" + theme.id;
const edit = "id:appearance-media-" + theme.id;

async function settings(client: "gateway" | "lan" | "phone", cached: string = theme.id, entrySelection: string = theme.id) {
  const backend = createBackend({ configs: { appearance: { selection: entrySelection, custom_themes: [theme] } } });
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: { revision: 1, full: true, removedDeviceIds: [],
      devices: [fleetDeviceRow("dev-a", "Studio", [], { isClientDevice: true })] },
  });
  const phone = client === "phone";
  const app = await open("./fixtures/hostedAppearance.tsx", {
    width: phone ? 390 : 1440, height: phone ? 844 : 900, platform: phone ? "ios" : "web", colorScheme: "light",
    storage: { [APPEARANCE_ID_STORAGE_KEY]: cached, [APPEARANCE_STORAGE_KEY]: "dark" },
    host: { params: client === "lan" ? { obp: { url: "ws://127.0.0.1:47610/obp" } }
      : { controller, viewer: phone ? "phone" : "browser" }, handlers: host.handlers },
  });
  await app.press(phone ? "settings-compact-page-appearance" : "nav-settings-page-appearance");
  await app.waitFor("appearance-follow-system");
  const themeCalls = () => backend.calls.filter(call => {
    const request = call.request as { path?: string; capabilityId?: string };
    return [selection, catalog, "appearance.generated_themes"].includes(request?.path ?? "")
      || call.action === "theme_media_transfer" || request?.capabilityId === "setting.application.appearance";
  });
  return { app, host, themeCalls };
}

test("gateway ignores a cached device theme and keeps browser choices local across account and Claw updates", async () => {
  const { app, host, themeCalls } = await settings("gateway");
  expect(app.accessibility("appearance-follow-system")?.checked).toBe("true");
  expect(app.viewStyle("id:surface")?.backgroundColor).toBe(getAppearancePreset("openbitfun-light").palette.canvas + "ff");
  await app.press("appearance-follow-system");
  const preset = "openbitfun-midnight";
  await app.waitFor("appearance-swatch-" + preset);
  for (const item of [swatch, edit, remove, "Custom themes"]) expect(app.shows(item)).toBe(false);
  await app.press("appearance-swatch-" + preset);
  await app.waitUntil(() => app.storage()[APPEARANCE_ID_STORAGE_KEY] === preset);
  const before = host.fleetCalls.length;
  const event = (seq: number, event: string, payload: unknown) => JSON.stringify({
    jsonrpc: "2.0", method: "event", params: { seq, origin: "dev-a", originInstance: "instance-a", event, payload },
  });
  await app.host.send("openbitfun.obpFrames", [
    event(1, "agentic://openbitfun-control-applied", { capabilityId: "setting.application.appearance", optionId: "custom-theme" }),
    event(2, "account://settings-applied", { keys: [selection, "appearance.generated_themes"] }),
  ]);
  // Other account preferences still refresh, proving the event reached this controller.
  await app.waitUntil(() => host.fleetCalls.slice(before).some(call =>
    (call.args.request as { path?: string })?.path === "appearance.sidebar_pinned_items"));
  expect(app.accessibility("appearance-swatch-" + preset)?.selected).toBe(true);
  expect(app.storage()[APPEARANCE_ID_STORAGE_KEY]).toBe(preset);
  expect(app.shows(swatch)).toBe(false);
  await app.press("appearance-follow-system");
  await app.waitUntil(() => app.storage()[APPEARANCE_STORAGE_KEY] === "system");
  expect(themeCalls()).toEqual([]);
});

test("gateway restores a browser's built-in preset without reading the device theme", async () => {
  const preset = "openbitfun-china-style";
  const { app, themeCalls } = await settings("gateway", preset);
  await app.waitFor("appearance-swatch-" + preset);
  expect(app.accessibility("appearance-swatch-" + preset)?.selected).toBe(true);
  expect(app.viewStyle("id:surface")?.backgroundColor).toBe(getAppearancePreset(preset).palette.canvas + "ff");
  expect(themeCalls()).toEqual([]);
});

for (const client of ["lan", "phone"] as const) {
  test(`${client} never copies a cached preset onto an entry following the system`, async () => {
    const { app, themeCalls } = await settings(client, "openbitfun-midnight", "system");
    const wrote = () => themeCalls().some(call => call.action === "set_config");
    await app.waitUntil(() => wrote() || app.storage()[APPEARANCE_STORAGE_KEY] === "system");
    expect(wrote()).toBe(false);
    expect(app.accessibility("appearance-follow-system")?.checked).toBe("true");
  });

  test(`${client} retains the device's custom theme, management actions and selection writes`, async () => {
    const { app, themeCalls } = await settings(client);
    await app.waitFor(swatch);
    const paths = themeCalls().filter(call => call.action === "get_config")
      .map(call => (call.request as { path: string }).path);
    expect(paths).toContain(selection);
    expect(paths).toContain(catalog);
    expect(app.accessibility(swatch)?.selected).toBe(true);
    expect(app.shows(edit)).toBe(true);
    expect(app.shows(remove)).toBe(true);
    await app.press(remove);
    await app.waitFor("This will delete “Device theme” from Studio only.");
    await app.press("id:appearance-delete-cancel");
    await app.press("appearance-swatch-openbitfun-light");
    await app.waitUntil(() => themeCalls().some(call => call.action === "set_config"));
    expect(themeCalls().map(call => call.request)).toContainEqual({ path: selection, value: "openbitfun-light" });
  });
}
