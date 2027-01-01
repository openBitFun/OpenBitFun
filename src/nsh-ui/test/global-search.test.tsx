import { expect, open, test } from "nsh/test";
import { createBackend, fleetObpHost } from "./support";
import { clearClosedSearch, closeGlobalSearch, openGlobalSearch, searchItems, searchQuery } from "../src/globalSearchStore";

test("search shortcuts navigate from the focused input without opening the first action", async () => {
  const app = await open("./fixtures/searchApp.tsx", { width: 900, height: 580 });
  await app.press("Open search palette");
  await app.waitFor("id:global-search-item-command:files");
  expect(app.enabled("id:global-search-scope-content")).toBe(false);
  await app.keyboard.press("end");
  await app.keyboard.press("up");
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  await app.waitFor("Selected files");
  await app.waitFor("global-search-dialog", { state: "gone" });
});

test("the search overview keeps the compact results grid and keyboard hints", async () => {
  const app = await open("./fixtures/searchApp.tsx", { platform: "windows", width: 1080, height: 760 });
  await app.press("Open content search");
  await app.waitFor("id:global-search-item-command:files");
  const create = app.layout("id:global-search-item-command:new-session")!;
  const files = app.layout("id:global-search-item-command:files")!;
  expect(create.height).toBeLessThan(44);
  expect(files.y).toBe(create.y);
  expect(files.x).toBeGreaterThan(create.x);
  expect(app.shows("global-search-close")).toBe(true);
  expect(app.shows("Esc")).toBe(true);
});

test("show all includes later workspaces without crowding assistants out of the overview", async () => {
  const app = await open("./fixtures/searchApp.tsx", { width: 1080, height: 760 });
  await app.press("Search many workspaces");
  await app.waitFor("global-search-show-all-workspace");
  expect(app.shows("id:global-search-item-assistant:guide")).toBe(true);
  expect(app.shows("id:global-search-item-workspace:project-11")).toBe(false);
  await app.press("global-search-show-all-workspace");
  await app.waitFor("id:global-search-item-workspace:project-11");
  await app.keyboard.press("end");
  await app.keyboard.press("enter");
  await app.waitFor("Selected project-11");
});

test("compact search group controls have full touch targets and return to the overview", async () => {
  const app = await open("./fixtures/searchApp.tsx", { width: 320, height: 650 });
  await app.press("Search many workspaces");
  await app.waitFor("global-search-show-all-workspace");
  expect(app.layout("global-search-show-all-workspace")!.height).toBeGreaterThanOrEqual(44);
  expect(app.layout("global-search-close")!.width).toBeGreaterThanOrEqual(44);
  await app.press("global-search-show-all-workspace");
  await app.waitFor("global-search-group-back");
  expect(app.layout("global-search-group-back")!.width).toBeGreaterThanOrEqual(44);
  await app.press("global-search-group-back");
  await app.waitFor("global-search-show-all-workspace");
});

test("the query can be cleared while a previous content search is still outstanding", async () => {
  const app = await open("./fixtures/searchApp.tsx", { width: 900, height: 580 });
  await app.press("Open content search");
  await app.press("id:global-search-scope-content");
  await app.type("global-search-input", "old query");
  await app.waitFor("Search request pending");
  expect(app.shows("id:global-search-item-session:matching")).toBe(true);
  await app.press("global-search-clear");
  await app.waitFor("Enter at least two characters to search content.");
  await app.waitFor("Search request settled");
  expect(app.shows("Late result")).toBe(false);
});

test("content search can find a message beyond the first six open workspaces", async () => {
  const openedWorkspaces = Array.from({ length: 7 }, (_, i) => ({
    id: `workspace-${i + 1}`, name: `Repository ${i + 1}`, rootPath: `/repo-${i + 1}`,
  }));
  const backend = createBackend({ openedWorkspaces });
  const host = fleetObpHost(backend, { fleet: null });
  const send = host.handlers["openbitfun.obpSend"];
  const delayed: string[] = [];
  host.handlers["openbitfun.obpSend"] = data => {
    const frame = JSON.parse((data as { frame: string }).frame);
    if (frame.params?.command !== "search_session_content") return send(data);
    const hits = frame.params.args.request.workspaceId === "workspace-7"
      ? [{ sessionId: "session-7", sessionTitle: "Seventh project", snippet: "Unique phrase" }] : [];
    delayed.push(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { hits } }));
    return [];
  };
  const app = await open("./fixtures/obpApp.tsx", { width: 1280, height: 840, host: { handlers: host.handlers } });
  await app.press("global-search-trigger");
  await app.press("id:global-search-scope-content");
  await app.type("global-search-input", "Unique phrase");
  await app.waitUntil(() => delayed.length >= 6);
  expect(delayed).toHaveLength(6);
  await app.host.send("openbitfun.obpFrames", delayed.splice(0, 1));
  await app.waitUntil(() => delayed.length === 6);
  await app.host.send("openbitfun.obpFrames", delayed);
  await app.waitFor("Seventh project");
  await app.press("Seventh project");
  await app.waitUntil(() => backend.calls.some(call => call.action === "set_active_workspace" &&
    (call.request as { workspaceId?: string })?.workspaceId === "workspace-7"));
});

test("global file search does not offer a directory as a readable document", async () => {
  const backend = createBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  let includeDirectories: boolean | undefined;
  backend.handlers["openbitfun.invoke"] = data => {
    const { action, request } = data as { action: string; request?: { includeDirectories?: boolean } };
    if (action !== "search_files") return invoke(data);
    includeDirectories = request?.includeDirectories;
    // Simulate a legacy host that ignores the request flag.
    return { ok: true, value: [
      { path: "/repo/alpha", name: "alpha", isDirectory: true },
      { path: "/repo/alpha-dir", name: "alpha-dir", is_directory: true },
      { path: "/repo/alpha.ts", name: "alpha.ts" },
    ] };
  };
  const app = await open("../App.tsx", { width: 1280, height: 840, host: { handlers: backend.handlers } });
  await app.press("global-search-trigger");
  await app.press("id:global-search-scope-content");
  await app.type("global-search-input", "alpha");
  await app.waitFor("id:global-search-item-file:/repo/alpha.ts");
  expect(includeDirectories).toBe(false);
  expect(app.shows("id:global-search-item-file:/repo/alpha")).toBe(false);
  expect(app.shows("id:global-search-item-file:/repo/alpha-dir")).toBe(false);
});

test("legacy and current schedule terms share a single command and workbench tab", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { width: 1280, height: 840, host: { handlers: backend.handlers } });
  await app.press("nav-library");
  await app.press("library-tab-skills");
  await app.press("global-search-trigger");
  // A catalog-only match ensures the lazy feature catalog is present for the assertions below.
  await app.type("global-search-input", ">recurring task");
  await app.waitFor("id:global-search-item-capability:feature.tasks-automation");
  const command = "id:global-search-item-command:routines";
  for (const query of ["任务看板", "定时任务", "task board", "cron", "routines"]) {
    await app.clear("global-search-input");
    await app.type("global-search-input", ">" + query);
    await app.waitFor(command);
    expect(app.shows("id:global-search-item-command:task-board")).toBe(false);
    expect(app.shows("id:global-search-item-capability:feature.tasks-automation")).toBe(false);
  }
  await app.press(command);
  await app.waitFor("routines-toolbar");
  expect(app.accessibility("nav-task-board")?.selected).toBe(true);
  expect(app.accessibility("nav-library")?.selected).toBe(false);
  expect(app.shows("id:workbench-scene-task-board")).toBe(true);
  expect(app.shows("id:workbench-library-routines")).toBe(false);
  await app.press("nav-library");
  await app.waitFor("skills-toolbar");
});

test("documented capabilities reveal destinations in the global search Actions scope", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { width: 1200, height: 800, host: { handlers: backend.handlers } });

  await app.press("global-search-trigger");
  await app.type("global-search-input", ">agent lifecycle hooks globally");
  const hooks = "id:global-search-item-capability:setting.tools.automation";
  await app.waitFor(hooks);
  await app.waitFor("text:Enable or disable agent lifecycle hooks globally (user-level hooks on by default)");
  expect(backend.calls.some(call => call.action === "search_session_content")).toBe(false);
  await app.press(hooks);
  await app.waitFor("text:Run native agent hooks");
  await app.waitFor("global-search-dialog", { state: "gone" });

  await app.keyboard.press("mod+k");
  await app.type("global-search-input", "Pages Publishing");
  expect(app.shows("id:global-search-item-capability:feature.pages")).toBe(false);
  await app.clear("global-search-input");
  await app.type("global-search-input", ">Skill Market");
  const skills = "id:global-search-item-capability:feature.skills";
  await app.waitFor(skills);
  await app.press(skills);
  await app.waitFor("library-tab-skills");
  await app.waitFor("text:Installed");
  expect(backend.settingsWrites).toHaveLength(0);
});

test("search omits retired voice controls and still opens supported input settings", async () => {
  const backend = createBackend();
  const app = await open("./fixtures/windowsCaptionApp.tsx", {
    platform: "windows", width: 1440, height: 900, host: { handlers: backend.handlers },
  });
  await app.press("global-search-trigger");
  for (const query of ["voice input", "realtime voice call", "microphone"]) {
    await app.clear("global-search-input");
    await app.type("global-search-input", `>${query}`);
    expect(app.shows("id:global-search-item-capability:feature.voice-input")).toBe(false);
    expect(app.shows("id:global-search-item-capability:setting.application.input")).toBe(false);
    expect(app.shows("id:global-search-item-capability:setting.application.pet")).toBe(false);
  }

  await app.clear("global-search-input");
  await app.type("global-search-input", ">messages sent during an active turn");
  const input = "id:global-search-item-capability:setting.application.input";
  await app.waitFor(input);
  await app.press(input);
  await app.waitFor("nav-settings-page-input");
  await app.waitFor("global-search-dialog", { state: "gone" });
});

test("a closing search retains its results until disposal and cannot clear a new query", () => {
  openGlobalSearch(">files", { trigger: "pointer" });
  searchItems.set([{ id: "files", label: "Files", kind: "command", target: "files", detail: "" }]);
  closeGlobalSearch();
  expect(searchQuery()).toBe(">files");
  expect(searchItems()).toHaveLength(1);
  openGlobalSearch(">settings");
  clearClosedSearch();
  expect(searchQuery()).toBe(">settings");
  closeGlobalSearch();
  clearClosedSearch();
  expect(searchQuery()).toBe("");
  expect(searchItems()).toHaveLength(0);
});

test("unmatched multi-token queries show empty results and capability details strip inline markdown backticks", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { width: 1200, height: 800, host: { handlers: backend.handlers } });
  await app.press("global-search-trigger");
  // Load catalog and verify inline code backticks are stripped from capability summaries.
  await app.type("global-search-input", ">OpenBitFun CLI");
  await app.waitFor("id:global-search-item-capability:feature.cli-tui");
  expect(app.texts().some(t => t.includes("`openbitfun`") || t.includes("`doctor`"))).toBe(false);

  // Unmatched multi-token queries containing incidental short tokens like "no" must return empty.
  for (const unmatched of ["zzz_no_match_99999", ">zzz_no_match_99999"]) {
    await app.clear("global-search-input");
    await app.type("global-search-input", unmatched);
    await app.wait(260);
    expect(app.shows("id:global-search-item-capability:feature.cli-tui")).toBe(false);
    expect(app.texts().some(t => t.includes("No matching results") || t.includes("0 results"))).toBe(true);
  }
});
