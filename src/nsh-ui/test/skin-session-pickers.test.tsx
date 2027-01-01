import { expect, open, test } from "nsh/test";
import type { CustomTheme } from "../src/theme";
import { createBackend, openSession } from "./support";

const controls = {
  picker: { shape: "cut", background: "#122134", foreground: "#e1edfc", border: "#374e67" },
  pickerItem: {
    shape: "rounded", selectedShape: "square", background: "#24374f", foreground: "#dce8f9",
    hover: "#354c6b", hoverText: "#f8fcff", selection: "#f1da49", selectionText: "#141d29",
  },
  toolbar: { shape: "square", background: "#182738" },
  badge: { background: "#20405a", foreground: "#c9e5ff", selection: "#2c6177" },
  field: { background: "#142032", foreground: "#d8f2ff" },
  tabBar: { background: "#1c3344" },
  tab: { selection: "#406e77", selectionText: "#eafffc" },
} as const;
const theme: CustomTheme = {
  id: "custom-pickers", label: "Picker surfaces", palette: {}, isLight: false,
  skin: { spacing: 30, mediaOpacity: 25, patternOpacity: 6, controls },
};
const color = (hex: string) => hex + "ff";

async function session(themes: CustomTheme[] = [theme]) {
  const backend = createBackend({ configs: {
    appearance: { selection: themes[0].id, custom_themes: themes },
    "app.flow_chat.show_permission_mode_control": true, tool_permissions: { policy: { preset: "ask" } },
  } });
  const app = await open("../App.tsx", { platform: "macos", width: 1392, height: 828, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("label:bot-capsule-trigger >> text:Primary model");
  return { app, backend };
}

test("picker buttons use the local badge, button and global shapes in priority order", async () => {
  const rounded: CustomTheme = { ...theme, skin: { ...theme.skin!, shape: "square", buttonShape: "rounded" } };
  const local: CustomTheme = { ...theme, id: "custom-local", skin: { ...theme.skin!, shape: "cut", buttonShape: "cut",
    controls: { ...controls, badge: { ...controls.badge, shape: "square", selectedShape: "rounded" } } } };
  const { app, backend } = await session([rounded, local]);
  const buttons = ["label:agent-picker", "label:bot-capsule-trigger"];
  for (const button of buttons) expect(app.viewStyle(button)?.cornerRadii?.[0]).toBeGreaterThan(0);
  await app.host.send("openbitfun.event", {
    event: "agentic://openbitfun-control-effect",
    payload: { requestId: local.id, phase: "commit", optionId: "theme", changedPaths: ["appearance.selection"], value: local.id },
  });
  await app.waitUntil(() => Boolean(backend.controlReports?.some(report => report.requestId === local.id && report.success)));
  for (const button of buttons) {
    expect(app.viewStyle(button)?.cornerRadii).toBeUndefined();
    // This corner would be clipped if the earlier button mask survived.
    await app.press(button, { position: { x: app.layout(button)!.width - 2, y: 2 } });
    await app.waitUntil(() => Boolean(app.viewStyle(button)?.cornerRadii?.[0]));
    await app.keyboard.press("Escape");
    await app.waitUntil(() => !app.viewStyle(button)?.cornerRadii);
  }
});

test("the model picker and parameter panel keep their own skin when hovered and selected", async () => {
  const { app, backend } = await session();
  const item = controls.pickerItem;
  const trigger = "label:bot-capsule-trigger";
  const primary = "label:model-option-cfg-primary";
  const fast = "label:model-option-cfg-fast";
  expect(app.viewStyle("id:composer-right-capsule")?.backgroundColor).toBe(color(controls.toolbar.background));
  expect(app.viewStyle(trigger)?.backgroundColor).toBe(color(controls.badge.background));
  expect(app.spanStyle(trigger + " >> text:Primary model").color).toBe(color(controls.badge.foreground));
  await app.press(trigger);
  await app.waitFor(fast);
  expect(app.viewStyle(trigger)?.backgroundColor).toBe(color(controls.badge.selection));
  expect(app.viewStyle("id:model-picker")?.backgroundColor).toBe(color(controls.picker.background));
  expect(app.viewStyle("id:model-picker")?.cornerRadii).toBeUndefined();
  expect(app.viewStyle("id:model-picker-search-field")?.backgroundColor).toBe(color(controls.field.background));
  expect(app.viewStyle(primary)?.backgroundColor).toBe(color(item.selection));
  expect(app.spanStyle(primary + " >> text:Primary model").color).toBe(color(item.selectionText));
  expect(app.viewStyle(fast)?.backgroundColor).toBe(color(item.background));
  expect(app.spanStyle(fast + " >> text:Fast model").color).toBe(color(item.foreground));
  expect(app.viewStyle(fast)?.cornerRadii?.[0]).toBeGreaterThan(0);
  await app.hover(fast);
  await app.waitFor("id:model-config-side-panel");
  expect(app.viewStyle("id:model-config-side-panel")?.backgroundColor).toBe(color(controls.picker.background));
  expect(app.viewStyle(fast)?.backgroundColor).toBe(color(item.hover));
  expect(app.spanStyle(fast + " >> text:Fast model").color).toBe(color(item.hoverText));
  await app.press(fast);
  await app.waitFor(trigger + " >> text:Fast model");
  expect(app.viewStyle(fast)?.backgroundColor).toBe(color(item.selection));
  expect(app.viewStyle(fast)?.cornerRadii).toBeUndefined();
  expect(app.spanStyle(fast + " >> text:Fast model").color).toBe(color(item.selectionText));
  await app.press("context-option-custom");
  await app.waitFor("id:context-custom-field");
  expect(app.viewStyle("id:context-custom-field")?.backgroundColor).toBe(color(controls.field.background));
  expect(app.shows("context-custom-input")).toBe(true);
  expect(backend.calls.find(call => call.action === "update_session_model")?.request).toMatchObject({ modelName: "cfg-fast" });
});

test("mode and permission pickers use skinned rows while full access remains a warning", async () => {
  const { app } = await session();
  await app.press("agent-picker");
  await app.waitFor("agent-option-Standard");
  expect(app.viewStyle("id:agent-picker-popover")?.backgroundColor).toBe(color(controls.picker.background));
  expect(app.viewStyle("agent-option-Standard")?.backgroundColor).toBe(color(controls.pickerItem.selection));
  await app.keyboard.press("Escape");
  await app.waitFor("id:agent-picker-popover", { state: "gone" });
  await app.waitFor("permission-mode-pill");
  await app.press("permission-mode-pill");
  await app.waitFor("id:permission-mode-surface");
  expect(app.viewStyle("id:permission-mode-surface")?.backgroundColor).toBe(color(controls.picker.background));
  await app.hover("permission-mode-full_access");
  expect(app.viewStyle("permission-mode-full_access")?.backgroundColor).toBe(color(controls.pickerItem.hover));
  await app.press("permission-mode-full_access");
  await app.waitFor("permission-mode-warning");
  expect(app.shows("id:permission-mode-icon-shield-alert")).toBe(true);
  expect(app.viewStyle("permission-mode-warning")?.backgroundColor).not.toBe(color(controls.badge.background));
});

test("keyboard selection recolors slash rows and the mention tabs stay independent", async () => {
  const { app } = await session();
  await app.type("composer", "/");
  await app.waitFor("slash-command-compact");
  expect(app.viewStyle("slash-command-compact")?.backgroundColor).toBe(color(controls.pickerItem.selection));
  await app.keyboard.press("down");
  expect(app.viewStyle("slash-command-prune")?.backgroundColor).toBe(color(controls.pickerItem.selection));
  expect(app.viewStyle("slash-command-compact")?.backgroundColor).toBe(color(controls.pickerItem.background));
  await app.keyboard.press("backspace");
  await app.type("composer", "@");
  await app.waitFor("id:mention-source-all");
  expect(app.viewStyle("id:mention-popover-surface")?.backgroundColor).toBe(color(controls.picker.background));
  expect(app.viewStyle("id:mention-tab-strip")?.backgroundColor).toBe(color(controls.tabBar.background));
  expect(app.viewStyle("id:mention-source-all")?.backgroundColor).toBe(color(controls.tab.selection));
});
