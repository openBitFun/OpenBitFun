import { expect, open, test } from "nsh/test";
import { createBackend, fleetDeviceRow, fleetObpHost, fleetSessionRow } from "./support";

async function companion(native: boolean, holdAck = false) {
  const backend = createBackend();
  const main = fleetSessionRow("entry", "workspace-1", "shared", "Main");
  const peer = fleetSessionRow("peer", "workspace-2", "shared", "Chat");
  const navigator = { revision: 1, full: true, removedDeviceIds: [], devices: [
    fleetDeviceRow("entry", "Desktop", [{ workspaceId: "workspace-1", name: "Local", rootPath: "/a",
      isHostCurrent: true, sessions: [main] }], { isClientDevice: true }),
    fleetDeviceRow("peer", "Laptop", [{ workspaceId: "workspace-2", name: "Remote", rootPath: "/b", sessions: [peer] }]),
  ] };
  const host = fleetObpHost(backend, { fleet: { protocol: 1, cursorState: {}, deviceId: "entry" }, navigator });
  const invoke = host.handlers["openbitfun.obpSend"]!;
  let pending: unknown;
  if (holdAck) host.handlers["openbitfun.obpSend"] = data => {
    const result = invoke(data);
    const request = JSON.parse((data as { frame: string }).frame).params?.args?.request;
    if (request?.command !== "mark_session_seen" || request.target !== "peer" || pending) return result;
    pending = result;
    return [];
  };
  const app = await open("./fixtures/companionReadApp.tsx", {
    width: 560, height: 900, platform: native ? "macos" : "web", host: { handlers: host.handlers, params: { native } },
  });
  let seq = 0;
  const send = (origin: string, event: string, payload: Record<string, unknown>) =>
    app.host.send("openbitfun.obpFrames", [JSON.stringify({
      jsonrpc: "2.0", method: "event", params: { seq: ++seq, origin, event, payload },
    })]);
  const settle = async () => {
    for (const row of [main, peer]) Object.assign(row, { unread: true, lastActivityMs: Number(row.lastActivityMs) + 5000 });
    await send("entry", "fleet://index-changed", { revision: ++navigator.revision });
  };
  const seen = () => host.fleetCalls.filter(call => call.command === "mark_session_seen");
  await app.waitFor("Bind");
  await app.press("Bind");
  await app.waitFor("Main idle / Chat idle");
  return { app, backend, host, send, settle, seen, peer, pending: () => pending };
}

for (const native of [false, true]) {
  test(`Stop in the focused ${native ? "native" : "web"} companion acknowledges only its own device`, async () => {
    const { app, backend, host, send, settle, seen, peer } = await companion(native);
    await app.press("Show chat");
    await app.waitFor("id:miniapp-companion-session-scene");
    backend.setRunningTurn("shared", "turn-a");
    await send("peer", "agentic://dialog-turn-started", { sessionId: "shared", turnId: "turn-a", userInput: "Start" });
    await app.waitFor("companion-composer-stop");
    await app.press("companion-composer-stop");
    await app.waitUntil(() => host.fleetCalls.some(call => call.command === "stop_dialog_turn" && call.target === "peer"));
    await settle();
    await app.waitFor("Main done / Chat idle");
    expect(seen().filter(call => call.target === "peer")).toMatchObject([
      { args: { request: { sessionId: "shared", workspaceId: "workspace-2", seenThroughMs: peer.lastActivityMs } } },
    ]);
  });
}

test("the browser shell follows the visible NSH page through focus loss, hiding and return", async () => {
  const { app, seen, settle } = await companion(false);
  await app.press("Show chat");
  await app.waitFor("id:miniapp-companion-session-scene");
  await app.waitFor("active / focused");
  await app.setLifecycle("inactive");
  await settle();
  await app.waitFor("Main done / Chat done");
  expect(app.shows("inactive / blurred")).toBe(true);
  await app.setLifecycle("background");
  await app.waitFor("background / blurred");
  expect(seen().some(call => call.target === "peer")).toBe(false);
  await app.setLifecycle("active");
  await app.waitFor("active / focused");
  await app.waitFor("Main done / Chat idle");
  expect(seen().filter(call => call.target === "peer")).toHaveLength(1);
});

test("a hidden binding and the companion picker keep receipts unread until the conversation is shown", async () => {
  const { app, seen, settle } = await companion(false);
  await settle();
  await app.waitFor("Main done / Chat done");
  expect(seen().some(call => call.target === "peer")).toBe(false);
  await app.press("Show chat");
  await app.waitFor("Main done / Chat idle");
  await app.press("companion-chat-sessions");
  await app.waitFor("companion-session-pick-shared");
  await settle();
  await app.waitFor("Main done / Chat done");
  await app.press("companion-chat-sessions");
  await app.waitFor("Main done / Chat idle");
});

test("an unfocused native companion preserves its receipt until focus returns", async () => {
  const { app, settle } = await companion(true);
  await app.press("Show chat");
  await app.waitFor("id:miniapp-companion-session-scene");
  await app.press("Switch focus");
  await settle();
  await app.waitFor("Main idle / Chat done");
  await app.press("Switch focus");
  await app.waitFor("Main idle / Chat idle");
});

test("a late receipt is not lost behind an older in-flight read acknowledgement", async () => {
  const { app, settle, send, pending } = await companion(false, true);
  await app.press("Show chat");
  await app.waitFor("id:miniapp-companion-session-scene");
  await send("peer", "agentic://dialog-turn-started", { sessionId: "shared", turnId: "turn-a", userInput: "Start" });
  await send("peer", "agentic://dialog-turn-cancelled", { sessionId: "shared", turnId: "turn-a" });
  await app.waitUntil(() => !!pending());
  await settle();
  await app.waitFor("Main done / Chat idle");
  await app.host.send("openbitfun.obpFrames", pending());
  expect(app.shows("Main done / Chat idle")).toBe(true);
});

test("a background web overlay acknowledges the local host's result only after returning", async () => {
  const chat = { sessionId: "peer", workspaceId: "workspace-1", sessionName: "Chat", lastActiveAt: 1788100000000,
    messageCount: 1, unreadCompletion: "" };
  const backend = createBackend({ sessions: [chat, { ...chat, sessionId: "entry", sessionName: "Main" }] });
  const host = fleetObpHost(backend, { fleet: null });
  const app = await open("./fixtures/companionReadApp.tsx", {
    width: 560, height: 900, platform: "web", host: { handlers: host.handlers },
  });
  await app.waitFor("Bind");
  await app.press("Bind");
  await app.press("Show chat");
  await app.waitFor("id:miniapp-companion-session-scene");
  await app.setLifecycle("background");
  chat.unreadCompletion = "interrupted";
  chat.lastActiveAt += 5000;
  await app.host.send("openbitfun.obpFrames", [JSON.stringify({
    jsonrpc: "2.0", method: "event", params: {
      seq: 1, event: "agentic://session-history-changed", payload: { sessionId: "peer" },
    },
  })]);
  await app.waitFor("Main idle / Chat done");
  await app.setLifecycle("active");
  await app.waitFor("Main idle / Chat idle");
  expect(backend.seenMarks).toContainEqual({ sessionId: "peer", seenThroughMs: chat.lastActiveAt });
});
