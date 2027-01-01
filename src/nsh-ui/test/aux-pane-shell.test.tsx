// The tools pane's shell: tabs fold into "⋯" one by one, and the pane comes
// back with its tab the way it was left.
import { expect, open, test } from "nsh/test";
import { foldedTools } from "../src/ui/foldingTools";
import { createBackend, openSession, openSessionToolTab } from "./support";

const KEY = "openbitfun.nsh.shell-layout.v1";
const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };
const TABS = ["git", "files", "terminal", "browser", "whiteboard", "space"];

test("tools fold from the end, never the kept one, and only for the room they need", () => {
  const row = { ids: ["a", "b", "c", "d"], widths: { a: 20, b: 20, c: 20, d: 20 }, gap: 2, moreWidth: 10 };
  expect(foldedTools({ ...row, room: 86 })).toEqual([]);
  // One point short: the button that opens the menu needs room as well.
  expect(foldedTools({ ...row, room: 85 })).toEqual(["d"]);
  expect(foldedTools({ ...row, room: 64 })).toEqual(["c", "d"]);
  expect(foldedTools({ ...row, room: 64, keep: "d" })).toEqual(["b", "c"]);
  expect(foldedTools({ ...row, room: 1, keep: "a" })).toEqual(["b", "c", "d"]);
  expect(foldedTools({ ...row, room: 97, moreAlways: true })).toEqual(["d"]);
  expect(foldedTools({ ...row, room: 98, moreAlways: true })).toEqual([]);
  // Unknown room or width: everything stays until it is measured.
  expect(foldedTools({ ...row, room: 0 })).toEqual([]);
  expect(foldedTools({ ...row, room: 10, widths: { a: 20 } })).toEqual([]);
});

test("tabs leave a narrowing pane one by one and return in order", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", {
    ...DESKTOP, host: { handlers: backend.handlers }, storage: { [KEY]: JSON.stringify({ auxPaneWidth: 420, auxPaneTab: "git" }) },
  });
  await openSession(app, "NSH skeleton");
  await app.press("id:session-tools-toggle");
  await app.waitFor("id:aux-pane-header");
  const shown = () => TABS.filter(tab => app.shows(`aux-tab-${tab}`));
  expect(shown()).toEqual(TABS);
  expect(app.shows("id:aux-tab-more")).toBe(false);
  const counts = [shown().length];
  for (let step = 0; step < 6; step += 1) {
    await app.drag("aux-split-handle-right", { x: 20 });
    await app.wait(250);
    counts.push(shown().length);
    expect(shown()).toEqual(TABS.slice(0, shown().length));
    expect(app.shows("id:aux-tab-more")).toBe(shown().length < TABS.length);
  }
  for (let index = 1; index < counts.length; index += 1) {
    expect(counts[index - 1] - counts[index]).toBeGreaterThanOrEqual(0);
    expect(counts[index - 1] - counts[index]).toBeLessThanOrEqual(2);
  }
  expect(counts.at(-1)!).toBeLessThan(TABS.length);
  // A tab chosen from the menu joins the row and stays there.
  await openSessionToolTab(app, "whiteboard");
  await app.waitFor("aux-tab-whiteboard");
  expect(app.accessibility("aux-tab-whiteboard")?.selected).toBe(true);
  await app.drag("aux-split-handle-right", { x: -120 });
  await app.wait(250);
  expect(shown()).toEqual(TABS);
});

test("the pane reopens with its last tab, but not over the conversation on a phone", async () => {
  const first = await open("../App.tsx", { ...DESKTOP, host: { handlers: createBackend().handlers } });
  await openSession(first, "NSH skeleton");
  await openSessionToolTab(first, "terminal");
  await first.waitUntil(() => JSON.parse(first.storage()[KEY] ?? "{}").auxPaneTab === "terminal");
  const stored = first.storage()[KEY];
  expect(JSON.parse(stored)).toMatchObject({ auxPaneOpen: true, auxPaneTab: "terminal" });

  const again = await open("../App.tsx", { ...DESKTOP, host: { handlers: createBackend().handlers }, storage: { [KEY]: stored } });
  await openSession(again, "NSH skeleton");
  await again.waitFor("id:aux-pane-header");
  expect(again.accessibility("aux-tab-terminal")?.selected).toBe(true);
  await again.press("aux-close");
  await again.waitUntil(() => JSON.parse(again.storage()[KEY]).auxPaneOpen === false);

  const phone = await open("../App.tsx", {
    width: 390, height: 844, platform: "ios", host: { handlers: createBackend().handlers }, storage: { [KEY]: stored },
  });
  await phone.waitFor("label:NSH skeleton");
  await phone.press("label:NSH skeleton >> nth=0");
  await phone.waitFor("id:session-tools-toggle");
  expect(phone.shows("id:aux-pane-header")).toBe(false);
  await phone.press("id:session-tools-toggle");
  await phone.waitFor("aux-tab-terminal");
  expect(phone.accessibility("aux-tab-terminal")?.selected).toBe(true);
  await phone.press("aux-close");
  await phone.wait(400);
  // The phone's page is not the wide layout's pane.
  expect(JSON.parse(phone.storage()[KEY]).auxPaneOpen).toBe(true);
});

test("an unknown tab or a malformed field keeps the defaults", async () => {
  const app = await open("../App.tsx", {
    ...DESKTOP, host: { handlers: createBackend().handlers },
    storage: { [KEY]: JSON.stringify({ auxPaneOpen: "yes", auxPaneTab: "later" }) },
  });
  await openSession(app, "NSH skeleton");
  expect(app.shows("id:aux-pane-header")).toBe(false);
  await app.press("id:session-tools-toggle");
  await app.waitFor("id:aux-pane-header");
  expect(app.accessibility("aux-tab-files")?.selected).toBe(true);
});

test("a wide right sheet keeps its tabs and resize handle clear of docked navigation", async () => {
  const app = await open("../App.tsx", {
    ...DESKTOP, width: 960, height: 760,
    host: { handlers: createBackend().handlers },
    storage: { [KEY]: JSON.stringify({ auxPaneWidth: 1200, auxPaneTab: "whiteboard" }) },
  });
  await openSession(app, "NSH skeleton");
  await app.press("id:session-tools-toggle");
  await app.waitFor("aux-sheet-split-handle-right");
  const sidebar = app.layout("id:docked-sidebar")!;
  const handle = app.layout("aux-sheet-split-handle-right")!;
  expect(handle.x).toBeGreaterThanOrEqual(sidebar.x + sidebar.width);
  await app.drag("aux-sheet-split-handle-right", { x: 120 });
  await app.drag("aux-sheet-split-handle-right", { x: -400 });
  await app.press("aux-tab-git");
  expect(app.accessibility("aux-tab-git")?.selected).toBe(true);
  await app.press("aux-pane-sheet-scrim");
  await app.waitFor("id:aux-pane-header", { state: "gone" });
});
