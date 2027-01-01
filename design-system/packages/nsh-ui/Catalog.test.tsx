import { expect, open, test } from "nsh/test";
import theme from "../theme-openbitfun/dist/theme-data.json";
import * as ui from "./src/index";
import { componentNames, componentRegistry, type ComponentName } from "./src/registry";

async function openSpecimen(name: ComponentName, width = 1024) {
  const app = await open("App.tsx", { width, height: 820, platform: width < 500 ? "ios" : "web", reducedMotion: true });
  const index = componentNames.indexOf(name);
  for (let step = 0; step < index; step++) await app.press("role:button[Next component]");
  await app.waitFor(`id:specimen-${name}`);
  return app;
}

test("the catalog renders every registered component through the catalog entry", async () => {
  const publicComponents = Object.entries(ui)
    .filter(([name, component]) => /^[A-Z]/u.test(name) && typeof component === "function")
    .map(([name]) => name);
  expect([...componentNames].sort()).toEqual(publicComponents.sort());
  expect(componentNames.every(name => componentRegistry[name] === ui[name])).toBe(true);
  for (const colorScheme of ["light", "dark"] as const) {
    const app = await open("App.tsx", { width: 1280, height: 800, colorScheme, platform: "web", reducedMotion: true });
    for (const [index, name] of componentNames.entries()) {
      await app.waitFor(`id:specimen-${name}`);
      if (index !== componentNames.length - 1) await app.press("role:button[Next component]");
    }
  }
});

test("confirmation stays centered when resized and supports dismissal and confirmation", async () => {
  const app = await openSpecimen("ConfirmDialog");
  await app.press("role:button[Remove workspace]");
  const description = "text:Remove the workspace from your list?";
  await app.waitFor(description);
  const before = app.layout(description)!;
  expect(before.x).toBeGreaterThan(160);
  expect(before.y).toBeGreaterThan(120);

  await app.setViewport(1280, 660);
  const after = app.layout(description)!;
  expect(Math.abs(after.x - before.x - 128)).toBeLessThanOrEqual(1);
  expect(Math.abs(after.y - before.y + 80)).toBeLessThanOrEqual(1);

  await app.press("id:remove-workspace-dialog-backdrop", { position: { x: 10, y: 10 } });
  await app.waitFor(description, { state: "gone" });
  expect(app.shows("text:Workspace removed")).toBe(false);
  await app.press("role:button[Remove workspace]");
  await app.press("role:button[Remove]");
  await app.waitFor("text:Workspace removed");
});

test("modal stays centered when resized and dismisses on backdrop press", async () => {
  const app = await openSpecimen("Modal");
  await app.press("id:open-component-dialog");
  const title = "text:Settings";
  await app.waitFor(title);
  const before = app.layout(title)!;
  expect(before.x).toBeGreaterThan(200);
  expect(before.y).toBeGreaterThan(180);

  await app.setViewport(1280, 660);
  const after = app.layout(title)!;
  expect(Math.abs(after.x - before.x - 128)).toBeLessThanOrEqual(1);
  expect(Math.abs(after.y - before.y + 80)).toBeLessThanOrEqual(1);

  await app.press("id:demo-modal-backdrop", { position: { x: 10, y: 10 } });
  await app.waitFor(title, { state: "gone" });
});

test("control corners follow size and preserve split seams, explicit pills and circles", async () => {
  const app = await open("ControlShapes.fixture.tsx", { width: 390, height: 820, platform: "ios", reducedMotion: true });
  const corners = (selector: string) => app.viewStyle(selector)?.cornerRadii;
  for (const selector of ["Save", "Touch", "id:search", "Find", "Modes", "Scope", "Files"]) {
    expect(corners(selector)).toEqual([8, 8, 8, 8]);
  }
  for (const selector of ["Small", "One", "All", "Status"]) {
    expect(corners(selector)).toEqual([6, 6, 6, 6]);
  }
  expect(corners("Count")).toEqual([4, 4, 4, 4]);
  expect(corners("Compact")).toEqual([4, 4, 4, 4]);
  expect(corners("Split")).toEqual([8, 0, 0, 8]);
  expect(corners("Action")).toEqual([0, 8, 8, 0]);
  for (const selector of ["Explicit", "Legacy", "Circle", "Online", "Profile"]) {
    const height = app.layout(selector)!.height;
    expect(corners(selector)?.every(radius => radius >= height / 2)).toBe(true);
  }
  expect(app.layout("Touch")!.height).toBeGreaterThanOrEqual(44);
  expect(app.layout("Small")!.height).toBeGreaterThanOrEqual(44);
});

test("angular geometry reaches inset faces, split seams and dialogs without reshaping avatars or dots", async () => {
  const app = await open("ControlShapes.fixture.tsx", { width: 390, height: 940, platform: "ios", reducedMotion: true });
  const corners = (selector: string) => {
    const style = app.viewStyle(selector);
    expect(!!style).toBe(true);
    return style!.cornerRadii ?? [0, 0, 0, 0];
  };
  const before = app.layout("id:small");
  const pressCorner = (target: string) => app.press(target, { position: { x: app.layout(target)!.width - 2, y: 2 } });
  for (const mode of ["square", "cut"]) {
    await app.press(mode);
    for (const target of ["Explicit", "Split", "Action", "Legacy", "role:radio[Narrow]", "id:card",
      "id:small", "id:small-surface", "id:icon", "id:icon-surface", "id:inset", "id:inset-surface"]) {
      expect(corners(target)).toEqual([0, 0, 0, 0]);
    }
    for (const target of ["id:local", "id:local-surface"]) expect(corners(target)).toEqual([4, 4, 4, 4]);
    // Only a cut mask excludes this point. The explicit local radius must replace it.
    if (mode === "cut") await expect(pressCorner("id:small")).rejects.toMatchObject({ code: "ERR_NSH_TEST_COVERED" });
    else await pressCorner("id:small");
    await pressCorner("id:local");
    for (const target of ["Online", "Profile"]) {
      expect(corners(target).every(radius => radius >= app.layout(target)!.height / 2)).toBe(true);
    }
    await app.press("Dialog");
    await app.waitFor("role:dialog[Corners]");
    expect(corners("role:dialog[Corners] >> nth=1")).toEqual([0, 0, 0, 0]);
    await app.press("modal-close");
  }
  await app.press("rounded");
  for (const target of ["id:small", "id:small-surface", "id:icon", "id:icon-surface"]) {
    expect(corners(target)).toEqual([7, 7, 7, 7]);
  }
  expect(corners("Split")).toEqual([7, 0, 0, 7]);
  expect(corners("Action")).toEqual([0, 7, 7, 0]);
  expect(corners("id:inset")).toEqual([5, 5, 5, 5]);
  expect(corners("id:inset-surface")).toEqual([5, 5, 5, 5]);
  expect(corners("id:card")).toEqual([12, 12, 12, 12]);
  await app.press("default");
  expect(corners("id:small-surface")).toEqual([6, 6, 6, 6]);
  expect(app.layout("id:small")).toEqual(before);
});

test("inline delete confirm keeps the delete button style and geometry", async () => {
  const app = await openSpecimen("InlineDeleteConfirm");
  const idleButton = "role:button[Remove workspace]";
  const idleLayout = app.layout(idleButton)!;
  const idleStyle = app.viewStyle(idleButton)!;
  expect(idleLayout.height).toBeGreaterThan(0);

  await app.press(idleButton);
  await app.waitFor("delete-inline-confirm");
  const confirmButton = "delete-inline-confirm-ok";
  const cancelButton = "delete-inline-cancel";
  const confirmLayout = app.layout(confirmButton)!;
  const cancelLayout = app.layout(cancelButton)!;
  const groupStyle = app.viewStyle("delete-inline-confirm")!;
  const confirmStyle = app.viewStyle(confirmButton)!;
  const cancelStyle = app.viewStyle(cancelButton)!;
  expect(confirmLayout.height).toBe(idleLayout.height);
  expect(cancelLayout.height).toBe(idleLayout.height);
  expect(groupStyle.backgroundColor ?? null).toBeNull();
  expect(idleStyle.cornerRadii).toEqual([8, 8, 8, 8]);
  expect(confirmStyle.cornerRadii).toEqual(idleStyle.cornerRadii);
  expect(cancelStyle.cornerRadii).toEqual(idleStyle.cornerRadii);
  expect(confirmStyle.backgroundColor).toBe(idleStyle.backgroundColor);
  expect(cancelStyle.backgroundColor ?? null).toBeNull();

  await app.press(cancelButton);
  await app.waitFor(idleButton);
  await app.press(idleButton);
  await app.press(confirmButton);
  await app.waitFor("text:Workspace removed");
});

test("the native action menu stays near its trigger and confirms in place", async () => {
  const app = await openSpecimen("DropdownMenu");
  const trigger = app.layout("Workspace actions");
  expect(trigger).not.toBeNull();
  await app.press("Workspace actions");
  await app.waitFor("role:menuitem[Rename]");
  const firstRow = app.layout("role:menuitem[Rename]");
  expect(firstRow).not.toBeNull();
  expect(app.viewStyle("role:menuitem[Rename]")?.cornerRadii).toEqual([8, 8, 8, 8]);
  expect(Math.abs(firstRow!.x - trigger!.x)).toBeLessThan(32);
  await app.press("role:menuitem[Remove workspace]");
  await app.waitFor("remove-inline-confirm");
  await app.press("remove-confirm");
  await app.waitFor("text:Workspace removed");
});

test("the mobile select opens a choice sheet and updates the selected item", async () => {
  const app = await openSpecimen("MobileSelect", 430);
  await app.press("id:demo-mobile-select");
  await app.press("role:button[Remote workspace]");
  await app.waitFor("id:demo-mobile-select");
  expect(app.texts()).toContain("Remote workspace");
});

test("a questionnaire makes a selected custom response editable and requires its value", async () => {
  const app = await openSpecimen("AskUser");
  await app.press("role:radio[Another workspace]");
  await expect(app.press("role:button[Submit]")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await app.type("id:ask-workspace-name", "Test workspace");
  await app.press("role:button[Submit]");
  await app.waitFor("text:Submitted");
});

test("the combobox filters choices and reports the selected value", async () => {
  const app = await openSpecimen("Combobox");
  await app.type("id:demo-combo-query", "Remote");
  await app.press("role:option[Remote workspace]");
  await app.waitFor("text:remote");
});

test("the listbox reports a pressed option", async () => {
  const app = await openSpecimen("Listbox");
  await app.press("role:option[Remote workspace]");
  await app.waitFor("text:Selected remote");
});

const paintFixture = () => open("SurfacePaint.fixture.tsx", { width: 960, height: 800, platform: "macos", reducedMotion: true });
const accent = theme.light["color.accent.default"] + "ff";
const contrast = theme.light["color.action.primary.content"] + "ff";

test("toolbar ink applies to transparent actions and labels, leaving filled and danger colors alone", async () => {
  const app = await paintFixture();
  expect(app.viewStyle("id:tools")?.backgroundColor).toBe(theme.light["color.field.background"] + "ff");
  expect(app.spanStyle("text:Tools").color).toBe(accent);
  expect(app.spanStyle("text:Quiet").color).toBe(accent);
  expect(app.spanStyle("text:Away").color).toBe(accent);
  expect(app.spanStyle("text:In field").color).toBe(contrast);
  await app.hover("Quiet");
  expect(app.spanStyle("text:Quiet").color).toBe(accent);
  expect(app.spanStyle("text:Filled").color).toBe(contrast);
  expect(app.spanStyle("text:Danger").color).toBe(theme.light["color.status.danger.content"] + "ff");
  const outside = app.spanStyle("text:Actions").color;
  await app.press("Change appearance");
  expect(app.spanStyle("text:Quiet").color).toBe(outside);
  expect(app.spanStyle("text:Tools").color === accent).toBe(false);
  expect(app.spanStyle("text:Actions").color).toBe(outside);
});

test("only painted inputs and selectors inherit field ink, including on hover", async () => {
  const app = await paintFixture();
  const standalone = theme.light["color.status.danger.content"] + "ff";
  expect(app.spanStyle("text:Text color >> nth=0").color).toBe(standalone);
  expect(app.spanStyle("text:Caret >> nth=0").color).toBe(standalone);
  for (const [control, label] of [
    ["id:choice", "id:choice >> text:Alpha"],
    ["id:search", "text:Matches"],
    ["id:painted-field", "id:painted-field >> text:Text color"],
    ["id:painted-field", "id:painted-field >> text:Caret"],
  ] as const) {
    expect(app.viewStyle(control)?.backgroundColor).toBe(accent);
    expect(app.spanStyle(label).color).toBe(contrast);
    await app.hover(control);
    expect(app.viewStyle(control)?.backgroundColor).toBe(theme.light["color.field.background"] + "ff");
    expect(app.spanStyle(label).color).toBe(accent);
    await app.hover("Actions");
    expect(app.viewStyle(control)?.backgroundColor).toBe(accent);
    expect(app.spanStyle(label).color).toBe(contrast);
  }
  expect(app.spanStyle("text:Text color >> nth=0").color).toBe(standalone);
});

test("host paint reaches anchored menus, selected text and submenus without changing danger and disabled rows", async () => {
  const app = await paintFixture();
  await app.press("Actions");
  await app.waitFor("role:menuitem[Selected]");
  expect(app.viewStyle("id:dropdown-menu-surface")?.cornerRadii).toEqual([3, 3, 3, 3]);
  expect(app.viewStyle("role:menuitem[First]")?.cornerRadii).toEqual([2, 2, 2, 2]);
  expect(app.spanStyle("text:First").color).toBe(accent);
  expect(app.viewStyle("role:menuitem[Selected]")?.backgroundColor).toBe(accent);
  for (const text of ["Selected", "Hint", "Current"]) expect(app.spanStyle("text:" + text).color).toBe(contrast);
  expect(app.enabled("role:menuitem[Blocked]")).toBe(false);
  expect(app.spanStyle("text:Remove").color).toBe(theme.light["color.status.danger.content"] + "ff");
  await app.press("role:menuitem[More]");
  await app.waitFor("id:dropdown-submenu-surface");
  expect(app.viewStyle("id:dropdown-submenu-surface")?.backgroundColor).toBe(accent);
  expect(app.viewStyle("role:menuitem[Child]")?.cornerRadii).toEqual([2, 2, 2, 2]);
  expect(app.spanStyle("text:Child").color).toBe(contrast);
});

test("segmented and underline tabs paint one moving indicator and matching text on hover and selection", async () => {
  const app = await paintFixture();
  const thumb = "id:segmented-thumb";
  expect(app.viewStyle("label:Interval")?.cornerRadii).toEqual([3, 3, 3, 3]);
  expect(app.viewStyle(thumb)?.cornerRadii).toEqual([2, 2, 2, 2]);
  expect(app.viewStyle(thumb)?.backgroundColor).toBe(accent);
  expect(app.viewStyle("role:tab[Daily]")?.backgroundColor === accent).toBe(false);
  expect(app.viewStyle("id:underline-tabs-indicator")?.backgroundColor).toBe(contrast);
  for (const label of ["Weekly", "Schedule"]) {
    await app.hover(`role:tab[${label}]`);
    expect(app.viewStyle(`role:tab[${label}]`)?.backgroundColor).toBe(theme.light["color.field.background"] + "ff");
    expect(app.spanStyle("text:" + label).color).toBe(accent);
  }
  await app.press("role:tab[Schedule]");
  expect(app.layout(thumb)!.x).toBe(app.layout("role:tab[Weekly]")!.x);
  expect(app.viewStyle("role:tab[Schedule]")?.backgroundColor).toBe(accent);
  for (const label of ["Weekly", "Schedule", "7"]) expect(app.spanStyle("text:" + label).color).toBe(contrast);
  await app.press("role:tab[Deny]");
  expect(app.spanStyle("text:Deny").color).toBe(theme.light["color.status.danger.content"] + "ff");
  expect(app.viewStyle(thumb)?.backgroundColor === accent).toBe(false);
});

test("painted picker, embedded field, tab, badge, toast and dialog keep their native interactions", async () => {
  const app = await paintFixture();
  for (const target of ["id:choice", "id:search", "label:State", "id:message"]) {
    expect(app.viewStyle(target)?.cornerRadii).toEqual([3, 3, 3, 3]);
  }
  expect(app.spanStyle("text:Saved").color).toBe(contrast);
  await app.press("id:choice");
  await app.waitFor("id:select-dropdown-surface");
  expect(app.viewStyle("id:select-dropdown-surface")?.backgroundColor).toBe(accent);
  expect(app.spanStyle("role:option[Alpha] >> text:Alpha").color).toBe(contrast);
  await app.press("role:option[Beta]");
  await app.waitFor("role:tab[Beta]");
  expect(app.accessibility("role:tab[Beta]")?.selected).toBe(true);
  expect(app.viewStyle("role:tab[Beta]")?.backgroundColor).toBe(accent);
  await app.press("Show dialog");
  await app.waitFor("role:dialog[Dialog title]");
  expect(app.viewStyle("role:dialog[Dialog title] >> nth=1")?.backgroundColor).toBe(accent);
  expect(app.spanStyle("text:Dialog title").color).toBe(contrast);
  await app.press("modal-close");
  await app.press("Change appearance");
  expect(app.viewStyle("id:search")!.backgroundColor).toBeUndefined();
  expect(app.accessibility("role:tab[Beta]")?.selected).toBe(true);
});
