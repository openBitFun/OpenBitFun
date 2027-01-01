import { expect, open, test, type App } from "nsh/test";
import { composerValue, createBackend, openSession } from "./support";

const stored = "openbitfun:appearance:flowChatWidth";
const left = "id:primary-session-pane-width-left";
const right = "id:primary-session-pane-width-right";
const composer = "id:primary-session-pane >> id:chat-composer-surface";
const pane = "id:primary-session-pane";

function maxWidthWithRail(app: App) {
  const bounds = app.layout(pane)!;
  const rail = app.layout("turn-jump-rail")!;
  const gutter = rail.x + rail.width - bounds.x + 12 + 4;
  return Math.floor(bounds.width - 2 * gutter);
}

function expectHandleSpacing(app: App) {
  const column = app.layout(composer)!;
  const start = app.layout(left)!;
  const end = app.layout(right)!;
  const rail = app.layout("turn-jump-rail")!;
  expect(start.width).toBe(12);
  expect(end.width).toBe(12);
  expect(start.x).toBeGreaterThanOrEqual(rail.x + rail.width);
  expect(column.x - (start.x + start.width)).toBe(4);
  expect(end.x - (column.x + column.width)).toBe(4);
  expect(app.layout("Planned, then edited.")!.x).toBe(column.x);
}

async function session(width = 1600, preferred = 760) {
  const backend = createBackend();
  const app = await open("../App.tsx", {
    width, height: 900, platform: "windows", host: { handlers: backend.handlers },
    storage: { [stored]: String(preferred) },
  });
  await openSession(app, "NSH skeleton");
  await app.waitFor(composer);
  await app.waitFor(right);
  return { app, backend, writes: () => backend.settingsWrites.filter(w => w.path === "appearance.content_width") };
}

test("both edges resize around the session centre, preserving the draft and saving once on release", async () => {
  const { app, writes } = await session();
  await app.type("composer", "Keep this draft");
  const before = app.layout(composer)!;
  const answerX = app.layout("copy-answer-turn-2")!.x;
  expect(before.width).toBe(760);
  expectHandleSpacing(app);
  const initial = writes().length;
  await app.dragAndHold(left, { x: -70 });
  await app.wait(80);
  expect(app.layout(composer)!.width).toBe(900);
  expect(app.layout(composer)!.x).toBe(before.x - 70);
  expect(app.layout("copy-answer-turn-2")!.x).toBe(answerX - 70);
  expectHandleSpacing(app);
  expect(app.storage()[stored]).toBe("760");
  expect(writes().length).toBe(initial);
  await app.drop();
  await app.waitUntil(() => app.storage()[stored] === "900");
  expect(writes().slice(initial).map(w => w.value)).toEqual([900]);
  await app.drag(right, { x: -200 });
  await app.waitUntil(() => app.storage()[stored] === "600");
  expect(app.layout(composer)!.width).toBe(600);
  expect(composerValue(app)).toBe("Keep this draft");
});

test("Escape and a resized pane discard the preview without shrinking the saved preference", async () => {
  const { app } = await session(1600, 1400);
  const max = maxWidthWithRail(app);
  expect(app.layout(composer)!.width).toBe(max);
  expectHandleSpacing(app);
  await app.dragAndHold(right, { x: -60 });
  await app.wait(80);
  expect(app.layout(composer)!.width).toBe(max - 120);
  await app.keyboard.press("Escape");
  await app.drop();
  expect(app.layout(composer)!.width).toBe(max);
  await app.dragAndHold(left, { x: 50 });
  await app.setViewport(660, 900);
  await app.drop();
  await app.waitFor(left, { state: "gone" });
  await app.setViewport(2000, 900);
  await app.waitFor(left);
  expect(app.layout(composer)!.width).toBe(1400);
  expect(app.storage()[stored]).toBe("1400");
});

test("narrow panes give the handle space back to the transcript", async () => {
  const { app } = await session();
  await app.setViewport(1000, 900);
  await app.waitFor(left, { state: "gone" });
  expect(app.layout(composer)!.width).toBe(600);
  await app.setViewport(980, 900);
  expect(app.layout(composer)!.width).toBe(app.layout(pane)!.width - 2 * 42);
  expect(app.storage()[stored]).toBe("760");
});

test("Escape cancels a resize even when a turn starts during the drag", async () => {
  const { app, backend } = await session();
  await app.dragAndHold(right, { x: -60 });
  await app.waitUntil(() => app.layout(composer)?.width === 640);
  backend.setRunningTurn("session-1", "live");
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started", payload: { sessionId: "session-1", turnId: "live" },
  });
  await app.waitFor("label:Stop");
  await app.keyboard.press("escape");
  await app.drop();
  expect(app.layout(composer)!.width).toBe(760);
  expect(backend.actions()).not.toContain("stop_dialog_turn");
});

test("keyboard movement follows the physical edge, with larger steps and Home/End limits", async () => {
  const { app } = await session();
  await app.press(left);
  await app.keyboard.press("left");
  expect(app.layout(composer)!.width).toBe(770);
  await app.press(right);
  await app.keyboard.press("shift+left");
  expect(app.layout(composer)!.width).toBe(720);
  await app.keyboard.press("Home");
  expect(app.layout(composer)!.width).toBe(600);
  await app.keyboard.press("End");
  expect(app.layout(composer)!.width).toBe(maxWidthWithRail(app));
  expectHandleSpacing(app);
});

test("split sessions preview independently and share the saved width", async () => {
  const { app } = await session(2400);
  await app.press("id:session-split-toggle");
  const secondary = "id:secondary-session-pane >> id:chat-composer-surface";
  await app.waitFor(secondary);
  await app.dragAndHold("id:secondary-session-pane-width-left", { x: 40 });
  await app.wait(80);
  expect(app.layout(secondary)!.width).toBe(680);
  expect(app.layout(composer)!.width).toBe(760);
  await app.drop();
  await app.waitUntil(() => app.layout(composer)?.width === 680);
  expect(app.storage()[stored]).toBe("680");
});

test("double-click resets the preference to the appearance default", async () => {
  const { app } = await session(1600, 900);
  await app.press(right);
  await app.press(right);
  expect(app.layout(composer)!.width).toBe(760);
  await app.waitUntil(() => app.storage()[stored] === "760");
});

test("cancelled gestures and losing focus keep the stored width", async () => {
  const { app } = await session();
  await app.touch([{ id: 1, actions: [
    { type: "down", target: left },
    { type: "move", position: { x: 46, y: 120 } },
    { type: "pause", duration: 60 },
  ] }]);
  expect(app.layout(composer)!.width).toBe(680);
  await app.touch([{ id: 1, actions: [{ type: "cancel" }] }]);
  expect(app.layout(composer)!.width).toBe(760);
  await app.dragAndHold(right, { x: 60 });
  await app.setLifecycle("inactive");
  await app.drop();
  await app.setLifecycle("active");
  expect(app.layout(composer)!.width).toBe(760);
  expect(app.storage()[stored]).toBe("760");
});

test("a synced preference wins over an unfinished drag", async () => {
  const { app, backend } = await session();
  await app.dragAndHold(right, { x: 40 });
  await backend.handlers["openbitfun.invoke"]({
    action: "set_config", request: { path: "appearance.content_width", value: 880 },
  });
  await app.host.send("openbitfun.event", {
    event: "account://settings-applied", payload: { keys: ["appearance.content_width"] },
  });
  await app.waitUntil(() => app.storage()[stored] === "880");
  await app.drop();
  expect(app.layout(composer)!.width).toBe(880);
  expect(app.storage()[stored]).toBe("880");
});
