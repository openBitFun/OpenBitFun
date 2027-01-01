// The Changes list beyond `git status`: directory trees and line counts, the
// diff of every file at once, staging by change or line, and stashes. The host
// computes all of it; this store keeps its answers and what is folded.
import { cleanup, computed, effect, signal, Storage, untracked } from "nsh";
import type { GitStatus, WorkspaceRecord } from "./api";
import { toolDeviceScopeKey, toolWorkspace } from "./auxScope";
import { errorMessageOf } from "./backendConnection";
import { gitTarget, groupedChanges, repositoryRoot } from "./gitRepositories";
import { parsePatch, type HunkSelection, type PatchPick } from "./gitPatch";
import {
  displayRepoFilePath,
  gitActionBusy,
  gitBusy,
  gitContentRevision,
  gitError,
  gitNotice,
  gitRepoState,
  gitStatus,
  invokeGitCommand,
  refreshAfterFileAction,
  selectGitFile,
  totalWorkingChanges,
  workingFileFilter,
  type GitOpResult,
  type SelectedGitFile,
} from "./gitWorkbenchStore";
import { isCommandUnavailable } from "./hostCommands";
import { localizeHostError, tr } from "./i18n";

export type ChangeGroupKind = "conflicts" | "staged" | "unstaged" | "untracked";

export interface GitTreeRow {
  kind: "directory" | "file";
  path: string;
  label: string;
  depth: number;
  fileCount: number;
  status?: string;
  additions?: number;
  deletions?: number;
  wholeOnly?: boolean;
}

interface GitChangeOverview {
  fingerprint: string;
  groups: { kind: ChangeGroupKind; fileCount: number; additions: number; deletions: number; rows: GitTreeRow[] }[];
}

/** A row to draw: a directory with the files under it, or a file. */
export interface ChangeRow {
  directory: boolean;
  path: string;
  /** Set in the tree: the name (or `a/b` chain) to show in place of the path. */
  label?: string;
  depth: number;
  letter: string;
  additions?: number;
  deletions?: number;
  /** Paths a directory's actions apply to. */
  files: string[];
  collapsed: boolean;
}

/** Everything here belongs to one repository on one device. */
const repositoryScope = computed(() => {
  const ws = toolWorkspace();
  return ws && gitRepoState() === "trusted" && !groupedChanges()
    ? JSON.stringify([toolDeviceScopeKey(), ws.id, repositoryRoot()]) : "";
});

// ── View preference ─────────────────────────────────────────────────────────

const VIEW_STORAGE_KEY = "openbitfun.nsh.git-changes.v1";
export const changeViewMode = signal<"tree" | "flat">("tree");
let viewLoaded = false;

async function loadViewPreference(): Promise<void> {
  if (viewLoaded) return;
  viewLoaded = true;
  try {
    const doc = JSON.parse(await Storage.getItem(VIEW_STORAGE_KEY) ?? "{}") as { view?: unknown };
    if (doc.view === "flat" || doc.view === "tree") changeViewMode.set(doc.view);
  } catch {
    // An unreadable preference keeps the default.
  }
}

export function setChangeViewMode(view: "tree" | "flat"): void {
  viewLoaded = true;
  changeViewMode.set(view);
  void Storage.setItem(VIEW_STORAGE_KEY, JSON.stringify({ view })).catch(() => undefined);
}

// ── Directory trees and line counts ─────────────────────────────────────────

const overview = signal<{ status: GitStatus; details: GitChangeOverview } | null>(null);
/** Why the list has no directories or counts; empty when it does. */
export const changeOverviewNote = signal("");
const collapsedDirectories = signal<ReadonlySet<string>>(new Set());
let overviewTicket = 0;

export function toggleChangeDirectory(kind: ChangeGroupKind, path: string): void {
  collapsedDirectories.update(current => {
    const next = new Set(current);
    const key = `${kind}:${path}`;
    if (!next.delete(key)) next.add(key);
    return next;
  });
}

async function loadOverview(ws: WorkspaceRecord, scope: string): Promise<void> {
  const status = gitStatus();
  if (!status) return;
  const ticket = ++overviewTicket;
  try {
    const next = await invokeGitCommand<GitChangeOverview>("git_get_change_overview", gitTarget(ws));
    if (ticket !== overviewTicket || scope !== repositoryScope()) return;
    overview.set(Array.isArray(next?.groups) ? { status, details: next } : null);
    changeOverviewNote.set("");
  } catch (error) {
    if (ticket !== overviewTicket || scope !== repositoryScope()) return;
    overview.set(null);
    changeOverviewNote.set(isCommandUnavailable(error, "git_get_change_overview")
      ? tr("git.view.hostOutdated") : localizeHostError(error));
  }
}

const groupFiles = (status: GitStatus | null, kind: ChangeGroupKind): { path: string; letter: string }[] => {
  if (!status) return [];
  const conflicts = status.conflicts ?? [];
  if (kind === "conflicts") return conflicts.map(path => ({ path, letter: "!" }));
  if (kind === "untracked") return status.untracked.map(path => ({ path, letter: "U" }));
  const conflicted = new Set(conflicts);
  return status[kind].filter(file => !conflicted.has(file.path)).map(file => ({
    path: file.path,
    letter: (kind === "staged" ? file.index_status : file.workdir_status) || file.status || "M",
  }));
};

/** The files of a group that match the filter box. */
export function changedFiles(kind: ChangeGroupKind): { path: string; letter: string }[] {
  const needle = workingFileFilter().trim().toLowerCase();
  const files = groupFiles(gitStatus(), kind);
  return needle ? files.filter(file => displayRepoFilePath(file.path).toLowerCase().includes(needle)) : files;
}

// While a new tree is in flight, the status already knows which files exist.
// A host without fingerprints can still match the exact read that started it.
function overviewGroup(kind: ChangeGroupKind) {
  const status = gitStatus();
  const tree = overview();
  if (!status || !tree) return;
  if (status.fingerprint ? status.fingerprint !== tree.details.fingerprint : status !== tree.status) return;
  return tree.details.groups.find(group => group.kind === kind);
}

/** Lines added and deleted in a group, once the host counted them. */
export function changeTotals(kind: ChangeGroupKind): { additions: number; deletions: number } | null {
  // The overview describes the entire group, not the filtered selection.
  if (workingFileFilter().trim()) return null;
  const group = overviewGroup(kind);
  return group && kind !== "conflicts" ? group : null;
}

/** The host can only stage this file whole: it is binary, not UTF-8, or not listed yet. */
export function isWholeOnlyChange(side: AllChangesSide, path: string): boolean {
  const kinds: ChangeGroupKind[] = side === "staged" ? ["staged"] : ["unstaged", "untracked"];
  const row = kinds.map(kind => overviewGroup(kind)?.rows.find(item => item.kind === "file" && item.path === path)).find(Boolean);
  return !row || row.wholeOnly === true;
}

function rowsOf(kind: ChangeGroupKind): ChangeRow[] {
  const files = changedFiles(kind);
  const group = overviewGroup(kind);
  const letters = new Map(files.map(file => [file.path, file.letter]));
  if (changeViewMode() === "flat" || !group) {
    const counts = new Map(group?.rows.filter(row => row.kind === "file").map(row => [row.path, row]));
    return files.map(({ path, letter }) => ({
      directory: false, path, letter, depth: 0, files: [path], collapsed: false,
      additions: counts.get(path)?.additions, deletions: counts.get(path)?.deletions,
    }));
  }
  const filtering = Boolean(workingFileFilter().trim());
  const collapsed = collapsedDirectories();
  const rows: ChangeRow[] = [];
  const open: ChangeRow[] = [];
  for (const row of group.rows) {
    while (open.length && open[open.length - 1].depth >= row.depth) open.pop();
    // A status newer than the tree already dropped this file.
    if (row.kind === "file" && !letters.has(row.path)) continue;
    const showCounts = !filtering || row.kind === "file";
    const next: ChangeRow = {
      directory: row.kind === "directory", path: row.path, label: row.label, depth: row.depth,
      letter: letters.get(row.path) ?? "",
      additions: showCounts ? row.additions : undefined,
      deletions: showCounts ? row.deletions : undefined,
      files: row.kind === "file" ? [row.path] : [],
      // A filter shows every match, whatever is folded.
      collapsed: row.kind === "directory" && !filtering && collapsed.has(`${kind}:${row.path}`),
    };
    if (next.directory) open.push(next);
    else for (const directory of open) directory.files.push(row.path);
    rows.push(next);
  }
  const visible: ChangeRow[] = [];
  let hiddenBelow = Infinity;
  for (const row of rows) {
    if (row.depth > hiddenBelow) continue;
    hiddenBelow = Infinity;
    if (row.directory && !row.files.length) continue;
    visible.push(row);
    if (row.collapsed) hiddenBelow = row.depth;
  }
  return visible;
}

const rowsByKind = {
  conflicts: computed(() => rowsOf("conflicts")),
  staged: computed(() => rowsOf("staged")),
  unstaged: computed(() => rowsOf("unstaged")),
  untracked: computed(() => rowsOf("untracked")),
};
export const changeRows = (kind: ChangeGroupKind): ChangeRow[] => rowsByKind[kind]();

// ── The diff of every file at once ──────────────────────────────────────────

export type AllChangesSide = "unstaged" | "staged";

interface AllChanges {
  patch: string;
  /** Files not read yet because the text is already large. */
  remaining: number;
}

export const allChangesSide = signal<AllChangesSide | null>(null);
export const allChanges = signal<AllChanges>({ patch: "", remaining: 0 });
export const allChangesLoading = signal(false);
export const allChangesError = signal("");
export const allChangesFiles = computed(() => parsePatch(allChanges().patch));
const ALL_CHANGES_BATCH = 20;
/** At most this many reads at once, so a slow host is not flooded. */
const ALL_CHANGES_PARALLEL = 2;
const ALL_CHANGES_CHARS = 1_000_000;
let allChangesBudget = ALL_CHANGES_CHARS;
let allChangesTicket = 0;

export function openAllChanges(side: AllChangesSide): void {
  if (allChangesSide() !== side) {
    allChangesBudget = ALL_CHANGES_CHARS;
    allChanges.set({ patch: "", remaining: 0 });
  }
  selectedStashFile.set(null);
  allChangesSide.set(side);
}

/** Shows one file's diff in place of the diff of every file or of a stash. */
export function openChangedFile(file: SelectedGitFile): Promise<void> {
  closeAllChanges();
  selectedStashFile.set(null);
  return selectGitFile(file);
}

export function closeAllChanges(): void {
  allChangesTicket++;
  allChangesSide.set(null);
  allChanges.set({ patch: "", remaining: 0 });
  allChangesLoading.set(false);
  allChangesError.set("");
}

export function loadMoreAllChanges(): void {
  allChangesBudget += ALL_CHANGES_CHARS;
  const ws = toolWorkspace();
  const side = allChangesSide();
  if (ws && side) void loadAllChanges(ws, side, repositoryScope());
}

/** Files of a side in the order the list shows them. */
export function allChangesPaths(side: AllChangesSide): string[] {
  const kinds: ChangeGroupKind[] = side === "staged" ? ["staged"] : ["unstaged", "untracked"];
  return kinds.flatMap(kind =>
    overviewGroup(kind)?.rows.filter(row => row.kind === "file").map(row => row.path)
      ?? groupFiles(gitStatus(), kind).map(file => file.path));
}

async function loadAllChanges(ws: WorkspaceRecord, side: AllChangesSide, scope: string): Promise<void> {
  const ticket = ++allChangesTicket;
  const paths = untracked(() => allChangesPaths(side));
  const batches: string[][] = [];
  for (let at = 0; at < paths.length; at += ALL_CHANGES_BATCH) batches.push(paths.slice(at, at + ALL_CHANGES_BATCH));
  // A re-read replaces what is shown at once; the first read shows its parts as they come.
  const first = !untracked(allChanges).patch;
  allChangesLoading.set(true);
  allChangesError.set("");
  let patch = "";
  let read = 0;
  try {
    for (let at = 0; at < batches.length && patch.length < allChangesBudget; at += ALL_CHANGES_PARALLEL) {
      const group = batches.slice(at, at + ALL_CHANGES_PARALLEL);
      const parts = await Promise.all(group.map(files =>
        invokeGitCommand<string>("git_get_diff", { ...gitTarget(ws), params: { files, staged: side === "staged" } })));
      if (ticket !== allChangesTicket || scope !== repositoryScope()) return;
      for (const part of parts) {
        if (typeof part !== "string" || !part) continue;
        patch += part.endsWith("\n") ? part : part + "\n";
      }
      read += group.reduce((sum, files) => sum + files.length, 0);
      if (first) allChanges.set({ patch, remaining: 0 });
    }
    allChanges.set({ patch, remaining: paths.length - read });
  } catch (error) {
    if (ticket === allChangesTicket) allChangesError.set(localizeHostError(error));
  } finally {
    if (ticket === allChangesTicket) allChangesLoading.set(false);
  }
}

// ── Staging by change or line ───────────────────────────────────────────────

const failureOf = (result: GitOpResult | null | undefined): string => result?.error || result?.message || "";

function partialStageFailure(error: unknown): string {
  if (isCommandUnavailable(error, "git_stage_lines")) return tr("git.partial.hostOutdated");
  const text = errorMessageOf(error);
  if (text.includes("GIT_DIFF_STALE")) return tr("git.partial.stale");
  if (text.includes("GIT_PARTIAL_STAGE_UNSUPPORTED")) return tr("git.partial.unsupported");
  return localizeHostError(error);
}

/** Stages the picked lines, or takes them out of the index when `staged`. */
export async function stagePickedLines(picks: ReadonlyArray<PatchPick>, staged: boolean): Promise<boolean> {
  const ws = toolWorkspace();
  const scope = repositoryScope();
  if (!ws || !scope || !picks.length || gitActionBusy()) return false;
  const target = gitTarget(ws);
  gitActionBusy.set(true);
  gitError.set("");
  gitNotice.set("");
  let failure = "";
  try {
    for (const { path, selections } of picks) {
      const request: { path: string; unstage: boolean; selections: HunkSelection[] } =
        { path, unstage: staged, selections };
      const result = await invokeGitCommand<GitOpResult>("git_stage_lines", { ...target, ...request });
      // The next file must never follow a switch to a different device or checkout.
      if (scope !== repositoryScope()) break;
      if (result?.success === false) throw new Error(failureOf(result));
    }
    if (scope === repositoryScope()) gitNotice.set(tr(staged ? "git.partial.unstaged" : "git.partial.staged"));
  } catch (error) {
    failure = partialStageFailure(error);
  }
  try {
    if (scope !== repositoryScope()) return false;
    // Also after a failure: a stale diff is replaced by the current one.
    await refreshAfterFileAction(ws);
  } catch (error) {
    failure ||= localizeHostError(error);
  } finally {
    gitActionBusy.set(false);
  }
  if (scope !== repositoryScope()) return false;
  if (failure) gitError.set(failure);
  return !failure;
}

// ── Stashes ─────────────────────────────────────────────────────────────────

export interface GitStashEntry {
  id: string;
  name: string;
  message: string;
  branch?: string;
  createdAt: number;
}

interface GitStashFileSet {
  untracked: boolean;
  diffSource: string;
  diffTarget: string;
  rows: GitTreeRow[];
}

export interface StashFileRow extends GitTreeRow {
  stashId: string;
  diffSource: string;
  diffTarget: string;
}

export const gitStashes = signal<GitStashEntry[]>([]);
export const gitStashNote = signal("");
export const expandedStash = signal<string | null>(null);
export const stashFileRows = signal<StashFileRow[]>([]);
export const stashFilesLoading = signal(false);
export const selectedStashFile = signal<StashFileRow | null>(null);
export const stashFileDiff = signal("");
export const stashFileDiffLoading = signal(false);
export const stashFormOpen = signal(false);
export const stashMessage = signal("");
export const stashIncludeUntracked = signal(true);
export const confirmingStashDrop = signal<string | null>(null);
let stashTicket = 0;
let stashFilesTicket = 0;
let stashDiffTicket = 0;

function stashFailure(error: unknown, command: string): string {
  if (isCommandUnavailable(error, command)) return tr("git.stash.hostOutdated");
  const text = errorMessageOf(error);
  if (text.includes("GIT_STASH_GONE")) return tr("git.stash.gone");
  if (text.includes("GIT_NOTHING_TO_STASH")) return tr("git.stash.nothing");
  return localizeHostError(error);
}

async function loadStashes(ws: WorkspaceRecord, scope: string): Promise<void> {
  const ticket = ++stashTicket;
  try {
    const next = await invokeGitCommand<GitStashEntry[]>("git_list_stashes", gitTarget(ws));
    if (ticket !== stashTicket || scope !== repositoryScope()) return;
    const list = Array.isArray(next) ? next : [];
    gitStashes.set(list);
    gitStashNote.set("");
    const has = (id: string | null | undefined) => list.some(stash => stash.id === id);
    if (expandedStash() && !has(expandedStash())) expandedStash.set(null);
    if (selectedStashFile() && !has(selectedStashFile()?.stashId)) selectedStashFile.set(null);
    if (confirmingStashDrop() && !has(confirmingStashDrop())) confirmingStashDrop.set(null);
  } catch (error) {
    if (ticket !== stashTicket || scope !== repositoryScope()) return;
    gitStashes.set([]);
    gitStashNote.set(stashFailure(error, "git_list_stashes"));
  }
}

/** Unfolds a stash: lists its files, and folds the one open before. */
export async function toggleStash(id: string): Promise<void> {
  const ws = toolWorkspace();
  const ticket = ++stashFilesTicket;
  stashFileRows.set([]);
  stashFilesLoading.set(false);
  if (expandedStash() === id || !ws) {
    expandedStash.set(null);
    return;
  }
  expandedStash.set(id);
  stashFilesLoading.set(true);
  try {
    const result = await invokeGitCommand<{ sets: GitStashFileSet[] }>(
      "git_get_stash_files", { ...gitTarget(ws), stashId: id });
    if (ticket !== stashFilesTicket) return;
    stashFileRows.set((result?.sets ?? []).flatMap(set => set.rows
      .filter(row => row.kind === "file")
      .map(row => ({ ...row, stashId: id, diffSource: set.diffSource, diffTarget: set.diffTarget }))));
  } catch (error) {
    if (ticket === stashFilesTicket) {
      expandedStash.set(null);
      gitError.set(stashFailure(error, "git_get_stash_files"));
    }
  } finally {
    if (ticket === stashFilesTicket) stashFilesLoading.set(false);
  }
}

export async function selectStashFile(file: StashFileRow): Promise<void> {
  const ws = toolWorkspace();
  if (!ws) return;
  const ticket = ++stashDiffTicket;
  closeAllChanges();
  selectedStashFile.set(file);
  stashFileDiff.set("");
  stashFileDiffLoading.set(true);
  try {
    const patch = await invokeGitCommand<string>("git_get_diff", {
      ...gitTarget(ws),
      params: { source: file.diffSource, target: file.diffTarget, files: [file.path] },
    });
    if (ticket === stashDiffTicket) stashFileDiff.set(typeof patch === "string" ? patch : "");
  } catch (error) {
    if (ticket === stashDiffTicket) gitError.set(localizeHostError(error));
  } finally {
    if (ticket === stashDiffTicket) stashFileDiffLoading.set(false);
  }
}

async function runStashAction(
  command: string, request: Record<string, unknown>, done: () => string,
): Promise<boolean> {
  const ws = toolWorkspace();
  const scope = repositoryScope();
  if (!ws || !scope || gitActionBusy()) return false;
  gitActionBusy.set(true);
  gitError.set("");
  gitNotice.set("");
  let failure = "";
  try {
    const result = await invokeGitCommand<GitOpResult & { data?: { conflicts?: boolean } }>(
      command, { ...gitTarget(ws), ...request });
    if (result?.success === false) {
      failure = result.data?.conflicts ? tr("git.stash.conflicts") : failureOf(result);
    } else if (scope === repositoryScope()) gitNotice.set(done());
  } catch (error) {
    failure = stashFailure(error, command);
  }
  try {
    if (scope !== repositoryScope()) return false;
    await Promise.all([refreshAfterFileAction(ws), loadStashes(ws, scope)]);
  } catch (error) {
    failure ||= localizeHostError(error);
  } finally {
    gitActionBusy.set(false);
  }
  if (scope !== repositoryScope()) return false;
  if (failure) gitError.set(failure);
  return !failure;
}

export async function stashChanges(): Promise<void> {
  const message = stashMessage();
  const pushed = await runStashAction("git_stash_push", {
    message: message.trim() || undefined,
    includeUntracked: stashIncludeUntracked(),
  }, () => tr("git.stash.pushed"));
  if (!pushed || message !== stashMessage()) return;
  stashMessage.set("");
  stashFormOpen.set(false);
}

export async function applyStash(id: string, pop: boolean): Promise<void> {
  await runStashAction("git_stash_apply", { stashId: id, pop }, () => tr(pop ? "git.stash.popped" : "git.stash.applied"));
}

export async function dropStash(id: string): Promise<void> {
  confirmingStashDrop.set(null);
  await runStashAction("git_stash_drop", { stashId: id }, () => tr("git.stash.dropped"));
}

// ── Following the repository ────────────────────────────────────────────────

const REREAD_INTERVAL = 200;
let resetScope = "";

function resetChanges(scope: string): void {
  resetScope = scope;
  overviewTicket++;
  stashTicket++;
  stashFilesTicket++;
  stashDiffTicket++;
  overview.set(null);
  changeOverviewNote.set("");
  collapsedDirectories.set(new Set<string>());
  closeAllChanges();
  gitStashes.set([]);
  gitStashNote.set("");
  expandedStash.set(null);
  stashFileRows.set([]);
  selectedStashFile.set(null);
  stashFileDiff.set("");
  stashFormOpen.set(false);
  stashMessage.set("");
  confirmingStashDrop.set(null);
}

/**
 * Keeps the list's details current while a Changes view is mounted: they are
 * re-read when the status or the content of a file changed, never on a timer.
 */
export function watchGitChanges(diffVisible: () => boolean): void {
  void loadViewPreference();
  // An editor saving in a burst, or a checkout, invalidates many times in a row.
  const later = (read: (ws: WorkspaceRecord) => void) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastRead = 0;
    cleanup(() => clearTimeout(timer));
    return () => {
      clearTimeout(timer);
      const wait = Math.max(0, lastRead + REREAD_INTERVAL - Date.now());
      timer = setTimeout(() => {
        lastRead = Date.now();
        const ws = toolWorkspace();
        if (ws && repositoryScope()) read(ws);
      }, wait);
    };
  };
  const readOverview = later(ws => void loadOverview(ws, repositoryScope()));
  const readStashes = later(ws => void loadStashes(ws, repositoryScope()));
  const readAll = later(ws => {
    const side = allChangesSide();
    if (side) void loadAllChanges(ws, side, repositoryScope());
  });
  effect(() => {
    const scope = repositoryScope();
    if (scope !== resetScope) untracked(() => resetChanges(scope));
  });
  effect(() => {
    const scope = repositoryScope();
    const status = gitStatus();
    void gitContentRevision();
    if (!scope || !status || gitActionBusy() || gitBusy()) return;
    untracked(() => {
      if (totalWorkingChanges() > 0) readOverview();
      else {
        overviewTicket++;
        overview.set(null);
        changeOverviewNote.set("");
        if (allChangesSide()) closeAllChanges();
      }
    });
  });
  // A stash made elsewhere takes changes away or brings them back.
  effect(() => {
    const scope = repositoryScope();
    void totalWorkingChanges();
    if (!scope || !gitStatus() || gitBusy()) return;
    untracked(readStashes);
  });
  effect(() => {
    const scope = repositoryScope();
    const side = allChangesSide();
    void gitStatus();
    void gitContentRevision();
    if (!scope || !side || !diffVisible() || gitActionBusy() || gitBusy()) return;
    untracked(readAll);
  });
}
