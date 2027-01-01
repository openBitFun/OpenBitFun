import { expect, open, test } from "nsh/test";
import { enUSMessages } from "../src/locales/en-US";
import { composerValue, createBackend, fleetDeviceRow, fleetObpHost, fleetSessionRow, openSession } from "./support";

const desktop = { width: 1440, height: 900, platform: "macos" as const };
const archive = {
  sessionId: "session-archive", sessionName: "Archive review", workspaceId: "workspace-2",
  workspacePath: "/srv/project", workspaceLabel: "Remote project",
  remoteConnectionId: "example-ssh", remoteSshHost: "example",
};

function referenceBackend() {
  const backend = createBackend({ hostQueue: true });
  const lookups: unknown[] = [];
  const base = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const args = data as { action?: string; request?: unknown };
    if (args.action === "search_referenceable_sessions") {
      lookups.push(args.request);
      return { ok: true, transport: "dev", value: [
        archive, { ...archive, sessionId: "session-1", sessionName: "Current session" },
      ] };
    }
    return base(data);
  };
  return { backend, lookups };
}

test("inline @ keyboard navigation keeps the selected result in view", async () => {
  const backend = createBackend();
  const files = Array.from({ length: 9 }, (_, index) => `file-${index}.md`);
  const base = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    if ((data as { action?: string }).action === "explorer_get_children") {
      return { ok: true, value: files.map(name => ({ name, path: `/repo/${name}`, isDirectory: false })) };
    }
    return base(data);
  };
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "Check @");
  await app.waitFor("id:mention-source-files");
  await app.press("id:mention-source-files");
  await app.waitFor("mention-option-file-8.md");

  const expectVisible = (file: string) => {
    const selector = `mention-option-${file}`;
    expect(app.accessibility(selector)?.selected).toBe(true);
    const viewport = app.layout("id:mention-result-list")!;
    const row = app.layout(selector)!;
    expect(row.y).toBeGreaterThanOrEqual(viewport.y - 1);
    expect(row.y + row.height).toBeLessThanOrEqual(viewport.y + viewport.height + 1);
  };
  expectVisible(files[0]);
  for (const file of files.slice(1)) {
    await app.keyboard.press("down");
    expectVisible(file);
  }
  await app.keyboard.press("down");
  expectVisible(files[0]);
  await app.keyboard.press("up");
  expectVisible(files[8]);
  await app.submit("composer");
  await app.waitFor("file-attachment-file-8.md");
  expect(composerValue(app)).toBe("Check ");
  expect(backend.actions()).not.toContain("submit_user_message");
});

test("inline @ Tab and Shift+Tab cycle menu tabs, reveal off-screen tabs, and traverse empty tabs without leaving the composer", async () => {
  const backend = createBackend();
  const base = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const args = data as { action?: string; request?: Record<string, unknown> };
    if (args.action === "explorer_get_children") {
      if (args.request?.path === "/repo/docs") {
        return { ok: true, value: [{ name: "guide.md", path: "/repo/docs/guide.md", isDirectory: false }] };
      }
      return {
        ok: true,
        value: [
          { name: "docs", path: "/repo/docs", isDirectory: true },
          { name: "README.md", path: "/repo/README.md", isDirectory: false },
        ],
      };
    }
    if (args.action === "get_acp_clients") return { ok: true, value: [] };
    if (args.action === "get_mode_skill_configs") return { ok: true, value: { skills: [] } };
    if (args.action === "get_chat_mcp_catalog") return { ok: true, value: { modeRestricted: false, tools: [] } };
    if (args.action === "search_referenceable_sessions") return { ok: true, value: [] };
    return base(data);
  };
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "Check @");
  await app.waitFor("mention-option-docs");

  const expectTabVisible = (id: string) => {
    const selector = `id:mention-source-${id}`;
    expect(app.accessibility(selector)?.selected).toBe(true);
    const strip = app.layout("id:mention-tab-strip")!;
    const tab = app.layout(selector)!;
    expect(tab.x).toBeGreaterThanOrEqual(strip.x - 1);
    expect(tab.x + tab.width).toBeLessThanOrEqual(strip.x + strip.width + 1);
  };

  expectTabVisible("all");
  const expectedOrder = ["folders", "files", "workspaces", "devices", "models", "acp", "skills", "mcp", "sessions", "all"];
  for (const id of expectedOrder) {
    await app.keyboard.press("tab");
    expectTabVisible(id);
  }

  // Shift+Tab cycles backward and wraps around to the last tab.
  await app.keyboard.press("shift+tab");
  expectTabVisible("sessions");
  await app.keyboard.press("shift+tab");
  expectTabVisible("mcp");

  // Wrap back to All, drill into docs/ with ArrowRight, then Tab exits drill-in onto Folders.
  await app.press("id:mention-source-all");
  await app.waitFor("mention-option-docs");
  await app.keyboard.press("right");
  await app.waitFor("mention-option-guide.md");
  expect(app.shows("id:mention-source-all")).toBe(false);
  await app.keyboard.press("tab");
  await app.waitFor("id:mention-source-folders");
  expectTabVisible("folders");

  // Advance to Files, keep typing directly in the focused composer, and attach via Enter.
  await app.keyboard.press("tab");
  expectTabVisible("files");
  await app.waitFor("mention-option-README.md");
  await app.keyboard.press("r");
  await app.keyboard.press("e");
  await app.keyboard.press("a");
  await app.keyboard.press("d");
  expect(composerValue(app)).toBe("Check @read");
  await app.waitFor("mention-option-README.md");
  await app.keyboard.press("enter");
  await app.waitFor("file-attachment-README.md");
  expect(composerValue(app)).toBe("Check ");
  expect(backend.actions()).not.toContain("submit_user_message");
});

test("session references replace inline queries, queue with their locator and stay in their own pane", async () => {
  const { backend, lookups } = referenceBackend();
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Message");
  await app.type("composer", "Compare @arch");
  await app.waitFor("mention-option-Archive review");
  expect(backend.calls.find(call => call.action === "search_files")?.request).toMatchObject({ pattern: "arch" });
  await app.press("id:mention-source-sessions");
  await app.waitFor("mention-option-Archive review");
  expect(lookups.at(-1)).toMatchObject({ query: "arch", limit: 25 });
  expect(app.shows("mention-option-Current session")).toBe(false);
  await app.submit("composer");
  expect(composerValue(app)).toBe("Compare ");
  await app.waitFor("session-reference-Archive review");
  expect(backend.actions()).not.toContain("submit_user_message");

  backend.setRunningTurn("session-1", "turn-live-ref");
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-1", turnId: "turn-live-ref", userInput: "first task" },
  });
  await app.waitFor("first task");
  await app.press("Send");
  await app.waitFor("queued-panel");
  expect(backend.calls.find(call => call.action === "submit_user_message")?.request).toMatchObject({
    sessionId: "session-1", workspaceId: "workspace-1", text: "Compare [session-ref:1]",
    displayText: "Compare @Archive review", sendDuringTurn: "queue",
    userMessageMetadata: {
      sessionReferences: [{ sessionId: archive.sessionId, workspaceId: archive.workspaceId,
        workspacePath: archive.workspacePath, remoteConnectionId: archive.remoteConnectionId }],
      composerPresentation: { version: 1 },
    },
  });
  expect(app.enabled("label:queued-panel >> label:Send now")).toBe(true);
  await app.press("label:queued-panel >> label:Edit");
  await app.waitFor("session-reference-Archive review");
  expect(composerValue(app)).toBe("Compare");

  await app.press("id:session-split-toggle");
  await app.waitFor("secondary-composer-plus");
  await app.press("secondary-composer-plus");
  await app.press("secondary-reference");
  await app.press("id:mention-source-sessions");
  await app.waitFor("mention-option-Archive review");
  expect(lookups.at(-1)).toMatchObject({ limit: 25 });
  await app.press("mention-option-Archive review");
  await app.waitFor("secondary-session-reference-Archive review");
  await app.press("secondary-send-turn");
  expect(backend.calls.filter(call => call.action === "submit_user_message").at(-1)?.request).toMatchObject({
    sessionId: "session-2", text: "[session-ref:1]",
    userMessageMetadata: { sessionReferences: [{ sessionId: archive.sessionId }] },
  });
  await app.waitFor("session-reference-Archive review");
});

async function openHistoricReference() {
  const { backend } = referenceBackend();
  const base = backend.handlers["openbitfun.invoke"];
  const presentation = { version: 1, segments: [
    { kind: "text", text: "Review the earlier decision " },
    { kind: "context", tag: "[session: Archive review]", context: { type: "session-reference", ...archive } },
  ] };
  backend.handlers["openbitfun.invoke"] = data => {
    const args = data as { action?: string; request?: Record<string, unknown> };
    if (args.action === "get_session_transcript_view" && args.request?.session_id === "session-1") {
      return { ok: true, transport: "dev", value: {
        sessionId: "session-1", mode: "full", hasEarlier: false,
        turns: [{
          turnId: "historic-reference", turnIndex: 0, kind: "user_dialog", status: "done", settled: true,
          user: { id: "user-history", text: "Review the earlier decision @Archive review",
            timestampMs: 1763150000000, composerPresentation: presentation },
          items: [], startTimeMs: 1763150000000, assistantTimestampMs: 1763150001000,
        }],
      } };
    }
    return base(data);
  };
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("user-session-reference-Archive review");
  return { app, backend };
}

test("rolling back a saved message restores its session reference without resending", async () => {
  const { app, backend } = await openHistoricReference();
  await app.press("id:message-actions-historic-reference");
  await app.press("Rollback to before this turn");
  await app.press("id:message-history-confirm");
  await app.waitFor("session-reference-Archive review");
  expect(backend.actions()).toContain("rollback_session_to_turn");
  expect(backend.actions()).not.toContain("submit_user_message");
});

test("a persisted transcript reference remains structured when editing and rerunning", async () => {
  const { app, backend } = await openHistoricReference();
  await app.press("id:message-actions-historic-reference");
  await app.press("Edit Message");
  await app.waitFor("rerun-session-reference-Archive review");
  await app.type("rerun-input", " today");
  await app.press("id:message-edit-save");
  await app.press("id:message-history-confirm");
  await app.waitUntil(() => backend.actions().includes("submit_user_message"));
  expect(backend.calls.find(call => call.action === "submit_user_message")?.request).toMatchObject({
    sessionId: "session-1", text: "Review the earlier decision today [session-ref:1]",
    userMessageMetadata: { sessionReferences: [{ sessionId: archive.sessionId, workspacePath: archive.workspacePath }] },
  });
});

test("a queue hydrated from its owner restores an editable session reference", async () => {
  const { backend } = referenceBackend();
  const base = backend.handlers["openbitfun.invoke"];
  let queued = true;
  backend.handlers["openbitfun.invoke"] = data => {
    const args = data as { action?: string; request?: Record<string, unknown> };
    if (args.action === "manage_dialog_queue" && args.request?.sessionId === "session-1") {
      if (args.request.action === "cancel") queued = false;
      return { ok: true, transport: "dev", value: {
        queueEpoch: "owner-queue", revision: queued ? 1 : 2, items: queued ? [{
          turnId: "persisted-followup", status: "queued", displayContent: "Recheck @Archive review",
          composerPresentation: { version: 1, segments: [
            { kind: "text", text: "Recheck " },
            { kind: "context", tag: "[session: Archive review]", context: { type: "session-reference", ...archive } },
          ] },
        }] : [],
      } };
    }
    return base(data);
  };
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("queued-panel");
  await app.press("label:queued-panel >> label:Edit");
  await app.waitFor("session-reference-Archive review");
  expect(composerValue(app)).toBe("Recheck");
  await app.press("remove-session-reference-Archive review");
  await app.press("Send");
  const sent = backend.calls.find(call => call.action === "submit_user_message")?.request as Record<string, unknown>;
  expect(sent.text).toBe("Recheck");
  expect(sent.userMessageMetadata).toBe(undefined);
});

test("a browser controller searches and submits session references on the composing fleet runtime", async () => {
  const { backend } = referenceBackend();
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: {
      revision: 2, full: true, removedDeviceIds: [], totals: { running: 0, waiting: 0, unread: 0 },
      devices: [
        fleetDeviceRow("dev-a", "Entry", [], { isClientDevice: true }),
        fleetDeviceRow("dev-b", "Desktop runtime", [{
          workspaceId: "ws-b", name: "Work tree", rootPath: "/home/b/repo",
          sessions: [fleetSessionRow("dev-b", "ws-b", "s-b1", "Composing on B")],
        }], { hostKind: "desktop", state: "online" }),
      ],
    },
  });
  const app = await open("./fixtures/sessionApp.tsx", { ...desktop, host: { handlers: host.handlers } });
  await app.waitFor("text:ready");
  await app.press("harness-open-session");
  await app.waitFor("text:Composing on B");
  await app.press("composer-plus");
  await app.press("Reference");
  await app.type("mention-query", "arch");
  await app.waitFor("mention-option-Archive review");
  await app.press("mention-option-Archive review");
  await app.waitFor("session-reference-Archive review");
  await app.press("Send");
  const relevant = host.fleetCalls.filter(call =>
    ["search_referenceable_sessions", "submit_user_message"].includes(call.command));
  expect(relevant.map(call => [call.command, call.target])).toEqual([
    ["search_referenceable_sessions", "dev-b"], ["submit_user_message", "dev-b"],
  ]);
  expect(relevant[1].args.request).toMatchObject({
    sessionId: "s-b1", workspaceId: "ws-b", text: "[session-ref:1]",
    userMessageMetadata: { sessionReferences: [{ workspacePath: "/srv/project", remoteConnectionId: "example-ssh" }] },
  });
  expect(host.pageHostCalls).toHaveLength(0);
});

function promptReferenceBackend() {
  const { backend } = referenceBackend();
  const base = backend.handlers["openbitfun.invoke"];
  let catalog: "ready" | "failed" | "unsupported" = "ready";
  backend.handlers["openbitfun.invoke"] = data => {
    const args = data as { action?: string };
    if (args.action === "get_mode_skill_configs") {
      return { ok: true, value: { skills: [
        { name: "release-notes", description: "Build a changelog", selectedForRuntime: true },
        { name: "private-notes", description: "Build a changelog", selectedForRuntime: false },
      ] } };
    }
    if (args.action === "get_chat_mcp_catalog") {
      if (catalog !== "ready") {
        return { ok: false, error: catalog === "unsupported" ? "unknown command: get_chat_mcp_catalog" : "MCP temporarily unavailable" };
      }
      return { ok: true, value: { modeRestricted: false, tools: [
        { name: "docs_manual", serverId: "docs", serverName: 'Team "Docs"', toolName: "manual", description: "Read manuals" },
        { name: "docs_search", serverId: "docs", serverName: 'Team "Docs"', toolName: "search", description: "Search documentation" },
        { name: "build_status", serverId: "build", serverName: "Build service", toolName: "status", description: "Read build results" },
      ] } };
    }
    return base(data);
  };
  return { backend, setCatalog: (value: typeof catalog) => { catalog = value; } };
}

const docsToken = 'MCP "Team \\"Docs\\"" (server: "docs")';

test("a highlighted reference file stays selectable when a delayed source fills the result limit", async () => {
  const { backendConnection, installBackendConnection } = await import("../src/bridge");
  const { closeMention, mentionHits, mentionLoading, mentionSelectedPath, openMention, setMentionQuery } = await import("../src/mentionStore");
  const { activeWorkspaceKey } = await import("../src/state");
  const { effect } = await import("nsh");
  const previous = backendConnection();
  const workspace = activeWorkspaceKey();
  let release!: () => void;
  const slow = new Promise<(typeof archive)[]>(resolve => { release = () => resolve([archive]); });
  const files = Array.from({ length: 24 }, (_, i) => ({ path: "/repo/build-" + String(i).padStart(2, "0") }));
  let requested = false;
  installBackendConnection({ ...previous, async invoke(command) {
    if (command === "search_referenceable_sessions") { requested = true; return slow; }
    if (command === "search_files") return files;
    return [];
  } });
  try {
    activeWorkspaceKey.set({ workspaceId: "ws", deviceId: "" });
    openMention();
    setMentionQuery("build");
    await new Promise<void>(resolve => effect(() => {
      if (mentionHits().length === files.length) resolve();
    }));
    expect(requested).toBe(true);
    expect(mentionLoading()).toBe(true);
    const chosen = mentionHits().at(-1)!.path;
    mentionSelectedPath.set(chosen);
    release();
    await new Promise<void>(resolve => effect(() => { if (!mentionLoading()) resolve(); }));
    expect(mentionHits()).toHaveLength(24);
    expect(mentionHits().some(hit => hit.session?.sessionId === archive.sessionId)).toBe(true);
    expect(mentionHits().some(hit => hit.path === chosen)).toBe(true);
  } finally {
    mentionSelectedPath.set(null);
    closeMention();
    release();
    activeWorkspaceKey.set(workspace);
    installBackendConnection(previous);
  }
});

test("the plus-menu reference picker browses sources and searches all four together", async () => {
  const { backend } = promptReferenceBackend();
  const base = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const args = data as { action?: string; request?: Record<string, unknown> };
    if (args.action === "search_files" && args.request?.pattern === "build") {
      return { ok: true, value: [{ path: "/repo/build.yml", name: "build.yml" }] };
    }
    if (args.action === "search_referenceable_sessions" && args.request?.query === "build") {
      return { ok: true, value: [{ ...archive, sessionName: "Build notes" }] };
    }
    return base(data);
  };
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Message");
  const directoryReads = () => backend.calls.filter(call => call.action === "explorer_get_children").length;
  const baseline = directoryReads();
  await app.press("composer-plus");
  await app.press("Reference");
  await app.waitFor("id:mention-source-images");
  expect(directoryReads()).toBe(baseline);

  await app.keyboard.press("up");
  expect(app.accessibility("id:mention-source-images")?.selected).toBe(true);
  const viewport = app.layout("id:mention-source-list")!;
  const images = app.layout("id:mention-source-images")!;
  expect(images.y + images.height).toBeLessThanOrEqual(viewport.y + viewport.height + 1);
  await app.keyboard.press("down");
  expect(app.accessibility("id:mention-source-files")?.selected).toBe(true);
  expect(app.layout("id:mention-source-files")!.y).toBeGreaterThanOrEqual(viewport.y - 1);

  await app.submit("mention-query");
  await app.waitFor("mention-source-back");
  await app.waitUntil(() => directoryReads() > baseline);
  await app.press("mention-source-back");
  await app.press("id:mention-source-skills");
  await app.waitFor("mention-option-release-notes");
  await app.type("mention-query", "build");
  for (const item of ["build.yml", "Build notes", "release-notes", "Build service"]) {
    await app.waitFor(`mention-option-${item}`);
  }
  expect(app.shows("mention-option-private-notes")).toBe(false);

  await app.clear("mention-query");
  await app.waitFor("mention-option-release-notes");
  expect(app.shows("mention-option-Build service")).toBe(false);
  await app.press("mention-source-back");
  await app.type("mention-query", "build");
  await app.waitFor("mention-option-Build notes");
  await app.press("mention-option-Build notes");
  await app.waitFor("session-reference-Build notes");
  expect(backend.actions()).not.toContain("submit_user_message");

  let pickedImages = false;
  app.onPick(request => {
    pickedImages = request.kind === "images";
    return [{
      name: "build.png", type: "image/png",
      data: Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64")),
    }];
  });
  await app.press("composer-plus");
  await app.press("Reference");
  await app.press("id:mention-source-images");
  await app.waitFor("attachment-thumb-attachment-1");
  expect(pickedImages).toBe(true);
  await app.press("Send");
  expect(backend.calls.find(call => call.action === "submit_user_message")?.request).toMatchObject({
    sessionId: "session-1", text: "[session-ref:1]",
    attachments: [{ mime_type: "image/png", image_name: "build.png" }],
  });
});

test("the composer references an available skill and finds an MCP server by its tool description", async () => {
  const { backend } = promptReferenceBackend();
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Message");
  await app.type("composer", "Summarize @changelog");
  await app.waitFor("mention-option-release-notes");
  expect(app.shows("mention-option-private-notes")).toBe(false);
  await app.press("id:mention-source-skills");
  await app.waitFor("mention-option-release-notes");
  await app.submit("composer");
  await app.waitFor("composer-prompt-reference-skill-release-notes");
  await app.type("composer", "using @manuals");
  await app.waitFor('mention-option-Team "Docs"');
  expect(app.shows("mention-option-Build service")).toBe(false);
  await app.press('mention-option-Team "Docs"');
  await app.waitFor('composer-prompt-reference-mcp-Team "Docs"');
  await app.keyboard.press("shift+enter");
  await app.keyboard.press("o");
  await app.keyboard.press("k");
  await app.keyboard.press("enter");
  expect(backend.calls.find(call => call.action === "submit_user_message")?.request).toMatchObject({
    sessionId: "session-1", text: `Summarize [$release-notes] using ${docsToken} \nok`,
    userMessageMetadata: { composerPresentation: { version: 1, segments: [
      { kind: "text", text: "Summarize " },
      { kind: "inline-token", tokenType: "skill", token: "[$release-notes]", label: "release-notes" },
      { kind: "text", text: ` using ${docsToken} \nok` },
    ] } },
  });
  await app.waitFor('user-prompt-reference-mcp-Team "Docs"');
  await app.waitFor("user-prompt-reference-skill-release-notes");

  await app.press("id:session-split-toggle");
  await app.waitFor("secondary-composer-plus");
  await app.press("secondary-composer-plus");
  await app.press("secondary-reference");
  await app.press("id:mention-source-mcp");
  await app.waitFor("mention-option-Build service");
  await app.press("mention-option-Build service");
  await app.waitFor("secondary-composer-prompt-reference-mcp-Build service");
  expect(composerValue(app)).toBe("");
  await app.press("secondary-send-turn");
  expect(backend.calls.filter(call => call.action === "submit_user_message").at(-1)?.request).toMatchObject({
    sessionId: "session-2", text: 'MCP "Build service" (server: "build")',
  });
});

test("the MCP source distinguishes a retryable read from an older host", async () => {
  const { backend, setCatalog } = promptReferenceBackend();
  setCatalog("failed");
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "@");
  await app.press("id:mention-source-mcp");
  await app.waitFor("Could not load MCP servers.");
  setCatalog("ready");
  await app.press("mention-retry-catalog");
  await app.waitFor('mention-option-Team "Docs"');
  await app.press("mention-option-Build service");
  await app.waitFor("composer-prompt-reference-mcp-Build service");

  setCatalog("unsupported");
  await app.type("composer", "@");
  await app.press("id:mention-source-mcp");
  await app.waitFor("This device does not provide an MCP catalog.");
  expect(app.shows("mention-retry-catalog")).toBe(false);
});

test("prompt capsules copy and paste their original references and can be deleted with the keyboard", async () => {
  const { backend } = promptReferenceBackend();
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "检查 @changelog");
  await app.waitFor("mention-option-release-notes");
  await app.press("mention-option-release-notes");
  await app.waitFor("composer-prompt-reference-skill-release-notes");
  await app.type("composer", "again");
  await app.keyboard.press("mod+a");
  await app.keyboard.press("mod+c");
  expect(app.clipboard()).toBe("检查 [$release-notes] again");
  await app.keyboard.press("mod+x");
  expect(app.shows("composer-prompt-reference-skill-release-notes")).toBe(false);
  await app.paste("composer", { text: `检查 ${docsToken}` });
  await app.waitFor('composer-prompt-reference-mcp-Team "Docs"');
  await app.keyboard.press("end");
  await app.keyboard.press("shift+left");
  await app.keyboard.press("mod+c");
  expect(app.clipboard()).toBe(docsToken);
  await app.keyboard.press("backspace");
  expect(app.shows('composer-prompt-reference-mcp-Team "Docs"')).toBe(false);
  await app.press("Send");
  expect(backend.calls.find(call => call.action === "submit_user_message")?.request).toMatchObject({
    sessionId: "session-1", text: "检查",
  });
});

test("the plus menu inserts a capsule at the current draft selection", async () => {
  const { backend } = promptReferenceBackend();
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.paste("composer", { text: "First [$release-notes] last" });
  await app.waitFor("composer-prompt-reference-skill-release-notes");
  await app.keyboard.press("end");
  await app.keyboard.press("left");
  await app.keyboard.press("left");
  await app.keyboard.press("left");
  await app.keyboard.press("left");
  await app.press("composer-plus");
  await app.press("Reference");
  await app.press("id:mention-source-mcp");
  await app.press("mention-option-Build service");
  await app.waitFor("composer-prompt-reference-mcp-Build service");
  await app.keyboard.press("enter");
  expect(backend.calls.find(call => call.action === "submit_user_message")?.request).toMatchObject({
    sessionId: "session-1", text: 'First [$release-notes] MCP "Build service" (server: "build") last',
  });
});

test("a main-format skill capsule survives owner queue hydration with a shortened display label", async () => {
  const { backend } = promptReferenceBackend();
  const base = backend.handlers["openbitfun.invoke"];
  let queued = true;
  backend.handlers["openbitfun.invoke"] = data => {
    const args = data as { action?: string; request?: Record<string, unknown> };
    if (args.action === "manage_dialog_queue" && args.request?.sessionId === "session-1") {
      if (args.request.action === "cancel") queued = false;
      return { ok: true, value: {
        queueEpoch: "prompt-queue", revision: queued ? 1 : 2, items: queued ? [{
          turnId: "queued-prompt", status: "queued", displayContent: "Check [Skill: Release notes]",
          composerPresentation: { version: 1, segments: [
            { kind: "text", text: "Check " },
            { kind: "inline-token", tokenType: "skill", token: "[$release-notes]", label: "Release notes" },
          ] },
        }] : [],
      } };
    }
    return base(data);
  };
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("queued-prompt-reference-skill-release-notes");
  await app.press("label:queued-panel >> label:Edit");
  await app.waitFor("composer-prompt-reference-skill-release-notes");
  await app.press("Send");
  expect(backend.calls.find(call => call.action === "submit_user_message")?.request).toMatchObject({
    sessionId: "session-1", text: "Check [$release-notes]",
  });
});

test("a saved prompt capsule is restored in Edit and rerun and reuses the owner's prompt", async () => {
  const { backend } = promptReferenceBackend();
  const base = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const args = data as { action?: string; request?: Record<string, unknown> };
    if (args.action === "get_session_transcript_view" && args.request?.session_id === "session-1") {
      return { ok: true, value: {
        sessionId: "session-1", mode: "full", hasEarlier: false,
        turns: [{ turnId: "prompt-history", turnIndex: 0, kind: "user_dialog", status: "done", settled: true,
          user: { id: "prompt-author", text: `Check [Skill: Release notes] with ${docsToken}`, timestampMs: 1763150000000,
            composerPresentation: { version: 1, segments: [
              { kind: "text", text: "Check " },
              { kind: "inline-token", tokenType: "skill", token: "[$release-notes]", label: "Release notes" },
              { kind: "text", text: ` with ${docsToken}` },
            ] } },
          items: [], startTimeMs: 1763150000000, assistantTimestampMs: 1763150001000,
        }],
      } };
    }
    return base(data);
  };
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor('user-prompt-reference-mcp-Team "Docs"');
  await app.waitFor("user-prompt-reference-skill-release-notes");
  await app.press("id:message-actions-prompt-history");
  await app.press("Edit Message");
  await app.waitFor("rerun-prompt-reference-skill-release-notes");
  await app.waitFor('rerun-prompt-reference-mcp-Team "Docs"');
  await app.type("rerun-input", " today");
  await app.press("id:message-edit-save");
  await app.press("id:message-history-confirm");
  await app.waitUntil(() => backend.actions().includes("submit_user_message"));
  expect(backend.calls.find(call => call.action === "submit_user_message")?.request).toMatchObject({
    sessionId: "session-1", text: `Check [$release-notes] with ${docsToken} today`,
  });
});

test("a main-format code snippet is restored from the host queue and retains the frozen selection", async () => {
  const backend = createBackend({ hostQueue: true });
  const base = backend.handlers["openbitfun.invoke"];
  const context = {
    type: "code-snippet", id: "code-from-editor", timestamp: 1763150000000,
    filePath: "/repo/example.ts", fileName: "example.ts", startLine: 4, endLine: 5,
    selectedText: 'const flag = "#file:keep-this-literal";\r\nconst enabled = true;',
    language: "typescript",
  };
  const tag = "#code:example.ts:4-5";
  const presentation = { version: 1, segments: [
    { kind: "text", text: "Review " },
    { kind: "context", context, tag, label: "example.ts:4-5", title: "/repo/example.ts:4-5" },
  ] };
  let queued = true;
  backend.handlers["openbitfun.invoke"] = data => {
    const args = data as { action?: string; request?: Record<string, unknown> };
    if (args.action === "manage_dialog_queue" && args.request?.sessionId === "session-1") {
      if (args.request.action === "cancel") queued = false;
      return { ok: true, value: {
        queueEpoch: "snippet-queue", revision: queued ? 1 : 2, items: queued ? [{
          turnId: "queued-snippet", status: "queued", displayContent: `Review ${tag}`, composerPresentation: presentation,
        }] : [],
      } };
    }
    if (args.action === "get_session_transcript_view" && args.request?.session_id === "session-1") {
      return { ok: true, value: {
        sessionId: "session-1", mode: "full", hasEarlier: false,
        turns: [{ turnId: "snippet-history", turnIndex: 0, kind: "user_dialog", status: "done", settled: true,
          user: { id: "snippet-user", text: `Review ${tag}`, composerPresentation: presentation, timestampMs: 1763150000000 },
          items: [], startTimeMs: 1763150000000, assistantTimestampMs: 1763150001000,
        }],
      } };
    }
    return base(data);
  };
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("user-prompt-reference-code-snippet-example.ts:4-5");
  expect(app.shows("user-file-ref-keep-this-literal")).toBe(false);
  await app.waitFor("queued-prompt-reference-code-snippet-example.ts:4-5");
  await app.press("label:queued-panel >> label:Edit");
  await app.waitFor("composer-prompt-reference-code-snippet-example.ts:4-5");
  await app.press("Send");
  expect(backend.calls.find(call => call.action === "submit_user_message")?.request).toMatchObject({
    sessionId: "session-1", text: `[Code Snippet: /repo/example.ts:4-5]\n\nReview ${tag}`,
    userMessageMetadata: { composerPresentation: presentation },
  });
});

test("main-format Mermaid diagram and node references survive transcript re-editing", async () => {
  const backend = createBackend({ hostQueue: true });
  const base = backend.handlers["openbitfun.invoke"];
  const diagramCode = 'flowchart LR\n  A["\`\`\`"] --> Check';
  const diagram = { id: "diagram-1", timestamp: 1763150000000, type: "mermaid-diagram",
    diagramCode, diagramTitle: "Delivery", diagramType: "flowchart" };
  const node = { id: "node-1", timestamp: 1763150000000, type: "mermaid-node",
    nodeId: "Check", nodeText: "Check", nodeType: "flowchart", diagramTitle: "Delivery", sourceCode: diagramCode };
  const presentation = { version: 1, segments: [
    { kind: "text", text: "Review " },
    { kind: "context", context: diagram, tag: "#mermaid:Delivery", label: "Delivery", title: "Delivery" },
    { kind: "text", text: " at " },
    { kind: "context", context: node, tag: "#chart:Check", label: "Check", title: "Delivery" },
  ] };
  backend.handlers["openbitfun.invoke"] = data => {
    const args = data as { action?: string; request?: Record<string, unknown> };
    if (args.action === "get_session_transcript_view" && args.request?.session_id === "session-1") {
      return { ok: true, value: { sessionId: "session-1", mode: "full", hasEarlier: false,
        turns: [{ turnId: "mermaid-history", turnIndex: 0, kind: "user_dialog", status: "done", settled: true,
          user: { id: "mermaid-user", text: "Review #mermaid:Delivery at #chart:Check",
            composerPresentation: presentation, timestampMs: 1763150000000 },
          items: [], startTimeMs: 1763150000000, assistantTimestampMs: 1763150001000 }] } };
    }
    return base(data);
  };
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("user-prompt-reference-mermaid-diagram-Delivery");
  await app.waitFor("user-prompt-reference-mermaid-node-Check");
  await app.press("id:message-actions-mermaid-history");
  await app.press("Edit Message");
  await app.waitFor("rerun-prompt-reference-mermaid-diagram-Delivery");
  await app.waitFor("rerun-prompt-reference-mermaid-node-Check");
  await app.type("rerun-input", " today");
  await app.press("id:message-edit-save");
  await app.press("id:message-history-confirm");
  await app.waitUntil(() => backend.actions().includes("submit_user_message"));
  expect(backend.calls.find(call => call.action === "submit_user_message")?.request).toMatchObject({
    sessionId: "session-1",
    text: "[Mermaid Diagram: Delivery]\n" + "\`\`\`\`mermaid\n" + diagramCode + "\n\`\`\`\`\n" +
      "[Mermaid Node: Check]\n\nReview #mermaid:Delivery at #chart:Check today",
    userMessageMetadata: { composerPresentation: { ...presentation, segments: [
      ...presentation.segments, { kind: "text", text: " today" },
    ] } },
  });
});

for (const remote of [false, true]) {
  test(`the fleet composer scopes its MCP source to the ${remote ? "remote workspace" : "session owner"}`, async () => {
    const { backend } = promptReferenceBackend();
    const host = fleetObpHost(backend, {
      fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
      navigator: {
        revision: 2, full: true, removedDeviceIds: [], totals: { running: 0, waiting: 0, unread: 0 },
        devices: [
          fleetDeviceRow("dev-a", "Entry", [], { isClientDevice: true }),
          fleetDeviceRow("dev-b", "Desktop runtime", [{
            workspaceId: "ws-b", name: "Work tree", rootPath: "/home/b/repo",
            kind: remote ? "remote_ssh" : "local",
            sessions: [fleetSessionRow("dev-b", "ws-b", "s-b1", "Composing on B")],
          }], { hostKind: "desktop", state: "online" }),
        ],
      },
    });
    const app = await open("./fixtures/sessionApp.tsx", { ...desktop, host: { handlers: host.handlers } });
    await app.waitFor("text:ready");
    await app.press("harness-open-session");
    await app.waitFor("text:Composing on B");
    await app.type("composer", "@");
    if (remote) {
      await app.press("id:mention-source-acp");
      await app.waitFor(enUSMessages["sessions.mentionAcpRemote"]);
      expect(host.fleetCalls.some(call => call.command === "get_acp_clients")).toBe(false);
    }
    await app.press("id:mention-source-mcp");
    // Remote workspaces read the owner's MCP catalog too; the host filters out
    // servers that cannot run there instead of the composer hiding the source.
    await app.waitFor('mention-option-Team "Docs"');
    expect(host.fleetCalls.find(call => call.command === "get_chat_mcp_catalog")).toMatchObject({
      target: "dev-b", args: { request: { modeId: "Standard", workspaceId: "ws-b" } },
    });
    await app.press('mention-option-Team "Docs"');
    await app.press("Send");
    expect(host.fleetCalls.find(call => call.command === "submit_user_message")).toMatchObject({
      target: "dev-b", args: { request: { sessionId: "s-b1", text: docsToken } },
    });
    expect(host.pageHostCalls).toHaveLength(0);
  });
}

test("the composer references workspaces, devices, models, and enabled ACP agents inline", async () => {
  const { backend } = promptReferenceBackend();
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Message");

  await app.type("composer", "Use @");
  await app.press("id:mention-source-workspaces");
  await app.waitFor("mention-option-remote-host");
  await app.press("mention-option-remote-host");
  await app.waitFor("composer-prompt-reference-workspace-remote-host");

  await app.type("composer", "on @");
  await app.press("id:mention-source-devices");
  await app.waitFor("mention-option-This device");
  await app.press("mention-option-This device");
  await app.waitFor("composer-prompt-reference-device-This device");

  await app.type("composer", "with @");
  await app.press("id:mention-source-models");
  await app.waitFor("mention-option-Fast model");
  expect(app.shows("mention-option-Image model")).toBe(false);
  await app.press("mention-option-Fast model");
  await app.waitFor("composer-prompt-reference-model-Fast model");

  await app.type("composer", "via @");
  await app.press("id:mention-source-acp");
  await app.waitFor("mention-option-OpenCode");
  await app.waitFor("label:mention-option-OpenCode >> text:Running");
  expect(app.shows("text:run_opencode_agent")).toBe(false);
  expect(app.shows("mention-option-Codex CLI")).toBe(false);
  await app.press("mention-option-OpenCode");
  await app.waitFor("composer-prompt-reference-acp-OpenCode");

  const expectedText =
    'Use Workspace "remote-host" (id: "workspace-2", path: "/srv/app") ' +
    'on Device "This device" (id: "self") ' +
    'with Model "Fast model" (id: "cfg-fast", model: "fast-small") ' +
    'via ACP "OpenCode" (client: "opencode", tool: "run_opencode_agent")';

  await app.press("Send");
  const sent = backend.calls.find(call => call.action === "submit_user_message")?.request as Record<string, unknown>;
  expect(sent).toMatchObject({ sessionId: "session-1", text: expectedText });
  expect(sent.userMessageMetadata).toBe(undefined);
  await app.waitFor("user-prompt-reference-workspace-remote-host");
  await app.waitFor("user-prompt-reference-device-This device");
  await app.waitFor("user-prompt-reference-model-Fast model");
  await app.waitFor("user-prompt-reference-acp-OpenCode");

  // Unified `@query` search matches across the new sources and supports atomic copy/delete.
  await app.type("composer", "Ask @opencode");
  await app.waitFor("mention-option-OpenCode");
  await app.press("mention-option-OpenCode");
  await app.waitFor("composer-prompt-reference-acp-OpenCode");
  await app.keyboard.press("mod+a");
  await app.keyboard.press("mod+c");
  expect(app.clipboard()).toBe('Ask ACP "OpenCode" (client: "opencode", tool: "run_opencode_agent") ');
  await app.keyboard.press("end");
  await app.keyboard.press("backspace");
  await app.keyboard.press("backspace");
  expect(app.shows("composer-prompt-reference-acp-OpenCode")).toBe(false);
});

test("the composer plus menu opens the ACP picker directly", async () => {
  const { backend } = promptReferenceBackend();
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.press("composer-plus");
  await app.press("composer-acp");
  await app.waitFor("mention-option-OpenCode");
  expect(app.shows("id:mention-acp-models-opencode")).toBe(false);
  await app.press("mention-option-OpenCode");
  await app.waitFor("composer-prompt-reference-acp-OpenCode");
});

const fleetAcp = {
  id: "fleet:dev-cli/opencode", name: "OpenCode", enabled: true,
  deviceName: "Build box", toolName: "acp__fleet_prompt",
};

const localAcpWithModels = {
  id: "opencode", name: "OpenCode", enabled: true, supportsModelSelection: true,
  defaultModelId: "fast", toolName: "acp__opencode__prompt",
};

for (const [supported, connectionId] of [[false, "ssh-dev"], [true, "   "], [true, "ssh-dev"]] as const) {
  const available = supported && !!connectionId.trim();
  test(`SSH ACP checks the entry device's own capability (${supported}) and connection (${!!connectionId.trim()})`, async () => {
    const backend = createBackend({ acpClients: [localAcpWithModels] });
    const host = fleetObpHost(backend, {
      fleet: { protocol: 1, cursorState: {}, deviceId: "dev-b" },
      navigator: { revision: 1, full: true, removedDeviceIds: [], devices: [
        fleetDeviceRow("dev-b", "Entry", [{
          workspaceId: "ws-b", name: "Repo", rootPath: "/repo", kind: "remote_ssh", connectionId,
          connectionName: "Build server", sessions: [fleetSessionRow("dev-b", "ws-b", "s-b1", "SSH session")],
        }], { isClientDevice: true, hostCapabilities: supported ? ["ssh_acp_delegation_v1"] : [] }),
      ] },
    });
    const app = await open("./fixtures/sessionApp.tsx", { ...desktop, host: { handlers: host.handlers } });
    await app.waitFor("text:ready");
    await app.press("harness-open-session");
    await app.waitFor("text:SSH session");
    await app.type("composer", "@");
    await app.press("id:mention-source-acp");
    await app.waitFor(available ? "id:mention-result-list >> text:Build server" : enUSMessages["sessions.mentionAcpRemote"]);
    expect(app.shows("id:refresh-ssh-acp")).toBe(available);
    expect(backend.calls.filter(call => call.action === "get_acp_clients").map(call => call.request))
      .toEqual(available ? [{ forDelegation: true, workspaceId: "ws-b" }] : []);
  });
}

for (const agent of [localAcpWithModels, fleetAcp]) {
  test(`SSH ACP delegates via the workspace owner with a model and effort for ${agent.id}`, async () => {
    const backend = createBackend({ acpClients: [localAcpWithModels, { ...fleetAcp, supportsModelSelection: true }] });
    const base = backend.handlers["openbitfun.invoke"];
    backend.handlers["openbitfun.invoke"] = data => {
      const args = data as { action?: string; request?: { modelId?: string } };
      if (args.action !== "get_acp_delegation_models") return base(data);
      return { ok: true, value: {
        clientId: agent.id, supportsThoughtLevelQuery: true, currentModelId: args.request?.modelId ?? "fast",
        availableModels: [{ id: "review", name: "Review" }],
        thoughtLevel: { type: "select", options: [{ value: "high", name: "High" }] },
      } };
    };
    const host = fleetObpHost(backend, {
      fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
      navigator: { revision: 1, full: true, removedDeviceIds: [], devices: [
        fleetDeviceRow("dev-a", "Entry", [], { isClientDevice: true }),
        fleetDeviceRow("dev-b", "Desktop runtime", [{
          workspaceId: "ws-b", name: "Work tree", rootPath: "/home/b/repo", kind: "remote_ssh",
          connectionName: "Build server", connectionId: "ssh-dev", sshHost: "build.example.com",
          sessions: [fleetSessionRow("dev-b", "ws-b", "s-b1", "Composing on B")],
        }], { hostKind: "cli", hostCapabilities: ["acp_client_host_v1", "ssh_acp_delegation_v1"] }),
      ] },
    });
    const app = await open("./fixtures/sessionApp.tsx", { ...desktop, host: { handlers: host.handlers } });
    await app.waitFor("text:ready");
    await app.press("harness-open-session");
    await app.waitFor("text:Composing on B");
    await app.type("composer", "Check @");
    await app.press("id:mention-source-acp");
    await app.waitFor("id:mention-result-list >> text:Build server");
    expect(app.shows("id:mention-result-list >> text:Build box")).toBe(true);
    expect(app.shows("id:mention-result-list >> text:Desktop runtime")).toBe(false);
    expect(host.fleetCalls.some(call => call.command === "probe_acp_client_requirements")).toBe(false);
    await app.press("id:refresh-ssh-acp");
    await app.waitUntil(() => host.fleetCalls.filter(call => call.command === "get_acp_clients").length === 2);
    expect(host.fleetCalls.find(call => call.command === "probe_acp_client_requirements")).toMatchObject({
      target: "dev-b", args: { request: { remoteConnectionId: "ssh-dev", forceRefresh: true } },
    });
    for (const call of host.fleetCalls.filter(call => call.command === "get_acp_clients")) {
      expect(call).toMatchObject({ target: "dev-b", args: { request: { forDelegation: true, workspaceId: "ws-b" } } });
    }
    await app.press("id:mention-acp-models-" + agent.id);
    await app.waitFor("id:mention-acp-levels-review");
    expect(app.shows("id:refresh-ssh-acp")).toBe(false);
    await app.press("id:mention-acp-levels-review");
    await app.press("mention-option-High");
    await app.waitFor("composer-prompt-reference-acp-OpenCode · review · high");
    expect(host.fleetCalls.filter(call => call.command === "get_acp_delegation_models")
      .map(call => [call.target, call.args.request])).toEqual([
      ["dev-b", { clientId: agent.id, workspaceId: "ws-b" }],
      ["dev-b", { clientId: agent.id, workspaceId: "ws-b", modelId: "review" }],
    ]);
    await app.press("Send");
    expect(host.fleetCalls.find(call => call.command === "submit_user_message")).toMatchObject({
      target: "dev-b", args: { request: {
        text: `Check ACP "OpenCode" (client: "${agent.id}", tool: "${agent.toolName}", model_id: "review", thought_level: "high")`,
      } },
    });
  });
}

test("inline ACP offers keyboard model selection for just one reference and keeps default insertion immediate", async () => {
  const backend = createBackend({ acpClients: [localAcpWithModels] });
  const base = backend.handlers["openbitfun.invoke"];
  const requests: unknown[] = [];
  backend.handlers["openbitfun.invoke"] = data => {
    const args = data as { action?: string; request?: unknown };
    if (args.action === "get_acp_delegation_models") {
      requests.push(args.request);
      return { ok: true, value: { clientId: "opencode", defaultModelId: "fast", availableModels: [
        { id: "fast", name: "Fast" }, { id: "review/v2", name: "Review" },
      ] } };
    }
    return base(data);
  };
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "Check @opencode");
  await app.waitFor("id:mention-acp-models-opencode");
  expect(requests).toHaveLength(0);
  await app.keyboard.press("right");
  await app.waitFor("mention-option-Review");
  expect(requests).toEqual([{ clientId: "opencode", workspaceId: "workspace-1" }]);
  await app.type("composer", "review");
  await app.waitFor("mention-option-Review");
  expect(app.shows("mention-option-Fast")).toBe(false);
  await app.keyboard.press("left");
  await app.waitFor("mention-option-OpenCode");
  expect(composerValue(app)).toBe("Check @opencode");
  await app.keyboard.press("right");
  await app.waitFor("mention-option-Review");
  await app.keyboard.press("down");
  await app.submit("composer");
  await app.waitFor("composer-prompt-reference-acp-OpenCode · review/v2");
  await app.type("composer", "then @");
  await app.press("id:mention-source-acp");
  await app.waitFor("mention-option-OpenCode");
  await app.submit("composer");
  await app.waitFor("composer-prompt-reference-acp-OpenCode");
  await app.press("Send");
  expect(backend.calls.find(call => call.action === "submit_user_message")?.request).toMatchObject({
    text: 'Check ACP "OpenCode" (client: "opencode", tool: "acp__opencode__prompt", model_id: "review/v2") ' +
      'then ACP "OpenCode" (client: "opencode", tool: "acp__opencode__prompt")',
  });
  await app.waitFor("user-prompt-reference-acp-OpenCode · review/v2");
});

test("inline ACP selects the requested model's effort and preserves both choices in the submitted fleet reference", async () => {
  const backend = createBackend({ acpClients: [{ ...fleetAcp, supportsModelSelection: true }] });
  const base = backend.handlers["openbitfun.invoke"];
  const requests: unknown[] = [];
  const clientId = fleetAcp.id;
  backend.handlers["openbitfun.invoke"] = data => {
    const args = data as { action?: string; request?: { modelId?: string } };
    if (args.action !== "get_acp_delegation_models") return base(data);
    requests.push(args.request);
    const model = args.request?.modelId ?? "native";
    return { ok: true, value: {
      clientId, currentModelId: model, supportsThoughtLevelQuery: true,
      availableModels: [{ id: "native", name: "Native" }, { id: "review/v2", name: "Review" }],
      thoughtLevel: { type: "select", currentValue: "low", options: [
        { value: "low", name: "Low" }, ...(model === "native" ? [] : [{ value: "xhigh", name: "Extra high" }]),
      ] },
    } };
  };
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "Check @opencode");
  await app.waitFor(`id:mention-acp-models-${clientId}`);
  await app.keyboard.press("right");
  await app.waitFor("mention-option-Review");
  await app.press("id:mention-acp-levels-native");
  await app.waitFor("mention-option-Low");
  expect(app.shows("mention-option-Extra high")).toBe(false);
  expect(requests).toHaveLength(1);
  await app.keyboard.press("left");
  await app.waitFor("mention-option-Review");
  await app.type("composer", "rev");
  await app.waitFor("id:mention-acp-levels-review/v2");
  await app.keyboard.press("right");
  await app.waitFor("mention-option-Extra high");
  await app.type("composer", "high");
  await app.keyboard.press("left");
  await app.waitFor("mention-option-Review");
  expect(composerValue(app)).toBe("Check @opencoderev");
  await app.keyboard.press("right");
  await app.waitFor("mention-option-Extra high");
  await app.keyboard.press("down");
  await app.submit("composer");
  await app.waitFor("composer-prompt-reference-acp-OpenCode · review/v2 · xhigh");
  expect(requests).toEqual([{ clientId, workspaceId: "workspace-1" },
    { clientId, workspaceId: "workspace-1", modelId: "review/v2" }]);
  await app.press("Send");
  expect(backend.calls.find(call => call.action === "submit_user_message")?.request).toMatchObject({
    text: 'Check ACP "OpenCode" (client: "fleet:dev-cli/opencode", tool: "acp__fleet_prompt", model_id: "review/v2", thought_level: "xhigh")',
  });
  await app.waitFor("user-prompt-reference-acp-OpenCode · review/v2 · xhigh");
});

test("ACP effort lookup can fail, retry, or return no levels without blocking model-only insertion", async () => {
  const backend = createBackend({ acpClients: [localAcpWithModels] });
  const base = backend.handlers["openbitfun.invoke"];
  let failed = false;
  backend.handlers["openbitfun.invoke"] = data => {
    const args = data as { action?: string; request?: { modelId?: string } };
    if (args.action !== "get_acp_delegation_models") return base(data);
    if (args.request?.modelId && !failed) {
      failed = true;
      return { ok: false, error: "timeout" };
    }
    return { ok: true, value: { clientId: "opencode", supportsThoughtLevelQuery: true,
      currentModelId: args.request?.modelId ?? "native",
      availableModels: [{ id: "native", name: "Native" }, { id: "fast", name: "Fast" }] } };
  };
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "Ask @");
  await app.press("id:mention-source-acp");
  await app.press("id:mention-acp-models-opencode");
  await app.waitFor("mention-option-Native");
  expect(app.shows("id:mention-acp-levels-native")).toBe(false);
  await app.press("id:mention-acp-levels-fast");
  await app.waitFor(enUSMessages["sessions.mentionAcpLevelsFailed"]);
  await app.press("mention-retry-catalog");
  await app.waitFor(enUSMessages["sessions.mentionAcpLevelsEmpty"]);
  await app.press("mention-acp-models-back");
  await app.waitFor("mention-option-Fast");
  await app.press("mention-option-Fast");
  await app.waitFor("composer-prompt-reference-acp-OpenCode · fast");
  expect(composerValue(app)).toContain('model_id: "fast")');
});

test("the plus ACP picker searches models within the selected client and keeps quoted ids intact", async () => {
  const backend = createBackend({ acpClients: [localAcpWithModels] });
  const base = backend.handlers["openbitfun.invoke"];
  let reads = 0;
  const modelId = 'provider/model "large"';
  backend.handlers["openbitfun.invoke"] = data => {
    if ((data as { action?: string }).action === "get_acp_delegation_models") {
      reads++;
      return { ok: true, value: { clientId: "opencode", availableModels: [
        { id: "fast", name: "Fast" }, { id: modelId, name: "Reasoning" },
      ] } };
    }
    return base(data);
  };
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.press("composer-plus");
  await app.press("composer-acp");
  await app.type("mention-query", "opencode");
  await app.waitFor("id:mention-acp-models-opencode");
  await app.press("id:mention-acp-models-opencode");
  await app.waitFor("mention-option-Fast");
  await app.type("mention-query", "large");
  await app.waitFor("mention-option-Reasoning");
  expect(app.shows("mention-option-Fast")).toBe(false);
  expect(reads).toBe(1);
  await app.press("mention-option-Reasoning");
  await app.waitFor(`composer-prompt-reference-acp-OpenCode · ${modelId}`);
  await app.press("Send");
  expect(backend.calls.find(call => call.action === "submit_user_message")?.request).toMatchObject({
    text: `ACP "OpenCode" (client: "opencode", tool: "acp__opencode__prompt", model_id: ${JSON.stringify(modelId)})`,
  });
});

test("a late model reply cannot replace choices for another ACP client with the same name", async () => {
  const { backendConnection, installBackendConnection } = await import("../src/bridge");
  const { browseMentionAcpModels, closeMention, leaveMentionAcpModels, mentionHits, mentionLoading, openMention } =
    await import("../src/mentionStore");
  const { effect } = await import("nsh");
  const previous = backendConnection();
  const idle = () => new Promise<void>(resolve => effect(() => { if (!mentionLoading()) resolve(); }));
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  let count = 0;
  installBackendConnection({ ...previous, async invoke(command) {
    if (command === "get_acp_clients") return [localAcpWithModels, { ...fleetAcp, supportsModelSelection: true }];
    if (command === "get_acp_delegation_models") {
      if (++count === 1) {
        await slow;
        return { clientId: "opencode", availableModels: [{ id: "late", name: "Late" }] };
      }
      return { clientId: fleetAcp.id, availableModels: [{ id: "wanted", name: "Wanted" }] };
    }
    return [];
  } });
  try {
    openMention(undefined, "acp");
    await idle();
    browseMentionAcpModels(mentionHits()[0]!);
    expect(mentionLoading()).toBe(true);
    leaveMentionAcpModels();
    await idle();
    browseMentionAcpModels(mentionHits()[1]!);
    await idle();
    release();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(mentionHits().map(hit => hit.name)).toEqual(["Wanted"]);
    expect(mentionHits()[0]?.prompt?.token).toContain('client: "fleet:dev-cli/opencode"');
  } finally {
    closeMention();
    release();
    installBackendConnection(previous);
  }
});

test("the ACP model list handles unavailable agents, retries and empty options without changing the draft", async () => {
  const backend = createBackend({ acpClients: [localAcpWithModels] });
  const base = backend.handlers["openbitfun.invoke"];
  let state: "failed" | "empty" | "unsupported" = "failed";
  backend.handlers["openbitfun.invoke"] = data => {
    if ((data as { action?: string }).action === "get_acp_delegation_models") {
      return state === "empty"
        ? { ok: true, value: { clientId: "opencode", availableModels: [] } }
        : { ok: false, error: state === "failed" ? "timeout" : "unknown command: get_acp_delegation_models" };
    }
    return base(data);
  };
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "Ask @");
  await app.press("id:mention-source-acp");
  await app.press("id:mention-acp-models-opencode");
  await app.waitFor(enUSMessages["sessions.mentionAcpModelsFailed"]);
  state = "empty";
  await app.press("mention-retry-catalog");
  await app.waitFor(enUSMessages["sessions.mentionAcpModelsEmpty"]);
  await app.submit("composer");
  expect(backend.actions()).not.toContain("submit_user_message");
  expect(composerValue(app)).toBe("Ask @");
  await app.press("mention-acp-models-back");
  await app.press("mention-option-OpenCode");
  await app.waitFor("composer-prompt-reference-acp-OpenCode");
  state = "unsupported";
  await app.press("composer-plus");
  await app.press("composer-acp");
  await app.press("id:mention-acp-models-opencode");
  await app.waitFor(enUSMessages["sessions.mentionAcpModelsUnavailable"]);
  expect(app.shows("mention-retry-catalog")).toBe(false);
});

test("the ACP shortcut distinguishes same-name agents and searches by device without changing the inserted name", async () => {
  const backend = createBackend({ acpClients: [
    { id: "opencode", name: "OpenCode", enabled: true, toolName: "acp__opencode__prompt", showDevice: true },
    { ...fleetAcp, showDevice: true },
    { id: "hidden", name: "Main only", enabled: true, subagent: { enabled: false } },
  ] });
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.press("composer-plus");
  await app.press("composer-acp");
  await app.waitFor("id:mention-result-list >> text:Build box");
  expect(app.count("label:mention-option-OpenCode")).toBe(2);
  expect(app.shows("id:mention-result-list >> text:This device")).toBe(true);
  expect(app.shows("mention-option-Main only")).toBe(false);
  expect(app.shows("id:mention-result-list >> text:acp__fleet_prompt")).toBe(false);
  await app.type("mention-query", "Build box");
  await app.waitUntil(() => app.count("label:mention-option-OpenCode") === 1);
  await app.press("mention-option-OpenCode");
  await app.waitFor("composer-prompt-reference-acp-OpenCode");
  await app.press("Send");
  expect(backend.calls.find(call => call.action === "submit_user_message")?.request).toMatchObject({
    text: 'ACP "OpenCode" (client: "fleet:dev-cli/opencode", tool: "acp__fleet_prompt")',
  });
});

test("the narrow ACP picker keeps a long device name below its agent and clear of the model action", async () => {
  const peer = {
    ...fleetAcp, name: "Antigravity CLI", deviceName: "Build workstation with a long name", supportsModelSelection: true,
  };
  const backend = createBackend({ acpClients: [peer] });
  const app = await open("../App.tsx", {
    width: 320, height: 800, platform: "ios", colorScheme: "dark", host: { handlers: backend.handlers },
  });
  await openSession(app, "NSH skeleton");
  await app.press("composer-plus");
  await app.press("composer-acp");
  const row = "label:mention-option-" + peer.name;
  await app.waitFor(row);
  const name = app.layout(row + " >> text:" + peer.name)!;
  const device = app.layout(row + " >> text:" + peer.deviceName)!;
  const action = app.layout("id:mention-acp-models-" + peer.id)!;
  expect(device.y).toBeGreaterThanOrEqual(name.y + name.height);
  expect(device.width).toBeGreaterThan(0);
  expect(Math.max(device.x + device.width, name.x + name.width)).toBeLessThan(action.x);
  await app.press(row);
  await app.waitFor("composer-prompt-reference-acp-" + peer.name);
});

test("an empty ACP catalog and a search with no matches have different guidance", async () => {
  const backend = createBackend({ acpClients: [] });
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "@");
  await app.press("id:mention-source-acp");
  await app.waitFor(enUSMessages["sessions.mentionAcpEmpty"]);
  await app.type("composer", "zzmissing");
  await app.waitFor("No references match “zzmissing”");
  expect(app.shows(enUSMessages["sessions.mentionAcpEmpty"])).toBe(false);
});

test("model and ACP mention sources distinguish retryable errors from unavailable hosts", async () => {
  const { backend } = promptReferenceBackend();
  const base = backend.handlers["openbitfun.invoke"];
  let modelState: "ready" | "failed" | "unsupported" = "failed";
  let acpState: "ready" | "failed" | "unsupported" = "failed";
  backend.handlers["openbitfun.invoke"] = data => {
    const args = data as { action?: string };
    if (args.action === "get_ai_model_catalog" && modelState !== "ready") {
      return {
        ok: false,
        error: modelState === "unsupported" ? "unknown command: get_ai_model_catalog" : "Model catalog timeout",
      };
    }
    if (args.action === "get_acp_clients" && acpState !== "ready") {
      return {
        ok: false,
        error: acpState === "unsupported" ? "ACP client service not initialized" : "ACP daemon busy",
      };
    }
    return base(data);
  };
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");

  await app.type("composer", "@");
  await app.press("id:mention-source-models");
  await app.waitFor("Could not load models.");
  modelState = "ready";
  await app.press("mention-retry-catalog");
  await app.waitFor("mention-option-Primary model");
  await app.press("mention-option-Primary model");
  await app.waitFor("composer-prompt-reference-model-Primary model");

  modelState = "unsupported";
  await app.type("composer", "@");
  await app.press("id:mention-source-models");
  await app.waitFor("This device does not provide a model catalog.");
  expect(app.shows("mention-retry-catalog")).toBe(false);

  await app.press("id:mention-source-acp");
  await app.waitFor("Could not load ACP agents.");
  acpState = "ready";
  await app.press("mention-retry-catalog");
  await app.waitFor("mention-option-OpenCode");
  await app.press("mention-option-OpenCode");
  await app.waitFor("composer-prompt-reference-acp-OpenCode");

  acpState = "unsupported";
  await app.type("composer", "@");
  await app.press("id:mention-source-acp");
  await app.waitFor("This device does not provide an ACP catalog.");
  expect(app.shows("mention-retry-catalog")).toBe(false);
});

test("the fleet composer references cross-device workspaces, runtime devices, fleet models, and routes ACP", async () => {
  const { backend } = promptReferenceBackend();
  const base = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const args = data as { action?: string; request?: { forDelegation?: boolean } };
    if (args.action === "get_acp_clients") return {
      ok: true, value: args.request?.forDelegation ? [{ ...fleetAcp, supportsModelSelection: true }] : [],
    };
    if (args.action === "get_acp_delegation_models") return { ok: true, value: {
      clientId: fleetAcp.id, availableModels: [{ id: "flash-300k", name: "Flash" }],
    } };
    return base(data);
  };
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: {
      revision: 3, full: true, removedDeviceIds: [], totals: { running: 0, waiting: 0, unread: 0 },
      devices: [
        fleetDeviceRow("dev-a", "Entry", [{
          workspaceId: "ws-a", name: "Local repo", rootPath: "/Users/me/local",
          sessions: [],
        }], { isClientDevice: true, hostKind: "desktop", state: "online" }),
        fleetDeviceRow("dev-b", "Desktop runtime", [{
          workspaceId: "ws-b", name: "Work tree", rootPath: "/home/b/repo",
          sessions: [fleetSessionRow("dev-b", "ws-b", "s-b1", "Composing on B")],
        }], { hostKind: "desktop", state: "online" }),
        fleetDeviceRow("dev-cli", "Build box", [{
          workspaceId: "ws-cli", name: "CI repo", rootPath: "/srv/ci",
          sessions: [],
        }], { hostKind: "cli", state: "online" }),
        fleetDeviceRow("dev-cloud", "SuperAgent", [], { hostKind: "cloud", state: "online" }),
      ],
    },
    fleetModels: {
      "dev-b": {
        devices: [
          {
            deviceId: "dev-b", name: "Desktop runtime", hostKind: "desktop", state: "online",
            online: true, isThisDevice: true,
            models: [{
              modelId: "cfg-b1", displayName: "Local B", provider: "openai", modelName: "gpt-5",
              label: "Local B", detail: "openai", modelRef: "cfg-b1", selectable: true,
            }],
          },
          {
            deviceId: "dev-a", name: "Entry", hostKind: "desktop", state: "online",
            online: true, isThisDevice: false,
            models: [{
              modelId: "cfg-a1", displayName: "Claude Sonnet", provider: "anthropic", modelName: "claude-sonnet-4",
              label: "Claude Sonnet", detail: "anthropic", modelRef: "fleet:dev-a/cfg-a1", selectable: true,
            }],
          },
        ],
      },
    },
  });
  const app = await open("./fixtures/sessionApp.tsx", { ...desktop, host: { handlers: host.handlers } });
  await app.waitFor("text:ready");
  await app.press("harness-open-session");
  await app.waitFor("text:Composing on B");

  await app.type("composer", "Run in @");
  await app.press("id:mention-source-workspaces");
  await app.waitFor("mention-option-CI repo");
  await app.press("mention-option-CI repo");
  await app.waitFor("composer-prompt-reference-workspace-CI repo");

  await app.type("composer", "on @");
  await app.press("id:mention-source-devices");
  await app.waitFor("mention-option-Build box");
  expect(app.shows("mention-option-SuperAgent")).toBe(false);
  await app.press("mention-option-Build box");
  await app.waitFor("composer-prompt-reference-device-Build box");

  await app.type("composer", "using @");
  await app.press("id:mention-source-models");
  await app.waitFor("mention-option-Claude Sonnet · Entry");
  await app.press("mention-option-Claude Sonnet · Entry");
  await app.waitFor("composer-prompt-reference-model-Claude Sonnet · Entry");

  await app.type("composer", "with @");
  await app.press("id:mention-source-acp");
  await app.waitFor("mention-option-OpenCode");
  expect(host.fleetCalls.find(call => call.command === "get_acp_clients")).toMatchObject({
    target: "dev-b", args: { request: { forDelegation: true } },
  });
  expect(app.shows("label:mention-option-OpenCode >> text:Build box")).toBe(true);
  expect(app.shows("label:mention-option-OpenCode >> text:Desktop runtime")).toBe(false);
  expect(app.shows("id:mention-result-list >> text:acp__fleet_prompt")).toBe(false);
  expect(app.shows("id:mention-result-list >> text:fleet:dev-cli/opencode")).toBe(false);
  expect(host.fleetCalls.some(call => call.command === "get_acp_delegation_models")).toBe(false);
  await app.press("id:mention-acp-models-fleet:dev-cli/opencode");
  await app.waitFor("mention-option-Flash");
  expect(host.fleetCalls.find(call => call.command === "get_acp_delegation_models")).toMatchObject({
    target: "dev-b", args: { request: { clientId: fleetAcp.id, workspaceId: "ws-b" } },
  });
  await app.press("mention-option-Flash");
  await app.waitFor("composer-prompt-reference-acp-OpenCode · flash-300k");

  await app.press("Send");
  expect(host.fleetCalls.find(call => call.command === "submit_user_message")).toMatchObject({
    target: "dev-b",
    args: {
      request: {
        sessionId: "s-b1",
        text:
          'Run in Workspace "CI repo" (id: "ws-cli", path: "/srv/ci", device: "dev-cli") ' +
          'on Device "Build box" (id: "dev-cli") ' +
          'using Model "Claude Sonnet · Entry" (id: "fleet:dev-a/cfg-a1", model: "claude-sonnet-4") ' +
          'with ACP "OpenCode" (client: "fleet:dev-cli/opencode", tool: "acp__fleet_prompt", model_id: "flash-300k")',
      },
    },
  });
  expect(host.pageHostCalls).toHaveLength(0);
});

test("an older CLI fleet peer without ACP/session capabilities degrades loudly without issuing remote calls", async () => {
  const { backend } = promptReferenceBackend();
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: {
      revision: 2, full: true, removedDeviceIds: [], totals: { running: 0, waiting: 0, unread: 0 },
      devices: [
        fleetDeviceRow("dev-a", "Entry", [], { isClientDevice: true, hostKind: "desktop", state: "online" }),
        fleetDeviceRow("dev-b", "Build box", [{
          workspaceId: "ws-b", name: "Work tree", rootPath: "/home/b/repo",
          sessions: [fleetSessionRow("dev-b", "ws-b", "s-b1", "CLI session")],
        }], { hostKind: "cli", state: "online", hostCapabilities: [] }),
      ],
    },
  });
  const app = await open("./fixtures/sessionApp.tsx", { ...desktop, host: { handlers: host.handlers } });
  await app.waitFor("text:ready");
  await app.press("harness-open-session");
  await app.waitFor("text:CLI session");

  await app.type("composer", "@");
  await app.press("id:mention-source-acp");
  await app.waitFor("This device does not provide an ACP catalog.");
  expect(host.fleetCalls.filter(call => call.command === "get_acp_clients")).toHaveLength(0);

  await app.press("id:mention-source-sessions");
  await app.waitFor("This runtime does not offer session reference search.");
  expect(host.fleetCalls.filter(call => call.command === "search_referenceable_sessions")).toHaveLength(0);
});

test("a capable CLI fleet peer supports ACP and session reference mentions via capability negotiation", async () => {
  const { backend } = promptReferenceBackend();
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: {
      revision: 2, full: true, removedDeviceIds: [], totals: { running: 0, waiting: 0, unread: 0 },
      devices: [
        fleetDeviceRow("dev-a", "Entry", [], { isClientDevice: true, hostKind: "desktop", state: "online" }),
        fleetDeviceRow("dev-b", "Build box", [{
          workspaceId: "ws-b", name: "Work tree", rootPath: "/home/b/repo",
          sessions: [fleetSessionRow("dev-b", "ws-b", "s-b1", "CLI session")],
        }], {
          hostKind: "cli",
          state: "online",
          hostCapabilities: ["acp_client_host_v1", "session_reference_browse_v1"],
        }),
      ],
    },
  });
  const app = await open("./fixtures/sessionApp.tsx", { ...desktop, host: { handlers: host.handlers } });
  await app.waitFor("text:ready");
  await app.press("harness-open-session");
  await app.waitFor("text:CLI session");

  await app.type("composer", "Ask @");
  await app.press("id:mention-source-acp");
  await app.waitFor("mention-option-OpenCode");
  expect(host.fleetCalls.find(call => call.command === "get_acp_clients")).toMatchObject({ target: "dev-b" });
  await app.press("mention-option-OpenCode");
  await app.waitFor("composer-prompt-reference-acp-OpenCode");

  await app.press("composer-plus");
  await app.press("Reference");
  await app.press("id:mention-source-sessions");
  await app.waitFor("mention-option-Archive review");
  expect(host.fleetCalls.find(call => call.command === "search_referenceable_sessions")).toMatchObject({
    target: "dev-b",
  });
  await app.press("mention-option-Archive review");
  await app.waitFor("session-reference-Archive review");
});

test("the detached reference search stays in place as its results shrink and clear", async () => {
  for (const viewport of [desktop, { width: 320, height: 630, platform: "ios" as const }]) {
    const { backend } = promptReferenceBackend();
    const base = backend.handlers["openbitfun.invoke"];
    backend.handlers["openbitfun.invoke"] = data => {
      const { action } = data as { action?: string };
      if (action === "search_files" || action === "search_referenceable_sessions") return { ok: true, value: [] };
      return base(data);
    };
    const app = await open("../App.tsx", { ...viewport, host: { handlers: backend.handlers } });
    await openSession(app, "NSH skeleton");
    await app.press("composer-plus");
    await app.press("Reference");
    await app.waitFor("id:mention-source-list");
    const fieldY = () => app.layout("mention-query")!.y;
    const initialY = fieldY();
    await app.type("mention-query", "zzmissing");
    await app.waitFor("No references match “zzmissing”");
    expect(Math.abs(fieldY() - initialY)).toBeLessThanOrEqual(1);
    await app.clear("mention-query");
    await app.waitFor("id:mention-source-list");
    expect(Math.abs(fieldY() - initialY)).toBeLessThanOrEqual(1);
    await app.type("mention-query", "zzmissing");
    await app.waitFor("No references match “zzmissing”");
    await app.keyboard.press("escape");
    await app.press("composer-plus");
    await app.press("Reference");
    await app.waitFor("id:mention-source-list");
    expect(app.value("mention-query")).toBe("");
    expect(app.shows("No references match “zzmissing”")).toBe(false);
  }
});
