import { expect, open, test } from "nsh/test";
import type { CustomTheme, Skin } from "../src/theme";
import { composerValue, createBackend, openSession } from "./support";

const desktop = { platform: "macos" as const, width: 1440, height: 920 };
function theme(name: string, style: Partial<Skin>): CustomTheme {
  return {
    id: `custom-${name}`, label: name, isLight: false, palette: {},
    skin: { spacing: 28, patternOpacity: 8, mediaOpacity: 25, ...style },
  };
}
const cut = theme("cut", { shape: "cut" });
const square = theme("square", { shape: "square" });
const mixed = theme("mixed", {
  shape: "cut", cardShape: "rounded", bubbleShape: "rounded", buttonShape: "rounded",
});
function themedBackend(selection = square.id) {
  return createBackend({ configs: { appearance: { selection, custom_themes: [cut, square, mixed] } } });
}

test("switching angular skins updates expanded tools without losing disclosure or composer state", async () => {
  const backend = themedBackend();
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "Keep draft");
  const message = "id:user-message-surface-turn-2|user|Add the plan and fix the imports.";
  const composer = "id:chat-composer-surface";
  const prompt = "id:session-prompt-perm-1";
  const group = "label:explore-group-explore:tool:turn-2-0-tool-0";
  await app.press(group);
  await app.press("tool-card-todo_write");
  await app.waitFor("id:tool-checklist-progress");
  await app.press("tool-card-edit");
  await app.waitFor("id:tool-diff-surface");
  const choose = async (value: string) => {
    await app.host.send("openbitfun.event", {
      event: "agentic://openbitfun-control-effect",
      payload: { requestId: value, phase: "commit", optionId: "theme", changedPaths: ["appearance.selection"], value },
    });
    await app.waitUntil(() => !!backend.controlReports?.some(report => report.requestId === value && report.success));
  };
  const check = () => {
    for (const key of [message, composer, prompt, "id:composer-left-capsule", "id:composer-right-capsule",
      "tool-card-edit", "id:tool-checklist-progress", "id:tool-diff-surface"]) {
      expect(app.viewStyle(key)!.cornerRadii ?? []).toEqual([]);
    }
    expect(composerValue(app)).toBe("Keep draft");
  };
  check();
  const frame = app.layout(composer);
  await choose(cut.id);
  check();
  await choose(mixed.id);
  expect(app.viewStyle("id:tool-diff-surface")?.cornerRadii?.[0]).toBeGreaterThan(0);
  expect(app.viewStyle(message)?.cornerRadii?.[0]).toBeGreaterThan(0);
  expect(app.viewStyle(prompt)?.cornerRadii?.[0]).toBeGreaterThan(0);
  expect(app.shows(prompt + " >> id:permission-command")).toBe(true);
  expect(app.enabled(prompt + " >> label:reject-with-reason-perm-1")).toBe(true);
  expect(app.viewStyle(composer)?.cornerRadii ?? []).toEqual([]);
  expect(app.layout(composer)).toEqual(frame);
  await choose("system");
  expect(app.viewStyle("id:tool-checklist-progress")?.cornerRadii?.[0]).toBeGreaterThan(0);
  expect(composerValue(app)).toBe("Keep draft");
});

test("a per-turn file review inherits the card and button overrides separately", async () => {
  const backend = themedBackend(mixed.id);
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const { action } = data as { action: string };
    if (action === "get_operation_diff") {
      return { ok: true, value: { filePath: "/repo/sample.ts", originalContent: "a", modifiedContent: "b" } };
    }
    const result = invoke(data) as { ok: boolean; value?: { turns?: { turnId: string }[] } };
    if (action !== "get_session_transcript_view" || !result.value?.turns) return result;
    const turns = result.value.turns.map(turn => turn.turnId !== "turn-2" ? turn : {
      ...turn, fileChanges: [{ filePath: "/repo/sample.ts", changeKind: "modify", operationId: "op-1", linesAdded: 1, linesRemoved: 1 }],
    });
    return { ...result, value: { ...result.value, turns } };
  };
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("turn-changes-card-turn-2");
  const card = app.viewStyle("turn-changes-card-turn-2")!.cornerRadii![0];
  const button = app.viewStyle("turn-changes-review-turn-2")!.cornerRadii![0];
  expect(button).toBeGreaterThan(0);
  expect(card).toBeGreaterThan(button);
  await app.press("turn-changes-toggle-turn-2");
  await app.press("turn-change-file-turn-2-sample.ts");
  await app.waitFor("id:turn-changes-diff-frame");
  expect(app.viewStyle("id:turn-changes-diff-frame")?.cornerRadii?.[0]).toBe(card);
});

test("a subagent task and its inline drawer share the explicit card shape inside a cut theme", async () => {
  const backend = themedBackend(mixed.id);
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const { action, request } = data as { action: string; request?: { session_id: string } };
    if (action !== "load_session_turns" || request?.session_id !== "session-1") return invoke(data);
    return { ok: true, value: [{
      turnId: "task", userMessage: { id: "u", content: "Delegate" },
      modelRounds: [{ toolItems: [{
        id: "worker", toolName: "AgentSpawn", status: "completed",
        toolCall: { input: { agent_id: "worker", agent_type: "acp:codex", prompt: "Check the files" } },
        toolResult: { result: { status: "completed" }, success: true },
      }] }],
    }] };
  };
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  const card = "label:subagent-card-worker";
  await app.waitFor(card);
  const radius = app.viewStyle(card)!.cornerRadii![0];
  expect(radius).toBeGreaterThan(0);
  await app.press(card);
  await app.waitFor("subagent-inspector-close");
  const nodes = app.layoutTree();
  for (const node of nodes) {
    if (node.testID?.startsWith("subagent-inspector-")) {
      expect(app.viewStyle("id:" + node.testID)?.cornerRadii?.[0]).toBe(radius);
      return;
    }
    nodes.push(...node.children);
  }
  throw new Error("The task inspector was not mounted.");
});
