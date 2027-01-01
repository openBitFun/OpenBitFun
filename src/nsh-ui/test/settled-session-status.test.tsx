import { expect, open, test } from "nsh/test";
import { createBackend, openSession } from "./support";

const sourceRow = "id:sidebar-session-source";

async function streamingSession() {
  const source = {
    sessionId: "source", sessionName: "Running chat", workspaceId: "workspace-1",
    messageCount: 0, lastActiveAt: 1763150000000, unreadCompletion: "",
  };
  const backend = createBackend({ sessions: [
    source,
    { sessionId: "other", sessionName: "Other chat", workspaceId: "workspace-1", messageCount: 0 },
  ] });
  const turns: unknown[] = [];
  const invoke = backend.handlers["openbitfun.invoke"]!;
  backend.handlers["openbitfun.invoke"] = data => {
    const args = data as { action?: string; request?: { session_id?: string } };
    if (args.action === "load_session_turns" && args.request?.session_id === source.sessionId) {
      return { ok: true, value: turns, transport: "dev" };
    }
    return invoke(data);
  };
  const app = await open("../App.tsx", {
    width: 1440, height: 900, platform: "macos", host: { handlers: backend.handlers },
  });
  await openSession(app, source.sessionName);
  const send = (event: string, fields: Record<string, unknown>) =>
    app.host.send("openbitfun.event", { event: "agentic://" + event, payload: { sessionId: source.sessionId, ...fields } });
  backend.setRunningTurn(source.sessionId, "turn-a");
  await send("dialog-turn-started", { turnId: "turn-a", userInput: "Run tests" });
  await send("text-chunk", { turnId: "turn-a", roundId: "r1", text: "Partial output" });
  await app.waitFor("Partial output");
  await app.waitFor(sourceRow + " >> label:Working");
  const persist = (receipt: "completed" | "error" | "") => {
    backend.setRunningTurn(source.sessionId, null);
    source.lastActiveAt += 5000;
    source.unreadCompletion = receipt;
    turns.push({
      turnId: "turn-a", status: receipt === "error" ? "error" : "completed", userMessage: { content: "Run tests" },
      modelRounds: [{ id: "r1", textItems: [{ id: "t1", content: "Persisted answer" }] }],
    });
  };
  const seen = () => backend.seenMarks.filter(mark => mark.sessionId === source.sessionId).length;
  return { app, backend, send, persist, seen };
}

test("a matching history event alone releases the background turn and preserves the host's unread receipt", async () => {
  const { app, send, persist, seen } = await streamingSession();
  await openSession(app, "Other chat");
  const before = seen();
  persist("completed");
  await send("session-history-changed", { settledTurnId: "turn-a" });
  await app.waitFor(sourceRow + " >> label:Done");
  expect(seen()).toBe(before);
  expect(app.shows("Persisted answer")).toBe(false);
  await app.press(sourceRow);
  await app.waitFor("Persisted answer");
  expect(app.shows("Partial output")).toBe(false);
  expect(app.shows(sourceRow + " >> label:Done")).toBe(false);
});

for (const receipt of ["error", ""] as const) {
  test(`a background history event respects the host's ${receipt || "empty"} receipt`, async () => {
    const { app, send, persist, seen } = await streamingSession();
    await openSession(app, "Other chat");
    const before = seen();
    persist(receipt);
    await send("session-history-changed", { settledTurnId: "turn-a" });
    await app.waitFor(sourceRow + " >> label:Working", { state: "gone" });
    if (receipt) await app.waitFor(sourceRow + " >> label:Failed");
    expect(app.shows(sourceRow + " >> label:Done")).toBe(false);
    expect(seen()).toBe(before);
  });
}

test("only the current settled turn can replace an on-screen stream when its terminal event was lost", async () => {
  const { app, backend, send, persist } = await streamingSession();
  await send("session-history-changed", {});
  await send("session-history-changed", { settledTurnId: "older-turn" });
  expect(app.shows(sourceRow + " >> label:Working")).toBe(true);
  expect(app.shows("Partial output")).toBe(true);
  persist("");
  await send("session-history-changed", { settled_turn_id: "turn-a" });
  await app.waitFor("Persisted answer");
  expect(app.shows("Partial output")).toBe(false);
  expect(app.shows(sourceRow + " >> label:Working")).toBe(false);
  expect(app.shows(sourceRow + " >> label:Done")).toBe(false);

  backend.setRunningTurn("source", "turn-b");
  await send("dialog-turn-started", { turnId: "turn-b", userInput: "Next question" });
  await send("session-history-changed", { settledTurnId: "turn-a" });
  await send("text-chunk", { turnId: "turn-b", roundId: "r2", text: "Second answer" });
  await app.waitFor("Second answer");
  expect(app.shows(sourceRow + " >> label:Working")).toBe(true);
});
