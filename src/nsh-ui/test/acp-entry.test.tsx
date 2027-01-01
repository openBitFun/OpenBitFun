import { expect, open, test } from "nsh/test";
import { currentLocale, localizeHostError } from "../src/i18n";
import { createBackend, fleetDeviceRow, fleetObpHost, fleetSessionRow, openSession, type Backend } from "./support";

const DESKTOP = { width: 1280, height: 820, platform: "macos" as const };
const APP = "../App.tsx";

const LEGACY_WORKSPACE_UNSUPPORTED = "fleet_acp_workspace_unsupported: This agent cannot use the current project because it does not support HTTP MCP.";
const WORKSPACE_STDIO_UNAVAILABLE = "fleet_acp_workspace_stdio_unavailable: This device cannot start the workspace stdio bridge. Update OpenBitFun on the agent device.";

const FLEET_ACP = {
  id: "acp:fleet:worker/claude-code",
  name: "Claude Code",
  description: "Studio",
  clientId: "fleet:worker/claude-code",
  runtimeKind: "acp",
  availability: "ready",
  statusHint: "fleet_acp",
};

const ACP_MODES = [
  { id: "Standard", name: "Standard", description: "Balanced built-in mode" },
  { id: "Ultimate", name: "Ultimate", description: "Deep multi-step execution" },
  {
    id: "acp:claude-code",
    name: "Claude Code",
    description: "npx --yes @agentclientprotocol/claude-agent-acp@latest",
    runtimeKind: "acp",
    clientId: "claude-code",
    availability: "ready",
  },
  {
    id: "acp:pi",
    name: "Pi",
    description: "npx --yes pi-acp@0.0.35",
    runtimeKind: "acp",
    clientId: "pi",
    availability: "needs_setup",
    statusHint: "pi-acp is not installed",
  },
];

function wrapInvoke(
  backend: Backend,
  overrides: Record<string, (req: Record<string, unknown>) => unknown>,
): Record<string, (args: Record<string, unknown>) => unknown> {
  const baseInvoke = backend.handlers["openbitfun.invoke"]!;
  return {
    ...backend.handlers,
    "openbitfun.invoke": args => {
      const action = String(args.action ?? "");
      const handler = overrides[action];
      if (handler) {
        const req = (args.request ?? args.raw ?? {}) as Record<string, unknown>;
        return { ok: true, value: handler(req), transport: "dev" };
      }
      return baseInvoke(args);
    },
  };
}

test("grouped AgentPicker selects an external ACP agent lazily and switches model capsule to ACP options", async () => {
  const optionsCalls: Array<Record<string, unknown>> = [];
  const modelSetCalls: Array<Record<string, unknown>> = [];
  const configSetCalls: Array<Record<string, unknown>> = [];
  let connected = false;
  let currentModelId = "claude-sonnet-4-5";
  let currentMode = "code";

  const makeOptions = () => ({
    agentDisconnected: !connected,
    needsInitialOptions: !connected,
    availableCommands: connected
      ? [{ name: "plan", description: "Create a Claude Code plan", inputHint: "[task]" }]
      : [],
    currentModelId: connected ? currentModelId : null,
    availableModels: connected
      ? [
          { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5 (ACP)" },
          { id: "claude-opus-4-1", name: "Claude Opus 4.1 (ACP)" },
        ]
      : [],
    modelConfigId: null,
    configOptions: connected
      ? [
          {
            id: "mode",
            name: "Execution mode",
            type: "select",
            currentValue: currentMode,
            options: [
              { value: "code", name: "Code" },
              { value: "plan", name: "Plan" },
            ],
          },
        ]
      : [],
  });

  const backend = createBackend({
    agentModes: ACP_MODES as never,
    sessions: [
      {
        sessionId: "sess-blank",
        sessionName: "New session",
        workspaceId: "workspace-1",
        agentType: "Standard",
        messageCount: 0,
        lastActiveAt: Date.now(),
      },
    ],
  });
  const handlers = wrapInvoke(backend, {
    get_acp_session_options: req => {
      optionsCalls.push(req);
      if (req.observeOnly === false) connected = true;
      return makeOptions();
    },
    set_acp_session_model: req => {
      modelSetCalls.push(req);
      currentModelId = String(req.modelId);
      return makeOptions();
    },
    set_acp_session_config_option: req => {
      configSetCalls.push(req);
      const val = req.value as { type?: string; value?: string };
      if (val?.value) currentMode = val.value;
      return makeOptions();
    },
  });

  const app = await open(APP, { ...DESKTOP, host: { handlers } });
  await openSession(app, "New session");
  await app.waitFor("label:agent-picker");

  // Open AgentPicker: top level shows only the main modes plus the External agents submenu trigger.
  await app.press("agent-picker");
  await app.waitFor("label:agent-option-Standard");
  expect(app.shows("label:agent-option-Standard")).toBe(true);
  expect(app.shows("label:agent-option-Ultimate")).toBe(true);
  expect(app.shows("label:agent-submenu-external")).toBe(true);
  expect(app.shows("label:agent-option-acp:claude-code")).toBe(false);
  expect(app.shows("label:agent-picker-manage-acp")).toBe(false);

  // Opening External agents reveals ready & needs_setup rows plus the manage footer in a secondary menu.
  await app.hover("label:agent-submenu-external");
  await app.waitFor("label:agent-option-acp:claude-code");
  expect(app.shows("label:agent-option-acp:pi")).toBe(true);
  expect(app.shows("label:agent-picker-manage-acp")).toBe(true);

  // Pick Claude Code lazily: binds mode via update_session_mode without spawning any ACP session.
  await app.press("label:agent-option-acp:claude-code");
  await app.waitFor("text:Managed by Claude Code");
  expect(backend.calls.some(call => call.action === "create_acp_flow_session")).toBe(false);
  expect(backend.calls.some(call => call.action === "start_acp_dialog_turn")).toBe(false);
  await app.waitUntil(() => optionsCalls.length > 0);
  expect(optionsCalls.every(req => req.observeOnly === true)).toBe(true);

  // Open model capsule: renders ACP options popover instead of OpenBitFun native models.
  await app.press("bot-capsule-trigger");
  await app.waitFor("id:acp-options-popover");
  expect(app.shows("label:acp-options-connect")).toBe(true);

  // Explicit on-demand connect loads live ACP models & dynamic config options.
  await app.press("acp-options-connect");
  await app.waitFor("label:acp-model-option-claude-opus-4-1");
  expect(optionsCalls.some(req => req.observeOnly === false && req.clientId === "claude-code")).toBe(true);

  // Switch ACP model and dynamic config option.
  await app.press("acp-model-option-claude-opus-4-1");
  await app.waitUntil(() => modelSetCalls.length > 0);
  expect(modelSetCalls).toHaveLength(1);
  expect(modelSetCalls[0]?.modelId).toBe("claude-opus-4-1");

  await app.press("acp-config-mode-plan");
  await app.waitUntil(() => configSetCalls.length > 0);
  expect(configSetCalls).toHaveLength(1);
  expect(configSetCalls[0]?.configId).toBe("mode");
  expect(configSetCalls[0]?.value).toMatchObject({ value: "plan" });
});

function fleetAcpHost(backend: Backend, sessions: Record<string, unknown>[], workerName = "Studio") {
  return fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "entry" },
    navigator: { revision: 1, full: true, removedDeviceIds: [], devices: [
      fleetDeviceRow("entry", "Controller", [], { isClientDevice: true }),
      fleetDeviceRow("owner", "Developer host", [{
        workspaceId: "workspace-1", name: "Project", rootPath: "/home/dev/project", sessions,
      }]),
      fleetDeviceRow("worker", workerName, []),
    ] },
  });
}

test("ACP settings surface the required CLI version without changing preset add or legacy installs", async () => {
  const backend = createBackend({
    acpClients: [
      { id: "custom", name: "Custom", status: "failed", enabled: true },
      { id: "missing", name: "Missing", enabled: true },
      { id: "legacy", name: "Older host", enabled: true },
    ],
    acpProbes: [
      { id: "pi", presetName: "Pi", tool: { name: "pi", installed: true, version: "0.80.10" },
        updateRequired: "0.81.0", runnable: false, cliInstallable: true },
      { id: "custom", tool: { name: "custom-cli", installed: true }, updateRequired: "3.1", runnable: false },
      { id: "missing", tool: { name: "required-cli", installed: false }, cliInstallable: true, runnable: false },
      { id: "legacy", tool: { name: "pi", installed: true, version: "0.80.10" }, cliInstallable: true, runnable: true },
    ],
  });
  const app = await open(APP, { ...DESKTOP, host: { handlers: backend.handlers } });
  await app.press("Settings");
  await app.press("nav-settings-page-external-agents");
  await app.waitFor("text:Requires custom-cli 3.1 or later");
  await app.waitFor("text:Requires pi 0.81.0 or later");
  expect(app.enabled("id:acp-add-preset-pi")).toBe(true);
  expect(app.shows("id:acp-install-pi")).toBe(false);
  expect(app.shows("id:acp-install-custom")).toBe(false);
  expect(app.shows("id:acp-install-legacy")).toBe(false);
  expect(app.shows("id:acp-install-missing >> text:Install CLI")).toBe(true);
});

test("delegation models are fetched on demand and saved only on the configured agent's device", async () => {
  const backend = createBackend({ acpProbes: [] });
  let selected: string | null = null;
  Object.assign(backend.handlers, wrapInvoke(backend, {
    get_acp_clients: () => [
      { id: "pi", name: "Pi", enabled: true, supportsModelSelection: true, subagent: { defaultModelId: selected } },
      { id: "legacy", name: "Legacy", enabled: true },
    ],
    get_acp_delegation_models: () => ({
      clientId: "pi", defaultModelId: selected, availableModels: [
        { id: "other", name: "Flash", providerName: "Another" },
        { id: "flash-300k", name: "Flash", providerName: "My provider" },
      ],
    }),
    set_acp_client_default_model: request => { selected = request.modelId as string | null; return null; },
  }));
  const host = fleetAcpHost(backend, []);
  const app = await open("./fixtures/settingsApp.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await app.press("settings-scope-chip");
  await app.press("settings-scope-device-worker");
  await app.press("nav-settings-page-external-agents");
  const picker = "id:acp-default-model-pi";
  await app.waitFor(picker);
  expect(app.shows("id:acp-default-model-legacy")).toBe(false);
  expect(host.fleetCalls.some(call => call.command === "get_acp_delegation_models")).toBe(false);
  await app.press(picker);
  await app.waitFor("text:My provider · flash-300k");
  expect(host.fleetCalls.find(call => call.command === "get_acp_delegation_models")).toMatchObject({
    target: "worker", args: { request: { clientId: "pi" } },
  });
  await app.press(picker + "-option-flash-300k");
  await app.waitFor(picker + " >> text:flash-300k");
  await app.press(picker);
  await app.press(picker + "-inherit");
  await app.waitFor(picker + " >> text:Delegation model");
  expect(host.fleetCalls.filter(call => call.command === "set_acp_client_default_model")).toEqual([
    { target: "worker", command: "set_acp_client_default_model", args: { request: { clientId: "pi", modelId: "flash-300k" } } },
    { target: "worker", command: "set_acp_client_default_model", args: { request: { clientId: "pi", modelId: null } } },
  ]);
  expect(backend.acpSaves).toEqual([]);
});

test("ineligible ACP clients only offer clearing a saved delegation model without probing", async () => {
  const backend = createBackend({ acpProbes: [] });
  let selected: string | null = "provider/model-unavailable";
  const writes: unknown[] = [];
  let reads = 0;
  Object.assign(backend.handlers, wrapInvoke(backend, {
    get_acp_clients: () => [
      { id: "main", name: "Main only", enabled: true, supportsModelSelection: false,
        canClearDefaultModel: selected !== null, subagent: { enabled: false, defaultModelId: selected } },
      { id: "disabled", name: "Disabled client", enabled: false, supportsModelSelection: false },
      { id: "empty", name: "Missing command", enabled: true, command: "", supportsModelSelection: false },
      { id: "legacy", name: "Older host", enabled: true, subagent: { defaultModelId: "old" } },
    ],
    get_acp_delegation_models: () => { ++reads; return null; },
    set_acp_client_default_model: request => { writes.push(request); selected = null; return null; },
  }));
  const host = fleetAcpHost(backend, []);
  const app = await open("./fixtures/settingsApp.tsx", { ...DESKTOP, width: 375, host: { handlers: host.handlers } });
  await app.press("settings-compact-page-external-agents");
  const picker = "id:acp-default-model-main";
  await app.waitFor(picker);
  for (const id of ["disabled", "empty", "legacy"]) {
    expect(app.shows("id:acp-default-model-" + id)).toBe(false);
  }
  const control = app.layout(picker)!;
  expect(control.x + control.width).toBeLessThanOrEqual(375);
  await app.press(picker);
  await app.waitFor(picker + "-inherit");
  expect(app.shows(picker + "-retry")).toBe(false);
  await app.press(picker + "-inherit");
  await app.waitUntil(() => !app.shows(picker));
  expect(reads).toBe(0);
  expect(writes).toEqual([{ clientId: "main", modelId: null }]);
  expect(app.shows("id:acp-permission-main")).toBe(true);
});

test("compact ACP settings can retry discovery and clear a stale model even if the agent is offline", async () => {
  const backend = createBackend({ acpProbes: [] });
  const invoke = backend.handlers["openbitfun.invoke"]!;
  let reads = 0;
  let selected: string | null = "a-provider-with-a-very-long-name/previously-configured-model";
  backend.handlers["openbitfun.invoke"] = data => {
    const args = data as { action: string; request?: { modelId: string | null } };
    if (args.action === "get_acp_clients") return { ok: true, value: [
      { id: "pi", name: "Pi", enabled: true, supportsModelSelection: true, subagent: { defaultModelId: selected } },
    ] };
    if (args.action === "get_acp_delegation_models") return ++reads === 2
      ? { ok: true, value: { clientId: "pi", availableModels: [] } }
      : { ok: false, error: "Agent is offline" };
    if (args.action === "set_acp_client_default_model") {
      selected = args.request!.modelId;
      return { ok: true, value: null };
    }
    return invoke(data);
  };
  const host = fleetAcpHost(backend, []);
  const app = await open("./fixtures/settingsApp.tsx", { ...DESKTOP, width: 375, host: { handlers: host.handlers } });
  await app.press("settings-compact-page-external-agents");
  const picker = "id:acp-default-model-pi";
  await app.waitFor(picker);
  for (const control of [picker, "id:acp-permission-pi"]) {
    const bounds = app.layout(control)!;
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(375);
  }
  await app.press(picker);
  await app.press(picker + "-retry");
  await app.waitFor("text:This agent doesn’t offer model selection.");
  await app.keyboard.press("escape");
  await app.press(picker);
  await app.waitFor(picker + "-retry");
  await app.press(picker + "-inherit");
  await app.waitFor(picker + " >> text:Delegation model");
  expect(selected).toBe(null);
});

test("updating an installed ACP CLI runs and rechecks on the selected device", async () => {
  const backend = createBackend({ acpClients: [{ id: "pi", name: "Pi", status: "failed", enabled: true }] });
  Object.assign(backend.handlers, wrapInvoke(backend, {
    probe_acp_client_requirements: req => [{
      id: "pi", tool: { name: "pi", installed: true }, cliInstallable: true,
      ...(req.forceRefresh && backend.acpInstalls.length ? { runnable: true } : { updateRequired: "0.81.0", runnable: false }),
    }],
  }));
  const host = fleetAcpHost(backend, []);
  const app = await open("./fixtures/settingsApp.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await app.press("settings-scope-chip");
  await app.press("settings-scope-device-worker");
  await app.press("nav-settings-page-external-agents");
  await app.waitFor("text:Requires pi 0.81.0 or later");
  await app.waitFor("id:acp-install-pi >> text:Update");
  await app.press("id:acp-install-pi");
  await app.waitFor("id:acp-install-pi", { state: "gone" });
  expect(backend.acpInstalls).toEqual(["pi"]);
  expect(host.fleetCalls.find(call => call.command === "install_acp_client_cli")).toMatchObject({
    target: "worker", args: { request: { clientId: "pi" } },
  });
  expect(host.fleetCalls.some(call => call.command === "probe_acp_client_requirements"
    && call.target === "worker" && (call.args.request as { forceRefresh?: boolean }).forceRefresh)).toBe(true);
  expect(app.shows("text:Requires pi 0.81.0 or later")).toBe(false);
});

const sshSessions = [{ sessionId: "ssh-blank", workspaceId: "ws-ssh", sessionName: "New session",
  agentType: "Standard", messageCount: 0, lastActiveAt: Date.now() }];

async function openSshAcpPicker(backend: Backend, supported: boolean, connectionId = "ssh-dev") {
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "entry" },
    navigator: { revision: 1, full: true, removedDeviceIds: [], devices: [
      fleetDeviceRow("entry", "Controller", [], { isClientDevice: true }),
      fleetDeviceRow("owner", "Developer host", [{
        workspaceId: "ws-ssh", name: "Project", rootPath: "/srv/project", kind: "remote_ssh",
        connectionId, connectionName: "Build server", sshHost: "build.example.com",
        sessions: [{ ...fleetSessionRow("owner", "ws-ssh", "ssh-blank", "New session"), messageCount: 0 }],
      }], supported ? { hostCapabilities: ["acp_client_host_v1", "ssh_acp_delegation_v1"] } : {}),
    ] },
  });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, platform: "web", host: { handlers: host.handlers } });
  await app.press("id:sidebar-session-ssh-blank");
  await app.press("agent-picker");
  await app.hover("label:agent-submenu-external");
  await app.waitFor("label:agent-option-acp:claude-code");
  return { host, app };
}

test("SSH ACP choices show the execution host instead of the device holding the connection", async () => {
  const { app } = await openSshAcpPicker(createBackend({ sessions: sshSessions, agentModes: ACP_MODES }), false);
  expect(app.shows("label:agent-option-acp:claude-code >> text:Build server")).toBe(true);
  expect(app.shows("label:agent-option-acp:claude-code >> text:Developer host")).toBe(false);
  expect(app.shows("id:refresh-ssh-acp")).toBe(false);
});

test("SSH ACP refresh discovers new agents on the owner connection and preserves fleet identities", async () => {
  const agentModes: Record<string, unknown>[] = [...ACP_MODES, FLEET_ACP];
  const backend = createBackend({ sessions: sshSessions, agentModes });
  Object.assign(backend.handlers, wrapInvoke(backend, {
    probe_acp_client_requirements: () => {
      agentModes.push({ id: "acp:codex", name: "Codex", runtimeKind: "acp", clientId: "codex", availability: "ready" });
      return [];
    },
  }));
  const { app, host } = await openSshAcpPicker(backend, true);
  expect(app.shows("label:agent-option-acp:claude-code >> text:Build server")).toBe(true);
  expect(app.shows("label:agent-option-" + FLEET_ACP.id + " >> text:Studio")).toBe(true);
  expect(app.shows("agent-picker-manage-acp")).toBe(false);
  expect(host.fleetCalls.some(call => call.command === "probe_acp_client_requirements")).toBe(false);
  await app.press("id:refresh-ssh-acp");
  await app.waitFor("label:agent-option-acp:codex >> text:Build server");
  expect(host.fleetCalls.find(call => call.command === "probe_acp_client_requirements")).toMatchObject({
    target: "owner", args: { request: { remoteConnectionId: "ssh-dev", forceRefresh: true } },
  });
  await app.press("label:agent-option-acp:codex");
  await app.waitFor("label:agent-picker >> text:Codex");
  expect(app.shows("label:agent-picker >> text:Build server")).toBe(false);
  expect(backend.sessionModeWrites).toEqual([{ sessionId: "ssh-blank", workspaceId: "ws-ssh", modeId: "acp:codex" }]);
});

test("SSH ACP setup only installs on an explicit click and rechecks the same host", async () => {
  const backend = createBackend({ sessions: sshSessions, agentModes: ACP_MODES, acpProbes: [
    { id: "pi", cliInstallable: true, tool: { name: "pi", installed: false } },
  ] });
  const { app, host } = await openSshAcpPicker(backend, true);
  await app.press("label:agent-option-acp:pi");
  await app.waitFor("text:Set up Pi on Build server (SSH).");
  await app.waitFor("id:install-ssh-acp");
  expect(backend.acpInstalls).toHaveLength(0);
  await app.press("id:install-ssh-acp");
  await app.waitFor("id:install-ssh-acp", { state: "gone" });
  expect(host.fleetCalls.find(call => call.command === "install_acp_client_cli")).toMatchObject({
    target: "owner", args: { request: { clientId: "pi", remoteConnectionId: "ssh-dev" } },
  });
  expect(host.fleetCalls.filter(call => call.command === "probe_acp_client_requirements")
    .map(call => [call.target, call.args.request])).toEqual([
    ["owner", { remoteConnectionId: "ssh-dev", forceRefresh: false }],
    ["owner", { remoteConnectionId: "ssh-dev", forceRefresh: true }],
  ]);
});

test("SSH ACP without a usable connection id never falls back to device-local setup", async () => {
  const { app, host } = await openSshAcpPicker(createBackend({ sessions: sshSessions, agentModes: ACP_MODES }), true, " ");
  await app.press("label:agent-option-acp:pi");
  expect(app.shows("agent-picker-manage-acp")).toBe(false);
  expect(app.shows("id:refresh-ssh-acp")).toBe(false);
  expect(app.shows("id:install-ssh-acp")).toBe(false);
  expect(host.fleetCalls.some(call => ["probe_acp_client_requirements", "install_acp_client_cli"].includes(call.command))).toBe(false);
});

test("the owner refreshes its ACP choices and receives the full peer identity for binding and model settings", async () => {
  const agentModes: Record<string, unknown>[] = [...ACP_MODES];
  const backend = createBackend({
    agentModes,
    sessions: [{ sessionId: "blank", workspaceId: "workspace-1", sessionName: "New session",
      agentType: "Standard", messageCount: 0, lastActiveAt: Date.now() }],
  });
  const options = { currentModelId: "basic", availableModels: [{ id: "pro", name: "Pro" }], configOptions: [] };
  Object.assign(backend.handlers, wrapInvoke(backend, {
    get_acp_session_options: () => options,
    set_acp_session_model: () => ({ ...options, currentModelId: "pro" }),
  }));
  const host = fleetAcpHost(backend, [
    { ...fleetSessionRow("owner", "workspace-1", "blank", "New session"), messageCount: 0 },
  ]);
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, platform: "web", host: { handlers: host.handlers } });
  await app.press("id:sidebar-session-blank");
  await app.waitUntil(() => host.fleetCalls.some(call => call.command === "get_session_mode_catalog"
    && (call.args.request as { sessionId?: string }).sessionId === "blank"));
  const custom = { ...FLEET_ACP, id: "acp:fleet:worker/custom", clientId: "fleet:worker/custom", name: "Code · Review" };
  agentModes.push(FLEET_ACP, custom);
  await app.press("agent-picker");
  await app.hover("label:agent-submenu-external");
  await app.waitFor("label:agent-option-" + FLEET_ACP.id + " >> text:" + FLEET_ACP.name);
  expect(app.shows("label:agent-option-acp:claude-code >> text:Developer host")).toBe(true);
  expect(app.shows("label:agent-option-" + FLEET_ACP.id + " >> text:Studio")).toBe(true);
  expect(app.shows("label:agent-option-" + custom.id + " >> text:Code · Review")).toBe(true);
  expect(app.shows("label:agent-option-" + custom.id + " >> text:Studio")).toBe(true);
  const hint = "text:The session host checks permissions and runs project tools. The agent’s built-in tools run on the remote device.";
  expect(app.shows(hint)).toBe(true);
  await app.press("label:agent-option-" + FLEET_ACP.id);
  await app.waitFor("label:agent-picker >> text:" + FLEET_ACP.name);
  await app.waitFor("id:sidebar-session-blank >> text:Claude Code");
  expect(app.shows("label:agent-picker >> text:Studio")).toBe(false);
  expect(app.shows("id:sidebar-session-blank >> text:Studio")).toBe(false);
  expect(backend.sessionModeWrites).toEqual([{ sessionId: "blank", workspaceId: "workspace-1", modeId: FLEET_ACP.id }]);
  await app.press("bot-capsule-trigger");
  await app.waitFor("label:acp-model-option-pro");
  expect(app.shows("id:acp-options-popover >> " + hint)).toBe(true);
  await app.press("acp-model-option-pro");
  await app.waitUntil(() => host.fleetCalls.some(call => call.command === "set_acp_session_model"));
  const calls = host.fleetCalls.filter(call => call.command === "get_acp_session_options" || call.command === "set_acp_session_model");
  expect(calls.some(call => call.command === "get_acp_session_options")).toBe(true);
  for (const call of calls) {
    expect(call).toMatchObject({ target: "owner", args: {
      request: { sessionId: "blank", workspaceId: "workspace-1", clientId: FLEET_ACP.clientId,
        ...(call.command === "get_acp_session_options" ? { observeOnly: true } : { modelId: "pro" }) },
    } });
  }
  expect(host.fleetCalls.find(call => call.command === "update_session_mode")?.target).toBe("owner");
  expect(host.pageHostCalls).toHaveLength(0);
});

test("restored ACP sessions keep custom names from old catalogs and hide routing ids when a peer is absent", async () => {
  const deviceName = "Studio · Desk";
  const legacyLabel = "Claude · Review · " + deviceName;
  const saved = [
    { sessionId: "legacy", sessionName: "From old host", agentType: FLEET_ACP.id },
    { sessionId: "absent", sessionName: "Offline peer", agentType: "acp:fleet:unreachable/review/bot" },
  ];
  const backend = createBackend({
    agentModes: [...ACP_MODES, { ...FLEET_ACP, name: legacyLabel, description: "" }],
    sessions: saved.map(row => ({ ...row, workspaceId: "workspace-1", messageCount: 1, lastActiveAt: Date.now() })),
  });
  const host = fleetAcpHost(backend, saved.map(row => ({
    ...fleetSessionRow("owner", "workspace-1", row.sessionId, row.sessionName), agentType: row.agentType,
  })), deviceName);
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, platform: "web", host: { handlers: host.handlers } });
  await app.press("id:sidebar-session-legacy");
  await app.waitFor("label:agent-picker >> text:Claude · Review");
  await app.waitFor("id:sidebar-session-legacy >> text:Claude · Review");
  expect(app.shows("label:agent-picker >> text:" + legacyLabel)).toBe(false);
  expect(app.shows("id:sidebar-session-legacy >> text:" + legacyLabel)).toBe(false);
  await app.press("id:sidebar-session-absent");
  await app.waitFor("label:agent-picker >> text:review/bot");
  await app.waitFor("id:sidebar-session-absent >> text:review/bot");
  expect(app.shows("label:agent-picker >> text:fleet:unreachable/review/bot")).toBe(false);
  expect(backend.sessionModeWrites).toHaveLength(0);
});

test("a missing workspace stdio bridge tells the user which device needs an update without rebinding the ACP", async () => {
  const backend = createBackend({
    agentModes: [...ACP_MODES, FLEET_ACP],
    sessions: [{ sessionId: "peer", workspaceId: "workspace-1", sessionName: "Peer agent",
      agentType: FLEET_ACP.id, messageCount: 0, lastActiveAt: Date.now() }],
  });
  const invoke = backend.handlers["openbitfun.invoke"]!;
  backend.handlers["openbitfun.invoke"] = args => {
    const { action, request } = args as { action: string; request?: { observeOnly?: boolean } };
    if (action !== "get_acp_session_options") return invoke(args);
    if (request?.observeOnly === false) {
      return { ok: false, error: "Service error: " + WORKSPACE_STDIO_UNAVAILABLE };
    }
    return { ok: true, value: { agentDisconnected: true, availableModels: [], configOptions: [] } };
  };
  const host = fleetAcpHost(backend, [
    { ...fleetSessionRow("owner", "workspace-1", "peer", "Peer agent"), agentType: FLEET_ACP.id, messageCount: 0 },
  ]);
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, platform: "web", host: { handlers: host.handlers } });
  await app.press("id:sidebar-session-peer");
  await app.waitFor("label:agent-picker >> text:" + FLEET_ACP.name);
  await app.press("bot-capsule-trigger");
  await app.press("acp-options-connect");
  await app.waitFor("text:The workspace stdio bridge couldn’t start. Update OpenBitFun on the device running the agent.");
  expect(app.shows("id:acp-options-popover")).toBe(true);
  expect(app.shows("label:agent-picker >> text:" + FLEET_ACP.name)).toBe(true);
  expect(backend.sessionModeWrites).toHaveLength(0);
});

test("fleet ACP workspace errors distinguish older hosts from a missing stdio bridge inside protocol wrappers", () => {
  const previous = currentLocale();
  try {
    currentLocale.set("en-US");
    expect(localizeHostError(LEGACY_WORKSPACE_UNSUPPORTED)).toBe("This agent can’t access the current project with this version of OpenBitFun. Update OpenBitFun or choose another agent.");
    currentLocale.set("zh-CN");
    expect(localizeHostError(LEGACY_WORKSPACE_UNSUPPORTED)).toBe("当前版本的 OpenBitFun 无法让该智能体访问此项目。请更新 OpenBitFun 或选择其他智能体。");
    expect(localizeHostError(WORKSPACE_STDIO_UNAVAILABLE)).toBe("工作区 stdio 桥接服务无法启动。请在运行智能体的设备上更新 OpenBitFun。");
    currentLocale.set("zh-TW");
    const wrapped = (details: string) => new Error("Service error: ACP protocol error: Internal error: " + JSON.stringify({ details }));
    expect(localizeHostError(wrapped(LEGACY_WORKSPACE_UNSUPPORTED))).toBe("目前的 OpenBitFun 版本無法讓此智能體存取專案。請更新 OpenBitFun 或選擇其他智能體。");
    expect(localizeHostError(wrapped(WORKSPACE_STDIO_UNAVAILABLE))).toBe("無法啟動工作區的 stdio 橋接服務。請在執行智能體的裝置上更新 OpenBitFun。");
    expect(localizeHostError("fleet_acp_workspace_unsupported_extra: test")).toBe("fleet_acp_workspace_unsupported_extra: test");
    expect(localizeHostError("fleet_acp_workspace_stdio_unavailable_extra: test")).toBe("fleet_acp_workspace_stdio_unavailable_extra: test");
  } finally {
    currentLocale.set(previous);
  }
});

test("historical ACP session shows sidebar badge, degraded resume banner, and ACP slash commands without spawning", async () => {
  const optionsCalls: Array<Record<string, unknown>> = [];
  const backend = createBackend({
    agentModes: ACP_MODES as never,
    sessions: [
      {
        sessionId: "acp_claude-code_hist",
        sessionName: "Fix list jitter",
        workspaceId: "workspace-1",
        agentType: "acp:claude-code",
        messageCount: 2,
        lastActiveAt: Date.now(),
        customMetadata: {
          provider: "acp",
          acpClientId: "claude-code",
          acpLastResumeError: "Original remote session expired",
        },
      },
    ],
  });
  const handlers = wrapInvoke(backend, {
    get_acp_session_options: req => {
      optionsCalls.push(req);
      return {
        agentDisconnected: true,
        availableCommands: [{ name: "plan", description: "Draft an execution plan" }],
        currentModelId: "claude-sonnet-4-5",
        availableModels: [{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5 (ACP)" }],
        configOptions: [],
      };
    },
  });

  const app = await open(APP, { ...DESKTOP, host: { handlers } });
  await openSession(app, "Fix list jitter");
  await app.waitFor("id:acp-resume-degraded-banner");
  expect(app.shows("id:sidebar-session-acp_claude-code_hist >> text:Claude Code")).toBe(true);
  expect(app.shows("text:Previous external context could not be restored")).toBe(true);
  await app.waitUntil(() => optionsCalls.length > 0);
  expect(optionsCalls.every(req => req.observeOnly === true)).toBe(true);

  // Typing `/` in the ACP session surfaces ACP-advertised commands.
  await app.type("composer", "/pl");
  await app.waitFor("label:slash-acp-plan");
  expect(app.shows("text:External agent commands")).toBe(true);
});

test("clicking a needs_setup external ACP agent navigates to Settings -> ACP", async () => {
  const backend = createBackend({
    agentModes: ACP_MODES as never,
    sessions: [
      {
        sessionId: "sess-blank",
        sessionName: "New session",
        workspaceId: "workspace-1",
        agentType: "Standard",
        messageCount: 0,
        lastActiveAt: Date.now(),
      },
    ],
  });

  const app = await open(APP, { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "New session");
  await app.waitFor("label:agent-picker");

  await app.press("agent-picker");
  await app.waitFor("label:agent-submenu-external");
  await app.press("label:agent-submenu-external");
  await app.waitFor("label:agent-option-acp:pi");
  await app.press("label:agent-option-acp:pi");
  await app.waitFor("label:acp-reload");
});

test("followed external Codex history offers Continue with Codex (ACP) when acp:codex is ready", async () => {
  const forkRequests: Record<string, unknown>[] = [];
  const modes = [
    ...ACP_MODES,
    {
      id: "acp:codex",
      name: "Codex",
      description: "codex-acp",
      runtimeKind: "acp",
      clientId: "codex",
      availability: "ready",
    },
  ];
  const codexSource = {
    sessionId: "external-codex-1",
    sessionName: "Imported Codex task",
    workspaceId: "workspace-1",
    agentType: "Standard",
    messageCount: 1,
    lastActiveAt: Date.now(),
    customMetadata: {
      externalHistoryMode: "follow",
      importedFrom: "codex",
      sourceSessionId: "019a-codex-native",
    },
  };
  const acpBranch = {
    sessionId: "branch-acp-codex-1",
    sessionName: "Imported Codex task (ACP)",
    workspaceId: "workspace-1",
    agentType: "acp:codex",
    messageCount: 1,
    lastActiveAt: Date.now(),
    customMetadata: {
      sessionProvider: "acp",
      acpClientId: "codex",
      acpRemoteSessionId: "019a-codex-native",
      externalBranchOf: {
        sessionId: "external-codex-1",
        ecosystemId: "codex",
        sourceSessionId: "019a-codex-native",
      },
    },
  };
  let forked = false;
  const backend = createBackend({
    agentModes: modes as never,
    sessions: [codexSource],
  });
  const handlers = wrapInvoke(backend, {
    list_persisted_sessions_page: () => ({
      sessions: forked ? [acpBranch, codexSource] : [codexSource],
      totalTopLevelCount: forked ? 2 : 1,
      hasMore: false,
    }),
    get_session_transcript_view: req => {
      const sid = String(req.sessionId ?? req.session_id ?? "");
      const isBranch = sid === acpBranch.sessionId;
      return {
        sessionId: sid,
        mode: "full",
        hasEarlier: false,
        turns: [{
          turnId: "turn-1",
          turnIndex: 0,
          kind: "user_dialog",
          status: "done",
          settled: true,
          user: { id: "prior-user", text: "Inspect the repo", timestampMs: Date.now() - 1000 },
          items: [],
        }],
        externalHistory: isBranch
          ? { kind: "branch", ecosystemId: "codex", sourceSessionId: "external-codex-1" }
          : { kind: "source", ecosystemId: "codex", viewedTurnId: "turn-1", incomplete: false },
      };
    },
    fork_session: req => {
      forkRequests.push(req);
      forked = true;
      return {
        sessionId: acpBranch.sessionId,
        sessionName: acpBranch.sessionName,
        agentType: "acp:codex",
      };
    },
    get_acp_session_options: () => ({
      agentDisconnected: true,
      availableModels: [],
      configOptions: [],
      availableCommands: [],
    }),
  });

  const app = await open(APP, { ...DESKTOP, host: { handlers } });
  await openSession(app, "Imported Codex task");
  await app.waitFor("label:external-history-continue-acp");
  expect(app.shows("text:Continue with Codex (ACP)")).toBe(true);
  expect(app.shows("label:external-history-fork")).toBe(true);

  await app.press("external-history-continue-acp");
  await app.waitFor("text:Managed by Codex");
  expect(forkRequests).toHaveLength(1);
  expect(forkRequests[0]).toMatchObject({
    source_session_id: "external-codex-1",
    source_turn_id: "turn-1",
    workspace_id: "workspace-1",
    target_agent_type: "acp:codex",
  });
});

test("localizeHostError translates raw ACP resume provider-mismatch and active-writer JSON errors", () => {
  const rawProviderError = `Service error: ACP protocol error: Internal error: {\n  "details": "failed to load configuration: Cannot change this thread's model provider from \`openai\` to \`custom\` on resume.\\n\\nCheck /Users/user/.codex"\n}`;
  const rawBusyError = `Service error: ACP protocol error: Invalid request: This Codex session is in use by another Codex client: {"reason":"thread_active_writer"}`;
  const previous = currentLocale();
  try {
    currentLocale.set("zh-CN");
    const zhProvider = localizeHostError(rawProviderError);
    expect(zhProvider).toContain("无法通过 ACP 恢复该历史会话");
    expect(zhProvider).toContain("openai");
    expect(zhProvider).toContain("custom");
    expect(zhProvider).not.toContain("\"details\"");

    const zhBusy = localizeHostError(rawBusyError);
    expect(zhBusy).toContain("其他客户端");

    const zhEmpty = localizeHostError(
      "Service error: ACP client 'opencode' finished without a response (model: opencode/big-pickle). Check the selected model, account sign-in, or network proxy settings.",
    );
    expect(zhEmpty).toContain("未返回任何内容");
    expect(zhEmpty).toContain("opencode/big-pickle");

    currentLocale.set("en-US");
    const enProvider = localizeHostError(rawProviderError);
    expect(enProvider).toContain("Cannot resume via ACP");
    expect(enProvider).toContain("openai");
    expect(enProvider).toContain("custom");

    const enEmpty = localizeHostError(
      "Service error: ACP client 'opencode' finished without a response. Check the selected model, account sign-in, or network proxy settings.",
    );
    expect(enEmpty).toContain("finished without returning a response");
    expect(enEmpty).toContain("opencode");
  } finally {
    currentLocale.set(previous);
  }
});

test("compact agent picker drills down into external agents submenu and backs out cleanly", async () => {
  const longDevice = "Build workstation with a very long device name";
  const backend = createBackend({
    agentModes: [...ACP_MODES, { ...FLEET_ACP, description: longDevice }] as never,
    sessions: [
      {
        sessionId: "sess-compact",
        sessionName: "Compact session",
        workspaceId: "workspace-1",
        agentType: "Standard",
        messageCount: 0,
        lastActiveAt: Date.now(),
      },
    ],
  });

  const app = await open(APP, { width: 420, height: 840, platform: "macos" as const, host: { handlers: backend.handlers } });
  await app.waitFor("Compact session");
  await app.press("Compact session");
  await app.waitFor("composer-plus");

  await app.press("composer-plus");
  await app.waitFor("label:agent-picker");
  await app.press("agent-picker");
  await app.waitFor("label:agent-option-Standard");
  expect(app.shows("label:agent-submenu-external")).toBe(true);
  expect(app.shows("label:agent-option-acp:claude-code")).toBe(false);

  // Tapping External agents drills down inside the same popover.
  await app.press("label:agent-submenu-external");
  await app.waitFor("label:agent-submenu-back");
  expect(app.shows("label:agent-option-acp:claude-code")).toBe(true);
  const row = "label:agent-option-" + FLEET_ACP.id;
  const name = app.layout(row + " >> text:" + FLEET_ACP.name)!;
  const device = app.layout(row + " >> text:" + longDevice)!;
  expect(name.width).toBeGreaterThan(0);
  expect(device.width).toBeGreaterThan(0);
  expect(device.x).toBeGreaterThanOrEqual(name.x + name.width);
  expect(device.x + device.width).toBeLessThanOrEqual(app.layout(row)!.x + app.layout(row)!.width);
  expect(app.shows("label:agent-picker-manage-acp")).toBe(true);
  expect(app.shows("label:agent-option-Standard")).toBe(false);

  // Tapping back returns to the 4 main modes without closing the picker.
  await app.press("label:agent-submenu-back");
  await app.waitFor("label:agent-option-Standard");
  expect(app.shows("label:agent-option-acp:claude-code")).toBe(false);
});

function handoffHost(supported = true) {
  const seen: Record<string, unknown>[] = [];
  const submitted: Record<string, unknown>[] = [];
  const agentModes: Record<string, unknown>[] = [...ACP_MODES,
    { id: "acp:agy", name: "Antigravity CLI", runtimeKind: "acp", clientId: "agy", availability: "ready" },
    { id: "acp:codex", name: "Codex", runtimeKind: "acp", clientId: "codex", availability: "ready" },
  ];
  const backend = createBackend({
    agentModes,
    sessions: [
      { sessionId: "acp-work", sessionName: "Build a menu", workspaceId: "workspace-1",
        agentType: "acp:claude-code", messageCount: 4, lastActiveAt: Date.now() },
      { sessionId: "other", sessionName: "Another task", workspaceId: "workspace-1",
        agentType: "acp:claude-code", messageCount: 2, lastActiveAt: Date.now() - 100 },
    ],
  });
  const handlers = wrapInvoke(backend, {
    get_acp_session_options: req => {
      seen.push(req);
      return {
        ...(supported ? { supportsAgentHandoff: true } : {}),
        availableCommands: [{ name: req.clientId === "codex" ? "compact" : "plan", description: "Agent command" }],
        currentModelId: "model",
        availableModels: [{ id: "model", name: "Model for " + req.clientId }],
        configOptions: [],
        ...(req.handoffFromClientId ? { handoffRevision: "v1", handoffExcerpts: [
          { turnId: "t1", question: "Design the menu", answer: "Place it on the left", clientId: "claude-code" },
          { turnId: "t2", question: "Check the layout", answer: "Fits on mobile", clientId: "agy" },
        ] } : {}),
      };
    },
    submit_user_message: req => {
      submitted.push(req);
      return { outcome: "started", turnId: req.turnId };
    },
  });
  return { backend, handlers, seen, submitted, agentModes };
}

async function pickRecipient(app: Awaited<ReturnType<typeof open>>, clientId: string) {
  await app.press("agent-picker");
  await app.waitFor("text:Next message");
  expect(app.shows("label:agent-submenu-external")).toBe(false);
  await app.press("label:agent-option-acp:" + clientId);
  await app.waitFor("text:Share 2 turns");
}

test("running ACP keeps Stop beside Steer and submits to the same conversation", async () => {
  const { backend, handlers, submitted } = handoffHost();
  const invoke = handlers["openbitfun.invoke"]!;
  handlers["openbitfun.invoke"] = args => {
    if (args.action === "submit_user_message") {
      submitted.push(args.request as Record<string, unknown>);
      return { ok: true, value: { outcome: "steered", turnId: "live", steeringId: "followup" }, transport: "dev" };
    }
    return invoke(args);
  };
  const app = await open(APP, { ...DESKTOP, host: { handlers } });
  await openSession(app, "Build a menu");
  await app.waitFor("Model for claude-code");
  backend.setRunningTurn("acp-work", "live");
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "acp-work", turnId: "live", agentType: "acp:claude-code", userInput: "check" },
  });
  await app.waitFor("label:Stop");
  await app.type("composer", "Check the docs too");
  await app.waitFor("id:acp-steer");
  expect(app.shows("label:Stop")).toBe(true);
  await app.press("id:acp-steer");
  await app.waitUntil(() => submitted.length === 1);
  expect(submitted[0]).toMatchObject({
    sessionId: "acp-work", agentType: "acp:claude-code", sendDuringTurn: "immediate", text: "Check the docs too",
  });
  await app.type("composer", "unsent text");
  await app.press("label:Stop");
  await app.waitUntil(() => backend.actions().includes("stop_dialog_turn"));
  expect(backend.calls.find(call => call.action === "stop_dialog_turn")?.request)
    .toMatchObject({ sessionId: "acp-work", dialogTurnId: "live" });
  expect(app.value("composer")).toBe("unsent text");
});

test("choose another ACP inline, preview selected text and submit only IDs without rebinding the session", async () => {
  const { handlers, backend, seen, submitted } = handoffHost();
  const app = await open(APP, { ...DESKTOP, host: { handlers } });
  await openSession(app, "Build a menu");
  await app.waitFor("Model for claude-code");
  await app.type("composer", "Implement this");
  await pickRecipient(app, "codex");
  await app.waitFor("Model for codex");
  expect(app.shows("text:Claude Code → Codex")).toBe(true);
  expect(app.value("composer")).toBe("Implement this");
  expect(seen.some(req => req.clientId === "codex" && req.handoffFromClientId === "claude-code")).toBe(true);
  expect(submitted).toHaveLength(0);
  await app.press("id:acp-handoff-context");
  await app.waitFor("text:Fits on mobile");
  await app.press("id:acp-handoff-turn-t1");
  await app.waitFor("text:Share 1 turn");
  await app.submit("composer");
  await app.waitUntil(() => submitted.length === 1);
  expect(submitted[0]?.sessionId).toBe("acp-work");
  expect(submitted[0]?.agentType).toBe("acp:codex");
  expect(submitted[0]?.text).toBe("Implement this");
  expect(submitted[0]?.displayText).toBe("Implement this");
  expect(submitted[0]?.userMessageMetadata).toEqual({
    acpHandoff: { fromClientId: "claude-code", toClientId: "codex", turnIds: ["t2"], revision: "v1" },
  });
  expect(seen.every(req => req.observeOnly === true)).toBe(true);
  expect(backend.calls.some(call => call.action === "update_session_mode")).toBe(false);
  await app.waitUntil(() => !app.shows("id:acp-handoff-preview"));
  expect(app.shows("Model for codex")).toBe(true);
});

test("the proposed ACP stays with a session draft and undo restores the previous model and text", async () => {
  const { handlers, submitted } = handoffHost();
  const app = await open(APP, { ...DESKTOP, host: { handlers } });
  await openSession(app, "Build a menu");
  await app.waitFor("Model for claude-code");
  await app.type("composer", "Validate the design");
  await pickRecipient(app, "agy");
  await app.press("id:acp-handoff-context");
  await app.press("id:acp-handoff-all");
  await app.waitFor("text:No new context");
  await openSession(app, "Another task");
  await app.waitUntil(() => !app.shows("id:acp-handoff-preview"));
  await openSession(app, "Build a menu");
  await app.waitFor("text:No new context");
  await app.press("id:acp-handoff-undo");
  await app.waitFor("Model for claude-code");
  expect(app.value("composer")).toBe("Validate the design");
  expect(submitted).toHaveLength(0);
});

test("compact ACP picker sends a recipient slash command unchanged without history or native dispatch", async () => {
  const { handlers, backend, submitted } = handoffHost();
  const app = await open(APP, { width: 390, height: 844, platform: "ios", host: { handlers } });
  await openSession(app, "Build a menu");
  await app.waitFor("label:agent-picker");
  await pickRecipient(app, "codex");
  await app.type("composer", "/compact");
  await app.waitFor("text:Command only");
  await app.submit("composer");
  await app.waitUntil(() => submitted.length === 1);
  expect(submitted[0]?.text).toBe("/compact");
  expect(submitted[0]?.userMessageMetadata).toEqual({
    acpHandoff: { fromClientId: "claude-code", toClientId: "codex", turnIds: [] },
  });
  expect(backend.calls.some(call => call.action === "execute_session_command")).toBe(false);
});

test("an older host keeps the active ACP and explains why handoff is unavailable", async () => {
  const { handlers, submitted } = handoffHost(false);
  const app = await open(APP, { ...DESKTOP, host: { handlers } });
  await openSession(app, "Build a menu");
  await app.waitFor("Model for claude-code");
  await app.press("agent-picker");
  await app.waitFor("text:Update the host to switch agents in this conversation.");
  expect(app.shows("id:acp-handoff-preview")).toBe(false);
  expect(submitted).toHaveLength(0);
});

test("a rejected handoff keeps the draft, recipient and selected context until the user retries", async () => {
  const { handlers, submitted } = handoffHost();
  const invoke = handlers["openbitfun.invoke"]!;
  let rejected = false;
  handlers["openbitfun.invoke"] = args => {
    if (args.action === "submit_user_message" && !rejected) {
      rejected = true;
      return { ok: false, error: "The ACP conversation changed. Review the handoff again before sending." };
    }
    return invoke(args);
  };
  const app = await open(APP, { ...DESKTOP, host: { handlers } });
  await openSession(app, "Build a menu");
  await app.waitFor("Model for claude-code");
  await pickRecipient(app, "agy");
  await app.press("id:acp-handoff-context");
  await app.press("id:acp-handoff-turn-t2");
  await app.type("composer", "Plan the work");
  await app.submit("composer");
  await app.waitUntil(() => rejected && app.value("composer") === "Plan the work");
  expect(app.shows("text:Share 1 turn")).toBe(true);
  await app.press("id:acp-handoff-undo");
  await app.waitFor("Model for claude-code");
  await app.submit("composer");
  await app.waitUntil(() => submitted.length === 1);
  expect(submitted[0]?.agentType).toBe("acp:claude-code");
  expect(submitted[0]?.userMessageMetadata).toBeUndefined();
});

test("handoff in the right split pane leaves the left composer intact", async () => {
  const { handlers, submitted } = handoffHost();
  const app = await open(APP, { ...DESKTOP, width: 1500, host: { handlers } });
  await openSession(app, "Build a menu");
  await app.waitFor("Model for claude-code");
  await app.type("composer", "Stay here");
  await app.press("id:session-split-toggle");
  await app.waitFor("label:secondary-agent-picker");
  await app.press("secondary-agent-picker");
  await app.waitFor("text:Next message");
  await app.press("label:agent-option-acp:agy");
  await app.waitFor("text:Share 2 turns");
  await app.type("secondary-composer", "Plan it");
  await app.submit("secondary-composer");
  await app.waitUntil(() => submitted.length === 1);
  expect(submitted[0]?.sessionId).toBe("other");
  expect(submitted[0]?.agentType).toBe("acp:agy");
  expect(app.value("composer")).toBe("Stay here");
  expect(app.shows("label:agent-picker >> text:Claude Code")).toBe(true);
});

test("the split pane refreshes its own ACP recipients and hands off to a peer with the same local client id", async () => {
  const { backend, handlers, submitted, seen, agentModes } = handoffHost();
  Object.assign(backend.handlers, handlers);
  const host = fleetAcpHost(backend, [
    { ...fleetSessionRow("owner", "workspace-1", "acp-work", "Build a menu"), agentType: "acp:claude-code" },
    { ...fleetSessionRow("owner", "workspace-1", "other", "Another task"), agentType: "acp:claude-code" },
  ]);
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, width: 1500, platform: "web", host: { handlers: host.handlers } });
  await app.press("id:sidebar-session-acp-work");
  await app.waitFor("Model for claude-code");
  await app.press("id:session-split-toggle");
  await app.waitFor("label:secondary-agent-picker");
  await app.waitUntil(() => host.fleetCalls.some(call => call.command === "get_session_mode_catalog"
    && (call.args.request as { sessionId?: string }).sessionId === "other"));
  agentModes.push(FLEET_ACP);
  await app.press("secondary-agent-picker");
  await app.waitFor("text:Next message");
  await app.press("label:agent-option-" + FLEET_ACP.id);
  await app.waitFor("text:Claude Code → " + FLEET_ACP.name);
  await app.waitFor("label:secondary-agent-picker >> text:" + FLEET_ACP.name);
  expect(app.shows("label:agent-picker >> text:Claude Code")).toBe(true);
  expect(seen.some(req => req.clientId === FLEET_ACP.clientId && req.handoffFromClientId === "claude-code")).toBe(true);
  await app.type("secondary-composer", "Plan the change");
  await app.submit("secondary-composer");
  await app.waitUntil(() => submitted.length > 0);
  expect(submitted[0]).toMatchObject({ sessionId: "other", agentType: FLEET_ACP.id,
    userMessageMetadata: { acpHandoff: { fromClientId: "claude-code", toClientId: FLEET_ACP.clientId } } });
  expect(host.fleetCalls.find(call => call.command === "submit_user_message")?.target).toBe("owner");
  expect(backend.sessionModeWrites).toHaveLength(0);
});

test("an OBP controller previews and submits to the session owner, including on SSH workspaces", async () => {
  const { backend, handlers, submitted } = handoffHost();
  Object.assign(backend.handlers, handlers);
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "entry" },
    navigator: { revision: 1, full: true, removedDeviceIds: [], devices: [
      fleetDeviceRow("entry", "Controller", [], { isClientDevice: true }),
      fleetDeviceRow("owner", "Developer host", [{
        workspaceId: "workspace-1", name: "Project", rootPath: "/home/dev/project", kind: "remote_ssh",
        connectionId: "ssh-dev", sshHost: "build.example.com",
        sessions: [{ ...fleetSessionRow("owner", "workspace-1", "acp-work", "Build a menu"), agentType: "acp:claude-code" }],
      }]),
    ] },
  });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, platform: "web", host: { handlers: host.handlers } });
  await app.press("id:sidebar-session-acp-work");
  await app.waitFor("Model for claude-code");
  await app.press("agent-picker");
  await app.waitFor("text:Next message");
  await app.waitFor("label:agent-option-acp:codex >> text:build.example.com");
  await app.press("label:agent-option-acp:codex");
  await app.waitFor("text:Share 2 turns");
  await app.type("composer", "Implement it");
  await app.submit("composer");
  await app.waitUntil(() => submitted.length === 1);
  expect(submitted[0]?.workspaceId).toBe("workspace-1");
  const requests = host.fleetCalls.filter(call =>
    call.command === "get_acp_session_options" || call.command === "submit_user_message");
  expect(requests.some(call => call.command === "submit_user_message")).toBe(true);
  expect(requests.every(call => call.target === "owner")).toBe(true);
  expect(host.pageHostCalls).toHaveLength(0);
});

test("a host downgrade after preview blocks recipient model writes and submission", async () => {
  const { handlers, submitted } = handoffHost();
  const invoke = handlers["openbitfun.invoke"]!;
  let downgraded = false;
  let writes = 0;
  handlers["openbitfun.invoke"] = args => {
    if (downgraded && args.action === "get_acp_session_options") {
      return { ok: true, value: { availableModels: [], configOptions: [] } };
    }
    if (args.action === "set_acp_session_model") writes++;
    return invoke(args);
  };
  const app = await open(APP, { ...DESKTOP, host: { handlers } });
  await openSession(app, "Build a menu");
  await app.waitFor("Model for claude-code");
  await pickRecipient(app, "codex");
  downgraded = true;
  await app.press("bot-capsule-trigger");
  await app.waitFor("label:acp-model-option-model");
  await app.press("acp-model-option-model");
  await app.waitFor("text:Update the host to switch agents in this conversation.");
  expect(writes).toBe(0);
  await app.keyboard.press("escape");
  await app.type("composer", "Do the work");
  await app.submit("composer");
  await app.waitUntil(() => app.value("composer") === "Do the work" && app.shows("id:acp-handoff-preview"));
  expect(submitted).toHaveLength(0);
});
