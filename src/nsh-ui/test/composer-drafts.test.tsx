import { expect, open, test } from "nsh/test";
import { composerValue, createBackend, fleetDeviceRow, fleetObpHost, fleetSessionRow, openSession } from "./support";
import { captureSessionDraft, forgetComposerDraft, hasComposerDrafts } from "../src/composerDraftStore";

test("navigation guard counts inactive drafts and clears when the last draft is sent", () => {
  const one = captureSessionDraft("test/one");
  const two = captureSessionDraft("test/two");
  expect(hasComposerDrafts()).toBe(false);
  one.update(draft => ({ ...draft, text: "unsent" }));
  two.update(draft => ({ ...draft, text: "draft" }));
  expect(hasComposerDrafts()).toBe(true);
  one.update(draft => ({ ...draft, text: "" }));
  expect(hasComposerDrafts()).toBe(true);
  forgetComposerDraft("test/two");
  expect(hasComposerDrafts()).toBe(false);
});

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };

for (const outcome of ["started", "failed", "interceptor-error"] as const) {
  test(`a delayed MiniApp handoff keeps drafts and pending messages with their owner on swap (${outcome})`, async () => {
    const { backendConnection, installBackendConnection } = await import("../src/bridge");
    const {
      activeSessionId, pendingTurnState, registerMiniAppSendInterceptor, secondarySessionId,
      sendTurn, splitPaneOpen, turnError,
    } = await import("../src/state");
    const { secondaryPendingTurnState, secondaryTurnError, swapSplitPanes } = await import("../src/splitSessionStore");
    const previous = backendConnection();
    const left = activeSessionId(), right = secondarySessionId(), split = splitPaneOpen();
    const sent: unknown[] = [];
    let release!: () => void;
    installBackendConnection({
      kind: "websocket", ready: async () => ({ version: "2.0", platform: "linux", dataDir: null }),
      state: () => "connected", error: () => "", lastSeq: () => null, subscribe: () => () => {},
      invoke: async (command, args) => {
        if (command !== "submit_user_message") return null;
        sent.push(args?.request);
        return { outcome, turnId: "host-turn", error: "Send refused" };
      },
    });
    registerMiniAppSendInterceptor(() => new Promise((resolve, reject) => {
      release = () => outcome === "interceptor-error" ? reject(new Error("MiniApp refused")) : resolve(false);
    }));
    activeSessionId.set("original");
    secondarySessionId.set("other");
    splitPaneOpen.set(true);
    const original = captureSessionDraft("/original");
    const other = captureSessionDraft("/other");
    const draft = (name: string) => ({
      text: name, references: [],
      files: [{ id: name, name: name + ".txt", path: "/repo/" + name + ".txt", source: "file" as const }],
      images: [{ id: name, name: name + ".png", fileSize: 1, mimeType: "image/png", imagePath: "/repo/" + name + ".png" }],
    });
    try {
      original.update(() => draft("First"));
      other.update(() => draft("Unrelated"));
      const pending = sendTurn("First");
      expect(original.read().text).toBe("");
      if (outcome !== "interceptor-error") original.update(() => draft("Next"));
      swapSplitPanes();
      release();
      await pending;
      expect(original.read()).toEqual(draft(outcome === "interceptor-error" ? "First" : "Next"));
      expect(other.read()).toEqual(draft("Unrelated"));
      expect(pendingTurnState()).toBe(null);
      expect(turnError()).toBe("");
      expect(sent).toHaveLength(outcome === "interceptor-error" ? 0 : 1);
      if (sent.length) expect(sent[0]).toMatchObject({ sessionId: "original", text: "First #file:/repo/First.txt" });
      if (outcome === "started") {
        expect(secondaryPendingTurnState()).toMatchObject({ sessionKey: "/original", turnId: "host-turn" });
      } else {
        expect(secondaryPendingTurnState()).toBe(null);
        expect(secondaryTurnError()).toBe(outcome === "failed" ? "Send refused" : "MiniApp refused");
      }
    } finally {
      registerMiniAppSendInterceptor(null);
      if (activeSessionId() === "other") swapSplitPanes();
      pendingTurnState.set(null);
      secondaryPendingTurnState.set(null);
      turnError.set("");
      secondaryTurnError.set("");
      activeSessionId.set(left);
      secondarySessionId.set(right);
      splitPaneOpen.set(split);
      installBackendConnection(previous);
    }
  });
}

test("running a quick action sends only its prompt without consuming the draft", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "Later");
  await app.paste("composer", { uris: ["file:///tmp/later.txt", "file:///tmp/later.png"] });
  await app.waitFor("file-attachment-later.txt");
  await app.waitFor("attachment-preview-attachment-drop-1");
  await app.press("composer-plus");
  await app.press("Actions");
  await app.press("Commit");
  await app.waitUntil(() => backend.actions().includes("submit_user_message"));
  const request = backend.calls.find(call => call.action === "submit_user_message")?.request as { text: string; attachments?: unknown[] };
  expect(request.text).toBe("Commit all current code changes");
  expect(request.attachments ?? []).toEqual([]);
  expect(composerValue(app)).toBe("Later");
  expect(app.shows("file-attachment-later.txt")).toBe(true);
  expect(app.shows("attachment-preview-attachment-drop-1")).toBe(true);
});

function failedSplitTurnBackend() {
  const backend = createBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const call = data as { action?: string; request?: { session_id?: string } };
    if (call.action === "load_session_turns" && call.request?.session_id === "session-2") {
      return { ok: true, value: [{
        id: "turn-failed", timestamp: 1763150000000, status: "error", error: "provider timeout",
        userMessage: { id: "user-2", content: "Retry this" }, modelRounds: [],
      }] };
    }
    return invoke(data);
  };
  return backend;
}

test("retrying a failed turn in a split leaves the next draft's attachments in its composer", async () => {
  const backend = failedSplitTurnBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.press("id:session-split-toggle");
  await app.waitFor("secondary-retry-turn-turn-failed");
  await app.type("secondary-composer", "Next draft");
  await app.paste("secondary-composer", { uris: ["file:///tmp/later.txt"] });
  await app.waitFor("secondary-file-attachment-later.txt");
  await app.press("secondary-retry-turn-turn-failed");
  await app.waitUntil(() => backend.actions().includes("submit_user_message"));
  expect(backend.calls.find(call => call.action === "submit_user_message")?.request)
    .toMatchObject({ sessionId: "session-2", text: "Retry this" });
  expect(composerValue(app, "secondary-composer")).toBe("Next draft");
  expect(app.shows("secondary-file-attachment-later.txt")).toBe(true);
});

test("a retry awaiting MiniApp handoff stays locked across a swap without blocking new messages", async () => {
  const backend = failedSplitTurnBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  const submitted: string[] = [];
  backend.handlers["openbitfun.invoke"] = data => {
    const call = data as { action?: string; request?: { turnId: string; text: string } };
    if (call.action !== "submit_user_message" || !call.request) return invoke(data);
    const { text, turnId } = call.request;
    submitted.push(text);
    if (text === "Retry this") return { ok: false, error: "Retry was refused" };
    return { ok: true, value: { outcome: "queued", turnId } };
  };
  let release!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  let attempts = 0;
  backend.handlers["openbitfun.miniAppSend"] = data => {
    if ((data as { text: string }).text !== "Retry this" || ++attempts !== 1) return false;
    return new Promise(resolve => {
      release = () => resolve(false);
      entered();
    });
  };
  const app = await open("./fixtures/delayedMiniApp.tsx", { ...DESKTOP, clock: {}, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.press("id:session-split-toggle");
  const retry = "retry-turn-turn-failed";
  const first = app.press("secondary-" + retry);
  await Promise.race([waiting, first]);
  expect(attempts).toBe(1);
  const canRepeat = app.shows("secondary-" + retry);
  await app.hover("id:split-divider-proximity-left");
  await app.press("split-divider-swap");
  const canRepeatAfterSwap = app.shows(retry);
  await app.type("composer", "New message");
  await app.press("label:Send");
  expect(submitted).toEqual(["New message"]);
  release();
  await first;
  await app.waitFor("Retry was refused");
  expect(canRepeat).toBe(false);
  expect(canRepeatAfterSwap).toBe(false);
  expect(submitted).toEqual(["New message", "Retry this"]);
  await app.press(retry);
  expect(attempts).toBe(2);
});

test("a retry stays unavailable until its refusal follows the session into the primary pane", async () => {
  const backend = failedSplitTurnBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  let refuse!: () => void;
  let submitted!: () => void;
  const pending = new Promise<void>(resolve => { submitted = resolve; });
  const attempts: unknown[] = [];
  backend.handlers["openbitfun.invoke"] = data => {
    const call = data as { action?: string; request?: unknown };
    if (call.action === "submit_user_message") {
      attempts.push(call.request);
      if (attempts.length === 1) return new Promise(resolve => {
        refuse = () => resolve({ ok: false, error: "Retry was refused" });
        submitted();
      });
    }
    return invoke(data);
  };
  const app = await open("../App.tsx", { ...DESKTOP, clock: {}, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.press("id:session-split-toggle");
  const retry = "retry-turn-turn-failed";
  const press = app.press("secondary-" + retry);
  await Promise.race([pending, press]);
  expect(attempts).toHaveLength(1);
  expect(app.shows("secondary-" + retry)).toBe(false);
  await app.press("session-pane-close-0");
  await app.type("composer", "New draft during retry");
  await app.paste("composer", { uris: ["file:///tmp/next.txt"] });
  expect(app.shows(retry)).toBe(false);
  refuse();
  await press;
  await app.waitFor("Retry was refused");
  expect(app.shows("text:Waiting")).toBe(false);
  await app.press(retry);
  await app.waitUntil(() => attempts.length === 2);
  expect(attempts[1]).toMatchObject({ sessionId: "session-2", text: "Retry this" });
  expect(composerValue(app)).toBe("New draft during retry");
  expect(app.shows("file-attachment-next.txt")).toBe(true);
});

test("composer drafts move with text and attachments through swap, close and reopen", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "First session draft");
  await app.paste("composer", { uris: ["file:///tmp/first.png", "file:///tmp/first.txt"] });
  await app.waitFor("file-attachment-first.txt");
  await app.waitFor("attachment-preview-attachment-drop-1");
  await app.press("id:session-split-toggle");
  await app.waitFor("secondary-composer");
  expect(composerValue(app, "secondary-composer")).toBe("");
  await app.type("secondary-composer", "Second session draft");
  await app.paste("secondary-composer", { uris: ["file:///tmp/second.txt"] });
  await app.waitFor("secondary-file-attachment-second.txt");

  await app.hover("id:split-divider-proximity-left");
  await app.press("split-divider-swap");
  expect(composerValue(app)).toBe("Second session draft");
  expect(composerValue(app, "secondary-composer")).toBe("First session draft");
  await app.waitFor("file-attachment-second.txt");
  await app.waitFor("secondary-file-attachment-first.txt");
  await app.waitFor("secondary-attachment-preview-attachment-drop-1");
  expect(app.shows("secondary-file-attachment-second.txt")).toBe(false);

  await app.press("session-pane-close-1");
  expect(app.shows("secondary-composer")).toBe(false);
  await openSession(app, "NSH skeleton");
  expect(composerValue(app)).toBe("First session draft");
  await app.waitFor("file-attachment-first.txt");
  await app.waitFor("attachment-preview-attachment-drop-1");
  expect(app.shows("file-attachment-second.txt")).toBe(false);
});

test("a late send refusal restores its original draft once, without replacing newer edits", async () => {
  const backend = createBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  const respond: Array<(reply: unknown) => void> = [];
  let onSubmit!: () => void;
  backend.handlers["openbitfun.invoke"] = data => {
    if ((data as { action?: string }).action === "submit_user_message") {
      return new Promise(resolve => {
        respond.push(resolve);
        onSubmit();
      });
    }
    return invoke(data);
  };
  // Both sends deliberately stay pending while we interact. Use the test clock
  // so each intermediate gesture doesn't wait for the host to go idle in real time.
  const app = await open("../App.tsx", { ...DESKTOP, clock: {}, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "Original text");
  await app.paste("composer", { uris: ["file:///tmp/original.txt"] });
  await app.waitFor("file-attachment-original.txt");
  const refuseFirstSend = await sendAndWaitForClear(1);
  await openSession(app, "Terminal migration");
  await app.type("composer", "Other session draft");
  await refuseFirstSend("The original runtime refused the message.");
  expect(composerValue(app)).toBe("Other session draft");
  expect(app.shows("file-attachment-original.txt")).toBe(false);
  await openSession(app, "NSH skeleton");
  expect(composerValue(app)).toBe("Original text");
  await app.waitFor("file-attachment-original.txt");

  const refuseRetry = await sendAndWaitForClear(2);
  await app.type("composer", "Newer draft after the retry");
  await refuseRetry("The retry was refused.");
  expect(composerValue(app)).toBe("Newer draft after the retry");
  expect(app.shows("file-attachment-original.txt")).toBe(false);

  async function sendAndWaitForClear(expectedSubmits: number) {
    // Let press handle the pending submit. A concurrent waitUntil can pick it
    // up and block on the reply that the test sends only after the wait.
    const submitted = new Promise<void>(resolve => { onSubmit = resolve; });
    const press = app.press("Send");
    await Promise.race([submitted, press]);
    expect(respond).toHaveLength(expectedSubmits);
    await app.waitUntil(() => composerValue(app) === "");
    return (error: string) => {
      respond[expectedSubmits - 1]!({ ok: false, error });
      return press;
    };
  }
});

function sameIdFleet(backend: ReturnType<typeof createBackend>) {
  return fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: { revision: 1, full: true, removedDeviceIds: [], devices: [
      fleetDeviceRow("dev-a", "Entry", [{ workspaceId: "ws-a", name: "Entry project", rootPath: "/entry",
        sessions: [fleetSessionRow("dev-a", "ws-a", "shared-id", "Entry session")] }], { isClientDevice: true }),
      fleetDeviceRow("dev-b", "Owner", [{ workspaceId: "ws-b", name: "Owner project", rootPath: "/srv/owner",
        sessions: [fleetSessionRow("dev-b", "ws-b", "shared-id", "Owner session")] }]),
    ] },
  });
}

test("queued and failed receipts follow concurrent split sends across swaps even with identical session ids", async () => {
  const backend = createBackend({ hostQueue: true });
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const call = data as { action?: string; request?: { text?: string; turnId?: string } };
    if (call.action !== "submit_user_message") return invoke(data);
    const turnId = call.request?.turnId;
    return { ok: true, value: call.request?.text === "Entry send"
      ? { outcome: "queued", turnId }
      : { outcome: "failed", turnId, error: "Owner refused" } };
  };
  const host = sameIdFleet(backend);
  const send = host.handlers["openbitfun.obpSend"];
  const held = new Map<string, unknown>();
  host.handlers["openbitfun.obpSend"] = data => {
    const reply = send!(data);
    const request = JSON.parse((data as { frame: string }).frame).params?.args?.request;
    if (request?.command !== "submit_user_message") return reply;
    held.set(request.target, reply);
    return [];
  };
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, platform: "web", host: { handlers: host.handlers } });
  await app.press("label:Entry session");
  await app.press("id:session-split-toggle");
  await app.press("label:Owner session");
  await app.type("composer", "Entry send");
  await app.press("label:Send");
  await app.type("secondary-composer", "Owner send");
  await app.press("secondary-send-turn");
  await app.waitUntil(() => held.size === 2);
  const swap = async () => {
    await app.hover("id:split-divider-proximity-left");
    await app.press("split-divider-swap");
  };
  await swap();
  await app.waitFor("id:primary-session-pane >> text:Owner send");
  await app.host.send("openbitfun.obpFrames", held.get("dev-a"));
  await app.waitFor("id:secondary-session-pane >> text:Waiting", { state: "gone" });
  expect(app.shows("id:primary-session-pane >> text:Waiting")).toBe(true);
  await swap();
  await app.host.send("openbitfun.obpFrames", held.get("dev-b"));
  await app.waitFor("text:Owner refused");
  expect(app.shows("text:Waiting")).toBe(false);
  expect(composerValue(app, "secondary-composer")).toBe("Owner send");
  expect(composerValue(app)).toBe("");
});

test("a delayed long paste stays with its fleet device and workspace when split sessions share an id", async () => {
  const backend = createBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = payload => {
    const action = (payload as { action?: string }).action;
    if (action === "create_directory" || action === "write_file_content") return { ok: true, value: null };
    return invoke(payload);
  };
  const host = sameIdFleet(backend);
  const send = host.handlers["openbitfun.obpSend"];
  let heldWrite: unknown;
  host.handlers["openbitfun.obpSend"] = (data: unknown) => {
    const reply = send!(data);
    const frame = JSON.parse((data as { frame: string }).frame);
    const command = frame.params?.args?.request?.command;
    if (command === "write_file_content") {
      heldWrite = reply;
      return [];
    }
    return reply;
  };
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, platform: "web", host: { handlers: host.handlers } });
  await app.press("label:Entry session");
  await app.type("composer", "Entry draft");
  await app.press("id:session-split-toggle");
  await app.waitFor("id:secondary-session-pane");
  await app.press("label:Owner session");
  await app.type("secondary-composer", "Owner draft");
  const longText = "paste from owner\n".repeat(80);
  const pending = app.paste("secondary-composer", { text: longText });
  await app.waitUntil(() => heldWrite !== undefined);
  const writes = host.fleetCalls.filter(call => ["create_directory", "write_file_content"].includes(call.command));
  expect(writes.map(call => call.target)).toEqual(["dev-b", "dev-b"]);
  expect(writes[1]?.args).toMatchObject({ request: { workspaceId: "ws-b", workspacePath: "/srv/owner", content: longText } });
  await app.hover("id:split-divider-proximity-left");
  await app.press("split-divider-swap");
  await app.host.send("openbitfun.obpFrames", heldWrite);
  await pending;
  expect(composerValue(app)).toBe("Owner draft");
  expect(composerValue(app, "secondary-composer")).toBe("Entry draft");
  const path = (writes[1]!.args.request as { filePath: string }).filePath;
  const name = path.split("/").at(-1)!;
  await app.waitFor(`file-attachment-${name}`);
  expect(app.shows(`secondary-file-attachment-${name}`)).toBe(false);
});
