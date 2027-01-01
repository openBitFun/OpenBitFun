import { expect, open, test } from "nsh/test";
import { getAppearancePreset, type CustomTheme } from "../src/theme";
import { createBackend } from "./support";

const dark: CustomTheme = { id: "custom-evening", label: "Evening", isLight: false, canDelete: true,
  palette: { canvas: getAppearancePreset("openbitfun-midnight").palette.canvas } };
const light: CustomTheme = { id: "custom-morning", label: "Morning", isLight: true, canDelete: true,
  palette: { canvas: getAppearancePreset("openbitfun-china-style").palette.canvas } };
const storageKey = "openbitfun.nsh.appearance-id.v1";
const action = (theme: CustomTheme) => "id:appearance-delete-" + theme.id;
const confirm = "id:appearance-delete-confirm";
const cancel = "id:appearance-delete-cancel";

function appearanceHost(selection: string, themes: CustomTheme[], accountSync?: Record<string, unknown>) {
  const backend = createBackend({ accountSync });
  const state = { selection, themes, refuse: false, wait: undefined as Promise<void> | undefined };
  const deletes: unknown[] = [];
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const { action, request } = data as { action: string; request?: { path?: string; value?: string; optionId?: string } };
    if (action === "get_config" && request?.path === "appearance.selection") return { ok: true, value: state.selection };
    if (action === "get_config" && request?.path === "appearance.custom_themes") return { ok: true, value: state.themes };
    if (action !== "product_control_invoke" || request?.optionId !== "delete-custom-theme") return invoke(data);
    deletes.push(request);
    const remove = () => {
      const theme = state.themes.find(item => item.id === request.value);
      if (!theme || state.refuse) return { ok: false, error: "Theme catalog is read-only" };
      state.themes = state.themes.filter(item => item.id !== theme.id);
      if (theme.id === state.selection) state.selection = theme.isLight ? "openbitfun-light" : "openbitfun-dark";
      return { ok: true, value: { configured: true, effectiveValue: { id: state.selection, deletedId: theme.id } } };
    };
    return state.wait ? state.wait.then(remove) : remove();
  };
  return { host: { handlers: backend.handlers }, deletes, state, writes: backend.settingsWrites };
}

test("desktop confirms the named theme, keeps selection on cancel and waits for one delete before switching to Dark", async () => {
  const { host, deletes, writes, state } = appearanceHost(dark.id, [dark, light]);
  const app = await open("./fixtures/windowsCaptionApp.tsx", { width: 1440, height: 900, platform: "windows", host });
  await app.press("Settings");
  await app.press("nav-settings-page-appearance");
  await app.waitFor(action(dark));
  expect(app.shows("id:appearance-delete-openbitfun-dark")).toBe(false);
  expect(app.accessibility(action(dark))?.label).toBe("Delete “Evening”");
  await app.press(action(dark));
  await app.waitFor("This will delete “Evening” from this device only.");
  await app.waitFor("You’re using this theme. OpenBitFun will switch to the built-in Dark theme.");
  await app.press(cancel);
  expect(deletes).toEqual([]);
  expect(app.storage()[storageKey]).toBe(dark.id);

  let complete!: () => void;
  state.wait = new Promise<void>(resolve => { complete = resolve; });
  await app.press(action(dark));
  await app.press(confirm);
  await app.waitUntil(() => deletes.length === 1);
  expect(app.enabled(confirm)).toBe(false);
  expect(app.enabled(cancel)).toBe(false);
  expect(app.storage()[storageKey]).toBe(dark.id);
  complete();
  await app.waitFor("Deleted “Evening”.");
  await app.waitUntil(() => app.storage()[storageKey] === "openbitfun-dark");
  expect(deletes).toEqual([{ action: "configure", capabilityId: "setting.application.appearance",
    optionId: "delete-custom-theme", value: dark.id, source: "gui" }]);
  expect(writes.some(write => write.path.startsWith("appearance."))).toBe(false);
  expect(app.shows(action(dark))).toBe(false);
  expect(app.shows(action(light))).toBe(true);
  await app.waitUntil(() => !app.shows(confirm));
  await app.press("id:appearance-builtin-theme-select");
  expect(app.shows("appearance-theme-" + dark.id)).toBe(false);
  expect(app.shows("appearance-theme-" + light.id)).toBe(true);
});

test("phone can delete an inactive theme without leaving system mode and can retry a refused deletion", async () => {
  const { host, state, deletes } = appearanceHost("system", [dark], { enabled: true, active: true, phase: "synced" });
  const app = await open("../App.tsx", { width: 390, height: 844, platform: "ios", host });
  await app.press("phone-account");
  await app.press("settings-compact-page-appearance");
  await app.waitFor(action(dark));
  expect(app.shows("appearance-swatch-" + dark.id)).toBe(false);
  await app.press(action(dark));
  await app.waitFor("Deleting “Evening” from this device may also affect devices that sync your settings.");
  expect(app.texts().some(text => text.includes("switch to the built-in"))).toBe(false);
  state.refuse = true;
  await app.press(confirm);
  await app.waitFor("Couldn’t delete “Evening”. Theme catalog is read-only");
  expect(app.enabled(confirm)).toBe(true);
  expect(state.themes).toEqual([dark]);
  state.refuse = false;
  await app.press(confirm);
  await app.waitUntil(() => !app.shows(action(dark)));
  expect(deletes).toHaveLength(2);
  expect(app.shows("Custom themes")).toBe(false);
  expect(app.accessibility("appearance-follow-system")?.checked).toBe("true");
});

test("phone keeps the current swatch when deleting another theme, then falls back to Light", async () => {
  const { host, deletes } = appearanceHost(light.id, [dark, light]);
  const app = await open("../App.tsx", { width: 390, height: 844, platform: "ios", host });
  await app.press("phone-account");
  await app.press("settings-compact-page-appearance");
  await app.press(action(dark));
  await app.press(confirm);
  await app.waitUntil(() => !app.shows(confirm));
  expect(app.shows("appearance-swatch-" + dark.id)).toBe(false);
  expect(app.accessibility("appearance-swatch-" + light.id)?.selected).toBe(true);
  expect(app.storage()[storageKey]).toBe(light.id);
  await app.press(action(light));
  await app.waitFor("You’re using this theme. OpenBitFun will switch to the built-in Light theme.");
  await app.press(confirm);
  await app.waitUntil(() => !app.shows(confirm));
  expect(app.accessibility("appearance-swatch-openbitfun-light")?.selected).toBe(true);
  expect(app.storage()[storageKey]).toBe("openbitfun-light");
  expect(deletes).toHaveLength(2);
});

test("older hosts retain their selectable themes without a delete action", async () => {
  const { host } = appearanceHost(light.id, [{ ...light, canDelete: undefined }]);
  const app = await open("./fixtures/windowsCaptionApp.tsx", { width: 1440, height: 900, platform: "windows", host });
  await app.press("Settings");
  await app.press("nav-settings-page-appearance");
  await app.waitFor(light.label);
  expect(app.shows("Custom themes")).toBe(false);
  expect(app.shows(action(light))).toBe(false);
});
