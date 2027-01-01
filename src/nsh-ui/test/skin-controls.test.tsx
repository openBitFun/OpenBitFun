import { expect, open, test } from "nsh/test";
import { getAppearancePreset, radii, type CustomTheme, type Skin } from "../src/theme";
import { skinSurfaceStyle } from "../src/ui/skinStyle";
import { composerValue, createBackend, openSession, openSessionToolTab } from "./support";

const desktop = { width: 1440, height: 900, platform: "macos" as const };
const palette = getAppearancePreset("openbitfun-midnight").palette;
const skin: Skin = {
  shape: "cut", buttonShape: "cut", composerShape: "square", bubbleShape: "rounded", cardShape: "pill",
  outline: true, glow: true, glass: true, mediaOpacity: 25, patternOpacity: 8, spacing: 36,
};
const theme: CustomTheme = { id: "custom-industrial", label: "Industrial", isLight: false, palette: {}, skin };

test("a skin can independently shape each surface and keep the preview isolated", () => {
  expect(skinSurfaceStyle("button", { skin, palette, primary: true })?.clipPath).toContain("polygon(");
  expect(skinSurfaceStyle("composer", { skin, palette })).toMatchObject({
    borderRadius: 0, backgroundColor: palette.glassSurface, outlineColor: palette.accentBorder,
  });
  expect(skinSurfaceStyle("composer", { skin, palette, dragging: true })?.backgroundColor).toBeUndefined();
  expect(skinSurfaceStyle("bubble", { skin, palette })?.borderRadius).toBe(radii.lg);
  expect(skinSurfaceStyle("card", { skin, palette })?.borderRadius).toBe(radii.xl);
  expect(skinSurfaceStyle("navigation", { skin, palette, selected: true })?.boxShadow).toBeTruthy();
  expect(skinSurfaceStyle("pane", { skin: { ...skin, shape: "rounded" }, palette })).toMatchObject({
    borderRadius: radii.lg, overflow: "hidden",
  });
  expect(skinSurfaceStyle("button", { skin: undefined, palette })).toBeUndefined();
});

test("a live skin change updates real controls without resetting the draft or changing composer geometry", async () => {
  const backend = createBackend({ configs: { appearance: { selection: "system", custom_themes: [theme] } } });
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  const bubble = "id:user-message-surface-turn-2|user|Add the plan and fix the imports.";
  const composer = "id:chat-composer-surface";
  await app.waitFor(bubble);
  await app.type("composer", "Keep this draft");
  const initial = app.viewStyle(composer)?.cornerRadii;
  const bounds = app.layout(composer);
  const choose = async (value: string) => {
    await app.host.send("openbitfun.event", {
      event: "agentic://openbitfun-control-effect",
      payload: { requestId: value, phase: "commit", optionId: "theme", changedPaths: ["appearance.selection"], value },
    });
    await app.waitUntil(() => Boolean(backend.controlReports?.some(report => report.requestId === value && report.success)));
  };
  await choose(theme.id);
  expect(app.viewStyle(composer)?.cornerRadii ?? []).toEqual([]);
  expect(app.viewStyle("Send")?.cornerRadii ?? []).toEqual([]);
  expect(app.viewStyle(bubble)?.cornerRadii?.[0]).toBe(radii.lg);
  expect(app.layout(composer)).toEqual(bounds);
  expect(composerValue(app)).toBe("Keep this draft");
  await choose("system");
  expect(app.viewStyle(composer)?.cornerRadii).toEqual(initial);
  expect(composerValue(app)).toBe("Keep this draft");
});

test("the cut primary button starts a session and its send control remains usable", async () => {
  const backend = createBackend({ sessions: [], configs: { appearance: { selection: theme.id, custom_themes: [theme] } } });
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await app.waitFor("welcome-new-session");
  await app.waitUntil(() => app.storage()["openbitfun.nsh.appearance-id.v1"] === theme.id);
  expect(app.viewStyle("welcome-new-session")?.cornerRadii ?? []).toEqual([]);
  await app.press("welcome-new-session");
  await app.waitFor("How can I help today?");
  await app.type("composer", "Check the project");
  await app.press("Send");
  expect(backend.calls.find(call => call.action === "submit_user_message")?.request).toMatchObject({ text: "Check the project" });
});

test("a light cut skin keeps the narrow phone editor and full touch target inside the composer", async () => {
  const daylight = { ...theme, isLight: true, skin: { ...skin, composerShape: "cut" } };
  const backend = createBackend({ configs: { appearance: { selection: daylight.id, custom_themes: [daylight] } } });
  const app = await open("../App.tsx", {
    width: 320, height: 640, platform: "ios", host: { handlers: backend.handlers },
  });
  await openSession(app, "NSH skeleton");
  await app.waitFor("id:chat-composer-surface");
  await app.type("composer", "Phone draft");
  const frame = app.layout("id:chat-composer-surface")!;
  const send = app.layout("Send")!;
  expect(app.viewStyle("id:chat-composer-surface")?.cornerRadii ?? []).toEqual([]);
  expect(send.height).toBeGreaterThanOrEqual(44);
  expect(send.width).toBeGreaterThanOrEqual(44);
  expect(send.x + send.width).toBeLessThanOrEqual(frame.x + frame.width);
  expect(composerValue(app)).toBe("Phone draft");
});

test("the global shape reaches both docks, the canvas and settings and restores their original radii", async () => {
  const flat = (shape: "square" | "cut"): CustomTheme => ({
    ...theme, id: `custom-${shape}`, skin: { shape, mediaOpacity: 25, patternOpacity: 8, spacing: 36 },
  });
  const square = flat("square"), cut = flat("cut");
  const backend = createBackend({ configs: { appearance: { selection: "system", custom_themes: [square, cut] } } });
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await openSessionToolTab(app, "files");
  const frames = ["id:shell-canvas", "id:sidebar-workspace-row-workspace-1", "id:search-mode-name"];
  await app.waitFor("id:search-mode-name");
  const corners = () => frames.map(key => app.viewStyle(key)!.cornerRadii?.[0] ?? 0);
  const original = corners();
  for (const radius of original) expect(radius).toBeGreaterThan(0);
  const avatar = "id:sidebar-account-avatar";
  const choose = async (value: string) => {
    await app.host.send("openbitfun.event", {
      event: "agentic://openbitfun-control-effect",
      payload: { requestId: value, phase: "commit", optionId: "theme", changedPaths: ["appearance.selection"], value },
    });
    await app.waitUntil(() => !!backend.controlReports?.some(report => report.requestId === value && report.success));
  };
  await choose(square.id);
  expect(corners()).toEqual([0, 0, 0]);
  expect(app.viewStyle(avatar)?.cornerRadii?.[0]).toBeGreaterThan(0);
  await app.press("nav-settings-button");
  const selected = "nav-settings-page-appearance";
  await app.press(selected);
  await app.waitFor("Themes");
  for (const key of [selected, "id:settings-exit-back"]) {
    expect(app.viewStyle(key)!.cornerRadii ?? []).toEqual([]);
  }
  await choose(cut.id);
  expect(app.viewStyle(selected)!.cornerRadii ?? []).toEqual([]);
  await app.press("id:settings-exit-back");
  await app.waitFor("id:sidebar-workspace-row-workspace-1");
  expect(corners()).toEqual([0, 0, 0]);
  await choose("system");
  expect(corners()).toEqual(original);
});
