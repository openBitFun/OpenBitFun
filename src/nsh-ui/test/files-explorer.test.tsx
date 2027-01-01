// The Files explorer on a host that reports folder chains, outlines and search
// trees, and the same explorer on a host that predates them.
import { expect, open, test } from "nsh/test";
import { createBackend, fleetDeviceRow, openToolScene } from "./support";

type Row = Record<string, unknown>;
interface Node { name: string; path: string; isDirectory: boolean; children?: Node[] }
const file = (path: string): Node => ({ name: path.slice(path.lastIndexOf("/") + 1), path, isDirectory: false });
const folder = (path: string, children: Node[]): Node => ({ ...file(path), isDirectory: true, children });

const CODE = ["class Panel {", "  open() {}", "  close() {}", "}", "function main() {}"].join("\n");
const FILES = [
  folder("/repo/src", [folder("/repo/src/main", [folder("/repo/src/main/java", [
    file("/repo/src/main/java/App.ts"), file("/repo/src/main/java/View.ts"),
  ])])]),
  folder("/repo/lib", [
    folder("/repo/lib/deep", Array.from({ length: 60 }, (_, i) => file(`/repo/lib/deep/item-${String(i).padStart(2, "0")}.ts`))),
    file("/repo/lib/z.ts"),
  ]),
  file("/repo/panel.ts"),
];
const CHAIN = ["/repo/src/main", "/repo/src/main/java"];

function filesHost(options: { legacy?: boolean; kind?: string; outline?: Row[]; searchResults?: Row[] } = {}) {
  const backend = createBackend({
    openedWorkspaces: [{ id: "workspace-1", name: "OpenBitFun", rootPath: "/repo", workspaceKind: options.kind ?? "local" }],
    files: FILES,
    fileContent: { "/repo/panel.ts": CODE, "/repo/src/main/java/App.ts": "\npanel one\npanel two", "/repo/lib/z.ts": "panel three" },
  });
  const calls: { action: string; request: Row }[] = [];
  const base = backend.handlers["openbitfun.invoke"];
  const state = { chain: CHAIN };
  backend.handlers["openbitfun.invoke"] = data => {
    const { action, request, raw } = data as { action: string; request?: Row; raw?: Row };
    const req = request ?? raw ?? {};
    const answer = (value: unknown) => ({ ok: true, value, transport: "dev" });
    calls.push({ action, request: req });
    if (options.legacy) return base(data);
    switch (action) {
      case "search_files":
        return options.searchResults ? answer(options.searchResults) : base(data);
      case "get_directory_chains":
        return answer((req.paths as string[]).map(path => ({ path, directories: path === "/repo/src" ? state.chain : [] })));
      case "get_document_outline":
        if (options.outline) return answer({ truncated: false, symbols: options.outline });
        return answer({ truncated: false, symbols: String(req.content).startsWith("class") ? [
          { name: "Panel", kind: "type", line: 1, depth: 0 },
          { name: "open", kind: "method", line: 2, depth: 1, container: "Panel" },
          { name: "close", kind: "method", line: 3, depth: 1, container: "Panel" },
          { name: "main", kind: "function", line: 5, depth: 0 },
        ] : [] });
      case "build_search_tree": {
        const files = req.files as { path: string; matches: number }[];
        const at = files.findIndex(entry => entry.path.endsWith("App.ts"));
        const rest = files.map((entry, index) => ({ entry, index })).filter(({ index }) => index !== at);
        return answer([
          ...(at < 0 ? [] : [
            { path: "/repo/src/main/java", label: "src/main/java", depth: 0, matches: files[at].matches },
            { path: files[at].path, label: "App.ts", depth: 1, file: at, matches: files[at].matches },
          ]),
          ...rest.map(({ entry, index }) => ({ path: entry.path, label: entry.path.slice(6), depth: 0, file: index, matches: entry.matches })),
        ]);
      }
      default: return base(data);
    }
  };
  return {
    handlers: backend.handlers, state,
    requests: (name: string) => calls.filter(call => call.action === name).map(call => call.request),
  };
}

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };
const openFiles = async (host: ReturnType<typeof filesHost>) => {
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await openToolScene(app, "files");
  await app.waitFor("explorer-row-panel.ts");
  return app;
};

test("single-child folders share a row that opens, closes and splits up again", async () => {
  const host = filesHost();
  const app = await openFiles(host);
  await app.waitFor("explorer-row-src/main/java");
  await app.press("explorer-row-src/main/java");
  await app.waitFor("explorer-row-App.ts");
  await app.press("explorer-row-src/main/java");
  await app.waitUntil(() => !app.shows("explorer-row-App.ts"));
  // Closed means every folder of the row: a refresh must not open it again.
  await app.press("Refresh");
  await app.wait(100);
  expect(app.shows("explorer-row-App.ts")).toBe(false);
  await app.press("explorer-row-src/main/java");
  await app.waitFor("explorer-row-App.ts");

  await app.press("file-actions-menu");
  await app.press("toggle-compact-folders");
  await app.waitFor("explorer-row-java");
  expect(app.shows("explorer-row-src/main/java")).toBe(false);
  expect(app.shows("explorer-row-App.ts")).toBe(true);
  await app.press("file-actions-menu");
  await app.press("toggle-compact-folders");
  await app.waitFor("explorer-row-src/main/java");
  // A second entry in the chain splits the row at the next refresh.
  host.state.chain = ["/repo/src/main"];
  await app.press("Refresh");
  await app.waitFor("explorer-row-src/main");
});

test("creating inside a never-opened compact row uses its deepest folder", async () => {
  const host = filesHost();
  const app = await openFiles(host);
  await app.waitFor("explorer-row-src/main/java");
  await app.rightClick("explorer-row-src/main/java");
  await app.press("New file");
  await app.type("entry-name", "Example.ts");
  await app.press("Save");
  await app.waitUntil(() => host.requests("create_file").length > 0);
  expect(host.requests("create_file")[0]).toMatchObject({ path: "/repo/src/main/java/Example.ts" });
});

test("deleting a never-opened compact row removes the directory after confirmation", async () => {
  const host = filesHost();
  const app = await openFiles(host);
  await app.waitFor("explorer-row-src/main/java");
  await app.rightClick("explorer-row-src/main/java");
  await app.press("Delete");
  await app.waitFor("file-delete-confirm");
  expect(host.requests("delete_directory")).toHaveLength(0);
  await app.press("file-delete-confirm");
  await app.waitUntil(() => host.requests("delete_directory").length > 0);
  expect(host.requests("delete_directory")[0]).toMatchObject({ path: "/repo/src/main/java", recursive: true });
  expect(host.requests("delete_file")).toHaveLength(0);
});

test("a late refresh cannot send the previous device's paths to another workspace with the same id", async () => {
  const { backendConnection, installBackendConnection } = await import("../src/bridge");
  const { dirChildren, directoryChains } = await import("../src/fileStore");
  const { refreshExplorer } = await import("../src/explorerStore");
  const { refreshFleetNavigator } = await import("../src/fleetStore");
  const { activeWorkspaceKey, workspaces } = await import("../src/state");
  const previous = backendConnection();
  const workspace = activeWorkspaceKey();
  const records = workspaces();
  const targets: string[] = [];
  let switchAfterFirstBatch = false;
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  installBackendConnection({
    kind: "websocket",
    fleet: () => ({ protocol: 1, deviceId: "dev-a", cursorState: {} }),
    ready: async () => ({ version: null, platform: "linux", dataDir: null }),
    state: () => "connected",
    error: () => "",
    lastSeq: () => null,
    subscribe: () => () => {},
    async invoke(command, args) {
      if (command === "fleet_navigator") return {
        revision: 1, full: true, removedDeviceIds: [],
        devices: ["dev-a", "dev-b"].map(device => fleetDeviceRow(device, device, [
          { workspaceId: "ws", name: "repo", rootPath: "/repo", sessions: [] },
        ])),
      };
      if (command !== "fleet_call") return null;
      const call = args?.request as { target: string; command: string };
      if (call.command === "explorer_get_children") {
        if (targets.length > 0) await pending;
        return FILES;
      }
      if (call.command === "get_directory_chains") {
        targets.push(call.target);
        if (switchAfterFirstBatch) activeWorkspaceKey.set({ deviceId: "dev-b", workspaceId: "ws" });
      }
      return [];
    },
  });
  try {
    await refreshFleetNavigator({ full: true });
    workspaces.set([{ id: "ws", rootPath: "/repo" }]);
    activeWorkspaceKey.set({ deviceId: "dev-a", workspaceId: "ws" });
    dirChildren.set({ "/repo": FILES });
    directoryChains.set({ "/repo/src": CHAIN });
    await refreshExplorer();
    expect(targets).toEqual(["dev-a"]);
    const refresh = refreshExplorer();
    activeWorkspaceKey.set({ deviceId: "dev-b", workspaceId: "ws" });
    finish();
    await refresh;
    expect(targets).toEqual(["dev-a"]);

    // A switch between batches also stops the remaining reads.
    activeWorkspaceKey.set({ deviceId: "dev-a", workspaceId: "ws" });
    dirChildren.set({ "/repo": FILES });
    directoryChains.set(Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`/repo/dir-${i}`, []])));
    switchAfterFirstBatch = true;
    await refreshExplorer();
    expect(targets).toEqual(["dev-a", "dev-a"]);
  } finally {
    finish();
    activeWorkspaceKey.set(workspace);
    workspaces.set(records);
    installBackendConnection(previous);
  }
});

test("the folders around the first visible row stay pinned and lead back to their row", async () => {
  const app = await openFiles(filesHost());
  await app.press("explorer-row-lib");
  await app.waitFor("explorer-row-deep");
  await app.press("explorer-row-deep");
  await app.waitFor("explorer-row-item-05.ts");
  expect(app.shows("sticky-row-lib")).toBe(false);
  await app.wheel("explorer-row-item-05.ts", { y: 400 });
  await app.waitFor("sticky-row-deep");
  const lib = app.layout("sticky-row-lib")!;
  const deep = app.layout("sticky-row-deep")!;
  expect(deep.y).toBe(lib.y + lib.height);
  expect(app.shows("sticky-row-src/main/java")).toBe(false);
  await app.press("sticky-row-lib");
  await app.waitUntil(() => !app.shows("sticky-row-lib"));
  expect(app.shows("explorer-row-lib")).toBe(true);
});

test("the outline lists, folds and opens the symbols of the open file", async () => {
  const host = filesHost();
  const app = await openFiles(host);
  // Closed, it asks the host for nothing.
  await app.press("explorer-row-panel.ts");
  await app.waitFor("file-tab-panel.ts");
  expect(host.requests("get_document_outline")).toHaveLength(0);
  await app.press("outline-toggle");
  await app.waitFor("outline-close");
  expect(host.requests("get_document_outline")[0]).toEqual({ path: "/repo/panel.ts", content: CODE });
  await app.press("outline-fold-Panel");
  await app.waitUntil(() => !app.shows("outline-close"));
  expect(app.shows("outline-main")).toBe(true);
  await app.press("outline-fold-all");
  await app.waitFor("outline-close");
  await app.press("outline-main");
  await app.waitUntil(() => /5/.test(JSON.stringify(app.texts().filter(text => /Ln|Line/.test(text)))));
});

test("repeated headings with the same parent fold independently", async () => {
  const app = await openFiles(filesHost({ outline: [
    { name: "Usage", kind: "heading", depth: 0, line: 1 },
    { name: "One", kind: "heading", depth: 1, container: "Usage", line: 2 },
    { name: "Usage", kind: "heading", depth: 0, line: 3 },
    { name: "Two", kind: "heading", depth: 1, container: "Usage", line: 4 },
  ] }));
  await app.press("explorer-row-panel.ts");
  await app.press("outline-toggle");
  await app.waitFor("outline-Two");
  await app.press("outline-fold-Usage >> nth=0");
  await app.waitUntil(() => !app.shows("outline-One"));
  expect(app.shows("outline-Two")).toBe(true);
});

test("OBP search preserves line previews and opens the first content hit even after a name match", async () => {
  const path = "/repo/src/main/java/App.ts";
  const app = await openFiles(filesHost({ searchResults: [
    { path, matchType: "fileName", lineNumber: null },
    { path, matchType: "content", lineNumber: 2, matchedContent: "panel one", previewInside: null },
    { path, matchType: "content", lineNumber: 3, matchedContent: "panel two",
      previewBefore: "p", previewInside: "a", previewAfter: "nel two" },
    { path: "/repo/lib/z.ts", matchType: "content", lineNumber: 1, matchedContent: "panel three" },
  ] }));
  await app.press("search-mode-content");
  await app.type("file-search", "a");
  await app.waitFor("4 matches in 2 files");
  await app.waitFor("search-hit-App.ts:2");
  await app.waitFor("search-hit-App.ts:3");
  expect(app.texts()).toContain("panel one");
  expect(app.texts()).toContain("panel two");
  const preview = "label:search-hit-App.ts:3 >> text:";
  expect(app.spanStyle(preview + "a").backgroundColor).toBeTruthy();
  expect(app.spanStyle(preview + "p").backgroundColor).toBeFalsy();
  expect(app.spanStyle(preview + "nel two").backgroundColor).toBeFalsy();
  await app.press("search-fold-App.ts");
  await app.waitUntil(() => !app.shows("search-hit-App.ts:3"));
  await app.press("search-file-App.ts");
  await app.waitFor("Ln 2, Col 1");
  await app.press("search-fold-App.ts");
  await app.press("search-hit-App.ts:3");
  await app.waitFor("Ln 3, Col 1");
});

test("legacy content matches show as a tree that folds, and as a list by file", async () => {
  const host = filesHost();
  const app = await openFiles(host);
  await app.press("search-mode-content");
  await app.type("file-search", "panel");
  await app.waitFor("search-directory-src/main/java");
  await app.waitFor("search-hit-App.ts:2");
  await app.press("search-fold-App.ts");
  await app.waitUntil(() => !app.shows("search-hit-App.ts:2"));
  expect(app.shows("search-file-App.ts")).toBe(true);
  await app.press("search-directory-src/main/java");
  await app.waitUntil(() => !app.shows("search-file-App.ts"));
  await app.press("search-view-list");
  await app.waitFor("search-file-App.ts");
  expect(app.shows("search-directory-src/main/java")).toBe(false);
  await app.press("search-file-App.ts");
  await app.waitFor("file-tab-App.ts");
});

test("an older host, local or SSH, keeps plain rows and says what needs an update", async () => {
  for (const kind of ["local", "remote"]) {
    const app = await openFiles(filesHost({ legacy: true, kind }));
    expect(app.shows("explorer-row-src")).toBe(true);
    await app.press("file-actions-menu");
    await app.waitFor("Merge single-child folders (update OpenBitFun on the workspace device)");
    await app.press("file-actions-menu");
    await app.press("explorer-row-panel.ts");
    await app.waitFor("file-tab-panel.ts");
    await app.press("outline-toggle");
    await app.waitFor("Update OpenBitFun on the connected device to see the outline.");
    await app.press("search-mode-content");
    await app.type("file-search", "panel");
    await app.waitFor("search-file-App.ts");
    expect(app.shows("search-directory-src/main/java")).toBe(false);
  }
});

test("a phone keeps the outline and the search tree within touch reach", async () => {
  const app = await open("../App.tsx", { width: 390, height: 844, platform: "ios", host: { handlers: filesHost().handlers } });
  await app.waitFor("label:NSH skeleton");
  await app.press("label:NSH skeleton");
  await app.waitFor("id:session-tools-toggle");
  await app.press("id:session-tools-toggle");
  await app.waitFor("aux-tab-files");
  await app.press("aux-tab-files");
  await app.waitFor("explorer-row-src/main/java");
  expect(app.layout("explorer-row-src/main/java")!.height).toBeGreaterThanOrEqual(44);
  await app.press("search-mode-content");
  await app.type("file-search", "panel");
  await app.waitFor("search-directory-src/main/java");
  expect(app.layout("search-directory-src/main/java")!.height).toBeGreaterThanOrEqual(44);
});
