import { expect, test } from "nsh/test";
import {
  acpCommandsForSession, acpOptionsForSession, acpSessionCommandsByKey, acpSessionOptionsByKey,
  connectAcpSessionOptions, observeAcpSessionOptions, selectAcpSessionModel, updateAcpSessionConfig,
} from "../src/acpSessionStore";
import type { AcpSessionOptions } from "../src/api";
import { backendConnection, installBackendConnection } from "../src/bridge";
import { sessionAgentTypes, sessionKey } from "../src/state";

const agent = "acp:fleet:worker/claude-code";
const device = "owner";

function snapshot(model: string, mode = "ask"): AcpSessionOptions {
  return {
    currentModelId: model, availableModels: [{ id: model, name: model }],
    configOptions: [{ id: "mode", name: "Mode", type: "select", currentValue: mode,
      options: [{ value: "ask", name: "Ask" }, { value: "plan", name: "Plan" }] }],
    availableCommands: [{ name: mode, description: mode }],
  };
}

function holdReads(session: string) {
  const previous = backendConnection();
  const agents = sessionAgentTypes();
  const options = acpSessionOptionsByKey();
  const commands = acpSessionCommandsByKey();
  const replies: Array<(value: AcpSessionOptions) => void> = [];
  sessionAgentTypes.set({ ...agents, [sessionKey(session, device)]: agent });
  installBackendConnection({
    kind: "websocket", state: () => "connected", error: () => "", lastSeq: () => null,
    ready: async () => ({ platform: "linux", version: "2.0", dataDir: null }),
    subscribe: () => () => {},
    async invoke(action, args) {
      if (action === "get_acp_session_options") {
        if ((args?.request as { observeOnly: boolean }).observeOnly) {
          return new Promise<AcpSessionOptions>(resolve => replies.push(resolve));
        }
        return snapshot("basic");
      }
      if (action === "set_acp_session_model") return snapshot("pro");
      if (action === "set_acp_session_config_option") return snapshot("pro", "plan");
      throw new Error(action);
    },
  });
  return {
    replies,
    read: (force = false) => observeAcpSessionOptions(session, agent, "workspace", device, force),
    restore() {
      installBackendConnection(previous);
      sessionAgentTypes.set(agents);
      acpSessionOptionsByKey.set(options);
      acpSessionCommandsByKey.set(commands);
    },
  };
}

test("delayed passive ACP reads cannot undo connect, model or mode selection", async () => {
  const session = "acp-delayed";
  const host = holdReads(session);
  try {
    const initial = host.read();
    await connectAcpSessionOptions(session, agent, "workspace", device);
    host.replies[0]!({ agentDisconnected: true, availableModels: [], configOptions: [], availableCommands: [] });
    await initial;
    expect(acpOptionsForSession(session, device)?.currentModelId).toBe("basic");

    const beforeModel = host.read(true);
    await selectAcpSessionModel(session, agent, "pro", "workspace", device);
    host.replies[1]!(snapshot("basic"));
    await beforeModel;
    expect(acpOptionsForSession(session, device)?.currentModelId).toBe("pro");

    const beforeMode = host.read(true);
    await updateAcpSessionConfig(session, agent, "mode", { type: "select", value: "plan" }, "workspace", device);
    host.replies[2]!(snapshot("pro"));
    await beforeMode;
    expect(acpOptionsForSession(session, device)?.configOptions[0]?.currentValue).toBe("plan");
    expect(acpCommandsForSession(session, device)[0]?.name).toBe("plan");
  } finally {
    host.restore();
  }
});

test("a newer ACP refresh wins when shared older reads arrive last", async () => {
  const session = "acp-refresh";
  const host = holdReads(session);
  try {
    const first = host.read();
    const shared = host.read();
    const latest = host.read(true);
    expect(host.replies).toHaveLength(2);
    host.replies[1]!(snapshot("pro", "plan"));
    await latest;
    host.replies[0]!(snapshot("basic"));
    await Promise.all([first, shared]);
    expect(acpOptionsForSession(session, device)?.currentModelId).toBe("pro");
    expect(acpCommandsForSession(session, device)[0]?.name).toBe("plan");
  } finally {
    host.restore();
  }
});
