// Session transcript Markdown: an in-document anchor (`#heading`) press stays
// inside the reply — the transcript has no document to scroll, so it is a
// silent no-op. It never resolves to a workspace file, never opens a URL,
// and never raises a notice, while a non-anchor link keeps opening (issue
// #4132).
import { expect, open, test } from "nsh/test";
import { createBackend, fleetDeviceRow, fleetObpHost, fleetSessionRow } from "./support";

const ANCHOR_LINK = "text:甲标题";
const MISS_LINK = "text:不存在";
const FILE_LINK = "text:build.log";

async function openTranscript(): Promise<{
  app: Awaited<ReturnType<typeof open>>;
  host: ReturnType<typeof fleetObpHost>;
}> {
  const workspace = { id: "workspace-1", name: "Project", rootPath: "/repo", workspaceKind: "local" };
  const backend = createBackend({ openedWorkspaces: [workspace] });
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const { action, request } = data as { action: string; request?: Record<string, unknown> };
    if (action === "fleet_attention") return { ok: true, value: { revision: 1, groups: [], badge: 0 } };
    if (action === "load_session_turns") {
      return { ok: true, value: [{
        id: "turn-1",
        userMessage: { content: "Show the anchors." },
        modelRounds: [{ assistantMessage: {
          content:
            "# 报告\n\n跳转 [甲标题](#甲标题) 与 [不存在](#不存在的标题)。\n\n" +
            "## 甲标题\n\n正文。\n\n" +
            "文件 [build.log](logs/build.log) 仍然打开。",
        } }],
      }] };
    }
    if (action === "resolve_file_open_action") {
      return { ok: true, value: {
        action: "open_inline", reason: "within_inline_size_limit", category: "text_or_code",
        isRemoteWorkspace: false, sizeBytes: 1024,
      } };
    }
    return invoke(data);
  };
  const rows = [{
    workspaceId: workspace.id, name: workspace.name, rootPath: workspace.rootPath, kind: workspace.workspaceKind,
    sessions: [fleetSessionRow("entry", workspace.id, "session-1", "Anchor task")],
  }];
  const fleet = { protocol: 1, cursorState: {}, deviceId: "entry" };
  const host = fleetObpHost(backend, {
    fleet,
    navigator: {
      revision: 1, full: true, removedDeviceIds: [], totals: { running: 0, waiting: 0, unread: 0 },
      devices: [fleetDeviceRow("entry", "Desktop", rows, { isClientDevice: true })],
    },
  });
  let id = 0;
  host.handlers["openbitfun.wireReady"] = () => JSON.stringify({ version: "9.9.9", platform: "macos", dataDir: null, fleet });
  host.handlers["openbitfun.wireInvoke"] = data => {
    const { command, argsJson } = data as { command: string; argsJson: string };
    if (command === "fleet_events") return new Promise(() => undefined);
    if (command === "host_shell_attach" || command === "host_shell_respond") return "null";
    const params = { command, args: JSON.parse(argsJson) };
    const frame = JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "call", params });
    const replies = host.handlers["openbitfun.obpSend"]({ frame }) as string[];
    const reply = JSON.parse(replies[0]);
    if (reply.error) throw new Error(reply.error.message);
    return JSON.stringify(reply.result ?? null);
  };
  const app = await open("./fixtures/nativeApp.tsx", {
    width: 1440, height: 900, platform: "macos", host: { handlers: host.handlers },
  });
  await app.press("id:sidebar-session-session-1");
  await app.waitFor(ANCHOR_LINK);
  return { app, host };
}

test("a session transcript anchor press never opens a URL, a file, or a notice", async () => {
  const { app, host } = await openTranscript();

  // A hit scrolls to the heading; nothing opens and no toast appears.
  await app.press(ANCHOR_LINK);
  await app.wait(150);
  expect(app.openedUrls()).toEqual([]);
  expect(host.fleetCalls.some(call => call.command === "open_file_in_aux_pane")).toBe(false);
  expect(host.calls.some(call => call.command === "read_file_content")).toBe(false);
  expect(host.fleetCalls.some(call => call.command === "resolve_file_open_action")).toBe(false);

  // A miss is a silent no-op: no open, no error notice, no file resolution.
  await app.press(MISS_LINK);
  await app.wait(150);
  expect(app.openedUrls()).toEqual([]);
  expect(host.fleetCalls.some(call => call.command === "resolve_file_open_action")).toBe(false);
  expect(app.shows("chat.historyActionNotReady")).toBe(false);

  // A non-anchor link keeps its behaviour: the workspace file still opens.
  await app.press(FILE_LINK);
  await app.wait(300);
  const commands = [...host.calls, ...host.fleetCalls].map(call => call.command);
  expect(commands).toContain("resolve_file_open_action");
});