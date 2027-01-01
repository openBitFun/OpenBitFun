import { expect, open, test } from "nsh/test";
import { radii, type CustomTheme, type Skin } from "../src/theme";
import { composerValue, createBackend, openSession, openSessionToolTab } from "./support";

const base: Skin = { spacing: 28, patternOpacity: 6, mediaOpacity: 20, shape: "cut" };
const theme: CustomTheme = {
  id: "custom-controls", label: "Contrast", isLight: false, palette: {},
  skin: { ...base, controls: {
    tabBar: { background: "#172735" },
    tab: { shape: "rounded", selectedShape: "cut", selection: "#f4d779", selectionText: "#121418",
      hover: "#204159", hoverText: "#ffffff" },
    menu: { background: "#102633", border: "#f4d779" },
    menuItem: { shape: "pill", hover: "#f4d779", hoverText: "#121418" },
    picker: { shape: "square", background: "#253849" },
    dialog: { shape: "rounded", background: "#182838" },
  } },
};
const desktop = { width: 1440, height: 900, platform: "macos" as const };
const first = "id:workbench-session-/session-1";
const second = "id:workbench-session-/session-2";

test("workbench tabs repaint their actual selection, hover and close targets without moving the strip", async () => {
  const backend = createBackend({ configs: { appearance: { selection: theme.id, custom_themes: [theme] } } });
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await openSession(app, "Terminal migration");
  await app.waitFor(second);
  const bounds = app.layout("id:workbench-tabs");
  expect(app.viewStyle("id:workbench-tabs")?.backgroundColor).toBe("#172735ff");
  expect(app.viewStyle(second + "-surface")?.backgroundColor).toBe("#f4d779ff");
  expect(app.viewStyle(second + "-surface")?.cornerRadii ?? []).toEqual([]);
  expect(app.viewStyle(first + "-surface")?.cornerRadii?.[0]).toBe(radii.md);
  await app.hover(first);
  await app.waitUntil(() => app.viewStyle(first + "-surface")?.backgroundColor === "#204159ff");
  await app.press(first);
  await app.waitUntil(() => app.viewStyle(first + "-surface")?.backgroundColor === "#f4d779ff");
  expect(app.spanStyle(first + " >> text:NSH skeleton").color).toBe("#121418ff");
  expect(app.layout("id:workbench-tabs")).toEqual(bounds);
  await app.press(first + "-close");
  await app.waitFor(first, { state: "gone" });
  await app.waitFor("Port the terminal.");
});

test("the composer + menu inherits the global cut while its own rows can be pill-shaped", async () => {
  const legacy = { ...theme, id: "custom-legacy", skin: base };
  const backend = createBackend({ configs: { appearance: { selection: theme.id, custom_themes: [theme, legacy] } } });
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "Keep the draft");
  await app.press("composer-plus");
  await app.waitFor("attach-file");
  const menu = "id:dropdown-menu-surface";
  expect(app.viewStyle(menu)?.backgroundColor).toBe("#102633ff");
  expect(app.viewStyle(menu)?.cornerRadii ?? []).toEqual([]);
  expect(app.viewStyle("attach-file")?.cornerRadii?.[0]).toBeGreaterThan(radii.md);
  const bounds = app.layout(menu);
  await app.host.send("openbitfun.event", {
    event: "agentic://openbitfun-control-effect",
    payload: { requestId: legacy.id, phase: "commit", optionId: "theme", changedPaths: ["appearance.selection"], value: legacy.id },
  });
  await app.waitUntil(() => Boolean(backend.controlReports?.some(report => report.requestId === legacy.id && report.success)));
  expect(app.viewStyle("attach-file")?.cornerRadii ?? []).toEqual([]);
  expect(app.viewStyle(menu)?.cornerRadii ?? []).toEqual([]);
  expect(app.layout(menu)).toEqual(bounds);
  await app.keyboard.press("escape");
  await app.waitFor("attach-file", { state: "gone" });
  expect(composerValue(app)).toBe("Keep the draft");
});

test("search uses the picker and an auxiliary tab inherits its pane ink and fill as a pair", async () => {
  const skin: Skin = {
    ...base, auxiliary: { ...base, isLight: false, palette: {}, selectedShape: "cut",
      selection: "#f4d779", selectionText: "#121418" },
    controls: {
      menu: { shape: "rounded", background: "#112233", foreground: "#ffffff" },
      toolbar: { background: "#fbfbfb", foreground: "#132435" },
      tabBar: { background: "#112233", foreground: "#ffffff" },
      tab: { selectedShape: "rounded" },
    },
  };
  const backend = createBackend({ configs: { appearance: { selection: theme.id, custom_themes: [{ ...theme, skin }] } } });
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await openSessionToolTab(app, "files");
  const indicator = "id:aux-tab-selection-capsule";
  await app.waitFor(indicator);
  expect(app.viewStyle(indicator)?.backgroundColor).toBe("#f4d779ff");
  expect(app.viewStyle(indicator)?.cornerRadii?.[0]).toBe(radii.md);
  expect(app.spanStyle("label:aux-tab-files >> text:Files").color).toBe("#121418ff");
  await app.keyboard.press("mod+k");
  await app.waitFor("global-search-input");
  expect(app.viewStyle("global-search-dialog")?.backgroundColor).toBe("#112233ff");
  expect(app.viewStyle("global-search-dialog")?.cornerRadii?.[0]).toBe(radii.lg);
  // The underlying dismiss target is reachable through a lingering card cut mask.
  const panel = app.layout("global-search-dialog")!;
  const outside = app.layout("id:global-search-dismiss-area")!;
  await expect(app.press("id:global-search-dismiss-area", { position: {
    x: panel.x - outside.x + panel.width - 3, y: panel.y - outside.y + 3,
  } })).rejects.toMatchObject({ code: "ERR_NSH_TEST_COVERED" });
  await app.type("global-search-input", "draft");
  await app.waitFor("global-search-clear");
  expect(app.spanStyle("id:global-search-clear >> text:Clear").color).toBe("#132435ff");
  await app.press("global-search-clear");
  await app.keyboard.press("escape");
  await app.waitFor("global-search-dialog", { state: "gone" });
});

test("painted dialogs propagate contrasting ink to body copy and hide the retired settings icon picker", async () => {
  const lightDialog: CustomTheme = {
    ...theme, id: "custom-light-dialog", label: "BrightModal", canDelete: true, canSetIcons: true, canImportLocalMedia: true,
    skin: {
      ...base,
      controls: {
        dialog: { shape: "rounded", background: "#ffffff", foreground: "#121418" },
      },
    },
  };
  const backend = createBackend({ configs: { appearance: { selection: lightDialog.id, custom_themes: [lightDialog] } } });
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await app.press("Settings");
  await app.press("nav-settings-page-appearance");
  await app.waitFor("id:appearance-delete-" + lightDialog.id);
  expect(app.shows("id:appearance-icons-" + lightDialog.id)).toBe(false);
  await app.press("id:appearance-delete-" + lightDialog.id);
  await app.waitFor("id:appearance-delete-confirm");
  expect(app.spanStyle("text:This will delete “BrightModal” from this device only.").color).toBe("#121418ff");
  await app.press("id:appearance-delete-cancel");
  await app.waitFor("id:appearance-delete-confirm", { state: "gone" });
});
