// The Changes list on a host that computes directories, line counts, partial
// staging and stashes, and the same list on a host that predates them.
import { expect, open, test } from "nsh/test";
import { parsePatch, pickChange, pickLines } from "../src/gitPatch";
import { createBackend, openToolScene } from "./support";

const PATCH = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,4 +1,5 @@",
  " keep",
  "-old one",
  "-old two",
  "+new one",
  "+new two",
  "+new three",
  " tail",
  "@@ -20,2 +21,2 @@ fn",
  "--- a/looks-like-a-header",
  "+plain",
  " end",
  "\\ No newline at end of file",
  "diff --git \"a/src/\\344\\270\\255.ts\" \"b/src/\\344\\270\\255.ts\"",
  "--- \"a/src/\\344\\270\\255.ts\"",
  "+++ \"b/src/\\344\\270\\255.ts\"",
  "@@ -1 +1 @@",
  "-x\r",
  "+y\r",
  "",
].join("\n");

test("patch lines map onto the hunks the host stages", () => {
  const files = parsePatch(PATCH);
  expect(files.map(file => file.path)).toEqual(["src/a.ts", "src/中.ts"]);
  expect(files[0].hunks).toHaveLength(2);
  // A removed line that reads like a file header stays a line of its hunk.
  expect(files[0].hunks[1].text).toBe("@@ -20,2 +21,2 @@ fn\n--- a/looks-like-a-header\n+plain\n end\n\\ No newline at end of file\n");
  expect(files[1].hunks[0].text).toBe("@@ -1 +1 @@\n-x\r\n+y\r\n");

  const change = pickChange(files, { index: 0, file: 0, oldStart: 1, oldLines: 2, newStart: 1, newLines: 3 });
  expect(change).toEqual({ path: "src/a.ts", count: 5, selections: [{ hunk: files[0].hunks[0].text, lines: [1, 2, 3, 4, 5] }] });
  // Two lines became three: there is no line-for-line partner to add.
  expect(pickLines(files, { side: "new", start: 1, end: 1 })[0].selections[0].lines).toEqual([3]);
  // One line became one: its old half goes with it, in the second file too.
  expect(pickLines(files, { side: "new", start: 5, end: 5 })[0].selections[0].lines).toEqual([0, 1]);
  expect(pickLines(files, { side: "new", start: 7, end: 7 })[0]).toMatchObject({ path: "src/中.ts", count: 2 });
  // Context lines alone pick nothing.
  expect(pickLines(files, { side: "new", start: 0, end: 0 })).toEqual([]);
  expect(pickLines(files, null)).toEqual([]);
});

test("selecting a long replacement pairs both sides and stops at context and newline markers", () => {
  const count = 4096;
  const patch = `@@ -1,${count + 2} +1,${count + 2} @@\n` +
    "-before\n".repeat(count) + "+after\n".repeat(count) +
    " same\n-old\n\\ No newline at end of file\n+new\n";
  const files = parsePatch(patch);
  const first = pickLines(files, { side: "new", start: 0, end: count - 1 })[0];
  expect(first.count).toBe(2 * count);
  expect(first.selections[0].lines.at(-1)).toBe(2 * count - 1);
  const last = pickLines(files, { side: "old", start: count + 1, end: count + 1 })[0];
  expect(last.selections[0].lines).toEqual([2 * count + 1, 2 * count + 3]);
});

type Row = Record<string, unknown>;
const file = (path: string, label: string, depth: number, additions: number, deletions: number): Row =>
  ({ kind: "file", path, label, depth, fileCount: 1, status: "M", additions, deletions });

function gitHost(options: { legacy?: boolean; kind?: string; pushFails?: boolean; stale?: boolean } = {}) {
  const backend = createBackend({
    openedWorkspaces: [{ id: "workspace-1", name: "OpenBitFun", rootPath: "/repo", workspaceKind: options.kind ?? "local" }],
  });
  const calls: { action: string; request: Row }[] = [];
  const base = backend.handlers["openbitfun.invoke"];
  let staged = ["docs/guide.md"];
  let unstaged = ["src/app/main.ts", "src/app/view.ts", "readme.md"];
  let stashes = [{ id: "c0ffee", name: "stash@{0}", message: "Try a wider pane", branch: "main", createdAt: 1_790_000_000 }];
  const patchOf = (path: string) =>
    `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,3 +1,3 @@\n first\n-old ${path}\n+new ${path}\n last\n`;
  const rows = (paths: string[]): Row[] => {
    const app = paths.filter(path => path.startsWith("src/app/"));
    const out: Row[] = [];
    if (app.length) {
      out.push({ kind: "directory", path: "src/app", label: "src/app", depth: 0, fileCount: app.length, additions: app.length, deletions: app.length });
      out.push(...app.map(path => file(path, path.slice("src/app/".length), 1, 1, 1)));
    }
    return [...out, ...paths.filter(path => !app.includes(path)).map(path => file(path, path, 0, 1234, 1))];
  };
  backend.handlers["openbitfun.invoke"] = data => {
    const { action, request, raw } = data as { action: string; request?: Row; raw?: Row };
    const req = request ?? raw ?? {};
    const answer = (value: unknown) => ({ ok: true, value, transport: "dev" });
    if (action.startsWith("git_")) calls.push({ action, request: req });
    const status = () => ({
      current_branch: "main", ahead: 1, behind: 0, untracked: [], conflicts: [],
      staged: staged.map(path => ({ path, status: "M" })), unstaged: unstaged.map(path => ({ path, status: "M" })),
    });
    const fresh = ["git_get_change_overview", "git_stage_lines", "git_commit_and_push", "git_list_stashes",
      "git_get_stash_files", "git_stash_push", "git_stash_apply", "git_stash_drop"];
    if (options.legacy && fresh.includes(action)) return base(data);
    switch (action) {
      case "git_is_repository": return answer(true);
      case "git_get_repository_trust": return answer({ state: "trusted" });
      case "git_watch_status": return answer({ status: status(), revision: 1, mode: "watch" });
      case "git_unwatch_status": return answer(true);
      case "git_get_status": return answer(status());
      case "git_get_branches": case "git_get_commits": case "git_list_worktrees": return answer([]);
      case "git_get_graph": return answer({ nodes: [] });
      case "git_get_diff": return answer(((req.params as Row).files as string[]).map(patchOf).join(""));
      case "git_add_files": {
        const files = (req.params as { files: string[] }).files;
        staged = [...staged, ...files];
        unstaged = unstaged.filter(path => !files.includes(path));
        return answer({ success: true });
      }
      case "git_get_change_overview":
        return answer({ fingerprint: "f", groups: [
          { kind: "staged", fileCount: staged.length, additions: 9, deletions: 0, rows: rows(staged) },
          { kind: "unstaged", fileCount: unstaged.length, additions: 1236, deletions: 3, rows: rows(unstaged) },
        ] });
      case "git_stage_lines":
        return options.stale ? { ok: false, error: "GIT_DIFF_STALE: the hunk moved" } : answer({ success: true });
      case "git_commit_and_push":
        staged = [];
        return answer(options.pushFails
          ? { success: false, error: "remote rejected", data: { committed: true, pushed: false } }
          : { success: true, data: { committed: true, pushed: true } });
      case "git_list_stashes": return answer(stashes);
      case "git_get_stash_files":
        return answer({ id: "c0ffee", sets: [{ untracked: false, diffSource: "c0ffee^1", diffTarget: "c0ffee",
          rows: [file("lib/x.ts", "x.ts", 0, 1, 1)] }] });
      case "git_stash_push":
        stashes = [{ id: "beef", name: "stash@{0}", message: String(req.message ?? ""), branch: "main", createdAt: 1_790_000_100 }, ...stashes];
        unstaged = [];
        return answer({ success: true });
      case "git_stash_apply": return answer({ success: false, error: "conflict", data: { conflicts: true } });
      case "git_stash_drop":
        stashes = stashes.filter(stash => stash.id !== req.stashId);
        return answer({ success: true });
      default: return base(data);
    }
  };
  return { handlers: backend.handlers, requests: (name: string) => calls.filter(call => call.action === name).map(call => call.request) };
}

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };

test("the tree folds, filters, switches to a flat list and stages a directory", async () => {
  const host = gitHost();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await openToolScene(app, "git");
  await app.waitFor("git-directory-unstaged-src/app");
  expect(app.shows("+1.2K -1")).toBe(true);
  expect(app.shows("+2 -2")).toBe(true);
  expect(app.shows("+1.2K -3")).toBe(true);

  await app.press("git-directory-unstaged-src/app");
  await app.waitUntil(() => !app.shows("git-unstaged-src/app/main.ts"));
  // A match inside a folded directory still shows.
  await app.type("git-filter-files", "main");
  await app.waitFor("git-unstaged-src/app/main.ts");
  expect(app.shows("git-unstaged-readme.md")).toBe(false);
  // The host counted the whole directory and group, including hidden files.
  expect(app.shows("+2 -2")).toBe(false);
  expect(app.shows("+1.2K -3")).toBe(false);
  expect(app.shows("+1 -1")).toBe(true);
  await app.press("Clear filter");
  await app.waitFor("+2 -2");
  expect(app.shows("+1.2K -3")).toBe(true);
  await app.press("git-view-flat");
  await app.waitFor("git-view-tree");
  expect(app.shows("git-directory-unstaged-src/app")).toBe(false);
  expect(app.shows("git-unstaged-src/app/view.ts")).toBe(true);
  await app.press("git-view-tree");
  await app.press("git-stage-directory-src/app");
  await app.waitFor("git-directory-staged-src/app");
  expect(host.requests("git_add_files")[0]).toMatchObject({ params: { files: ["src/app/main.ts", "src/app/view.ts"] } });
});

test("a change is staged on its own, and a stale diff says so and is read again", async () => {
  for (const stale of [false, true]) {
    const host = gitHost({ stale });
    const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
    await openToolScene(app, "git");
    await app.waitFor("git-directory-unstaged-src/app");
    await app.press("git-unstaged-src/app/view.ts");
    await app.waitFor("git-stage-hunk-0");
    const reads = host.requests("git_get_diff").length;
    await app.press("git-stage-hunk-0");
    await app.waitFor(stale ? "The file changed since this diff was read. The diff is refreshed; select the lines again." : "Staged the selected changes");
    expect(host.requests("git_stage_lines")[0]).toMatchObject({
      path: "src/app/view.ts", unstage: false,
      selections: [{ hunk: "@@ -1,3 +1,3 @@\n first\n-old src/app/view.ts\n+new src/app/view.ts\n last\n", lines: [1, 2] }],
    });
    expect(host.requests("git_get_diff").length).toBeGreaterThan(reads);
    await app.press("git-staged-docs/guide.md");
    await app.waitFor("git-unstage-hunk-0");
  }
});

test("all changes read as one diff per side, and a change there stages in its own file", async () => {
  const host = gitHost();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await openToolScene(app, "git");
  await app.waitFor("git-directory-unstaged-src/app");
  await app.press("git-all-open");
  await app.waitFor("git-all-changes");
  await app.waitFor("git-stage-hunk-1");
  expect(host.requests("git_get_diff").at(-1)).toMatchObject({ params: { staged: false, files: ["src/app/main.ts", "src/app/view.ts", "readme.md"] } });
  await app.press("git-stage-hunk-1");
  await app.waitUntil(() => host.requests("git_stage_lines").length === 1);
  expect(host.requests("git_stage_lines")[0]).toMatchObject({ path: "src/app/view.ts" });
  await app.press("git-all-staged");
  await app.waitFor("git-unstage-hunk-0");
  // A file in the list takes the pane back.
  await app.press("git-unstaged-readme.md");
  await app.waitUntil(() => !app.shows("git-all-changes"));
});

test("All Changes includes files added while the host still returns the older tree", async () => {
  const host = gitHost();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await openToolScene(app, "git");
  await app.waitFor("git-directory-unstaged-src/app");
  await app.press("git-all-open");
  await app.waitFor("git-stage-hunk-1");
  await app.host.send("openbitfun.event", {
    event: "git://status-changed", payload: {
      workspaceId: "workspace-1", repositoryPath: "/repo", revision: 2,
      status: {
        current_branch: "main", fingerprint: "newer", staged: [], untracked: [], conflicts: [],
        unstaged: ["src/app/main.ts", "new.ts"].map(path => ({ path, status: "M" })),
      },
    },
  });
  await app.waitFor("git-unstaged-new.ts");
  await app.waitUntil(() => host.requests("git_get_diff").some(req =>
    ((req.params as Row).files as string[]).includes("new.ts")));
});

test("stashes list their files, keep a conflicting stash, and drop only after confirming", async () => {
  const host = gitHost();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await openToolScene(app, "git");
  await app.waitFor("git-stash-stash@{0}");
  await app.press("git-stash-stash@{0}");
  await app.waitFor("git-stash-file-lib/x.ts");
  await app.press("git-stash-file-lib/x.ts");
  await app.waitFor("git-stash-diff");
  await app.waitUntil(() => host.requests("git_get_diff").some(req => (req.params as Row).source === "c0ffee^1"));
  // A stash is read-only.
  expect(app.shows("git-stage-hunk-0")).toBe(false);
  await app.press("git-stash-pop-stash@{0}");
  await app.waitFor("Applying the stash caused conflicts. Resolve them; the stash is kept.");
  expect(host.requests("git_stash_apply")[0]).toMatchObject({ stashId: "c0ffee", pop: true });
  await app.press("git-stash-drop-stash@{0}");
  await app.waitFor("Drop stash");
  expect(host.requests("git_stash_drop")).toHaveLength(0);
  await app.press("Drop stash");
  await app.waitUntil(() => host.requests("git_stash_drop").length === 1);
  await app.waitUntil(() => !app.shows("git-stash-stash@{0}"));
  await app.press("git-stash-new");
  await app.type("git-stash-message", "Later");
  await app.press("git-stash-submit");
  await app.waitFor("Later");
  expect(host.requests("git_stash_push")[0]).toMatchObject({ message: "Later", includeUntracked: true });
});

test("commit and push reports a failed push without offering the commit again", async () => {
  const host = gitHost({ pushFails: true });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await openToolScene(app, "git");
  await app.waitFor("git-directory-unstaged-src/app");
  await app.type("label:git-commit-message", "Widen the pane");
  await app.press("git-commit-push");
  await app.waitFor("Committed, but the push failed: remote rejected");
  expect(host.requests("git_commit_and_push")[0]).toMatchObject({ message: "Widen the pane", amend: false });
  expect(app.value("label:git-commit-message")).toBe("");
});

test("an older host, local or SSH, keeps the flat list and says what needs an update", async () => {
  for (const kind of ["local", "remote"]) {
    const host = gitHost({ legacy: true, kind });
    const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
    await openToolScene(app, "git");
    await app.waitFor("git-unstaged-src/app/main.ts");
    await app.waitFor("git-stash-note");
    expect(app.shows("git-directory-unstaged-src/app")).toBe(false);
    expect(app.shows("Update OpenBitFun on this device to use stashes.")).toBe(true);
    await app.type("label:git-commit-message", "Keep me");
    await app.press("git-commit-push");
    await app.waitFor("Update OpenBitFun on this device, or commit and push separately.");
    expect(app.value("label:git-commit-message")).toBe("Keep me");
  }
});

test("in-flight mutations keep their original workspace and leave newer drafts intact", async () => {
  const { backendConnection, installBackendConnection } = await import("../src/bridge");
  const { activeWorkspaceKey, workspaces } = await import("../src/state");
  const { stagePickedLines, stashChanges, stashMessage } = await import("../src/gitChanges");
  const { gitRepoState, gitNotice, gitCommitMessage, commitAndPushStagedChanges } = await import("../src/gitWorkbenchStore");
  const previous = backendConnection();
  const previousKey = activeWorkspaceKey();
  const previousWorkspaces = workspaces();
  const previousState = gitRepoState();
  const commands: string[] = [];
  const switchTo = (workspaceId: string) => activeWorkspaceKey.set({ deviceId: "", workspaceId });
  installBackendConnection({
    kind: "websocket",
    async invoke(command) {
      commands.push(command);
      if (command === "git_commit_and_push") return { success: true, data: { committed: true, pushed: true } };
      if (command === "git_get_status") return null;
      if (command.startsWith("git_get_") || command.startsWith("git_list_")) return [];
      return { success: true };
    },
    subscribe: () => () => {},
    ready: async () => ({ version: "9.9.9", platform: "linux", dataDir: null }),
    state: () => "connected", error: () => "", lastSeq: () => null, fleet: () => null,
  });
  try {
    workspaces.set([{ id: "one", rootPath: "/one" }, { id: "two", rootPath: "/two" }]);
    switchTo("one");
    gitRepoState.set("trusted");
    const files = parsePatch(PATCH);
    const stage = stagePickedLines(pickLines(files, { side: "new", start: 1, end: 7 }), false);
    switchTo("two");
    expect(await stage).toBe(false);
    expect(commands).toEqual(["git_stage_lines"]);
    expect(gitNotice()).toBe("");

    stashMessage.set("Save in two");
    const stash = stashChanges();
    switchTo("one");
    stashMessage.set("Draft in one");
    await stash;
    expect(commands).toEqual(["git_stage_lines", "git_stash_push"]);
    expect(stashMessage()).toBe("Draft in one");
    expect(gitNotice()).toBe("");

    gitCommitMessage.set("First commit");
    const push = commitAndPushStagedChanges();
    gitCommitMessage.set("Next commit");
    await push;
    expect(commands.includes("git_commit_and_push")).toBe(true);
    expect(gitCommitMessage()).toBe("Next commit");
  } finally {
    gitNotice.set("");
    gitCommitMessage.set("");
    stashMessage.set("");
    gitRepoState.set(previousState);
    workspaces.set(previousWorkspaces);
    activeWorkspaceKey.set(previousKey);
    installBackendConnection(previous);
  }
});
