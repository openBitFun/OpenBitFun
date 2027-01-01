import { expect, open, test } from "nsh/test";
import { createBackend, fleetDeviceRow, fleetObpHost, fleetSessionRow } from "./support";

async function openSpacePane(delayHello = false) {
  const backend = createBackend();
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "entry" },
    navigator: { revision: 1, full: true, removedDeviceIds: [], devices: [
      fleetDeviceRow("entry", "Desktop", [{ workspaceId: "a", name: "Main", rootPath: "/repo",
        sessions: [fleetSessionRow("entry", "a", "local", "Local chat"),
          fleetSessionRow("entry", "a", "other", "Other chat")] }], { isClientDevice: true }),
      fleetDeviceRow("peer", "Laptop", [{ workspaceId: "b", name: "Remote", rootPath: "/remote",
        sessions: [fleetSessionRow("peer", "b", "remote", "Peer chat")] }]),
    ] },
  });
  const send = host.handlers["openbitfun.obpSend"]!;
  const hello: string[] = [];
  const pending: string[] = [];
  host.handlers["openbitfun.obpSend"] = data => {
    const frames = send(data) as string[];
    const frame = JSON.parse((data as { frame: string }).frame);
    if (delayHello && frame.method === "hello") {
      hello.push(...frames);
      return [];
    }
    const call = frame.params?.command === "fleet_call" ? frame.params.args.request : frame.params;
    if (call?.command === "miniapp_worker_list_running") return [JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: [] })];
    if (call?.command === "miniapp_account_catalog") {
      return [JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: {
        scope: "account", thisDevice: "entry", apps: [{
          appId: "peer", name: "Peer app", installedHere: false, devices: [{ deviceId: "peer", version: 1 }],
        }],
      } })];
    }
    if (call?.command === "miniapp_inline") {
      const { method, params } = call.args.request;
      const result = method === "open" ? {
        instance: { instanceId: "instance-" + params.appId },
        view: { viewId: "view-" + params.appId, kind: "tab" },
        app: { id: params.appId, compiled_html: "<main>Space</main>" },
      } : method === "poll" ? { events: [], cursor: 0 } : null;
      return [JSON.stringify({ jsonrpc: "2.0", id: frame.id, result })];
    }
    if (call?.command !== "list_miniapps") return frames;
    const owner = call.target || "unknown";
    const reply = JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: [{ id: owner, name: owner + " space" }] });
    if (owner !== "peer") return [reply];
    pending.push(reply);
    return [];
  };
  const app = await open("./fixtures/obpApp.tsx", {
    width: 1840, height: 920, platform: "web", host: { handlers: host.handlers },
    storage: { "openbitfun.nsh.shell-layout.v1": JSON.stringify({ auxPaneOpen: delayHello, auxPaneTab: "space", auxPaneWidth: 640 }) },
  });
  if (delayHello) {
    await app.waitFor("aux-space-browse-library");
    expect(hello.length).toBeGreaterThan(0);
    await app.host.send("openbitfun.obpFrames", hello);
  }
  await app.waitFor("id:sidebar-session-local");
  if (!delayHello) {
    await app.press("id:sidebar-session-local");
    await app.press("id:session-tools-toggle");
    await app.waitFor("aux-space-browse-library");
  }
  return { app, host, pending, release: () => app.host.send("openbitfun.obpFrames", pending.splice(0)) };
}

test("a Space pane restored before the fleet handshake loads its device without visiting Library", async () => {
  const { app } = await openSpacePane(true);
  await app.waitFor("aux-space-open-entry");
  expect(app.shows("aux-space-open-unknown")).toBe(false);
});

test("switching sessions hides the previous device's Spaces until the current catalog arrives", async () => {
  const { app, pending, release } = await openSpacePane();
  await app.waitFor("aux-space-open-entry");
  await app.press("id:sidebar-session-remote");
  await app.waitFor("id:session-header >> text:Peer chat");
  expect(app.shows("aux-space-open-entry")).toBe(false);
  await app.waitUntil(() => pending.length > 0);
  await release();
  await app.waitFor("aux-space-open-peer");
});

test("returning to Spaces after changing devices on Files never remounts the old device's app", async () => {
  const { app, host, pending, release } = await openSpacePane();
  await app.waitFor("aux-space-open-entry");
  await app.press("aux-space-open-entry");
  await app.waitFor("label:space-frame");
  await app.press("id:sidebar-session-other");
  await app.waitFor("id:session-header >> text:Other chat");
  expect(app.shows("label:space-frame")).toBe(true);
  await app.press("aux-tab-files");
  await app.waitFor("file-search");
  await app.press("id:sidebar-session-remote");
  await app.waitFor("id:session-header >> text:Peer chat");
  await app.press("aux-tab-space");
  await app.waitUntil(() => pending.length > 0);
  await release();
  expect(app.shows("label:space-frame")).toBe(false);
  await app.waitFor("aux-space-open-peer");
  const closes = host.fleetCalls.filter(call => call.command === "miniapp_inline" &&
    (call.args.request as { method: string }).method === "close");
  expect(closes).toMatchObject([{ target: "entry" }]);
});

test("an explicitly selected peer app can dock beside a local chat and expand again", async () => {
  const { app, host } = await openSpacePane();
  await app.press("aux-space-browse-library");
  await app.waitFor("space-elsewhere-peer");
  await app.press("space-elsewhere-peer");
  await app.waitFor("space-page-dock-sidebar");
  await app.press("space-page-dock-sidebar");
  await app.waitFor("aux-space-close-active");
  await app.waitFor("label:space-frame");
  await app.press("aux-expand");
  await app.waitFor("space-page-dock-sidebar");
  const lifecycle = host.fleetCalls.filter(call => call.command === "miniapp_inline" &&
    ["open", "close"].includes((call.args.request as { method: string }).method));
  expect(lifecycle).toMatchObject([{ target: "peer", args: { request: {
    method: "open", params: { appId: "peer", workspacePath: null },
  } } }]);
});

test("the split owner controls the Space list and a late response cannot replace it", async () => {
  const { app, host, pending, release } = await openSpacePane();
  await app.waitFor("aux-space-open-entry");
  await app.press("id:session-split-toggle");
  await app.press("id:sidebar-session-remote");
  await app.waitFor("id:secondary-session-header >> text:Peer chat");
  const choose = async (pane: number) => {
    await app.press("id:aux-scope-switcher");
    await app.press("aux-scope-pane-" + pane);
  };
  await choose(1);
  expect(app.shows("aux-space-open-entry")).toBe(false);
  await app.waitUntil(() => pending.length > 0);
  await choose(0);
  await release();
  await app.waitFor("aux-space-open-entry");
  expect(app.shows("aux-space-open-peer")).toBe(false);
  await choose(1);
  await app.waitUntil(() => pending.length > 0);
  await release();
  await app.waitFor("aux-space-open-peer");
  await app.press("aux-space-open-peer");
  const opens = () => host.fleetCalls.filter(call => call.command === "miniapp_inline" &&
    (call.args.request as { method: string }).method === "open");
  await app.waitUntil(() => opens().length > 0);
  expect(opens()).toMatchObject([{ target: "peer", args: { request: {
    params: { appId: "peer", workspacePath: "/remote" },
  } } }]);
  await app.waitFor("label:space-frame");
  await app.press("secondary-pane-focus");
  await app.press("id:session-tools-toggle");
  await app.waitFor("id:aux-pane-header", { state: "gone" });
  await app.press("id:session-tools-toggle");
  await app.waitFor("label:space-frame");
  await choose(0);
  await app.waitFor("aux-space-open-entry");
  expect(app.shows("label:space-frame")).toBe(false);
});
