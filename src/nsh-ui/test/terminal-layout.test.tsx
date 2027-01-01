// Terminal split panes and tab groups: the arrangement's rules, and the panel around them.
import { expect, open, test, type App } from "nsh/test";
import {
  detachTerminal, evenShares, flatLayout, layoutFits, movedShares, moveTerminalTab, readTerminalLayout, removeTerminal,
  paneOf, showTerminal, splitTerminal, terminalAfter, terminalDropOver, visibleLayout, withTerminalLabel, type TerminalLayout,
} from "../src/terminalLayout";
import { createBackend, openToolScene } from "./support";

/** `"a b+c | d"`: groups by `|`, tabs by a space, terminals of a tab by `+`. */
const draw = (layout: TerminalLayout) =>
  layout.groups.map(group => group.stacks.map(stack => stack.panes.map(pane => pane.id).join("+")).join(" ")).join(" | ");
const tabs = (...ids: string[]) => visibleLayout({ groups: [] }, ids);

test("terminals split, move between groups and close without disturbing the others", () => {
  let layout = splitTerminal(tabs("a", "b", "c"), "a", "d");
  expect(draw(layout)).toBe("a+d b c");
  expect(layout.focused).toBe("d");
  layout = moveTerminalTab(layout, "b", { kind: "new", beside: "a", side: "after" });
  expect(draw(layout)).toBe("a+d c | b");
  layout = moveTerminalTab(layout, "d", { kind: "into", group: "b", before: "b" });
  expect(draw(layout)).toBe("c | a+d b");
  // The terminal beside a closed one takes over, then the group's last tab, then the group before.
  expect(terminalAfter(layout, "d")).toBe("a");
  layout = removeTerminal(layout, "d");
  expect(draw(layout)).toBe("c | a b");
  expect(terminalAfter(layout, "a")).toBe("b");
  layout = removeTerminal(layout, "a");
  expect(terminalAfter(layout, "b")).toBe("c");
  layout = removeTerminal(layout, "b");
  expect(draw(layout)).toBe("c");
  expect(terminalAfter(layout, "c")).toBe(null);
  expect(draw(detachTerminal(splitTerminal(tabs("a", "b"), "a", "c"), "a"))).toBe("c a b");
});

test("a move that changes nothing is none, and drops follow the thirds of a group", () => {
  const one = tabs("a");
  expect(moveTerminalTab(one, "a", { kind: "new", beside: "a", side: "after" })).toBe(one);
  expect(terminalDropOver(one, "a", "a", 0.9)).toBe(null);
  const two = tabs("a", "b");
  expect(moveTerminalTab(two, "a", { kind: "into", group: "a", before: "b" })).toBe(two);
  expect(terminalDropOver(two, "a", "a", 0.5)).toBe(null);
  expect(terminalDropOver(two, "a", "a", 0.1)).toEqual({ kind: "new", beside: "a", side: "before" });
  const groups = moveTerminalTab(two, "b", { kind: "new", beside: "a", side: "after" });
  // The only tab of a group next to the edge it is already at.
  expect(terminalDropOver(groups, "b", "a", 0.9)).toBe(null);
  expect(terminalDropOver(groups, "b", "a", 0.1)).toEqual({ kind: "new", beside: "a", side: "before" });
  expect(terminalDropOver(groups, "b", "a", 0.5)).toEqual({ kind: "into", group: "a" });
});

test("lines move two neighbours only and keep their smallest size", () => {
  const moved = movedShares([1, 1, 2], 0, 20, 400, 80);
  expect(moved[0]!).toBeCloseTo(1.2);
  expect(moved[1]!).toBeCloseTo(0.8);
  expect(moved[2]!).toBe(2);
  const least = movedShares([1, 1], 0, -900, 400, 80);
  expect(least[0]! / (least[0]! + least[1]!)).toBeCloseTo(0.2);
  expect(movedShares([1, 1], 0, 40, 100, 80)).toEqual([1, 1]);
  expect(evenShares([3, 1, 5], 0)).toEqual([2, 2, 5]);
});

test("a stored arrangement survives malformed parts, missing shells and shells it does not know", () => {
  expect(readTerminalLayout(null)).toBe(null);
  expect(readTerminalLayout({ groups: "x" })).toBe(null);
  const read = readTerminalLayout({
    groups: [
      { share: -2, active: "gone", stacks: [{ panes: [{ id: "a", share: "wide" }, { id: "a" }, { id: 4 }, null], active: "x" }] },
      { stacks: [{ panes: [] }] },
      { share: 3, stacks: [{ panes: [{ id: "b" }, { id: "c", share: 2 }], active: "c" }], later: true },
    ],
    focused: "c", version: 9,
  })!;
  expect(draw(read)).toBe("a | b+c");
  expect(read.groups.map(group => group.share)).toEqual([1, 3]);
  expect(read.focused).toBe("c");
  const visible = visibleLayout(read, ["b", "a", "new"], "b");
  expect(draw(visible)).toBe("a | b new");
  expect(visible.groups[1]!.active).toBe("b");
  expect(draw(flatLayout(read, "b"))).toBe("a b c");
  expect(layoutFits(read, 319)).toBe(false);
  expect(layoutFits(showTerminal(read, "c"), 320)).toBe(true);
  expect(layoutFits(read, 0)).toBe(true);
});

const KEY = "openbitfun.nsh.terminal-layout.v1";
type Backend = ReturnType<typeof createBackend>;
const requests = <T,>(backend: Backend, action: string) =>
  backend.calls.filter(call => call.action === action).map(call => call.request as T);
const output = (app: App, id: string, data: string) => app.host.send("openbitfun.event", {
  event: "terminal_event", payload: { type: "Data", payload: { session_id: id, data } },
});
const shellTitle = (app: App, id: string, title: string) => app.host.send("openbitfun.event", {
  event: "terminal_event", payload: { type: "TitleChanged", payload: { session_id: id, title } },
});

/** `answers` replace the simulated host's for these commands. */
async function openTerminals(
  answers: Record<string, unknown> = {}, storage?: Record<string, string>, options?: Parameters<typeof createBackend>[0],
) {
  const backend = createBackend(options);
  const invoke = backend.handlers["openbitfun.invoke"]!;
  const handlers = { ...backend.handlers, "openbitfun.invoke": (data: unknown) => {
    const action = (data as { action?: string }).action ?? "";
    if (action === "terminal_get" && !(data as { raw?: { sessionId?: string } }).raw?.sessionId) {
      return { ok: false, error: "terminal_get requires a positional sessionId" };
    }
    return Object.hasOwn(answers, action) ? { ok: true, value: answers[action] } : invoke(data);
  } };
  const app = await open("../App.tsx", { platform: "windows", width: 1440, height: 900, host: { handlers }, storage });
  await openToolScene(app, "terminal");
  await app.waitFor("terminal-1 %");
  return { backend, app };
}

test("a split shows both shells, each with its own output, input and size", async () => {
  const { backend, app } = await openTerminals();
  await app.press("terminal-split-1");
  await app.waitFor("terminal-2 %");
  expect(app.count("terminal-1 %")).toBe(1);
  const left = app.layout("id:terminal-pane-terminal-1")!;
  const right = app.layout("id:terminal-pane-terminal-2")!;
  expect(right.x).toBeGreaterThanOrEqual(left.x + left.width - 1);
  expect(Math.abs(left.width - right.width)).toBeLessThan(2);
  await app.waitFor("id:terminal-tab-panes-2");

  await output(app, "terminal-1", "\r\nfrom-one");
  await output(app, "terminal-2", "\r\nfrom-two");
  await app.waitFor("from-one");
  await app.waitFor("from-two");
  expect(app.layout("from-one")!.x).toBeLessThan(right.x);
  expect(app.layout("from-two")!.x).toBeGreaterThanOrEqual(right.x);

  // Both shells are told the narrower grid, not only the one in use.
  const cols = (id: string) => requests<{ sessionId: string; cols: number }>(backend, "terminal_resize")
    .findLast(request => request.sessionId === id)?.cols ?? 0;
  await app.waitUntil(() => cols("terminal-1") > 0 && Math.abs(cols("terminal-1") - cols("terminal-2")) <= 1);

  // An emulator answers its own shell, whichever is in use.
  await output(app, "terminal-1", "\x1b[6n");
  const writes = () => requests<{ sessionId: string; data: string }>(backend, "terminal_write");
  await app.waitUntil(() => writes().some(item => item.sessionId === "terminal-1" && item.data.endsWith("R")));
  expect(writes().some(item => item.sessionId === "terminal-2")).toBe(false);

  // The keyboard goes to the terminal pressed last.
  await app.keyboard.press("b");
  await app.waitUntil(() => writes().some(item => item.sessionId === "terminal-2" && item.data === "b"));
  await app.press("terminal-pane-title-terminal-1");
  await app.keyboard.press("a");
  await app.waitUntil(() => writes().some(item => item.sessionId === "terminal-1" && item.data === "a"));

  // The line between them is dragged; the terminal that gets wider is told.
  const before = cols("terminal-1");
  await app.drag("terminal-pane-handle-1", { x: 150 });
  await app.waitUntil(() => cols("terminal-1") > before);
  expect(app.layout("id:terminal-pane-terminal-1")!.width).toBeGreaterThan(left.width + 100);

  // Closing one leaves the other, and ends only its shell.
  await app.press("terminal-pane-close-terminal-1");
  await app.waitUntil(() => !app.shows("id:terminal-pane-terminal-1"));
  expect(requests<{ sessionId: string }>(backend, "terminal_close").map(item => item.sessionId)).toEqual(["terminal-1"]);
  await app.waitFor("from-two");
  await app.keyboard.press("c");
  await app.waitUntil(() => writes().some(item => item.sessionId === "terminal-2" && item.data === "c"));
});

test("widening a split recovers clipped rows without repeating queries or changing the live title", async () => {
  const { app, backend } = await openTerminals();
  await app.press("terminal-split-1");
  await app.waitFor("terminal-2 %");
  const id = "terminal-1";
  const cols = () => requests<{ sessionId: string; cols: number }>(backend, "terminal_resize")
    .findLast(request => request.sessionId === id)?.cols ?? 0;
  const writes = () => requests<{ sessionId: string; data: string }>(backend, "terminal_write");
  await app.waitUntil(() => cols() > 0);
  await app.press("terminal-pane-title-terminal-1");
  const initial = cols();
  const line = "a".repeat(initial - 8) + "-end";
  await output(app, id, `\r\n${line}\r\n\x1b]2;old title\x07\x1b[6n`);
  await app.waitFor(line);
  await app.waitFor("terminal-tab-old title");
  await app.waitUntil(() => writes().some(write => write.data.endsWith("R")));
  await shellTitle(app, id, "live title");
  await app.waitFor("terminal-tab-live title");
  const before = writes();
  const history = requests(backend, "terminal_get_history");

  await app.drag("terminal-pane-handle-1", { x: -150 });
  await app.waitUntil(() => cols() < initial - 8);
  await app.waitUntil(() => !app.shows(line));
  await output(app, id, "narrow output\r\n\x1b[6");
  await app.waitFor("narrow output");
  await app.drag("terminal-pane-handle-1", { x: 150 });
  await app.waitUntil(() => cols() >= initial - 1);
  await app.waitFor(line);
  await app.waitFor("narrow output");
  await app.waitFor("terminal-tab-live title");
  expect(writes()).toEqual(before);
  expect(requests(backend, "terminal_get_history")).toEqual(history);
  // The query spanning the repaint still receives its one live answer.
  await output(app, id, "n");
  await app.waitUntil(() => writes().length > before.length);
  expect(writes().length).toBe(before.length + 1);
  expect(writes().at(-1)?.data.endsWith("R")).toBe(true);
});

test("a tab with several terminals asks before it closes them all", async () => {
  const { backend, app } = await openTerminals();
  await app.keyboard.press("ctrl+shift+d");
  await app.waitFor("terminal-2 %");
  await app.press("\u00d7");
  await app.waitFor("terminal-close-tab-modal");
  await app.press("terminal-close-tab-cancel");
  expect(requests(backend, "terminal_close")).toEqual([]);
  await app.press("\u00d7");
  await app.press("terminal-close-tab-confirm");
  await app.waitUntil(() => requests(backend, "terminal_close").length === 2);
});

test("tabs move to a new group by menu, back by dragging, and to an edge", async () => {
  const { app } = await openTerminals();
  await app.press("New shell");
  await app.waitFor("terminal-2 %");
  await app.rightClick("terminal-tab-shell 2");
  await app.press("terminal-move-new-group");
  await app.waitFor("id:terminal-group-2");
  await app.waitFor("terminal-1 %");
  await app.waitFor("terminal-2 %");
  const inGroup = (tab: string, group: number) => {
    const at = app.layout(`terminal-tab-${tab}`)!;
    const box = app.layout(`id:terminal-group-${group}`)!;
    return at.x >= box.x && at.x < box.x + box.width;
  };
  expect(inGroup("shell 1", 1)).toBe(true);
  expect(inGroup("shell 2", 2)).toBe(true);
  // Only the last group of the row has the panel's own actions.
  expect(app.count("terminal-compact-menu") + app.count("profiles-toggle")).toBe(1);

  // A new shell joins the group its button is in.
  await app.press("id:terminal-group-1 >> New shell");
  await app.waitFor("terminal-3 %");
  expect(inGroup("shell 3", 1)).toBe(true);

  await app.drag("terminal-tab-shell 3", "terminal-tab-shell 2");
  await app.waitUntil(() => inGroup("shell 3", 2));
  await app.drag("terminal-tab-shell 1", "terminal-tab-shell 2");
  await app.waitUntil(() => !app.shows("id:terminal-group-2"));
  await app.waitFor("terminal-1 %");

  // Near the right end of the terminals a new group is offered, then made.
  const tab = app.layout("terminal-tab-shell 2")!;
  const box = app.layout("id:terminal-group-1")!;
  const edge = { x: box.x + box.width - 40 - (tab.x + tab.width / 2), y: box.y + box.height / 2 - tab.y };
  await app.dragAndHold("terminal-tab-shell 2", edge);
  await app.waitFor("id:terminal-drop-after");
  await app.drop();
  await app.waitFor("id:terminal-group-2");
  expect(inGroup("shell 2", 2)).toBe(true);
  expect(app.shows("id:terminal-drop-after")).toBe(false);
});

test("the arrangement, focus and static labels return with the shells the host still runs", async () => {
  const { app } = await openTerminals();
  await app.press("terminal-split-1");
  await app.waitFor("terminal-2 %");
  await app.press("New shell");
  await app.waitFor("terminal-3 %");
  await app.rightClick("terminal-tab-shell 3");
  await app.press("terminal-rename-tab");
  await app.clear("terminal-rename-input");
  await app.type("terminal-rename-input", "QA Session Name");
  await app.submit("terminal-rename-input");
  await app.rightClick("terminal-tab-QA Session Name");
  await app.press("terminal-move-new-group");
  await app.waitFor("id:terminal-group-2");
  await shellTitle(app, "terminal-2", "private shell title");
  await app.press("terminal-pane-title-terminal-2");
  await app.waitFor("terminal-tab-private shell title");
  await app.waitUntil(() => JSON.parse(app.storage()[KEY] ?? "{}").scopes?.[0]?.[1]?.focused === "terminal-2");
  const stored = app.storage()[KEY]!;
  expect(stored).not.toContain("private shell title");
  const { app: again, backend: after } = await openTerminals({
    terminal_list: ["terminal-1", "terminal-2", "terminal-3"].map(id => ({ id, name: id, status: "Running", workspaceId: "workspace-1" })),
  }, { [KEY]: stored });
  await again.waitFor("id:terminal-group-2");
  await again.waitFor("terminal-tab-QA Session Name");
  await again.waitFor("terminal-tab-shell 2");
  await again.waitFor("shell 1");
  // Terminals never pressed are read too.
  for (const id of ["terminal-1", "terminal-2", "terminal-3"]) await again.waitFor(`${id} %`);
  await again.waitFor("id:terminal-pane-terminal-1");
  await again.keyboard.press("z");
  await again.waitUntil(() => requests<{ sessionId: string; data: string }>(after, "terminal_write")
    .some(item => item.sessionId === "terminal-2" && item.data === "z"));
  await shellTitle(again, "terminal-3", "ignored shell title");
  await shellTitle(again, "terminal-2", "latest shell title");
  await again.waitFor("terminal-tab-latest shell title");
  await again.waitFor("terminal-tab-QA Session Name");
});

test("labels follow their pane through a split and detach", () => {
  const label = { title: "Build log", named: true };
  const layout = withTerminalLabel(tabs("a", "b"), "b", label);
  const split = splitTerminal(layout, "a", "b");
  expect(paneOf(detachTerminal(split, "b"), "b")?.label).toEqual(label);
});

test("a legacy layout uses the host title even if other devices or workspaces remember the same id", async () => {
  const id = "terminal-1";
  const legacy = tabs(id);
  const other = withTerminalLabel(legacy, id, { title: "another scope", named: true });
  const stored = JSON.stringify({ scopes: [
    [JSON.stringify(["local", "workspace-1"]), legacy],
    [JSON.stringify(["peer", "workspace-1"]), other],
    [JSON.stringify(["local", "workspace-2"]), other],
  ] });
  const { app } = await openTerminals({
    terminal_list: [{ id, name: "Host label", workspaceId: "workspace-1", source: "agent" }],
  }, { [KEY]: stored });
  await app.waitFor("terminal-tab-Host label");
  await shellTitle(app, id, "Live label");
  await app.waitFor("terminal-tab-Live label");
});

test("a window too small for the arrangement shows one terminal and keeps it for later", async () => {
  const { app } = await openTerminals();
  await app.press("terminal-split-1");
  await app.waitFor("terminal-2 %");
  await app.setViewport(390, 844);
  await app.waitUntil(() => !app.shows("id:terminal-pane-terminal-1"));
  await app.waitFor("terminal-tab-shell 1");
  await app.waitFor("terminal-tab-shell 2");
  expect(app.shows("terminal-split-1")).toBe(false);
  await app.press("terminal-tab-shell 1");
  await app.waitFor("id:terminal-pane-terminal-1");
  await app.setViewport(1440, 900);
  await app.waitFor("id:terminal-pane-terminal-2");
  await app.waitFor("id:terminal-pane-terminal-1");
});

test("a split starts where the shell is, and a restarted terminal keeps its place", async () => {
  const { app, backend } = await openTerminals({ terminal_get: { id: "terminal-1", cwd: "/srv/project/src" } });
  await app.press("terminal-split-1");
  await app.waitFor("terminal-2 %");
  expect(requests<{ workingDirectory?: string }>(backend, "terminal_create").at(-1)?.workingDirectory).toBe("/srv/project/src");
  await app.host.send("openbitfun.event", {
    event: "terminal_event", payload: { type: "Exit", payload: { session_id: "terminal-1", exit_code: 2 } },
  });
  await app.press("terminal-restart");
  await app.waitFor("terminal-3 %");
  await app.waitUntil(() => !app.shows("id:terminal-pane-terminal-1"));
  await app.waitFor("id:terminal-pane-terminal-2");
  await app.waitFor("id:terminal-tab-panes-2");
});

test("an SSH split only inherits directories on the same SSH connection", async () => {
  for (const connectionId of [undefined, "ssh-other", "ssh-a"]) {
    const { app, backend } = await openTerminals({
      terminal_get: { id: "terminal-1", connectionId, cwd: "/private/nested" },
    }, undefined, {
      openedWorkspaces: [{ id: "workspace-1", name: "SSH", rootPath: "/srv/project", workspaceKind: "remote", connectionId: "ssh-a" }],
    });
    await app.press("terminal-split-1");
    await app.waitFor("terminal-2 %");
    const next = requests<{ workingDirectory?: string }>(backend, "terminal_create").at(-1);
    expect(next?.workingDirectory).toBe(connectionId === "ssh-a" ? "/private/nested" : undefined);
  }
});
