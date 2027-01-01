import { expect, open, test } from "nsh/test";
import { createSkinIconResolver, mergeSkinIcons } from "../src/skinIcons";
import { componentAppearance, customThemes, selectAppearancePreset, type CustomTheme, type Skin } from "../src/theme";
import { createBackend, openSession } from "./support";

const gallery = "./fixtures/skinIconGallery.tsx";
const desktop = { width: 1440, height: 900, platform: "macos" as const };
const base = { mediaOpacity: 25, patternOpacity: 8, spacing: 36 };
const pane = { ...base, palette: {}, isLight: false };
const digest = "a".repeat(64);
const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const raster = { src: "skin-icon:" + digest };
const outlined = { path: "M12 2 L22 12 12 22 2 12Z" };
const solid = { path: "M3 18 L12 2 21 18Z", fill: true };
const key = "appearance.skin_icon." + digest;
const forms = ["app", "shared", "glyph"];
const slots = ["session", "navigation", "auxiliary"].flatMap(region => forms.map(form => `id:${region}-${form}-artwork`));

function host(skin: Skin, reply: () => unknown = () => ({ ok: true, value: png })) {
  const theme: CustomTheme = { id: "custom-icons", palette: {}, isLight: false, label: "Icons", skin };
  const idle = { ...theme, id: "custom-idle", skin: { ...base, icons: { plus: { src: "skin-icon:" + "b".repeat(64) } } } };
  const state = { selection: theme.id as string };
  const backend = createBackend({ configs: { appearance: { custom_themes: [theme, idle] } } });
  const invoke = backend.handlers["openbitfun.invoke"];
  const reads: string[] = [];
  backend.handlers["openbitfun.invoke"] = data => {
    const { action, request } = data as { action: string; request: { path: string } };
    if (action === "get_config" && request.path === "appearance.selection") return { ok: true, value: state.selection };
    if (action === "get_config" && request.path?.startsWith("appearance.skin_icon.")) {
      reads.push(request.path);
      return reply();
    }
    return invoke(data);
  };
  return { state, reads, handlers: backend.handlers };
}

test("only path data and local icon references can replace a named glyph", () => {
  const resolve = createSkinIconResolver({ ...base, icons: {
    plus: outlined, settings: solid, folder: { path: 'M0 0"/><image href="x"/>' },
    search: { src: "https://example.invalid/remote.svg" }, close: { src: "skin-icon:" + digest.toUpperCase() },
  } })!;
  expect(resolve("folder")).toBeUndefined();
  expect(resolve("search")).toBeUndefined();
  expect(resolve("close")).toBeUndefined();
  expect(resolve("toString")).toBeUndefined();
  expect(resolve("plus")).toBe(resolve("plus"));
  const svg = decodeURIComponent(resolve("plus")!.source(1.25)!);
  expect(svg).toContain('viewBox="0 0 24 24"');
  expect(svg).toContain('stroke="currentColor" stroke-width="1.25"');
  expect(decodeURIComponent(resolve("settings")!.source(1.8)!)).toContain('fill="currentColor"');
});

test("named icons, glyphs and app icons share global artwork with independent pane overrides", async () => {
  const skin: Skin = { ...base, iconStyle: "bold", icons: { plus: outlined },
    navigation: { ...pane, icons: { plus: raster } }, auxiliary: { ...pane, icons: { search: solid } } };
  const { handlers, reads, state } = host(skin);
  const app = await open(gallery, { ...desktop, host: { handlers } });
  await app.waitFor(slots[0]);
  await app.waitFor("id:navigation-app-artwork");
  for (const slot of slots) expect(app.shows(slot)).toBe(true);
  const frame = app.layout("id:session-app");
  const asset = createSkinIconResolver(skin)!("plus")!;
  const url = asset.source(asset.strokeWidth!)!;
  expect(decodeURIComponent(url)).toContain('stroke-width="2.5"');
  await app.failImages("data:image/svg*");
  await app.waitFor(slots[0], { state: "gone", timeout: 500 });
  for (const slot of slots) expect(app.shows(slot)).toBe(slot.startsWith("id:navigation-"));
  expect(reads).toEqual([key]);
  state.selection = "system";
  await app.press("Reload");
  await app.waitFor("text:system");
  for (const slot of slots) expect(app.shows(slot)).toBe(false);
  expect(app.layout("id:session-app")).toEqual(frame);
});

test("only mounted images on the selected theme load, with one read until the last consumer leaves", async () => {
  const { handlers, reads, state } = host({ ...base, icons: { plus: raster, settings: { src: "skin-icon:" + "c".repeat(64) } },
    navigation: { ...pane, icons: { plus: raster } } });
  const app = await open(gallery, { ...desktop, host: { handlers } });
  await app.waitFor(slots[0]);
  for (const slot of slots) expect(app.shows(slot)).toBe(true);
  await app.press("Reload");
  await app.press("Repair");
  expect(reads).toEqual([key]);
  await app.press("Toggle icons");
  await app.press("Toggle icons");
  await app.waitFor(slots[0]);
  expect(reads).toEqual([key, key]);
  state.selection = "custom-idle";
  await app.press("Reload");
  await app.waitFor("text:custom-idle");
  await app.waitFor(slots[0]);
  expect(reads).toEqual([key, key, "appearance.skin_icon." + "b".repeat(64)]);
  await app.failImages("data:image/png*");
  await app.waitFor(slots[0], { state: "gone", timeout: 500 });
  for (const slot of slots) expect(app.shows(slot)).toBe(false);
  expect(app.shows("id:session-app")).toBe(true);
});

test("an old entry's reply cannot repaint a new entry, and a failed icon can be repaired", async () => {
  const pending: Array<(value: string) => void> = [];
  const { handlers, reads } = host({ ...base, icons: { plus: raster } }, () =>
    new Promise(resolve => pending.push(value => resolve({ ok: true, value }))));
  const app = await open(gallery, { ...desktop, host: { handlers } });
  await app.waitUntil(() => pending.length === 1);
  await app.press("Change entry");
  await app.waitUntil(() => pending.length === 2);
  pending[0](png);
  pending[1]("data:image/svg+xml,<svg/>");
  await app.press("Reload");
  for (const slot of slots) expect(app.shows(slot)).toBe(false);
  await app.press("Repair");
  await app.waitUntil(() => pending.length === 3);
  pending[2](png);
  await app.waitFor(slots[0]);
  for (const slot of slots) expect(app.shows(slot)).toBe(true);
  expect(reads).toEqual([key, key, key]);
});

test("the actual composer resolves the arrow-up name without changing its send action", async () => {
  const { handlers, reads } = host({ ...base, icons: { "arrow-up": raster } });
  const app = await open("../App.tsx", { ...desktop, host: { handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Send");
  await app.waitUntil(() => reads.includes(key));
  await app.type("composer", "A new draft");
  expect(app.enabled("Send")).toBe(true);
  expect(reads).toEqual([key]);
});

test("alias overrides reach canonical design-system glyphs while preserving explicit per-key splits", () => {
  const resolve = createSkinIconResolver({
    ...base,
    icons: { close: outlined, check: solid, delete: outlined, agent: outlined, bot: solid },
  })!;
  // Design-system modals, tabs, checkboxes and menus render canonical names like `xmark` and `check-line`.
  expect(resolve("xmark")).toBe(resolve("close"));
  expect(resolve("check-line")).toBe(resolve("check"));
  expect(resolve("trash")).toBe(resolve("delete"));
  // Explicit separate overrides stay distinct.
  expect(resolve("agent")).not.toBe(resolve("bot"));
  // A pane override using an alias supersedes the inherited canonical entry.
  const merged = mergeSkinIcons({ delete: outlined, plus: outlined }, { trash: solid });
  const paneResolve = createSkinIconResolver({ ...base, icons: merged })!;
  expect(paneResolve("delete")).toBe(paneResolve("trash"));
  expect(decodeURIComponent(paneResolve("delete")!.source(1.8)!)).toContain('fill="currentColor"');
  expect(paneResolve("plus")).toBeDefined();
});

test("skin iconStyle propagates stroke width through componentAppearance to design-system icons", () => {
  const previousThemes = customThemes();
  try {
    const boldTheme: CustomTheme = {
      id: "custom-bold-icons", label: "Bold", isLight: false, palette: {},
      skin: { ...base, iconStyle: "bold", navigation: { ...pane, iconStyle: "thin" } },
    };
    customThemes.set([boldTheme]);
    selectAppearancePreset(boldTheme.id);
    expect(componentAppearance("session").iconStrokeWidth).toBe(2.5);
    expect(componentAppearance("navigation").iconStrokeWidth).toBe(1.25);
    expect(componentAppearance("auxiliary").iconStrokeWidth).toBe(2.5);
    selectAppearancePreset("openbitfun-dark");
    expect(componentAppearance("session").iconStrokeWidth).toBeUndefined();
  } finally {
    selectAppearancePreset(null);
    customThemes.set(previousThemes);
  }
});
