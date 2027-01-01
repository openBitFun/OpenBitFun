// Spaces everywhere (wave 22, P4; tauri-gap §1.4, §4.3): a Space opens inside
// the app on every client and its frame's calls run on the Space's device
// through `miniapp_inline`; versions, customization drafts and grants run
// there too; the account catalog lists Spaces on other devices; Library ›
// Spaces has the quiet "Apps | Cards | Market | Submissions" switch.

import { expect, open, test } from "nsh/test";
import { currentLocale, localizeHostError } from "../src/i18n";
import { composerValue, createBackend, fleetDeviceRow, fleetObpHost, openSession, type Backend } from "./support";
import { SpaceFrameSession, SPACE_FRAME_SHIM, spaceDeliverScript, spaceDocumentBaseUrl } from "../src/spaceFrame";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };
const PHONE = { width: 375, height: 812, platform: "macos" as const };

test("frame drains accepted drafts before releasing the view or reopening on the same device", async () => {
  for (const failFirst of [false, true]) {
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const order: string[] = [];
    const replies: unknown[] = [];
    const frame = (deviceId: string, label: string) => new SpaceFrameSession("drafts", null, {
      deviceId,
      deliver: message => replies.push(message),
      invoke: async (method, params) => {
        if (method === "poll") return { events: [], cursor: 0 };
        if (method === "open") {
          order.push(label + ":open");
          return { app: { compiled_html: "<input>" }, instance: { instanceId: label }, view: { viewId: label } };
        }
        if (method === "rpc") {
          const request = params.params as { params: { key: string; value: string } };
          order.push(String(params.viewId) + ":" + request.params.value);
          if (request.params.value === "a") {
            await gate;
            if (failFirst) throw new Error("lease expired");
          }
        } else if (method === "close") order.push(label + ":close");
        return null;
      },
    });
    const old = frame("one", "old");
    await old.open();
    const writes = ["a", "ab", "abc", "abcd"].map(value => old.receive(JSON.stringify({
      id: value, method: "worker.call", params: { method: "storage.set", params: { key: "field", value, coalesce: true } },
    })));
    const closing = old.close();
    const cancelled = frame("one", "cancelled");
    const cancelledOpen = cancelled.open();
    await cancelled.close();
    const next = frame("one", "new");
    const opening = next.open();
    const other = frame("two", "other");
    await other.open();
    expect(order).toEqual(["old:open", "old:a", "other:open"]);
    resume();
    await Promise.all([...writes, closing, cancelledOpen, opening]);
    expect(order).toEqual(["old:open", "old:a", "other:open", "old:abcd", "old:close", "new:open"]);
    expect(replies).toEqual([]);
    expect(old.status()).toBe("closed");
    await next.close();
    await other.close();
  }
});

test("remounted documents read the last accepted snapshot without combining normal Worker writes", async () => {
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const values: string[] = [];
  const session = new SpaceFrameSession("drafts", null, {
    deliver: () => {},
    invoke: async (method, params) => {
      if (method === "tab") values.push(method);
      if (method !== "rpc") return null;
      const op = params.params as { method: string; params: { value?: string } };
      const value = op.params.value ?? op.method;
      values.push(value);
      if (value === "first") await gate;
      return null;
    },
  });
  const write = (value: string, coalesce = false) => session.receive(JSON.stringify({
    method: "worker.call", params: { method: "storage.set", params: { key: coalesce ? "draft" : "other", value, coalesce } },
  }));
  const first = write("first", true);
  const last = write("last", true);
  const read = session.receive(JSON.stringify({ method: "worker.call", params: { method: "storage.get", params: { key: "draft" } } }));
  const transfer = session.transferToTab();
  await Promise.all([write("one"), write("two"), write("three")]);
  expect(values).toEqual(["first", "one", "two", "three"]);
  resume();
  await Promise.all([first, last, read, transfer]);
  expect(values.slice(-3)).toEqual(["last", "storage.get", "tab"]);
  await session.close();
});

test("a second host gives actionable MiniApp guidance without hiding other launch failures", () => {
  const previous = currentLocale();
  const busy = "unsupported_in_native_host: miniapp_inline (another OpenBitFun host owns MiniApps for this profile; quit it and restart)";
  const other = "unsupported_in_native_host: miniapp_inline (no desktop shell is attached)";
  try {
    for (const locale of ["en-US", "zh-CN", "zh-TW"] as const) {
      currentLocale.set(locale);
      const reason = localizeHostError(busy);
      expect(reason).toContain(locale === "en-US" ? "restart" : locale === "zh-CN" ? "重启" : "重新啟動");
      expect(reason.includes("miniapp_inline")).toBe(false);
      expect(localizeHostError(other)).toBe(other);
    }
  } finally {
    currentLocale.set(previous);
  }
});

const BOARD = {
  id: "space-board",
  name: "Release Tracker",
  description: "Tracks release blockers.",
  icon: "layout-grid",
  category: "developer",
  tags: [],
  version: 3,
  created_at: 1763000000000,
  updated_at: 1763100000000,
  runtime_profile: "compatibility",
  permissions: { fs: { read: ["."], write: [] }, node: { enabled: true } },
  permission_badges: ["filesystem", "node_worker"],
  i18n: { locales: { "en-US": { description: "Keeps release blockers visible.", tags: ["Releases"] } } },
};

interface SpacesState {
  inline: Array<Record<string, unknown>>;
  draftSynced: boolean;
}

function withSpaces(backend: Backend, state: SpacesState, apps = [BOARD]): Backend {
  const original = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = (data ?? {}) as { action?: string; request?: Record<string, unknown>; raw?: Record<string, unknown> };
    const action = args.action ?? "";
    const request = (args.request ?? args.raw ?? {}) as Record<string, any>;
    const record = () => backend.calls.push({ action, request: args.request ?? args.raw, raw: "raw" in args });
    const ok = (value: unknown) => {
      record();
      return { ok: true, value, transport: "dev" };
    };
    switch (action) {
      case "list_miniapps":
        return ok(apps);
      case "miniapp_worker_list_running":
        return ok([]);
      case "miniapp_presentation":
        return ok(null);
      case "get_miniapp_versions":
        return ok([1, 2, 3]);
      case "miniapp_account_catalog":
        return ok({
          scope: "account",
          thisDevice: "desk",
          apps: [
            { appId: "space-board", name: "Release Tracker", description: "", icon: "", category: "", version: 3, updatedAt: 3, runtimeProfile: "compatibility", needsDevice: true, installedHere: true, devices: [{ deviceId: "desk", version: 3, updatedAt: 3 }, { deviceId: "laptop-1", version: 2, updatedAt: 2 }] },
            { appId: "space-far", name: "Garden Log", description: "Plant notes", icon: "", category: "utilities", version: 1, updatedAt: 1, runtimeProfile: "compatibility", needsDevice: false, installedHere: false, devices: [{ deviceId: "laptop-1", version: 1, updatedAt: 1 }] },
          ],
        });
      case "miniapp_inline": {
        state.inline.push(request);
        if (request.method === "open") {
          const id = String(request.params?.appId ?? "");
          return ok({
            instance: { instanceId: `inst-${id}` },
            view: { viewId: `view-${id}`, kind: "tab" },
            app: { id, name: id === "space-far" ? "Garden Log" : "Release Tracker", compiled_html: "<main>Space</main>", runtime_profile: "compatibility" },
            locale: "en-US",
            appearanceMode: "dark",
          });
        }
        if (request.method === "poll") return ok({ events: [], cursor: 0 });
        return ok(null);
      }
      case "rollback_miniapp":
        return ok({ ...BOARD, version: request.version });
      case "miniapp_create_draft":
        return ok({ app_id: "space-board", draft_id: "d-1", source_version: 3, status: "active", draft_root: "/drafts/space-board/d-1", created_at: 1, updated_at: 1 });
      case "miniapp_sync_draft_from_fs":
        state.draftSynced = true;
        return ok({ app_id: "space-board", draft_id: "d-1", source_version: 3, status: "active", draft_root: "/drafts/space-board/d-1", created_at: 1, updated_at: 2 });
      case "miniapp_permission_diff_for_draft":
        return ok({ high_risk: true, added: ["shell: git"], expanded: [], removed: [] });
      case "miniapp_apply_draft":
        return ok({ ...BOARD, version: 4 });
      case "miniapp_discard_draft":
      case "grant_miniapp_workspace":
        return ok(null);
      default:
        return original(data);
    }
  };
  return backend;
}

async function openSpaces(app: Awaited<ReturnType<typeof open>>): Promise<void> {
  await app.waitFor("Library");
  if (!app.shows("library-tab-spaces")) await app.press("Library");
  await app.press("library-tab-spaces");
  await app.waitFor("Release Tracker");
}

test("installed Space search matches localized copy and account apps, preserves filters on back, and resets", async () => {
  const backend = withSpaces(createBackend(), { inline: [], draftSynced: false }, [
    BOARD,
    { ...BOARD, id: "space-notebook", name: "Notebook", category: "productivity",
      description: "Daily notes", created_at: BOARD.created_at + 1,
      i18n: { locales: { "en-US": { description: "Daily notes", tags: [] } } } },
  ]);
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSpaces(app);
  await app.waitFor("Garden Log");
  expect(app.texts().indexOf("Notebook")).toBeGreaterThanOrEqual(0);
  expect(app.texts().indexOf("Notebook")).toBeLessThan(app.texts().indexOf("Release Tracker"));
  const catalogReads = () => backend.calls.filter(call =>
    ["list_miniapps", "miniapp_account_catalog", "miniapp_market_browse"].includes(call.action)).length;
  const readsBeforeTyping = catalogReads();

  await app.type("label:spaces-search", "  RELEASES  ");
  await app.waitUntil(() => !app.shows("label:space-elsewhere-space-far") && !app.shows("id:space-details-space-notebook"));
  await app.press("label:spaces-category");
  await app.press("label:spaces-category-developer");
  await app.press("id:space-details-space-board");
  await app.waitFor("label:space-installed-details");
  await app.press("label:space-detail-back");
  await app.waitFor("id:space-details-space-board");
  expect(app.value("label:spaces-search")).toBe("  RELEASES  ");
  expect(app.shows("id:space-details-space-notebook")).toBe(false);

  await app.press("label:Clear search");
  expect(app.shows("id:space-details-space-board")).toBe(true);
  expect(app.shows("id:space-details-space-notebook")).toBe(false);
  await app.press("label:spaces-category");
  await app.press("label:spaces-category-utilities");
  await app.type("label:spaces-search", "plant notes");
  await app.waitFor("label:space-elsewhere-space-far");
  expect(app.shows("id:space-details-space-board")).toBe(false);
  expect(app.shows("label:spaces-no-matches")).toBe(false);

  await app.type("label:spaces-search", "missing");
  await app.waitFor("label:spaces-no-matches");
  await app.press("label:spaces-reset-filters");
  await app.waitFor("id:space-details-space-board");
  expect(app.shows("id:space-details-space-notebook")).toBe(true);
  expect(app.shows("label:space-elsewhere-space-far")).toBe(true);
  expect(app.value("label:spaces-search")).toBe("");
  expect(catalogReads()).toBe(readsBeforeTyping);
});

test("frame bridge: SDK calls become miniapp_inline rpc on the device, locale is local, agent requests are claimed and answered", async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const delivered: unknown[] = [];
  let notifyAgentRequest!: () => void;
  let notifyWorkerEvent!: () => void;
  const agentRequestDelivered = new Promise<void>(resolve => { notifyAgentRequest = resolve; });
  const workerEventDelivered = new Promise<void>(resolve => { notifyWorkerEvent = resolve; });
  let polls = 0;
  let ready = false;
  const session = new SpaceFrameSession("space-board", "/work/repo", {
    invoke: async (method, params) => {
      calls.push({ method, params });
      if (method === "open")
        return {
          instance: { instanceId: "inst-1" },
          view: { viewId: "view-1" },
          app: { name: "Release Tracker", compiled_html: "<main>Space</main>" },
          locale: "zh-CN",
          appearanceMode: "light",
        };
      if (method === "ready") ready = true;
      if (method === "poll") {
        if (!ready) {
          await new Promise(resolve => setTimeout(resolve, 5));
          return { events: [], cursor: 0 };
        }
        polls += 1;
        if (polls === 1)
          return { events: [{ sequence: 1, event: "agentRequest", payload: { requestId: "r-1", method: "observe", schemaVersion: "agent.v1" } }], cursor: 1 };
        if (polls === 2) return { events: [{ sequence: 2, event: "worker:event", payload: { event: "tick", data: 1 } }], cursor: 2 };
        await new Promise(resolve => setTimeout(resolve, 20));
        return { events: [], cursor: 2 };
      }
      if (method === "agentClaim") return { accepted: true };
      if (method === "rpc") return { ok: true, echo: params.method };
      return null;
    },
    deliver: message => {
      delivered.push(message);
      const event = message as { type?: string; requestId?: string; event?: string };
      if (event.type === "openbitfun:miniapp-agent-request" && event.requestId === "r-1") notifyAgentRequest();
      if (event.type === "openbitfun:event" && event.event === "worker:event") notifyWorkerEvent();
    },
    pollWaitMs: 0,
  });
  await session.open("light");
  const opened = calls.find(call => call.method === "open")!;
  expect(opened.params).toMatchObject({ appId: "space-board", workspacePath: "/work/repo", shellCapabilities: ["miniapp_agent_bridge_v1"], appearanceMode: "light" });
  expect(String(opened.params.nonce).length >= 16).toBe(true);
  expect(session.bootstrap()?.html).toBe("<main>Space</main>");

  await session.pageLoaded();
  expect(session.status()).toBe("ready");
  expect(calls.find(call => call.method === "ready")?.params).toMatchObject({ instanceId: "inst-1", viewId: "view-1", nonce: opened.params.nonce });

  // A docked frame is a fresh document, while the host view stays ready.
  const vars = { "--openbitfun-bg": "canvas" };
  session.setAppearance("dark", vars);
  const beforeDock = delivered.length;
  await session.pageLoaded();
  expect(delivered.slice(beforeDock)).toContainEqual({
    type: "openbitfun:event", event: "appearanceChange", payload: { mode: "dark", vars },
  });
  expect(calls.filter(call => call.method === "ready")).toHaveLength(1);
  await session.receive(JSON.stringify({ id: "theme", method: "openbitfun/request-appearance" }));
  expect(delivered).toContainEqual({ jsonrpc: "2.0", id: "theme", result: { mode: "dark", vars } });

  // worker.call from the page: one rpc on the device, the answer goes back by id.
  await session.receive(JSON.stringify({ jsonrpc: "2.0", id: "rpc-7", method: "worker.call", params: { method: "status", params: {} } }));
  const rpc = calls.find(call => call.method === "rpc")!;
  expect(rpc.params).toMatchObject({
    instanceId: "inst-1",
    viewId: "view-1",
    method: "worker.call",
    params: { method: "status", params: {} },
  });
  expect(delivered).toContainEqual({ jsonrpc: "2.0", id: "rpc-7", result: { ok: true, echo: "worker.call" } });

  // Locale comes from the device's bootstrap, without a round trip.
  const before = calls.length;
  await session.receive(JSON.stringify({ jsonrpc: "2.0", id: "l-1", method: "openbitfun/request-locale" }));
  expect(calls.length).toBe(before);
  expect(delivered).toContainEqual({ jsonrpc: "2.0", id: "l-1", result: { locale: "zh-CN" } });

  // A dialog needs the desktop Shell: refused with a reason, never faked.
  await session.receive(JSON.stringify({ jsonrpc: "2.0", id: "d-1", method: "dialog.open", params: {} }));
  const refusal = delivered.find(item => (item as { id?: string }).id === "d-1") as { error?: { message: string } };
  expect(refusal.error?.message ?? "").toContain("own window");

  // The polled agent request was claimed and forwarded into the page …
  await agentRequestDelivered;
  expect(calls.some(call => call.method === "agentClaim" && call.params.requestId === "r-1")).toBe(true);
  expect(delivered).toContainEqual({ type: "openbitfun:miniapp-agent-request", schemaVersion: "agent.v1", requestId: "r-1", method: "observe" });
  expect(session.agentLog()[0]).toMatchObject({ requestId: "r-1", method: "observe", outcome: "pending" });
  // … and the page's answer goes back with what it declared.
  await session.receive(JSON.stringify({ type: "openbitfun:miniapp-agent-ready", capabilities: ["observe", "act"], actions: ["next"] }));
  await session.receive(JSON.stringify({ type: "openbitfun:miniapp-agent-response", requestId: "r-1", ok: true, value: { state: 1 } }));
  expect(calls.find(call => call.method === "agentResponse")?.params).toMatchObject({
    requestId: "r-1",
    ok: true,
    value: { state: 1 },
    capabilities: ["observe", "act"],
    actions: ["next"],
  });
  expect(session.agentLog()[0].outcome).toBe("answered");
  await workerEventDelivered;
  expect(delivered).toContainEqual({ type: "openbitfun:event", event: "worker:event", payload: { event: "tick", data: 1 } });

  await session.close();
  expect(calls.some(call => call.method === "close")).toBe(true);
}, 5000);

test("frame bridge: another screen taking the view over is reported, not retried", async () => {
  const session = new SpaceFrameSession("space-board", null, {
    invoke: async method => {
      if (method === "open") return { instance: { instanceId: "i" }, view: { viewId: "v" }, app: { compiled_html: "<p>x</p>" } };
      if (method === "poll") throw new Error("MiniApp shell identity mismatch");
      return null;
    },
    deliver: () => undefined,
    pollWaitMs: 0,
  });
  await session.open();
  await new Promise(resolve => setTimeout(resolve, 30));
  expect(session.status()).toBe("replaced");
});

test("large Windows Space documents use isolated in-memory URLs at the WebView2 limit", () => {
  const html = "文".repeat(1024 * 1024);
  const atLimit = spaceDocumentBaseUrl("windows", html);
  const overLimit = spaceDocumentBaseUrl("windows", html + "<main></main>");
  const localDocument = /^https:\/\/miniapp-[a-z0-9]+\.invalid\/$/;
  expect(atLimit).toMatch(localDocument);
  expect(overLimit).toMatch(localDocument);
  expect(overLimit).not.toBe(atLimit);
  expect(spaceDocumentBaseUrl("windows", html.slice(1))).toBeUndefined();
  expect(spaceDocumentBaseUrl("macos", html)).toBeUndefined();
  expect(spaceDocumentBaseUrl("web", html)).toBeUndefined();
});

test("frame shim: the page posts through window.nsh and preserves native window.postMessage for libraries", () => {
  expect(SPACE_FRAME_SHIM).toContain("window.nsh.postMessage");
  expect(SPACE_FRAME_SHIM).toContain('Object.defineProperty(window, "parent"');
  expect(SPACE_FRAME_SHIM).toContain("nativePost.apply(window, arguments)");
  expect(spaceDeliverScript({ id: 1 })).toBe('window.__obfSpaceDeliver && window.__obfSpaceDeliver({"id":1});true;');
});

test("spaces: a Space opens inside the app, versions roll back, and a draft shows its permission diff before apply", async () => {
  const state: SpacesState = { inline: [], draftSynced: false };
  const backend = withSpaces(createBackend(), state);
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSpaces(app);

  // The quiet switch: Apps | Cards | Market | Submissions (no Published: Pages stay off in 2.0).
  expect(app.shows("label:spaces-view-library")).toBe(true);
  expect(app.shows("label:spaces-view-cards")).toBe(true);
  expect(app.texts()).not.toContain("Published");

  // The account's Spaces on other devices.
  await app.waitFor("On your other devices");
  expect(app.shows("label:space-elsewhere-space-far")).toBe(true);

  await app.press("id:space-details-space-board");
  await app.waitFor("label:space-installed-details");
  expect(app.texts()).toContain("Keeps release blockers visible.");
  expect(app.texts()).toContain("Releases");
  expect(app.texts()).toContain("v3");
  expect(state.inline).toHaveLength(0);
  expect(backend.calls.some(call => call.action === "get_miniapp")).toBe(false);
  await app.press("label:space-detail-back");
  await app.waitFor("label:space-open-space-board");
  await app.press("id:space-details-space-board");
  await app.press("label:space-detail-launch");
  await app.waitFor("label:space-page");
  await app.waitUntil(() => state.inline.some(call => call.method === "open"));
  const opened = state.inline.find(call => call.method === "open")!;
  expect(opened.params).toMatchObject({ appId: "space-board", shellCapabilities: ["miniapp_agent_bridge_v1"] });
  await app.waitFor("label:space-frame");

  await app.press("label:space-page-more");
  await app.press("label:space-page-open-window");
  const windowRequest = () => backend.calls.find(call => call.action === "miniapp_presentation"
    && (call.request as { operation: string }).operation === "open")?.request;
  await app.waitUntil(() => Boolean(windowRequest()));
  expect(windowRequest()).toMatchObject({
    operation: "open", appId: "space-board", kind: "window", workspacePath: "/repo",
  });

  // Versions… → Restore calls rollback_miniapp on the Space's device.
  await app.press("label:space-page-more");
  await app.press("label:space-page-versions");
  await app.waitFor("label:space-rollback-1");
  await app.press("label:space-rollback-1");
  await app.waitUntil(() => backend.calls.some(call => call.action === "rollback_miniapp"));
  expect(backend.calls.find(call => call.action === "rollback_miniapp")?.request).toMatchObject({ appId: "space-board", version: 1 });

  // Customize…: a draft, then its permission diff, and only then Apply.
  await app.press("label:space-page-more");
  await app.press("label:space-page-customize");
  await app.press("label:space-draft-start");
  await app.waitFor("/drafts/space-board/d-1");
  expect(app.shows("label:space-draft-apply")).toBe(false);
  await app.press("label:space-draft-review");
  await app.waitFor("label:space-draft-diff");
  expect(state.draftSynced).toBe(true);
  expect(app.texts()).toContain("shell: git");
  expect(backend.calls.some(call => call.action === "miniapp_apply_draft")).toBe(false);
  await app.press("label:space-draft-apply");
  await app.waitUntil(() => backend.calls.some(call => call.action === "miniapp_apply_draft"));
  expect(backend.calls.find(call => call.action === "miniapp_apply_draft")?.request).toMatchObject({ appId: "space-board", draftId: "d-1" });

  // One device without the fleet layer: nothing to move the Space to.
  await app.press("label:space-page-more");
  expect(app.shows("label:space-page-run-laptop-1")).toBe(false);
  await app.press("label:space-page-more");

  // Back closes the view on the device.
  await app.press("label:space-page-back");
  await app.waitUntil(() => state.inline.some(call => call.method === "close"));
  await app.waitFor("label:space-installed-details");
  await app.press("label:space-detail-back");
  await app.waitFor("Release Tracker");
});

test("spaces: the Cards tab holds the device's cards", async () => {
  const backend = withSpaces(createBackend(), { inline: [], draftSynced: false });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSpaces(app);
  expect(app.shows("label:cards-section")).toBe(false);
  await app.press("label:spaces-view-cards");
  await app.waitFor("label:cards-section");
});

test("Space shortcuts persist, open the installed Space, and can be removed without affecting the app", async () => {
  const initial = withSpaces(createBackend(), { inline: [], draftSynced: false });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: initial.handlers } });
  await openSpaces(app);
  await app.press("label:space-more-space-board");
  await app.press("label:space-menu-pin-space-board");
  await app.waitFor("label:space-shortcut-space-board");
  const storageKey = "openbitfun-miniapp-navigation";
  await app.waitUntil(() => Boolean(app.storage()[storageKey]));
  expect(JSON.parse(app.storage()[storageKey]!)).toEqual({
    state: { pinnedAppIdsBySurface: { local: ["space-board"] } },
    version: 0,
  });

  const state: SpacesState = { inline: [], draftSynced: false };
  const restartedHost = withSpaces(createBackend(), state);
  const invoke = restartedHost.handlers["openbitfun.invoke"];
  let waitingForCatalog = true;
  let catalogRead = false;
  restartedHost.handlers["openbitfun.invoke"] = data => {
    if (waitingForCatalog && (data as { action?: string }).action === "list_miniapps") {
      catalogRead = true;
      return { ok: true, value: [], transport: "dev" };
    }
    return invoke(data);
  };
  const restarted = await open("../App.tsx", {
    ...DESKTOP,
    storage: app.storage(),
    host: { handlers: restartedHost.handlers },
  });
  await restarted.waitUntil(() => catalogRead);
  expect(restarted.shows("label:space-shortcut-space-board")).toBe(false);
  expect(restarted.storage()[storageKey]).toBe(app.storage()[storageKey]);
  waitingForCatalog = false;
  await restarted.host.send("openbitfun.event", { event: "miniapp-created", payload: { id: "space-board" } });
  await restarted.waitFor("label:space-shortcut-space-board");
  expect(restarted.shows("label:space-open-space-board")).toBe(false);
  await restarted.press("label:space-shortcut-space-board");
  await restarted.waitFor("label:space-frame");
  expect(state.inline[0]).toMatchObject({ method: "open", params: { appId: "space-board" } });
  expect(restarted.accessibility("label:space-shortcut-space-board")?.selected).toBe(true);
  expect(restarted.accessibility("label:nav-library")?.selected).toBe(false);
  await restarted.press("label:nav-library");
  await restarted.waitFor("label:space-open-space-board");
  await restarted.press("label:space-shortcut-space-board");
  await restarted.waitFor("label:space-frame");
  await restarted.press("label:space-page-more");
  await restarted.press("label:space-page-pin");
  await restarted.waitFor("label:space-shortcut-space-board", { state: "gone" });
  expect(restarted.shows("label:space-frame")).toBe(true);
  expect(restartedHost.calls.some(call => call.action === "delete_miniapp")).toBe(false);
});

test("Space shortcuts are isolated by fleet device even when installations share an app id", async () => {
  const backend = withSpaces(createBackend(), { inline: [], draftSynced: false });
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "desk" },
    navigator: {
      revision: 1, full: true, removedDeviceIds: [],
      devices: [
        fleetDeviceRow("desk", "Desk Mac", [], { hostKind: "desktop" }),
        fleetDeviceRow("laptop-1", "Travel Laptop", [], { hostKind: "desktop" }),
      ],
    },
  });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await openSpaces(app);
  await app.press("label:space-more-space-board");
  await app.press("label:space-menu-pin-space-board");
  await app.waitFor("label:space-shortcut-space-board");
  await app.press("library-scope-chip");
  await app.press("library-scope-laptop-1");
  await app.waitFor("On Travel Laptop");
  await app.waitFor("label:space-open-space-board");
  expect(app.shows("label:space-shortcut-space-board")).toBe(false);

  await app.press("label:space-more-space-board");
  await app.press("label:space-menu-pin-space-board");
  await app.press("label:space-shortcut-space-board");
  await app.waitFor("label:space-frame");
  const opened = host.fleetCalls.find(call => call.command === "miniapp_inline");
  expect(opened).toMatchObject({
    target: "laptop-1",
    args: { request: { method: "open", params: { appId: "space-board" } } },
  });

  await app.press("label:space-shortcut-remove-space-board");
  await app.waitFor("label:space-shortcut-space-board", { state: "gone" });
  await app.press("label:space-page-back");
  await app.press("library-scope-chip");
  await app.press("library-scope-desk");
  await app.waitFor("label:space-shortcut-space-board");
});

test("spaces: on a phone a Space opens inside the app too", async () => {
  const state: SpacesState = { inline: [], draftSynced: false };
  const backend = withSpaces(createBackend(), state);
  const app = await open("../App.tsx", { ...PHONE, host: { handlers: backend.handlers } });
  await openSpaces(app);
  await app.press("label:space-open-space-board");
  await app.waitFor("label:space-frame");
  expect(state.inline[0]).toMatchObject({ method: "open", params: { appId: "space-board" } });
});

test("spaces over the fleet: a Space on another device opens there, and one with device capabilities can move", async () => {
  const state: SpacesState = { inline: [], draftSynced: false };
  const backend = withSpaces(createBackend(), state);
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "desk" },
    navigator: {
      revision: 1,
      full: true,
      devices: [
        fleetDeviceRow("desk", "Desk Mac", [], { hostKind: "desktop" }),
        fleetDeviceRow("laptop-1", "Travel Laptop", [], { hostKind: "desktop" }),
      ],
      removedDeviceIds: [],
      totals: { running: 0, waiting: 0, unread: 0 },
    },
  });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await openSpaces(app);
  await app.waitUntil(() => host.fleetCalls.some(call => call.command === "miniapp_account_catalog"));
  expect(host.fleetCalls.find(call => call.command === "miniapp_account_catalog")?.target).toBe("desk");

  // Garden Log lives on the laptop: its view opens there, by name.
  await app.waitFor("label:space-elsewhere-space-far");
  expect(app.texts()).toContain("Travel Laptop");
  await app.press("label:space-elsewhere-space-far");
  await app.waitUntil(() => host.fleetCalls.some(call => call.command === "miniapp_inline"));
  const openFar = host.fleetCalls.find(call => call.command === "miniapp_inline")!;
  expect(openFar.target).toBe("laptop-1");
  expect((openFar.args.request as Record<string, any>).params.appId).toBe("space-far");
  // A workspace path of this device is never handed to another one.
  expect((openFar.args.request as Record<string, any>).params.workspacePath ?? null).toBe(null);
  await app.press("label:space-page-back");

  // Release Tracker uses files and its worker: "Run on Travel Laptop" moves it.
  await app.press("label:space-open-space-board");
  await app.waitUntil(() =>
    host.fleetCalls.some(call => call.command === "miniapp_inline" && (call.args.request as Record<string, any>).params.appId === "space-board"),
  );
  await app.press("label:space-page-more");
  await app.press("label:space-page-run-laptop-1");
  await app.waitUntil(() =>
    host.fleetCalls.some(
      call =>
        call.command === "miniapp_inline" &&
        call.target === "laptop-1" &&
        (call.args.request as Record<string, any>).method === "open" &&
        (call.args.request as Record<string, any>).params.appId === "space-board",
    ),
  );
});

test("Space filters, details and delayed catalog and worker receipts stay with their device", async () => {
  const backend = withSpaces(createBackend(), { inline: [], draftSynced: false });
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const action = (data as { action?: string }).action;
    if (action === "miniapp_worker_list_running") return { ok: true, value: ["space-board"] };
    if (action === "miniapp_worker_stop") return { ok: true, value: null };
    return invoke(data);
  };
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "desk" },
    navigator: { revision: 1, full: true, removedDeviceIds: [], totals: { running: 0, unread: 0, waiting: 0 }, devices: [
      fleetDeviceRow("desk", "Desk", [], { hostKind: "desktop" }),
      fleetDeviceRow("laptop", "Laptop", [], { hostKind: "desktop" }),
    ] },
  });
  let heldStop: unknown;
  let heldCatalog: unknown;
  const send = host.handlers["openbitfun.obpSend"];
  host.handlers["openbitfun.obpSend"] = data => {
    const answer = send(data) as string[];
    const frame = JSON.parse((data as { frame: string }).frame);
    const call = frame.params?.args?.request;
    if (call?.target === "desk" && call.command === "miniapp_worker_stop") {
      heldStop = answer;
      return [];
    }
    if (call?.target === "desk" && call.command === "miniapp_account_catalog") {
      heldCatalog = answer;
      return [];
    }
    if (call?.target === "laptop" && call.command === "list_miniapps") {
      return answer.map(line => JSON.stringify({ ...JSON.parse(line),
        result: [{ ...BOARD, name: "Travel Tracker", i18n: null }],
      }));
    }
    if (call?.target === "laptop" && call.command === "miniapp_account_catalog") {
      return answer.map(line => JSON.stringify({ ...JSON.parse(line),
        result: { scope: "account", thisDevice: "laptop", apps: [{
          appId: "space-desk-notes", name: "Desk Notes", description: "Desk notebook", icon: "",
          category: "productivity", version: 1, updatedAt: 1, runtimeProfile: "compatibility",
          needsDevice: false, installedHere: false, devices: [{ deviceId: "desk", version: 1, updatedAt: 1 }],
        }] },
      }));
    }
    return answer;
  };
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await openSpaces(app);
  await app.waitUntil(() => heldCatalog !== undefined);
  await app.type("label:spaces-search", "releases");
  await app.press("id:space-details-space-board");
  await app.press("label:space-detail-stop");
  await app.waitUntil(() => heldStop !== undefined);
  await app.press("label:library-scope-chip");
  await app.press("label:library-scope-laptop");
  await app.waitFor("Travel Tracker");
  await app.waitFor("Desk Notes");
  expect(app.shows("label:space-installed-details")).toBe(false);
  expect(app.value("label:spaces-search")).toBe("");
  await app.host.send("openbitfun.obpFrames", heldCatalog);
  expect(app.shows("label:space-elsewhere-space-far")).toBe(false);
  expect(app.shows("label:space-elsewhere-space-desk-notes")).toBe(true);
  await app.press("id:space-details-space-board");
  await app.waitFor("label:space-detail-stop");
  await app.host.send("openbitfun.obpFrames", heldStop);
  expect(app.shows("label:space-detail-stop")).toBe(true);
  expect(host.fleetCalls.filter(call => call.command === "miniapp_worker_stop").map(call => call.target)).toEqual(["desk"]);
});

test("frame bridge: 2.0 tab-mode Space supports chat.open, chat.sendMessage, and chat host mode queries", async () => {
  const delivered: unknown[] = [];
  const openedCalls: Array<Record<string, unknown>> = [];
  const sentMessages: Array<Record<string, unknown>> = [];
  let hostMode: "standalone" | "sidebar" = "standalone";

  const session = new SpaceFrameSession("builtin-ppt-live", null, {
    invoke: async (method, params) => {
      if (method === "open") {
        return {
          instance: { instanceId: "inst-ppt" },
          view: { viewId: "view-ppt", kind: "tab" },
          app: { compiled_html: "<main>PPT</main>", name: "PPT Live" },
          locale: "zh-CN",
          appearanceMode: "dark",
        };
      }
      if (method === "poll") {
        await new Promise(resolve => setTimeout(resolve, 25));
        return { events: [], cursor: 0 };
      }
      if (method === "rpc" && params.method === "authorizeLocal") return null;
      return null;
    },
    deliver: message => delivered.push(message),
    chat: {
      claim: () => undefined,
      focusSession: async () => undefined,
      release: () => undefined,
      clearSession: () => undefined,
      setDraft: () => undefined,
      complete: () => null,
      open: async params => {
        openedCalls.push(params);
        return { mode: "miniapp", sessionId: "normal-1" };
      },
      sendMessage: async params => {
        sentMessages.push(params);
        return { sessionId: "normal-1", turnId: "turn-1", outcome: "started" };
      },
      getHostMode: () => hostMode,
    },
    pollWaitMs: 0,
  });

  await session.open("dark");
  await session.pageLoaded();
  expect(delivered).toContainEqual({
    type: "openbitfun:event",
    event: "chat:hostModeChange",
    payload: { mode: "standalone" },
  });

  hostMode = "sidebar";
  await session.receive(JSON.stringify({ jsonrpc: "2.0", id: "mode-1", method: "openbitfun/request-chat-host-mode" }));
  expect(delivered).toContainEqual({ jsonrpc: "2.0", id: "mode-1", result: { mode: "sidebar" } });

  await session.receive(JSON.stringify({ jsonrpc: "2.0", id: "open-1", method: "chat.open", params: { draft: "Q4 summary" } }));
  expect(openedCalls).toEqual([{ draft: "Q4 summary" }]);
  expect(delivered).toContainEqual({ jsonrpc: "2.0", id: "open-1", result: { mode: "miniapp", sessionId: "normal-1" } });

  await session.receive(JSON.stringify({
    jsonrpc: "2.0",
    id: "send-1",
    method: "chat.sendMessage",
    params: { text: "Full PPT prompt", displayText: "Build Q4 deck" },
  }));
  expect(sentMessages).toEqual([{ text: "Full PPT prompt", displayText: "Build Q4 deck" }]);
  expect(delivered).toContainEqual({
    jsonrpc: "2.0",
    id: "send-1",
    result: { sessionId: "normal-1", turnId: "turn-1", outcome: "started" },
  });

  await session.close();
});

test("a docked MiniApp stays mounted but hidden between tool tabs and is released on close", async () => {
  const backend = withSpaces(createBackend(), { inline: [], draftSynced: false });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.press("id:session-tools-toggle");
  await app.press("aux-tab-space");
  await app.press("label:aux-space-open-space-board");
  await app.waitFor("label:space-frame");
  await app.press("aux-tab-files");
  await app.waitFor("file-search");
  const dock = () => {
    const nodes = app.layoutTree();
    while (nodes.length) {
      const node = nodes.pop()!;
      if (node.testID === "miniapp-aux-pane") return node;
      nodes.push(...node.children);
    }
    return null;
  };
  expect(dock()?.hidden).toBe(true);
  await app.press("aux-tab-space");
  await app.waitFor("label:space-frame");
  expect(dock()?.hidden).toBe(false);
  await app.press("aux-space-close-active");
  await app.waitFor("label:aux-space-open-space-board");
  await app.press("aux-tab-files");
  expect(dock()).toBe(null);
});

test("a docked MiniApp owns typing until the user explicitly returns to chat", async () => {
  const backend = withSpaces(createBackend(), { inline: [], draftSynced: false });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "draft");
  await app.press("id:session-tools-toggle");
  await app.press("aux-tab-space");
  await app.press("label:aux-space-open-space-board");
  await app.waitFor("label:aux-space-close-active");
  await app.keyboard.press("p");
  expect(composerValue(app)).toBe("draft");
  await app.type("composer", "x");
  await app.keyboard.press("y");
  expect(composerValue(app)).toBe("draftxy");
  await app.press("aux-close");
  await app.keyboard.press("z");
  expect(composerValue(app)).toBe("draftxyz");
});

test("spaces: a Space docks into the session right sidebar and expands back, and Compact mode opens from the account menu", async () => {
  const state: SpacesState = { inline: [], draftSynced: false };
  const backend = withSpaces(createBackend(), state);
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSpaces(app);
  await app.press("label:space-open-space-board");
  await app.waitFor("label:space-page");
  await app.waitFor("label:space-page-dock-sidebar");

  // Dock full-screen Space into the right sidebar beside the normal session.
  await app.press("label:space-page-dock-sidebar");
  await app.waitFor("label:miniapp-aux-pane");
  expect(app.shows("label:aux-tab-space >> text:Spaces")).toBe(true);

  // Expand back from auxPane to full-screen SpacePage.
  await app.press("label:aux-expand");
  await app.waitFor("label:space-page");

  // Open Compact mode from the bottom-left account menu and close it cleanly.
  await app.press("label:account-row");
  await app.waitFor("label:account-menu-compact-mode");
  await app.press("label:account-menu-compact-mode");
  await app.waitFor("label:compact-chat-web-overlay");
  await app.press("label:compact-chat-close");
  await app.waitFor("label:compact-chat-web-overlay", { state: "gone" });
});

test("frame bridge: system.saveFile authorizes on the device and exports text or binary through the local controller", async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const delivered: unknown[] = [];
  const savedText: Array<{ title: string; fileName: string; text: string; mimeType?: string }> = [];
  const savedBinary: Array<{ title: string; fileName: string; base64: string; mimeType: string }> = [];

  const session = new SpaceFrameSession("builtin-ppt-live", "/work/repo", {
    invoke: async (method, params) => {
      calls.push({ method, params });
      if (method === "open") {
        return {
          instance: { instanceId: "inst-save" },
          view: { viewId: "view-save" },
          app: { name: "PPT Live", compiled_html: "<main>Deck</main>" },
          locale: "en-US",
          appearanceMode: "light",
        };
      }
      if (method === "poll") {
        await new Promise(resolve => setTimeout(resolve, 25));
        return { events: [], cursor: 0 };
      }
      return null;
    },
    deliver: message => delivered.push(message),
    saveTextFile: async options => {
      savedText.push(options);
      return "started";
    },
    saveBinaryFile: async options => {
      savedBinary.push(options);
      return options.fileName.includes("cancel") ? "cancelled" : "saved";
    },
    pollWaitMs: 0,
  });

  await session.open("light");
  await session.pageLoaded();

  await session.receive(JSON.stringify({
    jsonrpc: "2.0",
    id: "save-html",
    method: "system.saveFile",
    params: {
      filename: "Deck:Q4/2026.html",
      text: "<!doctype html><title>Deck</title>",
      mimeType: "text/html;charset=utf-8",
      title: "Q4 Deck",
    },
  }));
  expect(calls.some(call =>
    call.method === "rpc"
    && call.params.method === "authorizeLocal"
    && (call.params.params as Record<string, unknown>)?.action === "system.saveFile"
  )).toBe(true);
  expect(savedText).toEqual([{
    title: "Q4 Deck",
    fileName: "Deck-Q4-2026.html",
    text: "<!doctype html><title>Deck</title>",
    mimeType: "text/html;charset=utf-8",
  }]);
  expect(delivered).toContainEqual({
    jsonrpc: "2.0",
    id: "save-html",
    result: { outcome: "started", filename: "Deck-Q4-2026.html" },
  });

  await session.receive(JSON.stringify({
    jsonrpc: "2.0",
    id: "save-pptx",
    method: "system.saveFile",
    params: {
      filename: "deck.pptx",
      base64: "data:application/octet-stream;base64,UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==",
      mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    },
  }));
  expect(savedBinary).toEqual([{
    title: "PPT Live",
    fileName: "deck.pptx",
    base64: "UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==",
    mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  }]);
  expect(delivered).toContainEqual({
    jsonrpc: "2.0",
    id: "save-pptx",
    result: { outcome: "saved", filename: "deck.pptx" },
  });

  await session.receive(JSON.stringify({
    jsonrpc: "2.0",
    id: "save-cancel",
    method: "system.saveFile",
    params: {
      filename: "cancel.pdf",
      base64: "JVBERi0xLjQK",
      mimeType: "application/pdf",
    },
  }));
  expect(delivered).toContainEqual({
    jsonrpc: "2.0",
    id: "save-cancel",
    result: { outcome: "cancelled", filename: "cancel.pdf" },
  });

  await session.close();
});

test("frame bridge: 2.0 chat.bind / submitTurn / cancelTurn / getTurnText and short handoff prevent double-send", async () => {
  const {
    activeCompanionMiniAppClaim,
    closeMiniAppCompanionChat,
    compactChatOpen,
    companionChatOpen,
    createNormalSessionChatHooks,
    openMiniAppCompanionChat,
  } = await import("../src/miniAppChatBridge");
  const {
    activeSessionId,
    activeWorkspaceId,
    activeWorkspaceKey,
    companionSessionId,
    companionWorkspaceId,
  } = await import("../src/state");
  const { companionMissingSessionNotice, sendCompanionTurn } = await import("../src/companionSessionStore");

  const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const delivered: unknown[] = [];
  let resolveStatus: "unbound" | "found" | "missing" = "missing";
  let resolveSessionId: string | null = null;
  let frameRef: SpaceFrameSession | null = null;
  const prevMainWsKey = activeWorkspaceKey();
  const prevMainSessionId = activeSessionId();

  // Main window has its own active session that companion chat MUST NEVER clobber.
  activeWorkspaceKey.set({ deviceId: "", workspaceId: "ws-main" });
  activeSessionId.set("sess-main");

  const hooks = createNormalSessionChatHooks({
    appId: "builtin-ppt-live",
    appName: () => "PPT Live",
    deviceId: () => "",
    hostMode: () => "standalone",
    getSession: () => frameRef,
  });

  const session = new SpaceFrameSession("builtin-ppt-live", null, {
    invoke: async (method, params) => {
      if (method === "open") {
        return {
          instance: { instanceId: "inst-v2" },
          view: { viewId: "view-v2", kind: "tab" },
          app: { compiled_html: "<main>PPT</main>", name: "PPT Live" },
          locale: "zh-CN",
          appearanceMode: "dark",
        };
      }
      if (method === "poll") {
        await new Promise(resolve => setTimeout(resolve, 25));
        return { events: [], cursor: 0 };
      }
      if (method === "rpc") {
        const rpcMethod = String(params.method ?? "");
        const rpcParams = (params.params ?? {}) as Record<string, unknown>;
        rpcCalls.push({ method: rpcMethod, params: rpcParams });
        if (rpcMethod === "chat.resolveSession") {
          return {
            status: resolveStatus,
            sessionId: resolveSessionId,
            workspaceId: "ws-assistant",
            workspacePath: "/tmp/assistant",
            isRemoteWorkspace: false,
          };
        }
        if (rpcMethod === "chat.createSession") {
          return {
            sessionId: "sess-ppt-lazy-1",
            workspaceId: "ws-assistant",
            workspacePath: "/tmp/assistant",
            sessionName: "Q4 Strategy",
            created: true,
          };
        }
        if (rpcMethod === "chat.submitTurn") {
          return {
            sessionId: String(rpcParams.sessionId || "sess-ppt-lazy-1"),
            workspaceId: "ws-assistant",
            workspacePath: "/tmp/assistant",
            turnId: "turn-ppt-1",
            outcome: "started",
            createdSession: !rpcParams.sessionId,
          };
        }
        if (rpcMethod === "chat.cancelTurn") {
          return { sessionId: rpcParams.sessionId, turnId: rpcParams.turnId, method: "cancelled" };
        }
        if (rpcMethod === "chat.getTurnText") {
          return { text: "Deck ready", terminalStatus: "completed" };
        }
      }
      return null;
    },
    deliver: message => delivered.push(message),
    chat: hooks,
    pollWaitMs: 0,
  });
  frameRef = session;

  try {
    await session.open("dark");
    await session.pageLoaded();

    // 1. Deleted / legacy hidden session resolves as "missing" without failing,
    //    sets companionMissingSessionNotice, and never touches the main window session.
    await session.receive(JSON.stringify({
      jsonrpc: "2.0",
      id: "bind-missing",
      method: "chat.bind",
      params: { scopeId: "deck-old", sessionId: "legacy-deleted", title: "Old Deck" },
    }));
    expect(delivered).toContainEqual({
      jsonrpc: "2.0",
      id: "bind-missing",
      result: {
        status: "missing",
        sessionId: null,
        workspaceId: "ws-assistant",
        workspacePath: "/tmp/assistant",
        isRemoteWorkspace: false,
        hostMode: "standalone",
      },
    });
    expect(companionMissingSessionNotice()).toBe(true);
    expect(companionSessionId()).toBe(null);
    expect(activeSessionId()).toBe("sess-main");
    expect(activeWorkspaceId()).toBe("ws-main");

    // 2. Opening companion floating chat does NOT trigger Compact mode or mutate main window.
    openMiniAppCompanionChat();
    expect(companionChatOpen()).toBe(true);
    expect(compactChatOpen()).toBe(false);
    expect(activeSessionId()).toBe("sess-main");

    // 3. Retired "normal-session" focusSession degrades cleanly without backend auth error.
    const rpcCountBeforeFocus = rpcCalls.length;
    await session.receive(JSON.stringify({
      jsonrpc: "2.0",
      id: "focus-legacy",
      method: "chat.focusSession",
      params: { sessionId: "normal-session" },
    }));
    expect(rpcCalls.length).toBe(rpcCountBeforeFocus);
    expect(delivered).toContainEqual({ jsonrpc: "2.0", id: "focus-legacy", result: null });

    // 4. Short-handshake submission: user sends from companion chat while unbound ->
    //    lazily creates "sess-ppt-lazy-1", dispatches chat:userMessage, and as soon as
    //    MiniApp calls chat.submitTurn, sendCompanionTurn resolves "started" immediately
    //    WITHOUT waiting for chat.completeUserMessage (eliminating 15s double-send).
    const submitPromise = sendCompanionTurn("Create Q4 strategy deck");
    await new Promise(resolve => setTimeout(resolve, 15));
    const dispatched = delivered.find(
      item => (item as { type?: string; event?: string }).type === "openbitfun:event"
        && (item as { event?: string }).event === "chat:userMessage",
    ) as { payload?: { requestId?: string; sessionId?: string } } | undefined;
    expect(dispatched?.payload?.sessionId).toBe("sess-ppt-lazy-1");
    expect(dispatched?.payload?.requestId).toBeTruthy();

    await session.receive(JSON.stringify({
      jsonrpc: "2.0",
      id: "submit-1",
      method: "chat.submitTurn",
      params: {
        prompt: "Full PPT prompt",
        displayText: "Create Q4 strategy deck",
        sessionId: dispatched?.payload?.sessionId,
        chatRequestId: dispatched?.payload?.requestId,
      },
    }));

    const outcome = await submitPromise;
    expect(outcome).toBe("started");
    expect(companionSessionId()).toBe("sess-ppt-lazy-1");
    expect(companionWorkspaceId()).toBe("ws-assistant");
    expect(activeSessionId()).toBe("sess-main");
    expect(activeWorkspaceId()).toBe("ws-main");
    expect(activeCompanionMiniAppClaim()?.boundSessionId).toBe("sess-ppt-lazy-1");

    // 5. Real cancelTurn and getTurnText round-trip to backend RPCs.
    await session.receive(JSON.stringify({
      jsonrpc: "2.0",
      id: "cancel-1",
      method: "chat.cancelTurn",
      params: { sessionId: "sess-ppt-lazy-1", turnId: "turn-ppt-1" },
    }));
    expect(delivered).toContainEqual({
      jsonrpc: "2.0",
      id: "cancel-1",
      result: { sessionId: "sess-ppt-lazy-1", turnId: "turn-ppt-1", method: "cancelled" },
    });

    await session.receive(JSON.stringify({
      jsonrpc: "2.0",
      id: "text-1",
      method: "chat.getTurnText",
      params: { sessionId: "sess-ppt-lazy-1", turnId: "turn-ppt-1" },
    }));
    expect(delivered).toContainEqual({
      jsonrpc: "2.0",
      id: "text-1",
      result: { text: "Deck ready", terminalStatus: "completed" },
    });

    // 6. Switching to a topic with an existing normal session binds directly to it.
    resolveStatus = "found";
    resolveSessionId = "sess-existing-7";
    await session.receive(JSON.stringify({
      jsonrpc: "2.0",
      id: "bind-found",
      method: "chat.bind",
      params: { scopeId: "deck-existing", sessionId: "sess-existing-7" },
    }));
    expect(companionSessionId()).toBe("sess-existing-7");
    expect(companionMissingSessionNotice()).toBe(false);
    expect(activeSessionId()).toBe("sess-main");

    // A handler can still be generating a second turn for the previous topic.
    await session.receive(JSON.stringify({
      jsonrpc: "2.0", id: "follow-up", method: "chat.submitTurn",
      params: { prompt: "Check the deck", chatRequestId: dispatched?.payload?.requestId },
    }));
    expect(rpcCalls.at(-1)?.params.sessionId).toBe("sess-ppt-lazy-1");
    expect(companionSessionId()).toBe("sess-existing-7");
  } finally {
    hooks.unbind?.();
    closeMiniAppCompanionChat();
    activeWorkspaceKey.set(prevMainWsKey);
    activeSessionId.set(prevMainSessionId);
    await session.close();
  }
});

test("a detached first companion message stays in normal chat after lazy session creation", async () => {
  const { backendConnection, installBackendConnection } = await import("../src/bridge");
  const { createNormalSessionChatHooks, detachMiniAppChat, reattachMiniAppChat, miniAppChatDetached } =
    await import("../src/miniAppChatBridge");
  const { sendCompanionTurn } = await import("../src/companionSessionStore");
  const previous = backendConnection();
  const ordinary: string[] = [], handedOff: string[] = [];
  const sessionTitles: unknown[] = [];
  let holdCreation: Promise<void> | undefined;
  let frame: SpaceFrameSession;
  const hooks = createNormalSessionChatHooks({
    appId: "slides", appName: () => "Slides", deviceId: () => "", hostMode: () => "standalone", getSession: () => frame,
  });
  frame = new SpaceFrameSession("slides", null, {
    chat: hooks,
    invoke: async (action, params) => {
      if (action === "open") return {
        instance: { instanceId: "instance" }, view: { viewId: "view" }, app: { compiled_html: "<main>Slides</main>" },
      };
      if (action === "poll") return { events: [], cursor: 0 };
      if (action === "rpc") {
        sessionTitles.push((params.params as Record<string, unknown>).displayText);
        await holdCreation;
        return { sessionId: "new-chat", workspaceId: "ws" };
      }
      return null;
    },
    deliver: message => {
      const data = message as { event?: string; payload?: { text: string; requestId: string } };
      if (data.event !== "chat:userMessage") return;
      handedOff.push(data.payload!.text);
      hooks.acceptHandoff?.(data.payload!.requestId);
    },
  });
  installBackendConnection({
    kind: "websocket", ready: async () => ({ version: "2.0", platform: "linux", dataDir: null }),
    state: () => "connected", error: () => "", lastSeq: () => null, subscribe: () => () => {},
    invoke: async (command, args) => {
      if (command !== "submit_user_message") return null;
      const { text, turnId } = args?.request as { text: string; turnId: string };
      ordinary.push(text);
      return { outcome: "queued", turnId };
    },
  });
  const bind = (scopeId: string) => hooks.bind?.({ scopeId }, {
    status: "unbound", sessionId: null, workspaceId: "ws", workspacePath: "/repo",
  });
  try {
    await frame.open();
    await frame.pageLoaded();
    bind("draft");
    await hooks.open?.({});
    detachMiniAppChat();
    expect(miniAppChatDetached()).toBe(true);
    await sendCompanionTurn("Ordinary question");
    expect(sessionTitles).toEqual([undefined]);
    expect(handedOff).toEqual([]);
    expect(ordinary).toEqual(["Ordinary question"]);
    expect(miniAppChatDetached()).toBe(true);
    reattachMiniAppChat();
    await sendCompanionTurn("Create slides");
    expect(handedOff).toEqual(["Create slides"]);
    bind("another");
    expect(miniAppChatDetached()).toBe(false);
    detachMiniAppChat();
    let resume!: () => void;
    holdCreation = new Promise(resolve => { resume = resolve; });
    const pending = sendCompanionTurn("Earlier topic");
    bind("next");
    resume();
    expect(await pending).toBe(null);
    expect(ordinary).toEqual(["Ordinary question"]);
    expect(handedOff).toEqual(["Create slides"]);
    expect(miniAppChatDetached()).toBe(false);
  } finally {
    hooks.unbind?.();
    await frame.close();
    installBackendConnection(previous);
  }
});

for (const method of ["chat.submitTurn", "chat.sendMessage", "agent.run"]) {
  test(`frame bridge: ${method} only accepts its own MiniApp handoff`, async () => {
    const { backendConnection, installBackendConnection } = await import("../src/bridge");
    const { createNormalSessionChatHooks } = await import("../src/miniAppChatBridge");
    const { activeSessionId, auxOwnerPane, auxPaneOpen, auxPaneTab, composerText, pendingTurnState, sendTurn, turnError } =
      await import("../src/state");
    const previous = backendConnection();
    const previousSession = activeSessionId(), previousOwner = auxOwnerPane();
    const previousOpen = auxPaneOpen(), previousTab = auxPaneTab();
    const previousPending = pendingTurnState(), previousError = turnError();
    const normal: string[] = [], submitted: string[] = [], requests: string[] = [], refused: string[] = [];
    let frame: SpaceFrameSession;
    const hooks = createNormalSessionChatHooks({
      appId: "chat", appName: () => "Chat", deviceId: () => "", hostMode: () => "sidebar", getSession: () => frame,
    });
    frame = new SpaceFrameSession("chat", null, {
      chat: hooks,
      invoke: async (action, params) => {
        if (action === "open") return {
          instance: { instanceId: "instance" }, view: { viewId: "view", kind: "tab" },
          app: { compiled_html: "<main>Chat</main>" },
        };
        if (action === "poll") return { events: [], cursor: 0 };
        if (action === "rpc") {
          const { prompt } = params.params as { prompt: string };
          if (prompt === "Refuse") throw new Error("Agent refused");
          submitted.push(prompt);
        }
        return null;
      },
      deliver: message => {
        const data = message as { event?: string; payload?: { requestId: string }; id: string; error?: unknown };
        if (data.event === "chat:userMessage") requests.push(data.payload!.requestId);
        if (data.error) refused.push(data.id);
      },
    });
    const dispatch = (text: string) => {
      const index = requests.length;
      const pending = sendTurn(text);
      expect(requests).toHaveLength(index + 1);
      return { pending, requestId: requests[index]! };
    };
    const submit = (prompt: string, chatRequestId?: string) => frame.receive(JSON.stringify({
      jsonrpc: "2.0", id: prompt, method, params: { prompt, chatRequestId, sessionId: "session" },
    }));
    installBackendConnection({
      kind: "websocket", ready: async () => ({ version: "2.0", platform: "linux", dataDir: null }),
      state: () => "connected", error: () => "", lastSeq: () => null, subscribe: () => () => {},
      invoke: async (command, args) => {
        if (command !== "submit_user_message") return null;
        const { text, turnId } = args?.request as { text: string; turnId: string };
        normal.push(text);
        return { outcome: "queued", turnId };
      },
    });
    try {
      await frame.open();
      await frame.pageLoaded();
      activeSessionId.set("session");
      auxOwnerPane.set(0);
      auxPaneOpen.set(true);
      auxPaneTab.set("space");
      hooks.claim({});

      // Passing through retires the same pending request as an eight-second timeout.
      const first = dispatch("First");
      hooks.complete({ requestId: first.requestId, passThrough: true });
      expect(await first.pending).toBe("queued");
      const next = dispatch("Next");
      await submit("Late", first.requestId);
      const unrelated = createNormalSessionChatHooks({
        appId: "other", appName: () => "Other", deviceId: () => "", hostMode: () => "sidebar", getSession: () => null,
      });
      unrelated.complete({ requestId: next.requestId });
      hooks.complete({ requestId: next.requestId, passThrough: true });
      expect(await next.pending).toBe("queued");
      expect(normal).toEqual(["First", "Next"]);
      expect(submitted).toEqual([]);
      expect(refused).toEqual(["Late"]);

      // One handler may submit multiple turns before completing. A legacy call
      // without an id can only take over a single unambiguous pending send.
      const active = dispatch("Active");
      const legacy = dispatch("Legacy");
      await submit("Ambiguous");
      await submit("Initial", active.requestId);
      await submit("Ambiguous follow-up");
      await submit("Follow-up", active.requestId);
      expect(await active.pending).toBe("started");
      hooks.complete({ requestId: active.requestId });
      await submit("After completion", active.requestId);
      await submit("Legacy");
      expect(await legacy.pending).toBe("started");
      hooks.complete({ requestId: legacy.requestId });
      await submit("Independent");
      expect(submitted).toEqual(["Initial", "Follow-up", "Legacy", "Independent"]);
      expect(refused).toEqual(["Late", "Ambiguous", "Ambiguous follow-up", "After completion"]);
      if (method === "agent.run") {
        composerText.set("Try this");
        const rejected = dispatch("Try this");
        await submit("Refuse", rejected.requestId);
        expect(await rejected.pending).toBe(null);
        expect(turnError()).toBe("Agent refused");
        expect(composerText()).toBe("Try this");
      }
    } finally {
      await frame.close();
      activeSessionId.set(previousSession);
      auxOwnerPane.set(previousOwner);
      auxPaneOpen.set(previousOpen);
      auxPaneTab.set(previousTab);
      pendingTurnState.set(previousPending);
      turnError.set(previousError);
      installBackendConnection(previous);
    }
  });
}

test("sidebar MiniApp submissions keep the captured session and workspace when the pane switches devices", async () => {
  const { backendConnection, installBackendConnection } = await import("../src/bridge");
  const { createNormalSessionChatHooks } = await import("../src/miniAppChatBridge");
  const {
    activeSessionDevice, activeSessionId, activeWorkspaceKey, auxOwnerPane, auxPaneOpen, auxPaneTab,
    composerText, pendingTurnState, sendTurn, turnError,
  } = await import("../src/state");
  const previous = backendConnection();
  const previousSession = activeSessionId(), previousDevice = activeSessionDevice(), previousWorkspace = activeWorkspaceKey();
  const previousOpen = auxPaneOpen(), previousTab = auxPaneTab(), previousOwner = auxOwnerPane();
  const previousPending = pendingTurnState(), previousError = turnError();
  const submitted: Record<string, unknown>[] = [];
  const refused: string[] = [];
  let frame: SpaceFrameSession, requestId = "", device = "original";
  const hooks = createNormalSessionChatHooks({
    appId: "chat", appName: () => "Chat", deviceId: () => device, hostMode: () => "sidebar", getSession: () => frame,
  });
  frame = new SpaceFrameSession("chat", null, {
    chat: hooks,
    invoke: async (action, params) => {
      if (action === "open") return {
        instance: { instanceId: "instance" }, view: { viewId: "view" }, app: { compiled_html: "<main>Chat</main>" },
      };
      if (action === "poll") return { events: [], cursor: 0 };
      if (action === "rpc") {
        const target = params.params as Record<string, unknown>;
        submitted.push(target);
        return { ...target, turnId: "turn", outcome: "started" };
      }
      return null;
    },
    deliver: message => {
      const data = message as { event?: string; payload?: { requestId: string }; id: string; error?: unknown };
      if (data.event === "chat:userMessage") requestId = data.payload!.requestId;
      if (data.error) refused.push(data.id);
    },
  });
  const submit = (id: string, method: string, params: Record<string, unknown>) => frame.receive(JSON.stringify({
    jsonrpc: "2.0", id, method, params: { prompt: "Transformed", ...params },
  }));
  const select = (deviceId: string, sessionId: string, workspaceId: string) => {
    activeWorkspaceKey.set({ deviceId, workspaceId });
    activeSessionDevice.set(deviceId);
    activeSessionId.set(sessionId);
  };
  installBackendConnection({
    kind: "websocket", ready: async () => ({ version: "2.0", platform: "linux", dataDir: null }),
    state: () => "connected", error: () => "", lastSeq: () => null, subscribe: () => () => {},
    fleet: () => ({ protocol: 1, deviceId: "original", cursorState: {} }),
    invoke: async command => command === "fleet_navigator" ? { revision: 1, full: true, devices: [], removedDeviceIds: [] } : null,
  });
  try {
    await frame.open();
    await frame.pageLoaded();
    auxOwnerPane.set(0);
    auxPaneOpen.set(true);
    auxPaneTab.set("space");
    hooks.claim({});
    select("original", "shared", "owner-ws");
    const first = sendTurn("First");
    expect(requestId).toBeTruthy();
    select("other", "new", "new-ws");
    await submit("first", "chat.submitTurn", { chatRequestId: requestId });
    expect(await first).toBe("started");
    select("other", "shared", "new-ws");
    await submit("follow-up", "chat.sendMessage", { sessionId: "shared", chatRequestId: requestId });
    hooks.complete({ requestId });
    expect(submitted).toHaveLength(2);
    for (const target of submitted) expect(target).toMatchObject({ sessionId: "shared", workspaceId: "owner-ws" });
    expect(pendingTurnState()).toBe(null);

    select("original", "shared", "owner-ws");
    const legacy = sendTurn("Legacy");
    select("original", "new", "new-ws");
    await submit("legacy", "chat.sendMessage", {});
    expect(await legacy).toBe("started");
    hooks.complete({ requestId });
    expect(submitted[2]).toMatchObject({ sessionId: "shared", workspaceId: "owner-ws" });
    expect(pendingTurnState()).toBe(null);

    select("original", "shared", "owner-ws");
    composerText.set("Keep this");
    const conflict = sendTurn("Keep this");
    await submit("conflict", "chat.submitTurn", { chatRequestId: requestId, workspaceId: "new-ws" });
    expect(await conflict).toBe(null);
    expect(composerText()).toBe("Keep this");
    const moved = sendTurn("Keep this");
    device = "other";
    await submit("moved", "chat.submitTurn", { chatRequestId: requestId });
    expect(await moved).toBe(null);
    expect(refused).toEqual(["conflict", "moved"]);
    expect(submitted).toHaveLength(3);
    expect(composerText()).toBe("Keep this");
  } finally {
    await frame.close();
    activeWorkspaceKey.set(previousWorkspace);
    activeSessionDevice.set(previousDevice);
    activeSessionId.set(previousSession);
    auxOwnerPane.set(previousOwner);
    auxPaneOpen.set(previousOpen);
    auxPaneTab.set(previousTab);
    pendingTurnState.set(previousPending);
    turnError.set(previousError);
    installBackendConnection(previous);
  }
});

test("sidebar auxPane MiniApp attaches to owning pane and degrades loudly on remote workspaces", async () => {
  const {
    createNormalSessionChatHooks,
    detachMiniAppChat,
    reattachMiniAppChat,
    sidebarMiniAppLinkState,
  } = await import("../src/miniAppChatBridge");
  const {
    activeSessionId,
    activeWorkspaceKey,
    auxOwnerPane,
    auxPaneOpen,
    auxPaneTab,
    workspaces,
  } = await import("../src/state");

  const prevWorkspaces = workspaces();
  const prevWsKey = activeWorkspaceKey();
  const prevSessionId = activeSessionId();
  const prevAuxOpen = auxPaneOpen();
  const prevAuxTab = auxPaneTab();
  const prevOwner = auxOwnerPane();

  const hooks = createNormalSessionChatHooks({
    appId: "builtin-ppt-live",
    appName: () => "PPT Live",
    deviceId: () => "",
    hostMode: () => "sidebar",
    getSession: () => null,
  });

  try {
    workspaces.set([
      { id: "ws-local", name: "Local Repo", rootPath: "/work/local", workspaceKind: "normal" },
      { id: "ws-remote", name: "SSH Prod", rootPath: "/srv/prod", workspaceKind: "remote", sshHost: "prod.example" },
    ]);
    auxPaneOpen.set(true);
    auxPaneTab.set("space");
    auxOwnerPane.set(0);
    hooks.bind?.({ scopeId: "deck-1", title: "PPT Live" }, {
      status: "unbound",
      sessionId: null,
      workspaceId: "ws-local",
      workspacePath: "/work/local",
    });

    // Local workspace session -> linked, supports detach & reattach.
    activeWorkspaceKey.set({ deviceId: "", workspaceId: "ws-local" });
    activeSessionId.set("sess-local-1");
    expect(sidebarMiniAppLinkState(0)?.kind).toBe("linked");

    detachMiniAppChat();
    expect(sidebarMiniAppLinkState(0)?.kind).toBe("detached");

    reattachMiniAppChat();
    expect(sidebarMiniAppLinkState(0)?.kind).toBe("linked");

    // Remote SSH workspace -> explicitly marked incompatible (never silently passes local paths).
    activeWorkspaceKey.set({ deviceId: "", workspaceId: "ws-remote" });
    activeSessionId.set("sess-remote-1");
    const remoteState = sidebarMiniAppLinkState(0);
    expect(remoteState?.kind).toBe("incompatible");
    if (remoteState?.kind === "incompatible") {
      expect(remoteState.reason).toBe("remote_workspace");
    }
  } finally {
    hooks.unbind?.();
    workspaces.set(prevWorkspaces);
    activeWorkspaceKey.set(prevWsKey);
    activeSessionId.set(prevSessionId);
    auxPaneOpen.set(prevAuxOpen);
    auxPaneTab.set(prevAuxTab);
    auxOwnerPane.set(prevOwner);
  }
});
