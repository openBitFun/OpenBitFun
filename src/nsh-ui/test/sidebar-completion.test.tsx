import { expect, open, test } from "nsh/test";
import { createBackend, fleetDeviceRow, fleetObpHost, fleetSessionRow } from "./support";

const DESKTOP = { width: 1440, height: 920, platform: "windows" as const };

async function completeInAnotherWorkspace(fleet: boolean) {
  const initial = 1763000000000;
  const source = { sessionId: "a1", sessionName: "Source chat", workspaceId: "a", messageCount: 1,
    lastActiveAt: initial, unreadCompletion: "" };
  const target = { sessionId: "b1", sessionName: "Other chat", workspaceId: "b", messageCount: 1 };
  const preview = Array.from({ length: 3 }, (_, index) => ({
    sessionId: "recent-" + index, sessionName: "Recent " + index, workspaceId: "a",
  }));
  const backend = createBackend({
    openedWorkspaces: [
      { id: "a", name: "Project A", rootPath: "/a", workspaceKind: "local" },
      { id: "b", name: "Project B", rootPath: "/b", workspaceKind: "local" },
    ],
    currentWorkspaceId: "b",
    sessions: [...(fleet ? preview : []), source, target],
  });
  if (!fleet) {
    // Older stored sessions can omit the owner ID and only carry the raw receipt.
    const invoke = backend.handlers["openbitfun.invoke"]!;
    backend.handlers["openbitfun.invoke"] = data => {
      const answer = invoke(data);
      const call = data as { action: string; request?: { workspace_id?: string } };
      if (call.action === "list_persisted_sessions_page" && call.request?.workspace_id === "a") {
        const page = (answer as { value: { activities?: unknown; sessions: { workspaceId?: string }[] } }).value;
        delete page.activities;
        for (const row of page.sessions) delete row.workspaceId;
      }
      return answer;
    };
  }
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "entry" },
    navigator: { revision: 1, full: true, removedDeviceIds: [], devices: [
      fleetDeviceRow("entry", "Desktop", [{ workspaceId: "b", name: "Project B", rootPath: "/b",
        isHostCurrent: true, sessions: [fleetSessionRow("entry", "b", "b1", target.sessionName)] }], { isClientDevice: true }),
      fleetDeviceRow("peer", "Laptop", [{ workspaceId: "a", name: "Project A", rootPath: "/a",
        sessionTotal: preview.length + 1, sessions: preview.map(row => fleetSessionRow("peer", "a", row.sessionId, row.sessionName)) }]),
    ] },
  });
  const app = await open(fleet ? "./fixtures/obpApp.tsx" : "../App.tsx", {
    ...DESKTOP, host: { handlers: fleet ? host.handlers : backend.handlers },
  });
  let seq = 0;
  const send = (event: string, fields: Record<string, unknown>) => {
    const payload = { sessionId: "a1", ...fields };
    if (!fleet) return app.host.send("openbitfun.event", { event, payload });
    return app.host.send("openbitfun.obpFrames", [JSON.stringify({
      jsonrpc: "2.0", method: "event", params: { seq: ++seq, origin: "peer", event, payload },
    })]);
  };
  const row = "id:sidebar-session-a1";
  const other = "id:sidebar-session-b1";
  await app.waitFor(other);
  if (fleet) await app.press("sidebar-show-more-a");
  await app.waitFor(row);
  await app.press(row);
  await app.waitUntil(() => app.accessibility(row)?.selected === true);
  backend.setRunningTurn("a1", "turn-a");
  await send("agentic://dialog-turn-started", { turnId: "turn-a", userInput: "Run tests" });
  await send("agentic://text-chunk", { turnId: "turn-a", roundId: "r1", text: "Running tests" });
  await app.waitFor("Running tests");
  await app.waitFor(`${row} >> label:Working`);
  await app.press(other);
  await app.waitUntil(() => app.accessibility(other)?.selected === true);
  expect(app.shows(`${row} >> label:Working`)).toBe(true);

  const seen = () => backend.seenMarks.filter(mark => mark.sessionId === "a1").length;
  const before = seen();
  const pageReads = () => backend.calls.filter(call => call.action === "list_persisted_sessions_page" &&
    (call.request as { workspace_id: string }).workspace_id === "a");
  const reads = pageReads().length;
  backend.setRunningTurn("a1", null);
  await send("agentic://dialog-turn-completed", { turnId: "turn-a", success: true });
  // The host only exposes the receipt after the turn has been persisted.
  source.unreadCompletion = "completed";
  source.lastActiveAt = initial + 5000;
  await send("agentic://session-history-changed", { settledTurnId: "turn-a" });
  await app.waitFor(`${row} >> label:Done`);
  expect(app.accessibility(other)?.selected).toBe(true);
  expect(seen()).toBe(before);
  expect(pageReads()).toHaveLength(reads + 1);
  if (fleet) {
    const page = host.fleetCalls.filter(call => call.command === "list_persisted_sessions_page" &&
      (call.args.request as { workspace_id: string }).workspace_id === "a");
    expect(page.at(-1)?.target).toBe("peer");
  }
  await app.press(row);
  await app.waitFor(`${row} >> label:Done`, { state: "gone" });
  await app.waitUntil(() => seen() > before);
  expect(backend.seenMarks.filter(mark => mark.sessionId === "a1").at(-1)?.seenThroughMs).toBe(source.lastActiveAt);
}

test("a background completion refreshes the cached sidebar page of another local workspace", async () => {
  await completeInAnotherWorkspace(false);
});

test("a peer completion refreshes a row loaded via Show more outside the navigator preview", async () => {
  await completeInAnotherWorkspace(true);
});

test("a peer's unread index receipt survives dropping its event stream when switching devices", async () => {
  const backend = createBackend();
  const turns: unknown[] = [];
  const invoke = backend.handlers["openbitfun.invoke"]!;
  backend.handlers["openbitfun.invoke"] = data => {
    const args = data as { action?: string; request?: { session_id?: string } };
    if (args.action === "load_session_turns" && args.request?.session_id === "a1") {
      return { ok: true, value: turns, transport: "dev" };
    }
    return invoke(data);
  };
  const peer = fleetSessionRow("peer", "a", "a1", "Peer chat");
  const nav = { revision: 1, full: true, removedDeviceIds: [], devices: [
    fleetDeviceRow("entry", "Desktop", [{ workspaceId: "b", name: "Project B", rootPath: "/b",
      isHostCurrent: true, sessions: [fleetSessionRow("entry", "b", "b1", "Other chat")] }], { isClientDevice: true }),
    fleetDeviceRow("peer", "Laptop", [{ workspaceId: "a", name: "Project A", rootPath: "/a",
      sessions: [peer, fleetSessionRow("peer", "a", "a2", "Another peer chat")] }]),
  ] };
  const host = fleetObpHost(backend, { fleet: { protocol: 1, cursorState: {}, deviceId: "entry" }, navigator: nav });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  let seq = 0;
  const send = (origin: string, event: string, payload: Record<string, unknown>) =>
    app.host.send("openbitfun.obpFrames", [JSON.stringify({
      jsonrpc: "2.0", method: "event", params: { seq: ++seq, origin, event, payload },
    })]);
  const row = "id:sidebar-session-a1";
  const tab = "id:workbench-session-peer/a1";
  await app.waitFor(row);
  await app.press(row);
  await app.waitUntil(() => app.accessibility(row)?.selected === true);
  backend.setRunningTurn("a1", "turn-a");
  await send("peer", "agentic://dialog-turn-started", { sessionId: "a1", turnId: "turn-a", userInput: "Hello" });
  await send("peer", "agentic://text-chunk", { sessionId: "a1", turnId: "turn-a", roundId: "r1", text: "Still streaming" });
  await app.waitFor("Still streaming");
  await app.waitFor(row + " >> label:Working");
  await app.press("id:sidebar-session-b1");
  await app.waitFor(tab + " >> label:Working");
  backend.setRunningTurn("a1", null);
  turns.push({
    turnId: "turn-a", status: "completed", userMessage: { content: "Hello" },
    modelRounds: [{ id: "r1", textItems: [{ id: "t1", content: "Answer from peer" }] }],
  });
  Object.assign(peer, { unread: true, lastActivityMs: Number(peer.lastActivityMs) + 5000 });
  await send("entry", "fleet://index-changed", { revision: ++nav.revision });
  await app.waitFor(row + " >> label:Done");
  await app.waitFor(tab + " >> label:Done");
  await app.press("id:sidebar-session-a2");
  await app.waitUntil(() => app.accessibility("id:sidebar-session-a2")?.selected === true);
  expect(app.shows(row + " >> label:Done")).toBe(true);
  await app.press(tab);
  await app.waitFor("Answer from peer");
  await app.waitFor("Still streaming", { state: "gone" });
  await app.waitFor(row + " >> label:Done", { state: "gone" });
  await app.waitFor(row + " >> label:Working", { state: "gone" });
});
