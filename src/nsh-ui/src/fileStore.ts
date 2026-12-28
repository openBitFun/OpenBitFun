// File explorer and preview state.
//
// The tree is lazy: the root is read once, and a directory's children are read
// when the user first expands it. Children are cached by directory path and
// dropped after a mutation in that directory, because the host is the only
// authority on what a directory now contains.

import { Buffer } from "buffer";
import { Clipboard, computed, Picker, signal } from "nsh";
import { backendConnection, entryDeviceId, fleetActive, invokeCommand, invokeRawCommand, listenEvent, localBinaryFileExport, localStreamFileExport, windowShellId, type InvokeCommandOptions } from "./bridge";
import { fleetDeviceById } from "./fleetStore";
import { HostCommandUnavailableError } from "./hostCommands";
import { holdGitStatusLive } from "./gitStatusLive";
import { isDesktopLocalShell, isRemotePeerContext } from "./shared/deviceScope";
import { errorMessageOf, isFileContentTooLarge, isTransferCancelled } from "./shared/errorUtils";
import { inferCodeLanguage } from "./fileSyntax";
import { mediaMimeOf, MEDIA_PREVIEW_LIMIT_BYTES } from "./mediaFormats";
import { invalidateMarkdownMediaCache, parseMediaElementBlock, resolveMarkdownMediaTarget } from "./ui/markdownMedia";
import { readFileWithEncoding, type EditorFileByteIdentity, type EditorFileEncoding } from "./editorFileEncoding";
import { localizeHostError, tr } from "./i18n";
import { dismissToast, pushToast } from "./ui/overlays";
import { rendererAssets } from "./documentRenderers";
import { binaryFileHash, exportWorkspaceBinary, isWorkspaceFileMissing, PreviewTooLarge, readWorkspaceBinaryPreview, writeWorkspaceBinary } from "./workspaceBinaryFile";
import {
  dirnameOfPath,
  fileUrlToPath,
  isPathAtOrUnder,
  isRemoteWorkspace,
  joinWorkspacePath,
  pathSepFor,
  resolveWorkspaceMarkdownLink,
} from "./shared/workspaceUtils";
import {
  createWorkspaceDirectory,
  createWorkspaceFile,
  deleteWorkspaceDirectory,
  deleteWorkspaceFile,
  getDirectoryChildren,
  getGitDiff,
  getGitStatus,
  pasteFleetWorkspaceFiles,
  pasteWorkspaceFiles,
  pinnedFileRoute,
  readFileContent,
  renameWorkspaceFile,
  sameGitStatus,
  searchWorkspaceFiles,
  type GitStatus,
  type WorkspaceEntry,
} from "./api";
import {
  onToolWorkspaceChanged as onWorkspaceChanged,
  toolDeviceId as deviceContext,
  toolDeviceScopeKey as currentDeviceScopeKey,
  toolFleetRoute,
  toolScopeSignature,
  toolWorkspace as activeWorkspace,
  toolWorkspaceId as activeWorkspaceId,
  toolWorkspaceRoot as activeWorkspaceRoot,
} from "./auxScope";
import {
  reportError,
  runStep,
} from "./state";
import { basename, extensionOf, formatBytes, formatCount, formatPlural, isMarkdownFile } from "./format";
import type { EditorIndentation } from "./ui/editorIndentation";
import { readFileEditorConfig } from "./ui/editorPreferences";
import type { LatexTabView } from "./latexDocument";
import type { PdfReviewSession } from "./pdfReviewSession";

export type PreviewKind = "markdown" | "code" | "text" | "image" | "video" | "audio" | "archive" | "pdf" | "document" | "diff" | "binary";

export interface OpenFile {
  path: string;
  name: string;
  kind: PreviewKind;
  language: string;
  content: string;
  byteIdentity?: EditorFileByteIdentity;
  /** A fresh preview byte snapshot may replace the same path. */
  previewRevision?: number;
  note?: string;
  archiveEntries?: string[];
  /** Past `LARGE_FILE_BYTES`: shown without colouring, editable on request. */
  large?: boolean;
}

export interface PendingEdit {
  mode: "file" | "directory" | "rename";
  error?: string;
  /** The directory the new entry goes into, or the path being renamed. */
  base: string;
  value: string;
}

/** A search row: a name match, or one content match with its line and preview. */
export interface SearchHit {
  path: string;
  name: string;
  line?: number;
  preview?: string;
  /** The text around the match on its line, when the host reports it (B28). */
  previewBefore?: string;
  previewAfter?: string;
}

export const dirChildren = signal<Record<string, WorkspaceEntry[]>>({});
export const directoryChains = signal<Readonly<Record<string, readonly string[]>>>({});
/** A compact row can name a folder that neither it nor its parent has listed. */
export const knownDirectoryPaths = computed(() => {
  const chains = directoryChains();
  const directories = new Set<string>();
  for (const entries of Object.values(dirChildren())) {
    for (const entry of entries) {
      if (!entry.isDirectory) continue;
      directories.add(entry.path);
      for (const path of chains[entry.path] ?? []) directories.add(path);
    }
  }
  return directories;
});
export const expandedDirs = signal<string[]>([]);
export const selectedPath = signal<string | null>(null);
export const openFile = signal<OpenFile | null>(null);
export const editingContent = signal<string | null>(null);
export const fileSaving = signal(false);
export const pendingEdit = signal<PendingEdit | null>(null);
export const searchQuery = signal<string>("");
/** `name` matches file names, `content` greps inside files through the same command. */
export const searchMode = signal<"name" | "content">("name");
export const searchResults = signal<SearchHit[]>([]);
export const searchCaseSensitive = signal(false);
export const searchRegex = signal(false);
export const searchWholeWord = signal(false);
/** The host stopped at `SEARCH_MAX_RESULTS`: more matches exist than are listed. */
export const searchTruncated = signal(false);
export const searchRunning = signal(false);
export const fileSearchError = signal("");
export const searchFoundNothing = signal(false);
export const SEARCH_MAX_RESULTS = 500;
const SEARCH_DEBOUNCE_MS = 250;
let searchTimer: ReturnType<typeof setTimeout> | null = null;
let searchTicket = 0;
let cancelFileSearch: (() => void) | null = null;

export function setFileSearchQuery(query: string): void {
  searchQuery.set(query);
  scheduleFileSearch();
}

/** Discard the displayed result and any work that could restore it, preserving the query. */
export function clearFileSearchResults(): void {
  searchTicket++;
  cancelFileSearch?.();
  cancelFileSearch = null;
  if (searchTimer !== null) clearTimeout(searchTimer);
  searchTimer = null;
  searchResults.set([]);
  searchTruncated.set(false);
  searchRunning.set(false);
  fileSearchError.set("");
  searchFoundNothing.set(false);
}

/** Searches as the user types, once typing pauses for 250 ms. */
export function scheduleFileSearch(): void {
  clearFileSearchResults();
  if (!searchQuery().trim()) return;
  searchRunning.set(true);
  searchTimer = setTimeout(() => {
    searchTimer = null;
    void runFileSearch();
  }, SEARCH_DEBOUNCE_MS);
}
/** The repository under the workspace root, or null when there is none. */
export const gitStatus = signal<GitStatus | null>(null);
/** Whether the changed-files list is expanded over the tree. */
export const gitListOpen = signal(false);

/** The open editor tabs, in the order they were opened. */
export const openFilePaths = signal<string[]>([]);

export interface FileEditorOptions {
  language?: string;
  indentation?: EditorIndentation;
  encoding?: EditorFileEncoding;
  tablePreview?: boolean;
  latex?: LatexTabView;
  pdfReviews?: Record<string, PdfReviewSession>;
}

const editorOptionsByPath = signal<Record<string, FileEditorOptions>>({});
export const activeFileEditorOptions = computed(() => {
  const path = openFile()?.path;
  return path ? editorOptionsByPath()[path] : undefined;
});

/** These choices belong to the open tab and its controller-side editor. */
export function setActiveFileEditorOptions(patch: Partial<FileEditorOptions>): void {
  const path = openFile()?.path;
  if (!path || !openFilePaths().includes(path)) return;
  editorOptionsByPath.update(current => {
    const next = { ...current, [path]: { ...current[path], ...patch } };
    if (!next[path].language && !next[path].indentation && !next[path].encoding && !next[path].tablePreview && !next[path].latex && !next[path].pdfReviews) {
      delete next[path];
    }
    return next;
  });
}

const editorConfig = signal<{ device: string; config: ReturnType<typeof readFileEditorConfig> } | null>(null);
let editorConfigRequest = 0;
export const activeFileEditorConfig = computed(() => {
  const policy = editorConfig();
  return policy?.device === currentDeviceScopeKey() ? policy.config : null;
});

export async function refreshFileEditorConfig(): Promise<void> {
  const device = currentDeviceScopeKey();
  const request = ++editorConfigRequest;
  try {
    const editor = await invokeCommand<unknown>("get_config", { path: "editor", skipRetryOnNotFound: true }, toolFleetRoute());
    if (request !== editorConfigRequest || device !== currentDeviceScopeKey() || !editor) return;
    editorConfig.set({ device, config: readFileEditorConfig(editor) });
  } catch {
    // An unavailable settings read must not prevent opening or editing a file.
  }
}

/**
 * An unsaved edit of a file that is not the active tab. The active file's draft
 * lives in `editingContent`; switching tabs moves it here and back, so a tab
 * switch, a diff review or a workspace switch never drops typed text.
 */
export interface FileDraft {
  text: string;
  /** The disk text the draft was edited against. */
  base: string;
  byteIdentity?: EditorFileByteIdentity;
  /** The disk identity of `base`, when the host reported one. */
  version: DiskVersion | null;
}

/** Disk identity read through `get_file_metadata` (local and remote alike). */
export interface DiskVersion {
  modified?: number;
  size: number;
}

export const drafts = signal<Record<string, FileDraft>>({});
/** Open files whose disk copy changed under an unsaved draft (or went away). */
export const changedOnDisk = signal<Record<string, "modified" | "deleted">>({});
/** The file whose save found a newer copy on disk, waiting for Overwrite or Reload. */
export const saveConflict = signal<string | null>(null);
/** The dirty tab waiting for a Discard / Save confirmation before it closes. */
export const confirmingCloseTab = signal<string | null>(null);
export const confirmingEncodingSave = signal<string | null>(null);

export interface GitDecoration {
  /** The porcelain letter git reports: M, A, D, R, U (untracked) or C (conflict). */
  letter: string;
  /** Where the change sits, so staged and working-tree edits read differently. */
  staged: boolean;
}

/** One entry per changed path, staged or not, the way a file tree decorates it. */
export const gitChanges = computed<Record<string, GitDecoration>>(() => {
  const status = gitStatus();
  const decorations: Record<string, GitDecoration> = {};
  if (!status) return decorations;
  for (const file of status.staged ?? []) {
    decorations[file.path] = { letter: statusLetter(file.status, file.index_status), staged: true };
  }
  for (const file of status.unstaged ?? []) {
    // A path changed in both places keeps its working-tree letter, unstaged.
    decorations[file.path] = { letter: statusLetter(file.status, file.workdir_status), staged: false };
  }
  for (const path of status.untracked ?? []) decorations[path] = { letter: "U", staged: false };
  for (const path of status.conflicts ?? []) decorations[path] = { letter: "C", staged: false };
  return decorations;
});

/** The changed paths, staged first then the working tree, each once. */
export const changedPaths = computed<string[]>(() => Object.keys(gitChanges()).sort());

function statusLetter(status: string | undefined, detail: string | null | undefined): string {
  const raw = (detail || status || "").trim();
  if (!raw) return "M";
  if (raw.includes("?")) return "U";
  if (raw.includes("U") && raw.includes("A")) return "C";
  if (raw.startsWith("R")) return "R";
  const first = raw[0];
  return "MADRUC".includes(first) ? first : "M";
}

/**
 * Office and other documents the owning device converts to readable Markdown
 * (`preview_document`). CSV and TSV keep their editable source and request a table on demand.
 */
const DOCUMENT_EXTENSIONS = new Set([
  "doc", "docx", "docm", "odt", "rtf", "epub", "ppt", "pptx", "pptm", "pps", "ppsx", "ppsm",
  "pot", "odp", "xls", "xlsx", "xlsm", "xlsb", "ods",
]);

/**
 * Pre-read preview limits mirrored from
 * `openbitfun_product_domains::file_open_policy`. They only spare an older peer
 * backend a request it would reject after reading bytes; the backend stays
 * authoritative, and every reply is still validated below.
 */
const SPREADSHEET_EXTENSIONS = new Set(["xls", "xlsx", "xlsm", "xlsb", "ods"]);
const DOCUMENT_PREVIEW_LIMIT_BYTES = 10 * 1024 * 1024;
const DOCUMENT_PREVIEW_SPREADSHEET_LIMIT_BYTES = 2 * 1024 * 1024;

function previewSizeNotice(bytes: number): string {
  const canOpenHere = !activeIsRemote() && !isRemotePeerContext(deviceContext());
  return tr(canOpenHere ? "files.tooLargeToPreview" : "pane.files.tooLarge", { size: formatBytes(bytes) });
}

function documentPreviewLimitBytes(path: string): number {
  return SPREADSHEET_EXTENSIONS.has(extensionOf(path))
    ? DOCUMENT_PREVIEW_SPREADSHEET_LIMIT_BYTES
    : DOCUMENT_PREVIEW_LIMIT_BYTES;
}

interface DocumentPreviewReply {
  entries?: string[];
  markdown?: string;
  truncated?: boolean;
}

export interface TablePreview {
  columnCount: number;
  rows: string[][];
  truncated: boolean;
}

export async function readTablePreview(workspaceId: string, path: string, target: string): Promise<TablePreview> {
  const size = diskVersions.get(path)?.size ?? knownSizeOf(path);
  const limit = documentPreviewLimitBytes(path);
  if (size !== undefined && size > limit) {
    throw new Error(previewSizeNotice(size));
  }
  const reply = await invokeCommand<TablePreview>("preview_document", { workspaceId, path }, target ? { target } : undefined)
    .catch(error => {
      if (errorMessageOf(error).includes("No document preview for '")) throw new Error(tr("files.tableUnavailable"));
      throw error;
    });
  if (!Array.isArray(reply?.rows) || !Number.isSafeInteger(reply.columnCount) || reply.columnCount < 0) {
    throw new Error(tr("files.tableUnavailable"));
  }
  return reply;
}

const BINARY_EXTENSIONS = new Set([
  "gz", "bz2", "xz", "7z", "rar",
  "zst", "br", "dmg", "iso", "deb", "rpm", "msi", "sqlite", "sqlite3", "parquet", "feather", "psd", "ai", "lockb",
  "woff", "woff2", "ttf", "otf", "wasm", "so", "dylib", "dll", "exe", "bin",
  "class", "o", "a", "pyc", "lock",
]);

function activeIsRemote(): boolean {
  return isRemoteWorkspace(activeWorkspace());
}

export function pathSep(path: string): string {
  return pathSepFor(path, activeIsRemote());
}

export function dirnameOf(path: string): string {
  return dirnameOfPath(path, activeIsRemote());
}

export function joinPath(parent: string, name: string): string {
  return joinWorkspacePath(parent, name, activeIsRemote());
}

const ZIP_EXTENSIONS = new Set(["zip", "jar", "war", "apk", "aab", "whl", "vsix", "cbz"]);

export function isTableFile(path: string): boolean {
  const extension = extensionOf(path);
  return extension === "csv" || extension === "tsv";
}

export function previewKindOf(path: string): PreviewKind {
  const extension = extensionOf(path);
  if (isMarkdownFile(path)) return "markdown";
  const mime = mediaMimeOf(path);
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (ZIP_EXTENSIONS.has(extension) || extension === "tar" || extension === "tgz" || path.toLowerCase().endsWith(".tar.gz")) return "archive";
  if (extension === "pdf") return "pdf";
  if (DOCUMENT_EXTENSIONS.has(extension)) return "document";
  const language = inferCodeLanguage(path);
  if (language) return language === "text" ? "text" : "code";
  if (BINARY_EXTENSIONS.has(extension)) return "binary";
  return "text";
}

/** The size a directory listing already reported, when it listed this path. */
function knownSizeOf(path: string): number | undefined {
  const parent = parentOf(path);
  const size = (dirChildren()[parent] ?? []).find(entry => entry.path === path)?.size;
  return typeof size === "number" ? size : undefined;
}

function languageOf(path: string): string {
  return inferCodeLanguage(path) ?? "text";
}

function sortEntries(entries: ReadonlyArray<WorkspaceEntry>): WorkspaceEntry[] {
  return [...entries].filter(entry => entry && entry.path).sort((left, right) => {
    if (left.isDirectory !== right.isDirectory) return left.isDirectory ? -1 : 1;
    return basename(left.path).localeCompare(basename(right.path));
  });
}

function parentOf(path: string): string {
  return dirnameOf(path) || activeWorkspaceRoot();
}

/** A host without metadata can still enforce the read limit in read_file_content. */
async function readDiskVersion(workspaceId: string, path: string, route = toolFleetRoute()): Promise<DiskVersion | null> {
  try {
    const raw = await invokeCommand<Record<string, unknown> | null>("get_file_metadata", { workspaceId, path }, route);
    // Some owners report a size without an mtime. It still bounds a whole-file read.
    const size = Number(raw?.size ?? Number.NaN);
    if (!Number.isFinite(size) || size < 0) return null;
    const modified = Number(raw?.modified ?? raw?.lastModified ?? Number.NaN);
    return Number.isFinite(modified) ? { modified, size } : { size };
  } catch (error) {
    if (error instanceof HostCommandUnavailableError && error.command === "get_file_metadata") return null;
    throw error;
  }
}

/** BOM and newline style never count as an external change (the desktop's rule). */
function normalizeForDiskCompare(text: string): string {
  let value = text;
  if (value.charCodeAt(0) === 0xfeff) value = value.slice(1);
  return value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function sameDiskText(left: string, right: string): boolean {
  return normalizeForDiskCompare(left) === normalizeForDiskCompare(right);
}

/** The version recorded for each file's on-screen disk text (active file or a draft's base). */
const diskVersions = new Map<string, DiskVersion | null>();

/** True when the active draft differs from the disk text it was edited against. */
export const hasUnsavedEdit = computed(() => {
  const draft = editingContent();
  const file = openFile();
  return draft !== null && file !== null && draft !== file.content;
});

/** A tab carries unsaved text: the active draft, or a stashed one. */
export function isDirtyPath(path: string): boolean {
  if (Object.values(editorOptionsByPath()[path]?.pdfReviews ?? {}).some(review => review.hasPending())) return true;
  if (openFile()?.path === path) return hasUnsavedEdit();
  return Boolean(drafts()[path]);
}

/** Every path that holds unsaved text right now. */
export const dirtyPaths = computed<string[]>(() => {
  const paths = Object.keys(drafts());
  const active = openFile()?.path;
  if (active && hasUnsavedEdit() && !paths.includes(active)) paths.push(active);
  for (const path of openFilePaths()) {
    if (!paths.includes(path) && isDirtyPath(path)) paths.push(path);
  }
  return paths;
});

function setDraft(path: string, draft: FileDraft | null): void {
  drafts.update(current => {
    if (!draft) {
      if (!(path in current)) return current;
      const { [path]: _dropped, ...rest } = current;
      return rest;
    }
    return { ...current, [path]: draft };
  });
  invalidateMarkdownMediaIndex();
}

function setChangedOnDisk(path: string, state: "modified" | "deleted" | null): void {
  if (state) invalidateMarkdownMediaCache(path);
  changedOnDisk.update(current => {
    if (!state) {
      if (!(path in current)) return current;
      const { [path]: _dropped, ...rest } = current;
      return rest;
    }
    return current[path] === state ? current : { ...current, [path]: state };
  });
}

/** Moves the active file's unsaved text into `drafts` before another view replaces it. */
function stashActiveDraft(): void {
  const file = openFile();
  const draft = editingContent();
  if (!file || draft === null) return;
  if (draft !== file.content) {
    setDraft(file.path, {
      text: draft, base: file.content, byteIdentity: file.byteIdentity, version: diskVersions.get(file.path) ?? null,
    });
  } else {
    setDraft(file.path, null);
  }
  editingContent.set(null);
}

function ensureTab(path: string): void {
  rememberWorkspaceKey();
  if (!openFilePaths().includes(path)) {
    openFilePaths.update(tabs => [...tabs, path]);
    invalidateMarkdownMediaIndex();
  }
}

/** Reads one directory into the cache; a failure stays with that directory. */
export async function loadDirectory(path: string): Promise<void> {
  await loadDirectories([path]);
}

/** Keep multi-step explorer actions on their original connection, device and root. */
export function pinDirectoryRoute() {
  const scope = toolScopeSignature();
  const route = pinnedFileRoute(toolFleetRoute());
  return {
    ...route,
    isCurrent: () => toolScopeSignature() === scope && (route.isCurrent?.() ?? true),
  };
}

function sameEntries(left: ReadonlyArray<WorkspaceEntry> | undefined, right: ReadonlyArray<WorkspaceEntry>): boolean {
  if (!left || left.length !== right.length) return false;
  for (let index = 0; index < right.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (a.path !== b.path || a.name !== b.name || a.isDirectory !== b.isDirectory || a.size !== b.size) return false;
  }
  return true;
}

/**
 * Reads several directories at once and writes the cache once: every write of
 * `dirChildren` rebuilds the whole tree, so a burst of disk changes costs one
 * rebuild, and a directory whose listing did not change costs none. Each
 * failure stays with its directory.
 */
export async function loadDirectories(paths: ReadonlyArray<string>): Promise<void> {
  const workspaceId = activeWorkspaceId();
  if (!workspaceId || paths.length === 0) return;
  const route = pinDirectoryRoute();
  const unique = [...new Set(paths)];
  const results = await Promise.all(
    unique.map(async path => {
      try {
        const entries = await getDirectoryChildren(workspaceId, path, route);
        return { path, entries: sortEntries(Array.isArray(entries) ? entries : []), error: null as unknown };
      } catch (error) {
        return { path, entries: null, error };
      }
    }),
  );
  // The workspace changed while reading: its tree is no longer on screen.
  if (!route.isCurrent()) return;
  const current = dirChildren();
  let next: Record<string, WorkspaceEntry[]> | null = null;
  for (const result of results) {
    if (result.entries) {
      if (sameEntries(current[result.path], result.entries)) continue;
      next ??= { ...current };
      next[result.path] = result.entries;
    } else {
      reportError(result.error);
      if (current[result.path] === undefined) {
        next ??= { ...current };
        next[result.path] = [];
      }
    }
  }
  if (next) dirChildren.set(next);
}

/** Loads the root and keeps it expanded, which is what an explorer shows first. */
export async function loadRoot(): Promise<void> {
  const root = activeWorkspaceRoot();
  if (!root) return;
  if (!expandedDirs().includes(root)) expandedDirs.set([root, ...expandedDirs()]);
  await runStep(async () => {
    await loadDirectory(root);
    void loadGitStatus();
  });
}

/**
 * Reads the repository state under the workspace root. A workspace that is not a
 * repository, or a host without git, simply leaves the tree undecorated.
 */
export async function loadGitStatus(options: { quiet?: boolean } = {}): Promise<boolean> {
  const workspaceId = activeWorkspaceId();
  const root = activeWorkspaceRoot();
  if (!workspaceId || !root) {
    gitStatus.set(null);
    return true;
  }
  try {
    const next = await getGitStatus(workspaceId, root, toolFleetRoute());
    if (activeWorkspaceId() !== workspaceId) return true;
    // A poll that finds nothing new leaves the tree's decorations untouched.
    if (!sameGitStatus(next ?? null, gitStatus())) gitStatus.set(next ?? null);
    return true;
  } catch {
    // A quiet poll keeps the last answer: one failed read must not blank the tree.
    if (!options.quiet) gitStatus.set(null);
    return false;
  }
}

/** Opens the file's working-tree diff for review, in place of its text. */
export async function openDiffReview(path: string): Promise<void> {
  const workspaceId = activeWorkspaceId();
  const root = activeWorkspaceRoot();
  if (!workspaceId || !root) return;
  stashActiveDraft();
  const ticket = ++openTicket;
  selectedPath.set(path);
  ensureTab(path);
  await runStep(async () => {
    try {
      const patch = await getGitDiff(workspaceId, root, { files: [path] }, toolFleetRoute());
      if (ticket !== openTicket) return;
      openFile.set({
        path,
        name: basename(path),
        kind: "diff",
        language: languageOf(path),
        content: patch ?? "",
        ...(patch ? {} : { note: "No diff for this file: git reports no change against HEAD." }),
      });
    } catch (error) {
      if (ticket !== openTicket) return;
      const message = error instanceof Error ? error.message : String(error);
      openFile.set({ path, name: basename(path), kind: "binary", language: "", content: "", note: message });
    }
  });
}

export async function setExpanded(path: string, expanded: boolean, options?: { refresh?: boolean }): Promise<void> {
  const current = expandedDirs();
  if (expanded) {
    if (!current.includes(path)) expandedDirs.set([...current, path]);
    if (options?.refresh || !dirChildren()[path]) await loadDirectory(path);
  } else {
    const remote = activeIsRemote();
    expandedDirs.set(current.filter(item => !isPathAtOrUnder(item, path, remote)));
  }
}

let openTicket = 0;

/**
 * The shared viewer is bundled on every surface. Standalone previews can
 * still use the native desktop's built-in PDF viewer.
 */
export function pdfPreviewSupported(): boolean {
  return Boolean(rendererAssets()?.pdfScript) || windowShellId() === "nsh-desktop";
}

/** Above this, text opens without colouring and the editor says why. */
export const LARGE_FILE_BYTES = 1024 * 1024;
/**
 * Matches `openbitfun_product_domains::file_open_policy::INLINE_TEXT_HARD_LIMIT_BYTES`.
 * Above this, the Files explorer refuses to pull the full text into JS memory
 * before calling `read_file_content`.
 */
const INLINE_TEXT_HARD_LIMIT_BYTES = 10 * 1024 * 1024;

class EditorSizeError extends Error {}

function editorReadTooLarge(error: unknown): boolean {
  return error instanceof EditorSizeError || isFileContentTooLarge(error);
}

/** Preflight every full read, including a previously small file that grew on disk. */
async function readEditorText(workspaceId: string, path: string, encoding?: EditorFileEncoding) {
  const ticket = openTicket;
  const route = pinnedFileRoute(toolFleetRoute());
  const version = await readDiskVersion(workspaceId, path, route);
  if (ticket !== openTicket) return null;
  const size = version?.size ?? knownSizeOf(path);
  if (size !== undefined && size > INLINE_TEXT_HARD_LIMIT_BYTES) throw new EditorSizeError(previewSizeNotice(size));
  const snapshot = encoding
    ? await readFileWithEncoding(workspaceId, path, encoding, INLINE_TEXT_HARD_LIMIT_BYTES, route)
    : { content: (await readFileContent(workspaceId, path, INLINE_TEXT_HARD_LIMIT_BYTES, route)) ?? "", byteIdentity: undefined };
  return { snapshot, version };
}

export const canReopenWithEncoding = computed(() => {
  const file = openFile();
  return Boolean(file && file.kind !== "diff" && !(file.kind === "binary" && file.large) &&
    EDITABLE_VIEW_KINDS.has(previewKindOf(file.path)));
});

let encodingReadTicket = 0;

function encodingErrorMessage(error: unknown): string {
  if (isFileContentTooLarge(error)) return tr("files.contentTooLarge");
  const message = errorMessageOf(error);
  if (message.includes("FILE_ENCODING_UNSUPPORTED")) return tr("files.encodingUnsupported");
  if (message.includes("FILE_ENCODING_INVALID")) return tr("files.encodingInvalid");
  return message;
}

export async function reopenWithEncoding(encoding: EditorFileEncoding): Promise<boolean> {
  const workspaceId = activeWorkspaceId();
  const file = openFile();
  if (!workspaceId || !file || selectedPath() !== file.path || !canReopenWithEncoding() ||
      hasUnsavedEdit() || fileSaving()) return false;
  const ticket = openTicket;
  const request = ++encodingReadTicket;
  const stillCurrent = () => ticket === openTicket && request === encodingReadTicket && openFile() === file &&
    !hasUnsavedEdit() && !fileSaving();
  try {
    const result = await readEditorText(workspaceId, file.path, encoding);
    if (!result || !stillCurrent()) return false;
    const { snapshot, version } = result;
    const kind = previewKindOf(file.path);
    const large = (version?.size ?? knownSizeOf(file.path) ?? snapshot.content.length) > LARGE_FILE_BYTES;
    const wasEditing = editingContent() !== null;
    openFile.set({ path: file.path, name: file.name, kind, language: languageOf(file.path), ...snapshot, large });
    if (wasEditing || (EDIT_ON_OPEN_KINDS.has(kind) && !large)) editingContent.set(snapshot.content);
    setActiveFileEditorOptions({ encoding });
    setChangedOnDisk(file.path, null);
    diskVersions.set(file.path, version);
    invalidateMarkdownMediaIndex();
    return true;
  } catch (error) {
    if (stillCurrent()) pushToast(localizeHostError(encodingErrorMessage(error)), "error");
    return false;
  }
}

let openingFile: { path: string; ticket: number; promise: Promise<void> } | null = null;

export async function openFileAt(path: string, reload = false): Promise<void> {
  const workspaceId = activeWorkspaceId() ?? "";
  const isAbsolute = path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
  if (!workspaceId && !isAbsolute) return;
  if (openingFile?.path === path && openingFile.ticket === openTicket) return openingFile.promise;
  const ticket = ++openTicket;
  const promise = readFileForTab(workspaceId, path, ticket, reload);
  openingFile = { path, ticket, promise };
  try {
    await promise;
  } finally {
    if (openingFile?.ticket === ticket) openingFile = null;
  }
  // A tab the breadcrumb opened past the workspace root still live-reloads:
  // register its directory with the host watcher (#4127).
  ensureWorkspaceWatch();
}

async function readFileForTab(workspaceId: string, path: string, ticket: number, reload: boolean): Promise<void> {
  stashActiveDraft();
  selectedPath.set(path);
  ensureTab(path);
  const kind = previewKindOf(path);
  const name = basename(path);
  if (kind === "pdf" && !pdfPreviewSupported()) {
    openFile.set({ path, name, kind, language: "", content: "" });
    return;
  }
  if (kind === "image" || kind === "video" || kind === "audio" || kind === "pdf") {
    const route = toolFleetRoute();
    await runStep(async () => {
      try {
        const size = knownSizeOf(path);
        if (size !== undefined && size > MEDIA_PREVIEW_LIMIT_BYTES) throw new PreviewTooLarge(size);
        const encoded = await readWorkspaceBinaryPreview(
          { ...(workspaceId ? { workspaceId } : {}), filePath: path }, route, { current: () => ticket === openTicket },
        );
        if (ticket !== openTicket) return;
        if (!encoded && kind !== "pdf") throw new Error(tr("files.emptyMedia"));
        openFile.set({
          path, name, kind, language: "",
          content: kind === "pdf" ? encoded : `data:${mediaMimeOf(path)};base64,${encoded}`,
          previewRevision: ticket,
        });
      } catch (error) {
        if (ticket !== openTicket) return;
        const note = error instanceof PreviewTooLarge ? previewSizeNotice(error.size) : localizeHostError(error);
        openFile.set({ path, name, kind: "binary", language: "", content: "", note });
      }
    });
    return;
  }
  if (kind === "document" || kind === "archive") {
    let size = knownSizeOf(path);
    if (size === undefined) {
      const meta = await readDiskVersion(workspaceId, path).catch(() => null);
      if (ticket !== openTicket) return;
      size = meta?.size;
    }
    if (size !== undefined && size > documentPreviewLimitBytes(path)) {
      openFile.set({
        path,
        name,
        kind: "binary",
        language: "",
        content: "",
        note: previewSizeNotice(size),
      });
      return;
    }
    // The workspace owner sends a directory listing or converted Markdown.
    await runStep(async () => {
      try {
        const reply = await invokeCommand<DocumentPreviewReply | null>("preview_document", { workspaceId, path }, toolFleetRoute());
        if (ticket !== openTicket) return;
        if (kind === "archive") {
          if (!Array.isArray(reply?.entries)) throw new Error(tr("files.binaryNoPreview"));
          openFile.set({ path, name, kind, language: "", content: "", archiveEntries: reply.entries,
            note: reply.truncated ? tr("files.archiveTruncated") : undefined });
        } else {
          if (typeof reply?.markdown !== "string") throw new Error(tr("files.binaryNoPreview"));
          openFile.set({ path, name, kind, language: "", content: reply.markdown,
            note: reply.truncated ? tr("files.documentPreviewTruncated") : undefined });
        }
      } catch (error) {
        if (ticket !== openTicket) return;
        const message = errorMessageOf(error);
        openFile.set({ path, name, kind: "binary", language: "", content: "",
          note: kind === "archive" && message.includes("No document preview for '") ? tr("files.binaryNoPreview") : message });
      }
    });
    return;
  }
  if (kind === "binary") {
    openFile.set({
      path,
      name,
      kind,
      language: "",
      content: "",
    });
    return;
  }
  await runStep(async () => {
    const stashed = drafts()[path];
    const encoding = editorOptionsByPath()[path]?.encoding;
    let result: Awaited<ReturnType<typeof readEditorText>> = null;
    let readError: unknown = null;
    try {
      const cachedSize = knownSizeOf(path);
      if (!stashed && !reload && cachedSize !== undefined && cachedSize > INLINE_TEXT_HARD_LIMIT_BYTES) {
        throw new EditorSizeError(previewSizeNotice(cachedSize));
      }
      result = await readEditorText(workspaceId, path, encoding);
    } catch (error) {
      readError = error;
    }
    if (ticket !== openTicket) return;
    if (stashed) setDraft(path, null);
    if (stashed && (!reload || !result)) {
      // Keep the draft and its original base until a requested reload succeeds.
      const large = (stashed.version?.size ?? stashed.base.length) > LARGE_FILE_BYTES;
      openFile.set({ path, name, kind, language: languageOf(path), content: stashed.base, byteIdentity: stashed.byteIdentity, large });
      diskVersions.set(path, stashed.version);
      editingContent.set(stashed.text);
      invalidateMarkdownMediaIndex();
      if (!result) {
        setChangedOnDisk(path, isWorkspaceFileMissing(readError) ? "deleted" : "modified");
        if (reload) pushToast(localizeHostError(encodingErrorMessage(readError)), "error");
      } else if (!sameDiskText(result.snapshot.content, stashed.base) ||
        result.snapshot.byteIdentity?.sha256 !== stashed.byteIdentity?.sha256) setChangedOnDisk(path, "modified");
      return;
    }
    if (!result) {
      openFile.set({ path, name, kind: "binary", language: "", content: "",
        large: editorReadTooLarge(readError), note: encodingErrorMessage(readError) });
      return;
    }
    const { snapshot, version } = result;
    const large = (version?.size ?? knownSizeOf(path) ?? snapshot.content.length) > LARGE_FILE_BYTES;
    diskVersions.set(path, version);
    setChangedOnDisk(path, null);
    openFile.set({ path, name, kind, language: languageOf(path), ...snapshot, large });
    // Code, text, and Markdown open straight into an editable draft (clean until modified);
    // oversized files (> LARGE_FILE_BYTES) stay read-only until the user opts in.
    if (EDIT_ON_OPEN_KINDS.has(kind) && !large) editingContent.set(snapshot.content);
    invalidateMarkdownMediaIndex();
  });
}

const EDIT_ON_OPEN_KINDS = new Set<PreviewKind>(["code", "text", "markdown"]);

/** Re-reads the active file from disk, dropping its draft (Reload from disk). */
export async function reloadFromDisk(path: string): Promise<void> {
  saveConflict.set(null);
  confirmingEncodingSave.set(null);
  setChangedOnDisk(path, null);
  invalidateMarkdownMediaCache();
  invalidateMarkdownMediaIndex();
  await openFileAt(path, true);
}

/** Keeps the draft and adopts the current disk copy as its base, so the next save overwrites it. */
export async function keepDraftOverDisk(path: string): Promise<void> {
  const workspaceId = activeWorkspaceId();
  if (!workspaceId) return;
  const file = openFile();
  if (file?.path !== path) return;
  const ticket = openTicket;
  try {
    const result = await readEditorText(workspaceId, path, file.byteIdentity?.encoding);
    if (!result || openFile() !== file || ticket !== openTicket) return;
    const { snapshot, version } = result;
    setChangedOnDisk(path, null);
    const draft = editingContent();
    openFile.set({ ...file, ...snapshot });
    diskVersions.set(path, version);
    // A draft equal to the old base would read as clean against the new one.
    if (draft === null) editingContent.set(file.content);
    invalidateMarkdownMediaIndex();
  } catch (error) {
    if (openFile() !== file || ticket !== openTicket) return;
    if (isWorkspaceFileMissing(error)) {
      setChangedOnDisk(path, null);
      diskVersions.set(path, null);
    } else {
      pushToast(localizeHostError(encodingErrorMessage(error)), "error");
    }
  }
}

/** File actions use the same directory identities as the tree, even before expansion. */
function isKnownDirectory(path: string | null): boolean {
  return path !== null && (path === activeWorkspaceRoot() || dirChildren()[path] !== undefined || knownDirectoryPaths().has(path));
}

export function startCreate(mode: "file" | "directory"): void {
  const target = selectedPath();
  const base =
    target && isKnownDirectory(target)
      ? target
      : target
        ? parentOf(target)
        : activeWorkspaceRoot();
  pendingEdit.set({ mode, base, value: "" });
}

export function startRename(): void {
  const target = selectedPath();
  if (!target) return;
  // The field starts empty and shows the current name as its placeholder, so a
  // typed name replaces it instead of being appended to it.
  pendingEdit.set({ mode: "rename", base: target, value: "" });
}

export function cancelEdit(): void {
  pendingEdit.set(null);
}

export async function commitEdit(value: string): Promise<void> {
  const edit = pendingEdit();
  const workspaceId = activeWorkspaceId();
  if (!edit || !workspaceId) return;
  const name = value.trim();
  if (!name) return;
  const route = pinDirectoryRoute();
  const path = joinPath(edit.mode === "rename" ? parentOf(edit.base) : edit.base, name);
  pendingEdit.set(null);
  await runStep(async () => {
    try {
      if (edit.mode === "rename") {
        if (path === edit.base) return;
        await renameWorkspaceFile(workspaceId, edit.base, path, route);
      } else if (edit.mode === "file") {
        await createWorkspaceFile(workspaceId, path, route);
      } else {
        await createWorkspaceDirectory(workspaceId, path, route);
      }
    } catch (error) {
      if (!route.isCurrent()) return;
      if (!errorMessageOf(error).includes("FILE_ALREADY_EXISTS")) throw error;
      const message = tr("files.entryExists", { name });
      if (pendingEdit()) pushToast(message, "warning");
      else pendingEdit.set({ ...edit, value, error: message });
      return;
    }
    if (!route.isCurrent()) return;
    if (edit.mode === "rename") {
      movePathState(edit.base, path);
      await refreshDirectory(parentOf(edit.base));
      if (!route.isCurrent()) return;
      void loadGitStatus();
      pushToast(localizeHostError(`Renamed to ${name}`), "success");
      return;
    }
    await setExpanded(edit.base, true);
    if (!route.isCurrent()) return;
    await refreshDirectory(edit.base);
    if (!route.isCurrent()) return;
    void loadGitStatus();
    selectedPath.set(path);
    pushToast(localizeHostError(`Created ${name}`), "success");
  });
}

export interface WorkspaceFileClipboard {
  sourceDeviceId: string;
  sourceWorkspaceId: string;
  sourceIsRemote: boolean;
  paths: string[];
  osClipboardSignature: string | null;
}

/**
 * In-app file explorer clipboard shared across workspaces and fleet devices.
 * Intentionally survives workspace/device switches so copying a file or folder
 * on Device A and switching to Device B lets the user paste directly into B.
 */
export const workspaceFileClipboard = signal<WorkspaceFileClipboard | null>(null);
let pendingClipboardSignature: Promise<void> | null = null;
let clipboardCopySeq = 0;

function effectiveToolDeviceId(): string {
  const dev = deviceContext();
  if (dev && dev !== "local") return dev;
  return entryDeviceId() || "local";
}

function isLocalControllerDevice(deviceId: string): boolean {
  const entry = entryDeviceId();
  if (!deviceId || deviceId === "local") return true;
  if (entry && deviceId === entry) return true;
  return fleetDeviceById(deviceId)?.isClientDevice === true;
}

async function readNativeClipboardSignature(): Promise<string> {
  if (!canImportNativeFiles()) return "";
  try {
    const urls = await Clipboard.readFiles();
    return urls.map(fileUrlToPath).filter(Boolean).join("\n");
  } catch {
    return "";
  }
}

export function canImportNativeFiles(): boolean {
  const kind = backendConnection().kind;
  return isDesktopLocalShell() && kind !== "websocket" && kind !== "mesh";
}

export function canPasteFiles(): boolean {
  return canImportNativeFiles() || workspaceFileClipboard() !== null;
}

export function copyWorkspacePath(target?: string | null): void {
  const path = target === undefined ? selectedPath() : target;
  const workspaceId = activeWorkspaceId();
  if (!path || !workspaceId) return;
  const seq = ++clipboardCopySeq;
  const entry: WorkspaceFileClipboard = {
    sourceDeviceId: effectiveToolDeviceId(),
    sourceWorkspaceId: workspaceId,
    sourceIsRemote: activeIsRemote(),
    paths: [path],
    osClipboardSignature: null,
  };
  workspaceFileClipboard.set(entry);
  if (canImportNativeFiles()) {
    const capture = readNativeClipboardSignature().then(sig => {
      if (seq === clipboardCopySeq && workspaceFileClipboard() === entry) {
        workspaceFileClipboard.set({ ...entry, osClipboardSignature: sig });
      }
    });
    pendingClipboardSignature = capture;
  } else {
    pendingClipboardSignature = null;
  }
  pushToast(tr("files.copied"), "success");
}

export async function pasteFromClipboard(target?: string | null): Promise<void> {
  const targetDirectory = fileImportDirectory(target === undefined ? selectedPath() : target);
  if (!targetDirectory) return;
  if (pendingClipboardSignature) {
    await pendingClipboardSignature.catch(() => undefined);
  }
  const copied = workspaceFileClipboard();
  if (copied && copied.paths.length > 0) {
    if (canImportNativeFiles()) {
      const currentSig = await readNativeClipboardSignature();
      if (currentSig && currentSig !== (copied.osClipboardSignature ?? "")) {
        // User copied fresh file(s) in OS Finder/Explorer after copying in OpenBitFun:
        // honour the newer native clipboard selection.
        await importNativeFiles(targetDirectory);
        return;
      }
    }
    await pasteCopiedWorkspaceFiles(copied, targetDirectory);
    return;
  }
  await importNativeFiles(targetDirectory);
}

async function pasteCopiedWorkspaceFiles(
  copied: WorkspaceFileClipboard,
  targetDirectory: string,
): Promise<void> {
  const workspaceId = activeWorkspaceId();
  const root = activeWorkspaceRoot();
  if (!workspaceId || !root || !targetDirectory) return;

  const connection = backendConnection();
  const scope = currentWorkspaceKey();
  const targetDevice = effectiveToolDeviceId();
  const route = toolFleetRoute();
  const isTargetPeer = Boolean(
    targetDevice &&
    targetDevice !== "local" &&
    targetDevice !== entryDeviceId() &&
    fleetDeviceById(targetDevice)?.isClientDevice !== true,
  );
  const isCrossDevice = copied.sourceDeviceId !== targetDevice;

  // When copying from THIS local desktop's local filesystem onto a peer or remote SSH/Docker
  // workspace, push via `paste_controller_files` so the target never needs to call back into
  // the local controller (which may have incoming remote control disabled).
  const pushFromLocalController =
    canImportNativeFiles() &&
    isLocalControllerDevice(copied.sourceDeviceId) &&
    !copied.sourceIsRemote &&
    (isCrossDevice || activeIsRemote());

  if (
    pushFromLocalController &&
    isTargetPeer &&
    !fleetDeviceById(targetDevice)?.hostCapabilities?.includes("workspace_clipboard_paste_v1")
  ) {
    pushToast(tr("error.hostFeatureNeedsUpdate"), "warning");
    return;
  }

  await runStep(async () => {
    const id = isCrossDevice || activeIsRemote() ? newFileOperationId("import") : undefined;
    const stopProgress = id && (!isTargetPeer || pushFromLocalController)
      ? followImportProgress(id, copied.paths)
      : undefined;
    try {
      const result = pushFromLocalController
        ? await pasteWorkspaceFiles(connection, workspaceId, copied.paths, targetDirectory, {
            transfer: true,
            targetDeviceId: isTargetPeer ? targetDevice : undefined,
            transferId: id,
          })
        : await pasteFleetWorkspaceFiles(
            workspaceId,
            copied.paths,
            targetDirectory,
            {
              sourceDeviceId: isCrossDevice ? copied.sourceDeviceId : undefined,
              sourceWorkspaceId: isCrossDevice ? copied.sourceWorkspaceId : undefined,
              transferId: id,
              isCut: false,
            },
            route,
          );
      if (!result || !Number.isSafeInteger(result.successCount) || result.successCount < 0) {
        throw new Error(tr("files.pasteUnconfirmed"));
      }
      const copiedCount = result.successCount;
      const failed = result.failedFiles ?? [];
      if (backendConnection() === connection && scope === currentWorkspaceKey()) {
        if (copiedCount > 0 && targetDirectory !== root && !expandedDirs().includes(targetDirectory)) {
          await setExpanded(targetDirectory, true, { refresh: true });
        } else {
          await refreshDirectory(targetDirectory);
        }
        if (scope === currentWorkspaceKey()) void loadGitStatus();
      }
      if (failed.length) {
        pushToast(tr("files.pastePartial", {
          copied: formatCount(copiedCount),
          failed: formatCount(failed.length),
          path: failed[0].path,
          reason: localizeHostError(failed[0].error),
        }), "warning");
      } else {
        pushToast(formatPlural(copiedCount, "files.pasteOne", "files.pasteMany"), "success");
      }
    } catch (error) {
      pushToast(localizeHostError(errorMessageOf(error)), "error");
    } finally {
      stopProgress?.();
    }
  }, { trackBusy: false, clearError: false });
}

export function importDroppedFiles(uris: string[], target: string): Promise<void> {
  return importNativeFiles(target, uris);
}

// The picker materializes a complete upload in memory. Downloads use ranges.
const PICKER_FILE_LIMIT_BYTES = 64 * 1024 * 1024;

/**
 * Picks local files via NSH `Picker.pickFiles` and streams them into the active
 * workspace (local, SSH/Docker, or fleet peer Desktop/CLI) through chunked
 * `workspace_file_upload`, so browsers and phones have full upload parity with
 * desktop drag-and-drop and clipboard paste.
 */
export async function uploadFilesFromPicker(target?: string | null): Promise<void> {
  const workspaceId = activeWorkspaceId();
  const root = activeWorkspaceRoot();
  const targetDirectory = fileImportDirectory(target === undefined ? selectedPath() : target);
  if (!workspaceId || !root || !targetDirectory) return;

  const connection = backendConnection();
  const scope = currentWorkspaceKey();
  let picked: Awaited<ReturnType<typeof Picker.pickFiles>>;
  try {
    picked = await Picker.pickFiles({ multiple: true, maxSize: PICKER_FILE_LIMIT_BYTES });
  } catch (error) {
    pushToast(localizeHostError(errorMessageOf(error)), "error");
    return;
  }
  if (!Array.isArray(picked) || picked.length === 0) return;
  if (backendConnection() !== connection || currentWorkspaceKey() !== scope) return;

  const device = deviceContext();
  const route = toolFleetRoute();
  const workspaceKey = { deviceId: fleetActive() ? device : "", workspaceId };
  const canAllocateTarget =
    !isRemotePeerContext(device) ||
    fleetDeviceById(device)?.hostCapabilities?.includes("workspace_clipboard_paste_v1") === true;
  const id = newFileOperationId("import");

  await runStep(async () => {
    let copied = 0;
    const copies: string[] = [];
    const failed: Array<{ path: string; error: string }> = [];
    fileTransfers.update(list => [
      ...list,
      { id, direction: "import", name: picked[0]?.name || "file", done: 0, total: picked.length },
    ]);
    try {
      for (let i = 0; i < picked.length; i += 1) {
        const entry = picked[i];
        const safeName = (entry.name || `upload-${i + 1}`).replace(/[\\/:\0]+/g, "_").trim() || `upload-${i + 1}`;
        updateFileTransfer(id, {
          name: picked.length === 1
            ? safeName
            : tr("files.importItem", { name: safeName, index: formatCount(i + 1), count: formatCount(picked.length) }),
          done: i,
          total: picked.length,
        });
        if (!entry.file || entry.status !== "read") {
          failed.push({ path: safeName, error: tr("files.uploadLimit", { limit: formatBytes(PICKER_FILE_LIMIT_BYTES) }) });
          continue;
        }
        try {
          const bytes = new Uint8Array(await entry.file.arrayBuffer());
          const base64 = Buffer.from(bytes).toString("base64");
          const sha256 = await binaryFileHash(base64);
          let destPath = joinPath(targetDirectory, safeName);
          if (canAllocateTarget) {
            try {
              const allocated = await invokeCommand<string>(
                "workspace_paste_target",
                { workspaceId, parent: targetDirectory, action: "entry", name: safeName, directory: false, keepBoth: true },
                route,
              );
              if (typeof allocated !== "string" || !allocated.trim()) {
                throw new Error(tr("files.uploadDestinationMissing"));
              }
              destPath = allocated;
            } catch (error) {
              // Only an older host missing this command can use the legacy destination.
              // A host that rejected the target must never receive an upload for it.
              if (!(error instanceof HostCommandUnavailableError && error.command === "workspace_paste_target")) throw error;
            }
          }
          await writeWorkspaceBinary({
            workspace: workspaceKey,
            path: destPath,
            base64,
            sha256,
            expectedHash: "",
            assertCurrent: () => {
              if (backendConnection() !== connection || currentWorkspaceKey() !== scope) {
                throw new Error("Workspace changed during upload");
              }
            },
          });
          copied += 1;
          if (basename(destPath) !== safeName) copies.push(basename(destPath));
        } catch (error) {
          const reason = errorMessageOf(error);
          failed.push({
            path: safeName,
            error: /FILE_CONFLICT|FILE_ALREADY_EXISTS|destination already exists/i.test(reason)
              ? tr("files.uploadExists", { name: safeName }) : reason,
          });
        }
      }
      if (backendConnection() === connection && scope === currentWorkspaceKey()) {
        if (copied > 0 && targetDirectory !== root && !expandedDirs().includes(targetDirectory)) {
          await setExpanded(targetDirectory, true, { refresh: true });
        } else if (copied > 0) {
          await refreshDirectory(targetDirectory);
        }
        if (copied > 0 && scope === currentWorkspaceKey()) void loadGitStatus();
      }
      if (failed.length && copied > 0) {
        pushToast(tr("files.importPartial", {
          copied: formatCount(copied), failed: formatCount(failed.length),
          path: failed[0].path, reason: localizeHostError(failed[0].error),
        }), "warning");
      } else if (failed.length) {
        pushToast(localizeHostError(failed[0].error), "error");
      } else if (copies.length) {
        pushToast(tr("files.uploadCopies", { count: formatCount(copied), names: copies.join(", ") }), "success");
      } else if (copied > 0) {
        pushToast(formatPlural(copied, "files.importOne", "files.importMany"), "success");
      }
    } finally {
      fileTransfers.update(list => list.filter(item => item.id !== id));
    }
  }, { trackBusy: false, clearError: false });
}

/** Capture the workspace and the receiving directory before the first await. */
async function importNativeFiles(targetDirectory: string, droppedUris?: string[]): Promise<void> {
  const workspaceId = activeWorkspaceId();
  const root = activeWorkspaceRoot();
  if (!workspaceId || !root || !targetDirectory) return;
  const connection = backendConnection();
  if (!canImportNativeFiles()) {
    pushToast(tr(droppedUris ? "files.dropDesktopOnly" : "files.pasteDesktopOnly"), "info");
    return;
  }
  const device = deviceContext();
  const peer = Boolean(device && device !== entryDeviceId() && fleetDeviceById(device)?.isClientDevice !== true);
  const transfer = Boolean(droppedUris) || peer || activeIsRemote();
  if (peer && !fleetDeviceById(device)?.hostCapabilities?.includes("workspace_clipboard_paste_v1")) {
    pushToast(tr("error.hostFeatureNeedsUpdate"), "warning");
    return;
  }
  const scope = currentWorkspaceKey();
  await runStep(async () => {
    let paths: string[] = [];
    try {
      const urls = droppedUris ?? await Clipboard.readFiles();
      if (droppedUris && (!urls.length || urls.some(uri => !/^file:\/\//i.test(uri)))) {
        pushToast(tr("files.dropLocalFiles"), "info");
        return;
      }
      paths = urls.map(fileUrlToPath).filter(Boolean);
    } catch (error) {
      pushToast(localizeHostError(errorMessageOf(error)), "error");
      return;
    }
    if (!paths.length) {
      pushToast(tr("files.pasteEmpty"), "info");
      return;
    }
    const id = transfer ? newFileOperationId("import") : undefined;
    const stopProgress = id ? followImportProgress(id, paths) : undefined;
    try {
      const result = await pasteWorkspaceFiles(connection, workspaceId, paths, targetDirectory, {
        transfer, targetDeviceId: peer ? device : undefined, transferId: id,
      });
      if (!result || !Number.isSafeInteger(result.successCount) || result.successCount < 0) {
        throw new Error(tr("files.pasteUnconfirmed"));
      }
      const copied = result.successCount;
      const failed = result.failedFiles ?? [];
      if (backendConnection() === connection && scope === currentWorkspaceKey()) {
        if (droppedUris && copied > 0 && targetDirectory !== root && !expandedDirs().includes(targetDirectory)) {
          await setExpanded(targetDirectory, true, { refresh: true });
        } else {
          await refreshDirectory(targetDirectory);
        }
        if (scope === currentWorkspaceKey()) void loadGitStatus();
      }
      if (failed.length) {
        pushToast(tr(droppedUris ? "files.importPartial" : "files.pastePartial", {
          copied: formatCount(copied), failed: formatCount(failed.length),
          path: failed[0].path, reason: localizeHostError(failed[0].error),
        }), "warning");
      } else {
        pushToast(droppedUris
          ? formatPlural(copied, "files.importOne", "files.importMany")
          : formatPlural(copied, "files.pasteOne", "files.pasteMany"), "success");
      }
    } catch (error) {
      pushToast(localizeHostError(errorMessageOf(error)), "error");
    } finally {
      stopProgress?.();
    }
  }, { trackBusy: false, clearError: false });
}

/** A directory to paste into: the target itself, or the directory it sits in. */
export function fileImportDirectory(target: string | null): string {
  const root = activeWorkspaceRoot();
  if (!target) return root;
  if (isKnownDirectory(target)) return target;
  return parentOf(target) || root;
}

/** `path` itself or anything below it, on a separator boundary. */
function isAtOrUnder(candidate: string, path: string): boolean {
  return isPathAtOrUnder(candidate, path, activeIsRemote());
}

function rebase(candidate: string, from: string, to: string): string {
  return candidate === from ? to : `${to}${candidate.slice(from.length)}`;
}

/**
 * A rename carries everything keyed by the old path — expanded folders, cached
 * listings, open tabs, drafts and the selection — to the new one, so renaming a
 * folder neither collapses the tree nor strands its open files.
 */
function movePathState(from: string, to: string): void {
  expandedDirs.update(list => list.map(item => (isAtOrUnder(item, from) ? rebase(item, from, to) : item)));
  dirChildren.update(current => {
    const next: Record<string, WorkspaceEntry[]> = {};
    for (const [key, entries] of Object.entries(current)) {
      const moved = isAtOrUnder(key, from) ? rebase(key, from, to) : key;
      next[moved] = isAtOrUnder(key, from)
        ? entries.map(entry => ({ ...entry, path: rebase(entry.path, from, to) }))
        : entries;
    }
    return next;
  });
  openFilePaths.update(tabs => tabs.map(tab => (isAtOrUnder(tab, from) ? rebase(tab, from, to) : tab)));
  invalidateMarkdownMediaIndex();
  editorOptionsByPath.update(current => Object.fromEntries(Object.entries(current).map(([path, options]) =>
    [isAtOrUnder(path, from) ? rebase(path, from, to) : path, options])));
  drafts.update(current => {
    const next: Record<string, FileDraft> = {};
    for (const [key, draft] of Object.entries(current)) next[isAtOrUnder(key, from) ? rebase(key, from, to) : key] = draft;
    return next;
  });
  for (const [key, version] of [...diskVersions.entries()]) {
    if (!isAtOrUnder(key, from)) continue;
    diskVersions.delete(key);
    diskVersions.set(rebase(key, from, to), version);
  }
  const selected = selectedPath();
  if (selected && isAtOrUnder(selected, from)) selectedPath.set(rebase(selected, from, to));
  const file = openFile();
  if (file && isAtOrUnder(file.path, from)) {
    const path = rebase(file.path, from, to);
    openFile.set({ ...file, path, name: basename(path) });
  }
}

/** A delete closes the tabs, drafts and listings under the deleted path. */
function dropPathState(path: string): void {
  expandedDirs.update(list => list.filter(item => !isAtOrUnder(item, path)));
  dirChildren.update(current => {
    const next: Record<string, WorkspaceEntry[]> = {};
    for (const [key, entries] of Object.entries(current)) if (!isAtOrUnder(key, path)) next[key] = entries;
    return next;
  });
  openFilePaths.update(tabs => tabs.filter(tab => !isAtOrUnder(tab, path)));
  invalidateMarkdownMediaIndex();
  editorOptionsByPath.update(current => Object.fromEntries(Object.entries(current).filter(([key]) => !isAtOrUnder(key, path))));
  drafts.update(current => {
    const next: Record<string, FileDraft> = {};
    for (const [key, draft] of Object.entries(current)) if (!isAtOrUnder(key, path)) next[key] = draft;
    return next;
  });
  for (const key of [...diskVersions.keys()]) if (isAtOrUnder(key, path)) diskVersions.delete(key);
  const file = openFile();
  if (file && isAtOrUnder(file.path, path)) {
    editingContent.set(null);
    openFile.set(null);
    const next = openFilePaths()[0];
    if (next) void openFileAt(next);
  }
}

/** The explorer menu has already confirmed deletion of this path. */
export async function removeSelected(target: string): Promise<void> {
  const workspaceId = activeWorkspaceId();
  if (!target || !workspaceId) return;
  const route = pinDirectoryRoute();
  const isDirectory = isKnownDirectory(target);
  await runStep(async () => {
    if (isDirectory) {
      await deleteWorkspaceDirectory(workspaceId, target, true, route);
    } else {
      await deleteWorkspaceFile(workspaceId, target, route);
    }
    if (!route.isCurrent()) return;
    dropPathState(target);
    selectedPath.set(null);
    await refreshDirectory(parentOf(target));
    if (!route.isCurrent()) return;
    void loadGitStatus();
    pushToast(localizeHostError(`Deleted ${basename(target)}`), "success");
  });
}

export async function refreshDirectory(path: string): Promise<void> {
  for (const handler of [...directoryChangeSubscribers]) handler([path]);
  const cached = dirChildren()[path];
  if (!cached) return;
  await loadDirectory(path);
}

/** Workspace search: file names, or file contents with the matching line. */
export async function runFileSearch(): Promise<void> {
  clearFileSearchResults();
  const workspaceId = activeWorkspaceId();
  const query = searchQuery().trim();
  const mode = searchMode();
  if (!query || !workspaceId) return;
  const ticket = searchTicket;
  const searchId = newFileOperationId("search");
  const route = toolFleetRoute();
  const connection = backendConnection();
  cancelFileSearch = () => {
    // Older peers may already have completed. The ticket also guards late replies.
    if (connection === backendConnection()) {
      void invokeCommand("cancel_search", { searchId }, route).catch(() => {});
    }
  };
  searchRunning.set(true);
  await runStep(async () => {
    let rows: unknown[];
    try {
      rows = await searchWorkspaceFiles(workspaceId, query, {
        searchId,
        searchContent: mode === "content",
        caseSensitive: searchCaseSensitive(),
        useRegex: searchRegex(),
        wholeWord: searchWholeWord(),
        maxResults: SEARCH_MAX_RESULTS,
      }, route);
    } catch (error) {
      if (ticket !== searchTicket) return;
      const reason = errorMessageOf(error);
      fileSearchError.set(reason.includes("FILE_SEARCH_TIMEOUT") ? tr("files.searchTimeout")
        : /unclosed character class/i.test(reason) ? tr("files.regexBracket")
        : /invalid regex|regex parse error|invalid regular expression/i.test(reason)
          ? tr("files.regexError") : localizeHostError(reason));
      return;
    } finally {
      if (ticket === searchTicket) {
        cancelFileSearch = null;
        searchRunning.set(false);
      }
    }
    // A newer query (typing went on) owns the list.
    if (ticket !== searchTicket) return;
    const root = activeWorkspaceRoot();
    const hits: SearchHit[] = [];
    const seen = new Set<string>();
    for (const row of Array.isArray(rows) ? rows : []) {
      const record = (row ?? {}) as Record<string, unknown>;
      const raw = record.path ?? record.filePath ?? record.file ?? record.name;
      if (typeof raw !== "string" || !raw) continue;
      const path = raw.startsWith("/") || /^[A-Za-z]:[\\/]/.test(raw) ? raw : joinPath(root, raw);
      // OBP projects camelCase fields. Older hosts may send the raw snake_case result.
      const lineNumber = record.lineNumber ?? record.line_number;
      const line = typeof lineNumber === "number" ? lineNumber : undefined;
      const preview = record.previewInside ?? record.preview_inside ?? record.matchedContent ?? record.matched_content;
      const before = record.previewBefore ?? record.preview_before;
      const after = record.previewAfter ?? record.preview_after;
      // One row per match: a file can match on several lines.
      const id = line === undefined ? path : `${path}:${line}`;
      if (seen.has(id)) continue;
      seen.add(id);
      hits.push({
        path,
        name: basename(path),
        ...(line === undefined ? {} : { line }),
        ...(typeof preview === "string" ? { preview: typeof before === "string" ? preview : preview.trim() } : {}),
        ...(typeof before === "string" ? { previewBefore: before.trimStart() } : {}),
        ...(typeof after === "string" ? { previewAfter: after.trimEnd() } : {}),
      });
    }
    searchTruncated.set(Array.isArray(rows) && rows.length >= SEARCH_MAX_RESULTS);
    searchResults.set(hits);
    searchFoundNothing.set(hits.length === 0);
  }, { trackBusy: false, clearError: false });
}

/**
 * How "Download" reaches the device showing this UI: the native desktop's own
 * backend writes into its Downloads folder; a browser tab saves through the
 * browser; the phone hands the file to the share sheet. `null`: no way here.
 */
export function fileDownloadMode(): "backend" | "save" | "share" | null {
  if (isDesktopLocalShell()) return "backend";
  return localBinaryFileExport()?.kind ?? null;
}

type SavedDownload = { savedPath: string };
type DownloadResult = {
  mode: "backend" | "save" | "share";
  fileName: string;
  savedPath?: string;
};

/** Progress for the current item. Zero total leaves the meter indeterminate. */
interface ExplorerTransfer {
  direction: "import" | "download";
  id: string;
  name: string;
  done: number;
  total: number;
  cancel?: () => void;
}

export const fileTransfers = signal<ExplorerTransfer[]>([]);

function newFileOperationId(direction: ExplorerTransfer["direction"] | "search"): string {
  return `file-${direction}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function updateFileTransfer(id: string, patch: Partial<ExplorerTransfer>): void {
  fileTransfers.update(list => list.map(item => (item.id === id ? { ...item, ...patch } : item)));
}

function followImportProgress(id: string, paths: string[]): () => void {
  const nameAt = (index: number) => {
    const name = basename(paths[index]);
    return paths.length === 1 ? name : tr("files.importItem", {
      name, index: formatCount(index + 1), count: formatCount(paths.length),
    });
  };
  fileTransfers.update(list => [...list, {
    id, direction: "import", name: nameAt(0), done: 0, total: 0,
  }]);
  const stop = listenEvent<{ transferId: string; itemIndex: number; done: number; total: number }>(
    "explorer_import_progress", event => {
      if (event?.transferId !== id || !Number.isInteger(event.itemIndex) || !paths[event.itemIndex]) return;
      updateFileTransfer(id, { name: nameAt(event.itemIndex), done: event.done, total: event.total });
    },
  );
  return () => {
    stop();
    fileTransfers.update(list => list.filter(item => item.id !== id));
  };
}

/** Save on the controller, keeping the source fixed across pane/device changes. */
async function downloadToController(
  path: string,
  workspaceId: string,
  deviceId: string,
  showStatus: boolean,
): Promise<DownloadResult | null> {
  const mode = fileDownloadMode();
  if (!mode) throw new Error(tr("files.downloadUnavailable"));
  const fileName = basename(path) || "download";
  const id = newFileOperationId("download");
  const entry = entryDeviceId();
  const peer = !isLocalControllerDevice(deviceId);
  const source = { path, ...(workspaceId ? { workspaceId } : {}) };
  const total = workspaceId && workspaceId === activeWorkspaceId() && deviceId === deviceContext()
    ? knownSizeOf(path) ?? 0 : 0;
  let backendCopy = mode === "backend";
  const abort = new AbortController();
  function cancel(): void {
    if (backendCopy) {
      void invokeRawCommand("cancel_transfer", { transferId: id }, { target: entry })
        .catch(error => pushToast(localizeHostError(error), "error"));
    } else {
      abort.abort();
    }
  }
  fileTransfers.update(list => [...list, { id, direction: "download", name: fileName, done: 0, total, cancel }]);
  const stopProgress = backendCopy ? listenEvent<{ transferId: string; downloaded: number; total: number }>(
    "download_progress", event => {
      if (event?.transferId === id && Number.isFinite(event.downloaded) && Number.isFinite(event.total)) {
        updateFileTransfer(id, { done: event.downloaded, total: event.total });
      }
    },
  ) : undefined;
  // Session links have no explorer transfer strip. Avoid flashing a notice for a quick save.
  let notice: string | undefined;
  const timer = showStatus ? setTimeout(() => {
    notice = pushToast({
      persistent: true,
      get title() {
        const item = fileTransfers().find(item => item.id === id);
        return item?.total ? `${formatBytes(item.done)} / ${formatBytes(item.total)}` : undefined;
      },
      message: tr("files.downloadStarted", { name: fileName }),
      icon: "download", actionLabel: tr("transfer.stop"), onAction: cancel,
    });
  }, 500) : undefined;
  try {
    const save = async (request: Record<string, unknown>) => {
      const saved = await invokeCommand<SavedDownload>("save_file_to_downloads", { ...request, transferId: id });
      if (!saved?.savedPath) throw new Error(tr("files.downloadIncomplete"));
      return { mode, fileName, savedPath: saved.savedPath };
    };
    if (mode === "backend") {
      if (!peer) return await save(source);
      try {
        return await save({ peerSource: { deviceId, ...source } });
      } catch (error) {
        // An older controller ignores peerSource and rejects the missing local
        // path before doing any IO. Never retry a failed transfer or local open.
        if (errorMessageOf(error) !== "save_file_to_downloads needs a path or a fileName") throw error;
        backendCopy = false;
      }
    }

    const file = {
      title: tr(mode === "share" ? "files.share" : "files.download"),
      fileName,
      mimeType: mediaMimeOf(path),
    };
    const result = await exportWorkspaceBinary(
      { filePath: path, ...(workspaceId ? { workspaceId } : { remoteConnectionId: "" }) },
      deviceId ? { target: deviceId, requireFleet: true } : undefined,
      file, mode === "backend" ? undefined : localStreamFileExport(),
      (done, total) => {
        if (abort.signal.aborted) throw new Error("Transfer cancelled");
        updateFileTransfer(id, { done, total });
      },
      abort.signal,
    );
    let outcome;
    if (typeof result === "string") {
      outcome = result;
    } else if (mode === "backend") {
      backendCopy = true;
      return await save({ fileName, contentBase64: result.base64 });
    } else {
      const destination = localBinaryFileExport();
      if (!destination) throw new Error(tr("files.downloadUnavailable"));
      outcome = await destination.run({ ...file, base64: result.base64 });
    }
    return outcome === "cancelled" ? null : { mode, fileName };
  } catch (error) {
    if (isTransferCancelled(error)) {
      pushToast(tr("files.downloadCancelled", { name: fileName }), "info");
      return null;
    }
    if (errorMessageOf(error).includes("peer_file_chunk_read_unsupported:")) {
      throw new Error(tr("files.updateDownloadSource"));
    }
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (notice) dismissToast(notice);
    stopProgress?.();
    fileTransfers.update(list => list.filter(item => item.id !== id));
  }
}

/** Saves a workspace file here, including links from a different split pane. */
export async function downloadWorkspaceFile(
  path: string,
  owner?: { workspaceId?: string | null; deviceId?: string | null },
): Promise<void> {
  if (!path) return;
  const workspaceId = (owner && "workspaceId" in owner ? owner.workspaceId : activeWorkspaceId()) ?? "";
  const deviceId = (owner && "deviceId" in owner ? owner.deviceId : deviceContext()) ?? "";
  try {
    const result = await downloadToController(path, workspaceId, deviceId, !!owner);
    if (result?.savedPath) pushToast(tr("files.downloadSaved", { path: result.savedPath }), "success");
    else if (result?.mode === "save") pushToast(tr("files.downloadStarted", { name: result.fileName }), "info");
    else if (result?.mode === "share") pushToast(tr("files.shared", { name: result.fileName }), "success");
  } catch (error) {
    pushToast(localizeHostError(error), "error");
  }
}

/** Host exports (e.g. diagnostics) have no workspace. Their paths belong to the named host. */
export async function downloadHostFileToController(
  hostPath: string,
  route?: { target: string },
  options?: { workspaceId?: string | null },
): Promise<DownloadResult | null> {
  if (!hostPath) return null;
  return downloadToController(hostPath, options?.workspaceId ?? "", route?.target ?? "", true);
}

let revealTicket = 0;

/** Expands every ancestor when inside the workspace root, then opens the file. */
export async function revealPath(path: string): Promise<string | undefined> {
  const root = activeWorkspaceRoot();
  const workspace = currentWorkspaceKey();
  const reveal = ++revealTicket;
  const opening = openTicket;
  const isCurrent = (ticket: number) =>
    reveal === revealTicket && ticket === openTicket && workspace === currentWorkspaceKey();
  const remote = activeIsRemote();
  const resolvedLink = resolveWorkspaceMarkdownLink(path, root, remote);
  const target = resolvedLink.kind === "workspace" ? resolvedLink.target : path;
  if (!target) return;
  if (root && isPathAtOrUnder(target, root, remote)) {
    const expanded = new Set(expandedDirs());
    expanded.add(root);
    let current = target;
    while (current.length > root.length) {
      const parent = dirnameOf(current);
      if (!parent || parent === current) break;
      expanded.add(parent);
      current = parent;
    }
    expandedDirs.set([...expanded]);
    for (const directory of expanded) {
      if (!dirChildren()[directory]) await loadDirectory(directory);
      if (!isCurrent(opening)) return;
    }
  }
  await openFileAt(target);
  if (isCurrent(opening + 1) && selectedPath() === target && openFile()?.path === target) return target;
}

/** Starts live editing for text, code, or markdown files currently open in preview. */
export function beginEditFile(): void {
  const file = openFile();
  if (!file) return;
  if (file.kind !== "code" && file.kind !== "markdown" && file.kind !== "text") return;
  if (editingContent() === null) editingContent.set(file.content);
}

/**
 * Discards the unsaved text. Editable files stay open with the disk copy;
 * oversized files return to read-only.
 */
export function cancelEditFile(): void {
  const file = openFile();
  confirmingEncodingSave.set(null);
  if (file && EDIT_ON_OPEN_KINDS.has(file.kind) && !file.large) {
    editingContent.set(file.content);
  } else {
    editingContent.set(null);
  }
  if (file) setChangedOnDisk(file.path, null);
}

/** Updates the live draft content while editing an open file. */
export function setEditingContent(text: string): void {
  editingContent.set(text);
}

/**
 * SHA-256 (lowercase hex) of the UTF-8 text, which for a text file read through
 * `read_file_content` is the hash of its bytes on disk — the identity
 * `write_file_content` checks `expectedHash` against. `null` when this runtime
 * has no digest at all.
 */
export async function contentHash(text: string): Promise<string | null> {
  try {
    if (typeof crypto?.createHash === "function") {
      return crypto.createHash("sha256").update(text).digest("hex");
    }
  } catch {
    // Fall through to the subtle digest.
  }
  try {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    return null;
  }
}

/** The host's typed refusal of a write whose disk copy moved since it was read. */
function isFileConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return message.includes("FILE_CONFLICT");
}

let fileSaveRequest = 0;

/**
 * Persists the edited content through `write_file_content` with `expectedHash`,
 * the hash of the disk text the edit was made against. The host compares it with
 * the file under its write lock (local and remote alike) and refuses with
 * `FILE_CONFLICT` when an agent or another editor changed or removed the file
 * meanwhile; that refusal becomes the Overwrite / Reload choice instead of a
 * blind overwrite. Overwrite (`force`) sends no hash.
 */
export async function saveEditedFile(options: { force?: boolean; convertEncoding?: boolean } = {}): Promise<void> {
  const file = openFile();
  const content = editingContent();
  const workspaceId = activeWorkspaceId();
  if (!file || content === null || !workspaceId || fileSaving()) return;
  const encoding = file.byteIdentity?.encoding;
  const needsConversion = encoding && encoding !== "utf8" && encoding !== "utf8-bom";
  if (needsConversion && !options.convertEncoding && !(options.force && saveConflict() === file.path)) {
    confirmingEncodingSave.set(file.path);
    return;
  }
  confirmingEncodingSave.set(null);
  const ticket = openTicket;
  const workspaceKey = currentWorkspaceKey();
  const workspacePath = activeWorkspaceRoot();
  const diskContent = !needsConversion && file.byteIdentity?.hasBom ? `\ufeff${content}` : content;
  const request = ++fileSaveRequest;
  fileSaving.set(true);
  try {
    await runStep(async () => {
      let expectedHash: string | null = null;
      if (!options.force) {
        expectedHash = file.byteIdentity?.sha256 ?? await contentHash(file.content);
        if (ticket !== openTicket || workspaceKey !== currentWorkspaceKey()) return;
        if (expectedHash === null) {
          // Without a digest the host cannot check the disk copy; ask rather than overwrite.
          saveConflict.set(file.path);
          return;
        }
      }
      try {
        await invokeCommand<unknown>("write_file_content", {
          workspaceId,
          workspacePath,
          filePath: file.path,
          content: diskContent,
          ...(expectedHash !== null ? { expectedHash } : {}),
        }, toolFleetRoute());
      } catch (error) {
        if (isFileConflict(error)) {
          if (ticket === openTicket && workspaceKey === currentWorkspaceKey()) saveConflict.set(file.path);
          return;
        }
        throw error;
      }
      if (workspaceKey !== currentWorkspaceKey() || request !== fileSaveRequest) return;
      const version = await readDiskVersion(workspaceId, file.path).catch(() => null);
      const savedHash = !needsConversion && file.byteIdentity ? await contentHash(diskContent) : null;
      if (workspaceKey !== currentWorkspaceKey() || request !== fileSaveRequest) return;
      const byteIdentity = savedHash && file.byteIdentity ? { ...file.byteIdentity, sha256: savedHash } : undefined;
      saveConflict.set(null);
      setChangedOnDisk(file.path, null);
      diskVersions.set(file.path, version);
      const current = openFile();
      if (current?.path === file.path && current.kind === file.kind) {
        if (needsConversion || (file.byteIdentity && !byteIdentity)) setActiveFileEditorOptions({ encoding: undefined });
        openFile.set({ ...current, content: byteIdentity ? content : diskContent, byteIdentity });
        // Keep edits typed while the checked write was in flight.
        if (editingContent() === content) editingContent.set(byteIdentity ? content : diskContent);
      } else if (openFilePaths().includes(file.path)) {
        if (needsConversion || (file.byteIdentity && !byteIdentity)) {
          editorOptionsByPath.update(current => ({ ...current, [file.path]: { ...current[file.path], encoding: undefined } }));
        }
        const parked = drafts()[file.path];
        if (parked) setDraft(file.path, parked.text === content ? null : {
          ...parked, base: byteIdentity ? content : diskContent, byteIdentity, version,
        });
      }
      void loadGitStatus();
    });
  } finally {
    if (request === fileSaveRequest) fileSaving.set(false);
  }
}

export function cancelSaveConflict(): void {
  saveConflict.set(null);
}

export function cancelEncodingSave(): void {
  confirmingEncodingSave.set(null);
}

/** Closes a tab, asking first when it holds unsaved text. */
export function requestCloseTab(path: string): void {
  if (isDirtyPath(path)) {
    confirmingCloseTab.set(path);
    return;
  }
  closeTab(path);
}

export function cancelCloseTab(): void {
  confirmingCloseTab.set(null);
}

/** Saves the active dirty tab, then closes it once the save went through. */
export async function saveAndCloseTab(path: string, options?: { convertEncoding?: boolean }): Promise<void> {
  if (openFile()?.path !== path) return;
  const scope = currentWorkspaceKey();
  await saveOpenPdfReviews(path);
  if (currentWorkspaceKey() !== scope || openFile()?.path !== path) return;
  await saveEditedFile(options);
  if (currentWorkspaceKey() === scope && openFile()?.path === path && !isDirtyPath(path) && saveConflict() !== path) closeTab(path);
}

export async function saveOpenPdfReviews(path = openFile()?.path): Promise<void> {
  if (!path) return;
  await Promise.all(Object.values(editorOptionsByPath()[path]?.pdfReviews ?? {}).map(async review => {
    review.commitDraft();
    await review.save();
  }));
}

/** Closes a tab and drops whatever unsaved text it held. */
export function closeTab(path: string): void {
  if (confirmingCloseTab() === path) confirmingCloseTab.set(null);
  const tabs = openFilePaths();
  const index = tabs.indexOf(path);
  const remaining = tabs.filter(item => item !== path);
  openFilePaths.set(remaining);
  invalidateMarkdownMediaIndex();
  editorOptionsByPath.update(current => {
    if (!current[path]) return current;
    const next = { ...current };
    delete next[path];
    return next;
  });
  setDraft(path, null);
  setChangedOnDisk(path, null);
  if (saveConflict() === path) saveConflict.set(null);
  if (confirmingEncodingSave() === path) confirmingEncodingSave.set(null);
  diskVersions.delete(path);
  if (openFile()?.path === path) {
    editingContent.set(null);
    const nextPath = remaining[Math.max(0, index - 1)] ?? remaining[0] ?? null;
    if (nextPath) {
      void openFileAt(nextPath);
    } else {
      openFileTicketBump();
      if (selectedPath() === path) selectedPath.set(null);
      openFile.set(null);
    }
  }
}

/** Closes every other tab, keeping the ones with unsaved text. */
export function closeOtherTabs(path: string): void {
  for (const tab of openFilePaths()) {
    if (tab !== path && !isDirtyPath(tab)) closeTab(tab);
  }
}

function openFileTicketBump(): void {
  openTicket += 1;
}

// ── Per-workspace tabs ──────────────────────────────────────────────────────

interface WorkspaceFilesSnapshot {
  tabs: string[];
  drafts: Record<string, FileDraft>;
  active: string | null;
  versions: Array<[string, DiskVersion | null]>;
  editorOptions: Record<string, FileEditorOptions>;
}

/** Tabs and drafts of the workspaces that are not active, restored on return. */
const workspaceSnapshots = new Map<string, WorkspaceFilesSnapshot>();
let snapshotKey: string | null = null;

function currentWorkspaceKey(): string | null {
  const id = activeWorkspaceId();
  return id ? `${currentDeviceScopeKey()}::${id}` : null;
}

function rememberWorkspaceKey(): void {
  if (snapshotKey === null) snapshotKey = currentWorkspaceKey();
}

// ── Live updates: file watching and status polling ───────────────────────────

export type FileWatchState =
  | { kind: "idle" }
  | { kind: "live" }
  | { kind: "unsupported" }
  | { kind: "failed"; message: string; hint?: string | null };

/** Whether disk changes reach this surface, and why not. */
export const fileWatchState = signal<FileWatchState>({ kind: "idle" });

interface WatchedRoot {
  key: string;
  deviceId: string;
  workspaceId: string;
  root: string;
  /** Directories opened outside `root` through breadcrumb navigation (#4127). */
  stray: string[];
}

let watchedRoot: WatchedRoot | null = null;
let watchListenersInstalled = false;
const pendingDirectories = new Set<string>();
const pendingFiles = new Map<string, "modify" | "remove">();
/** Files created since the last flush: media an open document cached as an error may recover (#4368 review). */
const pendingCreates = new Set<string>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let pendingStructureChange = false;
const workspaceChangeSubscribers = new Set<(structureChanged: boolean) => void>();

/** Hears a coalesced batch of disk changes under the active workspace (Git status, …). */
export function subscribeWorkspaceFileChanges(handler: (structureChanged: boolean) => void): () => void {
  workspaceChangeSubscribers.add(handler);
  return () => {
    workspaceChangeSubscribers.delete(handler);
  };
}

const directoryChangeSubscribers = new Set<(directories: readonly string[]) => void>();

/**
 * Hears which directories gained, lost or renamed an entry, those the tree has
 * not listed included: from the watcher, and from a refresh after an own change.
 */
export function subscribeDirectoryChanges(handler: (directories: readonly string[]) => void): () => void {
  directoryChangeSubscribers.add(handler);
  return () => {
    directoryChangeSubscribers.delete(handler);
  };
}

interface FsEventRecord {
  path?: unknown;
  kind?: unknown;
  from?: unknown;
}

function isUnderRoot(path: string, root: string): boolean {
  return isPathAtOrUnder(path, root, activeIsRemote());
}

function handleFileSystemEvents(payload: unknown): void {
  const root = activeWorkspaceRoot();
  const events = (Array.isArray(payload) ? payload : [payload]) as FsEventRecord[];
  let relevant = false;
  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    const kind = String(event.kind ?? "");
    const paths = [event.path, kind === "rename" ? event.from : undefined].filter(
      (value): value is string => typeof value === "string" && value.length > 0,
    );
    for (const path of paths) {
      // Breadcrumb navigation reaches outside the workspace root, so an event
      // counts when it touches the root or a file the document pane shows
      // there (#4127): a watched directory of a shown document still refreshes.
      if (root && !isUnderRoot(path, root) && !shownFileIs(path)) continue;
      relevant = true;
      if (kind === "create" || kind === "remove" || kind === "rename") pendingStructureChange = true;
      pendingDirectories.add(parentOf(path));
      if (kind !== "create") {
        pendingFiles.set(path, kind === "remove" || (kind === "rename" && path === event.from) ? "remove" : "modify");
      } else {
        // A created file has no disk text to sync, but it may be media an open
        // document already cached as an error: an image recreated after a delete
        // must recover (#4368 review).
        pendingCreates.add(path);
      }
    }
  }
  if (!relevant) return;
  if (flushTimer !== null) clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushFileSystemChanges();
  }, 150);
}

async function flushFileSystemChanges(): Promise<void> {
  const structureChanged = pendingStructureChange;
  pendingStructureChange = false;
  const directories = [...pendingDirectories];
  const files = [...pendingFiles.entries()];
  const creates = [...pendingCreates];
  pendingDirectories.clear();
  pendingFiles.clear();
  pendingCreates.clear();
  // Only directories the tree already shows; all of them in one cache write.
  const loaded = dirChildren();
  void loadDirectories(directories.filter(directory => loaded[directory] !== undefined));
  void loadGitStatus({ quiet: true });
  // A created file recovers the media cache error an open document recorded for
  // it (#4368 review): an image recreated after a delete must render again.
  invalidateMarkdownMediaForChangedFiles([...files.map(([path]) => path), ...creates]);
  if (structureChanged) for (const handler of [...directoryChangeSubscribers]) handler(directories);
  for (const handler of [...workspaceChangeSubscribers]) {
    try {
      handler(structureChanged);
    } catch (error) {
      console.error("file change subscriber failed", error);
    }
  }
  const workspaceId = activeWorkspaceId();
  if (!workspaceId) return;
  for (const [path, change] of files) {
    if (!openFilePaths().includes(path)) continue;
    await syncOpenFileFromDisk(workspaceId, path, change);
  }
}

/**
 * Drops the cached media bytes of images a disk change touched, so an open
 * preview shows the new file instead of the bytes it cached at open (#4127).
 *
 * A change invalidates directly by event path (#4368 review): every cache
 * entry that resolves to the changed path goes, whichever open document owns
 * it — a background tab's media cache goes stale exactly like the active
 * tab's, and the tab switched back to re-reads the new bytes. The wake stays
 * fine-grained through the candidate index: only mounted views whose document
 * references the changed path (plus the views that read files themselves)
 * re-read, so a change no open document's media resolves to costs nothing.
 */
function invalidateMarkdownMediaForChangedFiles(changedPaths: readonly string[]): void {
  for (const path of changedPaths) {
    const shown = markdownMediaIndex().byPath.get(path);
    if (shown && shown.length > 0) invalidateMarkdownMediaCache(path);
  }
}

/** The markdown texts of every open tab: the active draft or the tab's own content. */
function markdownTextOf(documentPath: string): string | null {
  if (openFile()?.path === documentPath) return editingContent() ?? openFile()?.content ?? null;
  const draft = drafts()[documentPath];
  if (draft) return draft.text;
  const file = openFile();
  if (file?.path === documentPath) return file.content;
  return null;
}

interface MarkdownMediaIndex {
  /** The workspace paths every open document's media resolves to, each once. */
  candidates: string[];
  /** The documents that reference a candidate, by candidate path. */
  byPath: Map<string, string[]>;
}

let mediaIndex: MarkdownMediaIndex = { candidates: [], byPath: new Map() };
let mediaIndexDirty = true;

/**
 * The media paths of every open Markdown document (#4368 review). Background
 * tabs must count too: their images resolve through the same shared cache, so
 * their entries go stale exactly like the active tab's. Recomputed on demand
 * after any change to the open tabs or their texts.
 */
function markdownMediaIndex(): MarkdownMediaIndex {
  if (!mediaIndexDirty) return mediaIndex;
  mediaIndexDirty = false;
  const candidates: string[] = [];
  const byPath = new Map<string, string[]>();
  for (const documentPath of openFilePaths()) {
    if (previewKindOf(documentPath) !== "markdown") continue;
    const markdown = markdownTextOf(documentPath);
    if (markdown === null) continue;
    for (const candidate of markdownMediaPathsIn(markdown, documentPath)) {
      if (!candidates.includes(candidate)) candidates.push(candidate);
      const documents = byPath.get(candidate);
      if (documents) documents.push(documentPath);
      else byPath.set(candidate, [documentPath]);
    }
  }
  mediaIndex = { candidates, byPath };
  return mediaIndex;
}

function invalidateMarkdownMediaIndex(): void {
  mediaIndexDirty = true;
}

/**
 * The workspace paths one Markdown document's embedded images and media
 * resolve to: Markdown images, `<img>`, and the `<video>`/`<audio>` (or
 * `<source>`) blocks the renderer supports — quoted or unquoted attributes
 * included, the same parsing the renderer does (#4368 review).
 */
function markdownMediaPathsIn(markdown: string, documentPath: string): string[] {
  const paths: string[] = [];
  const visit = (src: string) => {
    if (!src) return;
    const target = resolveMarkdownMediaTarget(src, { documentPath });
    if (target.kind === "workspace") {
      for (const candidate of target.paths) {
        if (!paths.includes(candidate)) paths.push(candidate);
      }
    }
  };
  for (const match of markdown.matchAll(/!\[[^\]]*]\(([^)\s]+)/g)) visit(match[1] ?? "");
  for (const match of markdown.matchAll(/<(?:img|video|audio)\b[^>]*?\bsrc\s*=\s*["']?([^\s"'>]+)/gi)) visit(match[1] ?? "");
  // A `<video>`/`<audio>` block can point at its media through a `<source>`
  // child instead of its own `src`; the renderer reads that too.
  for (const match of markdown.matchAll(/<(video|audio)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    const payload = parseMediaElementBlock(match[0]);
    if (payload) visit(payload.src);
  }
  return paths;
}

/**
 * True when a watcher event path is shown by the document pane outside the
 * workspace root: an open tab (breadcrumb navigation reaches past the root),
 * or a file embedded in one of its open Markdown documents — a Markdown
 * image's parent directory counts, so watching that one directory (the
 * registration a stray open makes) still covers the image.
 */
function shownFileIs(path: string): boolean {
  if (openFilePaths().includes(path)) return true;
  for (const candidate of markdownMediaIndex().candidates) {
    if (candidate === path || parentOf(candidate) === path) return true;
  }
  return false;
}

/**
 * Brings one open file in line with its disk copy: a clean active file reloads
 * in place, a file with unsaved text is flagged so the user chooses.
 */
async function syncOpenFileFromDisk(workspaceId: string, path: string, change: "modify" | "remove"): Promise<void> {
  const active = openFile()?.path === path ? openFile() : null;
  if (!active) {
    if (drafts()[path]) setChangedOnDisk(path, change === "remove" ? "deleted" : "modified");
    return;
  }
  if (!EDITABLE_VIEW_KINDS.has(active.kind)) return;
  const ticket = openTicket;
  let result: Awaited<ReturnType<typeof readEditorText>>;
  try {
    result = await readEditorText(workspaceId, path, active.byteIdentity?.encoding);
  } catch (error) {
    if (openFile() !== active || ticket !== openTicket) return;
    if (!editorReadTooLarge(error)) {
      setChangedOnDisk(path, change === "remove" || isWorkspaceFileMissing(error) ? "deleted" : "modified");
    } else if (hasUnsavedEdit()) {
      setChangedOnDisk(path, "modified");
    } else {
      editingContent.set(null);
      setChangedOnDisk(path, null);
      openFile.set({ path, name: active.name, kind: "binary", language: "", content: "",
        large: true, note: encodingErrorMessage(error) });
    }
    return;
  }
  const current = openFile();
  if (!result || current !== active || ticket !== openTicket) return;
  const { snapshot, version } = result;
  if (sameDiskText(snapshot.content, current.content) && snapshot.byteIdentity?.sha256 === current.byteIdentity?.sha256) return;
  if (hasUnsavedEdit()) {
    setChangedOnDisk(path, "modified");
    return;
  }
  diskVersions.set(path, version);
  openFile.set({ ...current, ...snapshot });
  if (editingContent() !== null) editingContent.set(snapshot.content);
  // The document text changed: a Markdown tab's embedded media index follows it.
  invalidateMarkdownMediaIndex();
}

const EDITABLE_VIEW_KINDS = new Set<PreviewKind>(["code", "markdown", "text"]);

function installWatchListeners(): void {
  if (watchListenersInstalled) return;
  watchListenersInstalled = true;
  listenEvent<unknown>("file-system-changed", (payload, meta) => {
    if (fleetActive() && meta.origin && meta.origin !== currentDeviceScopeKey()) return;
    handleFileSystemEvents(payload);
  });
  listenEvent<unknown>("file-watch-status-changed", (payload, meta) => {
    if (fleetActive() && meta.origin && meta.origin !== currentDeviceScopeKey()) return;
    const status = (payload ?? {}) as { healthy?: unknown; failure?: { detail?: unknown; hint?: unknown } | null };
    if (status.healthy === false) {
      fileWatchState.set({
        kind: "failed",
        message: typeof status.failure?.detail === "string" ? status.failure.detail : "",
        hint: typeof status.failure?.hint === "string" ? status.failure.hint : null,
      });
    } else if (status.healthy === true && watchedRoot && fileWatchState().kind === "failed") {
      fileWatchState.set({ kind: "live" });
    }
  });
}

/**
 * The directories of open files the breadcrumb reached outside the active
 * workspace root, where the root watcher says nothing (#4127): the document
 * pane keeps live-reloading a file it shows wherever it lives. Non-recursive
 * (one folder per document), so browsing past the root never watches a user
 * directory tree.
 *
 * The media directories count too (#4368 review): a document outside the root
 * can reference `./assets/photo.png` or `../images/photo.png`, and the root
 * watcher never sees those directories — the image would stay stale. Each
 * media path outside the root contributes its own directory.
 */
function strayWatchDirectories(): string[] {
  const root = activeWorkspaceRoot();
  const directories: string[] = [];
  const consider = (path: string) => {
    if (root && isPathAtOrUnder(path, root, activeIsRemote())) return;
    const directory = dirnameOfPath(path, activeIsRemote());
    if (!directory || directories.includes(directory)) return;
    directories.push(directory);
  };
  for (const path of openFilePaths()) consider(path);
  for (const candidate of markdownMediaIndex().candidates) consider(candidate);
  return directories;
}

/**
 * Registers the host watcher on the active workspace root, the way the desktop
 * explorer does, plus the directories of files opened outside it. A remote
 * workspace has no watcher on the host, so the state says so (the explorer
 * shows it); the backend keeps its Git status live (`git://status-changed`)
 * with one poll for all clients.
 *
 * The registration is incremental (#4368 review): only directories that were
 * removed are stopped, only directories that were added are started, and
 * unchanged registrations stay. A full stop-all/start-all let a `start` land
 * before the matching `stop` — the backend removes per path, so the root could
 * end up unwatched while the UI still said "live". A path that moves between
 * watched roots (same device, same workspace) is stopped and then re-started
 * in that order, serialized, so the backend never sees the start first.
 */
export function ensureWorkspaceWatch(): void {
  installWatchListeners();
  const ws = activeWorkspace();
  if (!ws) return;
  const remote = isRemoteWorkspace(ws);
  const deviceKey = currentDeviceScopeKey();
  const deviceId = fleetActive() && deviceKey !== "local" ? deviceKey : "";
  const stray = remote ? [] : strayWatchDirectories();
  const key = `${deviceKey}::${ws.id}::${ws.rootPath}::${stray.join("\n")}`;
  if (watchedRoot?.key === key) return;
  const previous = watchedRoot;
  watchedRoot = { key, deviceId, workspaceId: ws.id, root: ws.rootPath, stray };
  const previousStray = new Set(previous?.stray ?? []);
  const stopped: string[] = [];
  const started: string[] = [];
  if (previous && previous.workspaceId === ws.id) {
    // Same workspace: stop only what left, start only what arrived, and keep
    // the registrations both sets share. A path in both (the root moving from
    // one stray set to another is impossible here; the root path itself can
    // only change with the workspace, which takes the full path below).
    const keepRoot = previous.root === ws.rootPath;
    for (const path of keepRoot ? [...previous.stray] : [previous.root, ...previous.stray]) {
      if (keepRoot && path === ws.rootPath) continue;
      if (keepRoot && !previousStray.has(path) && stray.includes(path)) continue;
      stopped.push(path);
    }
    const kept = new Set(stopped);
    if (keepRoot) {
      if (!kept.has(ws.rootPath)) started.push(ws.rootPath);
      for (const path of stray) if (!kept.has(path)) started.push(path);
    } else {
      started.push(ws.rootPath, ...stray.filter(path => !kept.has(path)));
    }
    void settleStrayWatchChanges(stopped, started, ws.id, routeFor(deviceId), key);
    return;
  }
  if (previous) {
    // Route `stop_file_watch` explicitly to the device that owns the previous
    // watched root so switching devices never tears down a watch on the new device.
    const stopTarget = fleetActive() && previous.deviceId ? { target: previous.deviceId } : undefined;
    for (const path of [previous.root, ...previous.stray]) {
      void invokeCommand<unknown>(
        "stop_file_watch",
        { workspaceId: previous.workspaceId, path },
        stopTarget,
      ).catch(() => undefined);
    }
  }
  if (remote) {
    fileWatchState.set({ kind: "unsupported" });
    return;
  }
  fileWatchState.set({ kind: "idle" });
  const route = toolFleetRoute(deviceId);
  const registrations: Array<Promise<unknown>> = [
    invokeCommand<unknown>("start_file_watch", { workspaceId: ws.id, path: ws.rootPath, recursive: true }, route),
    ...stray.map(path => invokeCommand<unknown>("start_file_watch", { workspaceId: ws.id, path, recursive: false }, route)),
  ];
  void Promise.all(registrations)
    .then(() => {
      if (watchedRoot?.key === key) fileWatchState.set({ kind: "live" });
    })
    .catch(error => {
      if (watchedRoot?.key !== key) return;
      fileWatchState.set({ kind: "failed", message: errorMessageOf(error) });
    });
}

function routeFor(deviceId: string): InvokeCommandOptions | undefined {
  return toolFleetRoute(deviceId);
}

/**
 * Stops the retired directories and starts the new ones for a watch set that
 * changed within one workspace, in that order: the backend removes a path's
 * registration on `unwatch_path`, so a start landing before its stop would
 * leave the path unwatched while the UI still said "live" (#4368 review).
 */
async function settleStrayWatchChanges(
  stopped: readonly string[],
  started: readonly string[],
  workspaceId: string,
  route: InvokeCommandOptions | undefined,
  key: string,
): Promise<void> {
  fileWatchState.set({ kind: "idle" });
  try {
    for (const path of stopped) {
      await invokeCommand<unknown>("stop_file_watch", { workspaceId, path }, route).catch(() => undefined);
    }
    const registrations: Array<Promise<unknown>> = [];
    for (const path of started) {
      registrations.push(invokeCommand<unknown>("start_file_watch", { workspaceId, path, recursive: false }, route));
    }
    await Promise.all(registrations);
    if (watchedRoot?.key === key) fileWatchState.set({ kind: "live" });
  } catch (error) {
    if (watchedRoot?.key !== key) return;
    fileWatchState.set({ kind: "failed", message: errorMessageOf(error) });
  }
}

/** Re-registers every watched root after the user fixed what stopped the watcher. */
export async function retryFileWatch(): Promise<void> {
  const key = watchedRoot?.key;
  try {
    await invokeCommand<unknown>("retry_file_watch", {}, toolFleetRoute(watchedRoot?.deviceId ?? ""));
    if (key && watchedRoot?.key === key) fileWatchState.set({ kind: "live" });
  } catch (error) {
    if (key && watchedRoot?.key === key) {
      fileWatchState.set({ kind: "failed", message: errorMessageOf(error) });
    }
  }
}

/**
 * The Files scene's lease on live Git decorations. The host publishes every
 * status change (`git://status-changed`), so the tree never polls; a host
 * without it keeps the status read when the workspace opens.
 */
export function holdFilesStatusWatch(): () => void {
  let lastAppliedRevision = -1;
  let lastAppliedScope = "";
  return holdGitStatusLive(change => {
    const scope = currentWorkspaceKey() ?? "";
    if (change.workspaceId !== activeWorkspaceId()) return;
    if (change.deviceId && change.deviceId !== currentDeviceScopeKey()) return;
    if (scope === lastAppliedScope && change.revision <= lastAppliedRevision) return;
    lastAppliedScope = scope;
    lastAppliedRevision = change.revision;
    gitStatus.set(change.status ?? null);
  });
}

const MAX_WORKSPACE_SNAPSHOTS = 4;

onWorkspaceChanged(() => {
  // Park the leaving workspace's tabs and drafts; they come back with it.
  stashActiveDraft();
  if (snapshotKey && (openFilePaths().length > 0 || Object.keys(drafts()).length > 0)) {
    if (workspaceSnapshots.has(snapshotKey)) workspaceSnapshots.delete(snapshotKey);
    workspaceSnapshots.set(snapshotKey, {
      tabs: openFilePaths(),
      drafts: drafts(),
      active: openFile()?.path ?? null,
      versions: [...diskVersions.entries()],
      editorOptions: editorOptionsByPath(),
    });
    while (workspaceSnapshots.size > MAX_WORKSPACE_SNAPSHOTS) {
      const oldest = workspaceSnapshots.keys().next().value;
      if (oldest === undefined) break;
      workspaceSnapshots.delete(oldest);
    }
  }
  openTicket += 1;
  diskVersions.clear();
  openFilePaths.set([]);
  invalidateMarkdownMediaIndex();
  editorOptionsByPath.set({});
  drafts.set({});
  changedOnDisk.set({});
  saveConflict.set(null);
  confirmingCloseTab.set(null);
  confirmingEncodingSave.set(null);
  dirChildren.set({});
  directoryChains.set({});
  expandedDirs.set([]);
  selectedPath.set(null);
  openFile.set(null);
  editingContent.set(null);
  fileSaving.set(false);
  pendingEdit.set(null);
  gitStatus.set(null);
  gitListOpen.set(false);
  setFileSearchQuery("");
  searchMode.set("name");
  snapshotKey = currentWorkspaceKey();
  const restored = snapshotKey ? workspaceSnapshots.get(snapshotKey) : undefined;
  if (snapshotKey && restored) {
    workspaceSnapshots.delete(snapshotKey);
    openFilePaths.set(restored.tabs);
    invalidateMarkdownMediaIndex();
    editorOptionsByPath.set(restored.editorOptions);
    drafts.set(restored.drafts);
    for (const [path, version] of restored.versions) diskVersions.set(path, version);
    if (restored.active) void openFileAt(restored.active);
  }
  if (watchedRoot) ensureWorkspaceWatch();
});
