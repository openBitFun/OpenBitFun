import { expect, open, test } from "nsh/test";
import type { TranscriptTurnView } from "../src/api";
import { composerValue, createBackend, fleetDeviceRow, fleetObpHost, fleetSessionRow } from "./support";

const COMPANION = "id:miniapp-companion-session-scene >> ";
const SPLIT = "id:secondary-session-pane >> ";

async function openCompanion(remote = false) {
  const backend = createBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const { action, request } = data as { action: string; request?: Record<string, unknown> };
    if (action === "load_session_turns" && request?.session_id === "mirror") {
      return { ok: true, value: [{ turnId: "turn-m", status: "completed", userMessage: { content: "Mirror prompt" },
        modelRounds: [{ textItems: [{ id: "t1", content: "Saved answer" }] }] }] };
    }
    if (action === "get_session_transcript_view" && request?.session_id === "shared-id") {
      const companion = request.workspace_id === "companion-workspace";
      const turn: TranscriptTurnView = {
        turnId: "stopped", turnIndex: 0, kind: "user_dialog", status: "cancelled", settled: true,
        user: { id: "request", text: companion ? "Private companion prompt" : "Split prompt", timestampMs: 1 },
        items: [], startTimeMs: 1, assistantTimestampMs: 2,
        recovery: { status: "interrupted", executionGeneration: 7 },
      };
      return { ok: true, value: { sessionId: "shared-id", mode: "full", cursor: null, hasEarlier: false, turns: [turn] } };
    }
    if (action === "recover_interrupted_dialog_turn") return { ok: false, error: "Resume refused" };
    if (action === "submit_user_message") return { ok: false, error: "Retry refused" };
    return invoke(data);
  };
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "entry" },
    navigator: { revision: 1, full: true, removedDeviceIds: [], devices: [
      fleetDeviceRow("entry", "Entry", [{ workspaceId: "workspace-1", name: "Main", rootPath: "/repo", sessions: [
        fleetSessionRow("entry", "workspace-1", "session-1", "Main session"),
        fleetSessionRow("entry", "workspace-1", "shared-id", "Split session"),
      ] }], { isClientDevice: true }),
      fleetDeviceRow("owner", "Owner", [{ workspaceId: "companion-workspace", name: "Companion", rootPath: "/companion",
        kind: remote ? "remote_ssh" : "local",
        sessions: [fleetSessionRow("owner", "companion-workspace", "shared-id", "Companion session")] }]),
    ] },
  });
  // Keep the owner receipt pending so the independent action states are observable.
  const send = host.handlers["openbitfun.obpSend"];
  let receipt: unknown;
  host.handlers["openbitfun.obpSend"] = data => {
    const reply = send!(data);
    const command = JSON.parse((data as { frame: string }).frame).params?.args?.request?.command;
    if (command !== "submit_user_message" && command !== "recover_interrupted_dialog_turn") return reply;
    receipt = reply;
    return [];
  };
  const app = await open("./fixtures/companionSessionApp.tsx", {
    width: 1800, height: 900, platform: "web", host: { handlers: host.handlers },
  });
  await app.waitFor("Open both");
  await app.press("Open both");
  await app.waitFor(COMPANION + "text:Private companion prompt");
  await app.waitFor(SPLIT + "text:Split prompt");
  return {
    app, calls: (command: string) => host.fleetCalls.filter(call => call.command === command),
    release: () => app.host.send("openbitfun.obpFrames", receipt),
  };
}

test("primary and companion share a stream and recover independently of a split using the same round ID", async () => {
  const { app } = await openCompanion();
  await app.press("Mirror session");
  const primary = "id:primary-session-pane >> text:";
  let seq = 0;
  const stream = async (sessionId: string, turnId: string, userInput: string, text: string) => {
    const emit = (event: string, fields: Record<string, string>) =>
      app.host.send("openbitfun.obpFrames", [JSON.stringify({
        jsonrpc: "2.0", method: "event", params: { seq: ++seq, origin: "entry", event,
          payload: { sessionId, turnId, ...fields } },
      })]);
    await emit("agentic://dialog-turn-started", { userInput });
    await emit("agentic://text-chunk", { roundId: "r1", text });
  };
  await stream("shared-id", "turn-s", "Separate pane prompt", "Separate pane response");
  await app.waitFor(SPLIT + "text:Separate pane response");
  await stream("mirror", "turn-m", "Mirror prompt", "Partial answer");
  await app.waitFor(primary + "Partial answer");
  await app.waitFor(COMPANION + "text:Partial answer");
  expect(app.shows(COMPANION + "text:Separate pane response")).toBe(false);
  expect(app.shows(SPLIT + "text:Partial answer")).toBe(false);
  // Both terminal events were lost. The first read clears the shared running turn.
  await app.press("Reload both");
  await app.waitFor(primary + "Saved answer");
  await app.waitFor(COMPANION + "text:Saved answer");
  expect(app.shows("Partial answer")).toBe(false);
  expect(app.shows(SPLIT + "text:Separate pane response")).toBe(true);
});

test("companion retry keeps the split's prompt and drafts on their own devices", async () => {
  const { app, calls, release } = await openCompanion();
  await app.type("secondary-composer", "Next in split");
  await app.type("companion-composer-input", "Next in companion");
  await app.press(COMPANION + "text:Try again");
  await app.waitUntil(() => calls("submit_user_message").length > 0);
  expect(calls("submit_user_message")).toMatchObject([{ target: "owner", args: { request: {
    sessionId: "shared-id", workspaceId: "companion-workspace", text: "Private companion prompt",
  } } }]);
  expect(app.shows(COMPANION + "text:Try again")).toBe(false);
  expect(app.shows(COMPANION + "text:Resume")).toBe(false);
  expect(app.shows(SPLIT + "text:Try again")).toBe(true);
  await release();
  await app.waitFor("text:Main:  | Split:  | Companion: Retry refused");
  await app.waitFor(COMPANION + "text:Try again");
  expect(composerValue(app, "secondary-composer")).toBe("Next in split");
  expect(composerValue(app, "companion-composer-input")).toBe("Next in companion");
});

test("companion recovery resumes the interrupted turn on the companion's owner", async () => {
  const { app, calls, release } = await openCompanion();
  await app.press(COMPANION + "text:Resume");
  await app.waitUntil(() => calls("recover_interrupted_dialog_turn").length > 0);
  expect(calls("recover_interrupted_dialog_turn")).toMatchObject([{ target: "owner", args: { request: {
    sessionId: "shared-id", workspaceId: "companion-workspace", workspacePath: "/companion",
    dialogTurnId: "stopped", executionGeneration: 7,
  } } }]);
  expect(app.shows(COMPANION + "text:Try again")).toBe(false);
  expect(app.shows(SPLIT + "text:Try again")).toBe(true);
  await release();
  await app.waitFor("text:Main:  | Split:  | Companion: Resume refused");
  await app.waitFor(COMPANION + "text:Try again");
});

test("a remote companion cannot inherit the local split's recovery action", async () => {
  const { app } = await openCompanion(true);
  expect(app.shows(COMPANION + "text:Resume")).toBe(false);
  expect(app.shows(SPLIT + "text:Resume")).toBe(true);
});

test("companion permission changes reach only the companion's device and workspace", async () => {
  const { app, calls } = await openCompanion();
  expect(app.shows("text:Focus: 0")).toBe(true);
  await app.press("companion-permission-mode-pill");
  await app.press("permission-mode-ask");
  await app.waitUntil(() => calls("update_session_permission_mode").length > 0);
  expect(calls("update_session_permission_mode")).toMatchObject([{ target: "owner", args: { request: {
    sessionId: "shared-id", workspaceId: "companion-workspace", mode: "ask",
  } } }]);
  expect(app.shows("text:Focus: 0")).toBe(true);
});
