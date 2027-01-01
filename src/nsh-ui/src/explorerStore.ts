// What the Files explorer adds to the plain tree: single-child folders on one
// row, the outline of the open file, and search results as a tree. The hosts
// compute the chains, symbols and trees; this store keeps their answers and
// what is folded.
import { cleanup, computed, effect, signal, Storage, untracked } from "nsh";
import type { TreeItem } from "nsh/base";
import {
  toolDeviceScopeKey, toolScopeSignature, toolWorkspaceId, toolWorkspaceRoot,
} from "./auxScope";
import { entryDeviceId, invokeCommand, invokeLocalOwnerCommand } from "./bridge";
import {
  dirChildren,
  directoryChains,
  editingContent,
  expandedDirs,
  LARGE_FILE_BYTES,
  loadDirectories,
  openFile,
  pinDirectoryRoute,
  refreshDirectory,
  searchResults,
  subscribeDirectoryChanges,
  type SearchHit,
} from "./fileStore";
import { basename } from "./format";
import { isCommandUnavailable } from "./hostCommands";
import { localizeHostError, tr } from "./i18n";

// ── Preferences ─────────────────────────────────────────────────────────────

const STORAGE_KEY = "openbitfun.nsh.explorer.v1";
export const OUTLINE_DEFAULT_ROWS = 10;
export const OUTLINE_MIN_ROWS = 3;

/** Folders whose only entry is a folder share a row with it. */
export const compactFolders = signal(true);
export const searchView = signal<"tree" | "list">("tree");
export const outlineOpen = signal(false);
/** Height of the open outline's list in points; 0 until the user drags it. */
export const outlineHeight = signal(0);
let preferencesLoaded = false;

export async function loadExplorerPreferences(): Promise<void> {
  if (preferencesLoaded) return;
  preferencesLoaded = true;
  try {
    const doc = JSON.parse(await Storage.getItem(STORAGE_KEY) ?? "{}") as Record<string, unknown>;
    if (typeof doc.compactFolders === "boolean") compactFolders.set(doc.compactFolders);
    if (doc.searchView === "tree" || doc.searchView === "list") searchView.set(doc.searchView);
    if (typeof doc.outlineOpen === "boolean") outlineOpen.set(doc.outlineOpen);
    if (typeof doc.outlineHeight === "number" && doc.outlineHeight > 0) outlineHeight.set(doc.outlineHeight);
  } catch {
    // Unreadable preferences keep the defaults.
  }
}

function savePreferences(): void {
  preferencesLoaded = true;
  void Storage.setItem(STORAGE_KEY, JSON.stringify({
    compactFolders: compactFolders(),
    searchView: searchView(),
    outlineOpen: outlineOpen(),
    outlineHeight: outlineHeight(),
  })).catch(() => undefined);
}

export function setCompactFolders(on: boolean): void {
  compactFolders.set(on);
  savePreferences();
}

export function setSearchView(view: "tree" | "list"): void {
  searchView.set(view);
  savePreferences();
}

export function setOutlineOpen(open: boolean): void {
  outlineOpen.set(open);
  savePreferences();
}

/** `done` ends a drag: only then is the height worth writing. */
export function setOutlineHeight(height: number, done = false): void {
  outlineHeight.set(height);
  if (done) savePreferences();
}

// ── Single-child folders ────────────────────────────────────────────────────

/** Paths per request; the host refuses more than 500. */
const CHAIN_BATCH = 400;
/** The host stops a chain here, so its last folder may have an only child. */
const CHAIN_LIMIT = 32;

/** The device whose host cannot report chains, so the menu can say why. */
const chainsUnsupportedOn = signal<string | null>(null);
export const compactFoldersUnsupported = computed(() => chainsUnsupportedOn() === toolDeviceScopeKey());

const activeChains = computed(() => compactFolders() ? directoryChains() : {});

// Identical paths on two devices must never share pending reads. A late reply
// releases only the reads of the scope it was issued in.
const directoryReads = computed(() => ({
  scope: toolScopeSignature(),
  probing: new Set<string>(),
  probeAgain: new Set<string>(),
  loadingFolders: new Set<string>(),
  /** The listing a disagreeing chain was last read for, so one answer cannot loop. */
  probedListing: new Map<string, unknown>(),
}));

interface CompactedFolders {
  /** The first folder of a shared row, by the row's own (deepest) folder. */
  head: ReadonlyMap<string, string>;
  /** The row's folder, by every folder that shares the row. */
  row: ReadonlyMap<string, string>;
}

/** The rows several folders share, among those the tree has read. */
const compacted = computed<CompactedFolders>(() => {
  const head = new Map<string, string>();
  const row = new Map<string, string>();
  const known = activeChains();
  const listed = dirChildren();
  const visit = (directory: string) => {
    for (const entry of listed[directory] ?? []) {
      if (!entry.isDirectory) continue;
      const chain = known[entry.path] ?? [];
      const deepest = chain[chain.length - 1] ?? entry.path;
      if (chain.length > 0) {
        head.set(deepest, entry.path);
        for (const member of [entry.path, ...chain]) row.set(member, deepest);
      }
      visit(deepest);
    }
  };
  visit(toolWorkspaceRoot());
  return { head, row };
});

/** The tree row that stands for `path`: itself, or the folder it shares a row with. */
export function explorerRowOf(path: string): string {
  return compacted().row.get(path) ?? path;
}

/** Every folder a row stands for, outermost first. */
export function foldersOfRow(path: string): readonly string[] {
  const head = compacted().head.get(path);
  return head === undefined ? [path] : [head, ...(activeChains()[head] ?? [])];
}

export function explorerTreeItems(placeholder: (directory: string) => TreeItem): TreeItem[] {
  const listed = dirChildren();
  const known = activeChains();
  const build = (directory: string): TreeItem[] =>
    (listed[directory] ?? []).map(entry => {
      if (!entry.isDirectory) return { id: entry.path, label: basename(entry.path) || entry.path };
      const chain = known[entry.path] ?? [];
      const id = chain[chain.length - 1] ?? entry.path;
      return {
        id,
        label: [entry.path, ...chain].map(path => basename(path) || path).join("/"),
        expandable: true,
        children: listed[id] ? build(id) : [placeholder(id)],
      };
    });
  return build(toolWorkspaceRoot());
}

/** Reads the chains of `directories` and applies them once. */
async function probeChains(directories: readonly string[]): Promise<void> {
  const workspaceId = toolWorkspaceId();
  const reads = directoryReads();
  const { probing, probeAgain } = reads;
  const device = toolDeviceScopeKey();
  const wanted = directories.filter(directory => {
    if (!probing.has(directory)) return true;
    probeAgain.add(directory);
    return false;
  });
  if (!workspaceId || wanted.length === 0) return;
  const route = pinDirectoryRoute();
  for (const directory of wanted) probing.add(directory);
  const found: Record<string, readonly string[]> = {};
  try {
    for (let at = 0; at < wanted.length; at += CHAIN_BATCH) {
      const paths = wanted.slice(at, at + CHAIN_BATCH);
      // A failure means plain rows, never a wrong tree.
      for (const path of paths) found[path] = [];
      const reply = await invokeCommand<{ path: string; directories: string[] }[]>(
        "get_directory_chains", { workspaceId, paths }, route);
      if (!route.isCurrent() || directoryReads() !== reads) return;
      for (const chain of Array.isArray(reply) ? reply : []) {
        if (typeof chain?.path === "string" && Array.isArray(chain.directories)) found[chain.path] = chain.directories;
      }
    }
  } catch (error) {
    if (!route.isCurrent() || directoryReads() !== reads) return;
    if (isCommandUnavailable(error, "get_directory_chains")) chainsUnsupportedOn.set(device);
    else console.warn("Failed to read directory chains", error);
  } finally {
    for (const directory of wanted) probing.delete(directory);
  }
  const current = directoryChains();
  const changed = Object.entries(found).filter(([path, chain]) =>
    current[path] === undefined || current[path].join("\0") !== chain.join("\0"));
  if (changed.length > 0) {
    directoryChains.set({ ...current, ...Object.fromEntries(changed) });
    keepExpanded(changed.map(([path]) => path));
  }
  const again = wanted.filter(directory => probeAgain.delete(directory));
  if (again.length > 0) void probeChains(again);
}

/** A folder that was open before it shared a row stays open as that row. */
function keepExpanded(heads: readonly string[]): void {
  const known = activeChains();
  const open = new Set(expandedDirs());
  for (const head of heads) {
    const chain = known[head] ?? [];
    if (chain.length === 0 || !open.has(head)) continue;
    for (const directory of chain) open.add(directory);
  }
  if (open.size > expandedDirs().length) expandedDirs.set([...open]);
}

/** Whether a listing disagrees with the chain that runs through it. */
function chainIsStale(head: string, chain: readonly string[]): boolean {
  const listed = dirChildren();
  const { probedListing } = directoryReads();
  return [head, ...chain].some((directory, index) => {
    const entries = listed[directory];
    if (!entries || index >= CHAIN_LIMIT) return false;
    const only = entries.length === 1 && entries[0]!.isDirectory ? entries[0]!.path : undefined;
    if (only === chain[index] || probedListing.get(directory) === entries) return false;
    probedListing.set(directory, entries);
    return true;
  });
}

/** Opens every folder of a row; the folder it shows is read again if it was read before. */
export function openExplorerRow(row: string): void {
  const read = dirChildren()[row] !== undefined;
  expandedDirs.set([...new Set([...expandedDirs(), ...foldersOfRow(row)])]);
  if (read) void loadDirectories([row]);
}

/** Closes the rows of `folders` and leaves what is open below them. */
export function closeExplorerRows(folders: readonly string[]): void {
  const closed = new Set(folders.flatMap(foldersOfRow));
  expandedDirs.set(expandedDirs().filter(directory => !closed.has(directory)));
}

/** Reads the folders of the tree, and their chains, while the explorer is mounted. */
export function watchDirectoryChains(): void {
  // Any open row whose folder was never read: opened by the user, or shown on
  // its own only now that its chain split or folders stopped sharing rows.
  effect(() => {
    const listed = dirChildren();
    const { loadingFolders } = directoryReads();
    const open = new Set(expandedDirs());
    const unread = Object.values(listed).flat()
      .filter(entry => entry.isDirectory)
      .map(entry => explorerRowOf(entry.path))
      .filter(row => open.has(row) && !listed[row] && !loadingFolders.has(row));
    if (unread.length === 0) return;
    for (const row of unread) loadingFolders.add(row);
    void untracked(() => loadDirectories(unread)).finally(() => { for (const row of unread) loadingFolders.delete(row); });
  });
  effect(() => {
    if (!compactFolders() || compactFoldersUnsupported()) return;
    const { probing } = directoryReads();
    const known = activeChains();
    const wanted: string[] = [];
    for (const entries of Object.values(dirChildren())) {
      for (const entry of entries) {
        if (!entry.isDirectory) continue;
        const chain = known[entry.path];
        if (chain === undefined ? !probing.has(entry.path) : chainIsStale(entry.path, chain)) wanted.push(entry.path);
      }
    }
    if (wanted.length > 0) untracked(() => void probeChains(wanted));
  });
  // A folder inside a chain is never listed, so a change in it is only heard here.
  cleanup(subscribeDirectoryChanges(directories => {
    if (!compactFolders() || compactFoldersUnsupported()) return;
    const touched = new Set(directories);
    const affected = Object.entries(activeChains())
      .filter(([head, chain]) => touched.has(head) || chain.some(directory => touched.has(directory)))
      .map(([head]) => head);
    if (affected.length > 0) void probeChains(affected);
  }));
}

/** Refresh: reads the root again, and every chain, whose folders no listing covers. */
export async function refreshExplorer(): Promise<void> {
  chainsUnsupportedOn.set(null);
  const route = pinDirectoryRoute();
  const reads = directoryReads();
  const known = Object.keys(activeChains());
  await refreshDirectory(toolWorkspaceRoot());
  if (known.length > 0 && route.isCurrent() && reads === directoryReads()) await probeChains(known);
}

// ── Outline ─────────────────────────────────────────────────────────────────

export type OutlineSymbolKind = "function" | "method" | "type" | "module" | "variable" | "heading" | "section";

export interface OutlineSymbol {
  name: string;
  kind: OutlineSymbolKind;
  /** From 1. */
  line: number;
  depth: number;
  container?: string;
}

/** Typing pauses this long before the outline is read again. */
const OUTLINE_DELAY_MS = 300;
/** Files whose folded symbols are remembered. */
const OUTLINE_MEMORY = 50;

interface OutlineAnswer { key: string; symbols: OutlineSymbol[]; truncated: boolean; error: string }

const outlineAnswer = signal<OutlineAnswer | null>(null);
const foldedSymbols = signal<ReadonlyMap<string, ReadonlySet<string>>>(new Map());
let outlineTicket = 0;

/** The document the outline follows, or why it has none. */
const outlineSource = computed<{ key: string; path: string } | { empty: string }>(() => {
  const file = openFile();
  if (!file) return { empty: tr("outline.noFile") };
  if (file.kind !== "code" && file.kind !== "markdown" && file.kind !== "text") return { empty: tr("outline.notText") };
  if (file.large) return { empty: tr("outline.tooLarge") };
  return { key: JSON.stringify([toolScopeSignature(), file.path]), path: file.path };
});

const currentOutline = computed(() => {
  const source = outlineSource();
  const answer = outlineAnswer();
  return "key" in source && answer?.key === source.key ? answer : null;
});

export const outlineTruncated = computed(() => currentOutline()?.truncated ?? false);

/** Why the list is empty; `null` while it has rows or is still being read. */
export const outlineEmptyReason = computed<string | null>(() => {
  const source = outlineSource();
  if ("empty" in source) return source.empty;
  const answer = currentOutline();
  if (!answer || answer.symbols.length > 0) return null;
  return answer.error || tr("outline.noSymbols");
});

export const outlineLoading = computed(() => "key" in outlineSource() && currentOutline() === null);

export interface OutlineRow extends OutlineSymbol {
  /** Position among all symbols of the document. */
  index: number;
  /** Identity for fold state, independent of the line number. */
  path: string;
  folder: boolean;
  folded: boolean;
}

const outlineSymbols = computed<OutlineRow[]>(() => {
  const answer = currentOutline();
  if (!answer) return [];
  const folded = foldedSymbols().get(answer.key);
  const occurrences = new Map<string, number>();
  return answer.symbols.map((symbol, index) => {
    // Repeated headings and overloads fold independently. Keep the key bounded
    // even for deeply nested symbols by using the immediate container.
    const key = JSON.stringify([symbol.container, symbol.kind, symbol.name]);
    const occurrence = occurrences.get(key) ?? 0;
    occurrences.set(key, occurrence + 1);
    const path = `${key}:${occurrence}`;
    return {
      ...symbol, index, path,
      folder: (answer.symbols[index + 1]?.depth ?? 0) > symbol.depth,
      folded: folded?.has(path) ?? false,
    };
  });
});

export const outlineSymbolCount = computed(() => outlineSymbols().length);

/** The rows no folded symbol hides. */
export const outlineRows = computed<OutlineRow[]>(() => {
  const rows: OutlineRow[] = [];
  let hiddenBelow = Infinity;
  for (const row of outlineSymbols()) {
    if (row.depth > hiddenBelow) continue;
    hiddenBelow = row.folder && row.folded ? row.depth : Infinity;
    rows.push(row);
  }
  return rows;
});

/** The row of the symbol the caret is in, or of the folded symbol around it. */
export function outlineRowAt(line: number): number {
  const rows = outlineRows();
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (rows[middle]!.line <= line) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

function setFolded(change: (folded: Set<string>) => void): void {
  const key = currentOutline()?.key;
  if (!key) return;
  foldedSymbols.update(current => {
    const next = new Map(current);
    const folded = new Set(next.get(key));
    change(folded);
    next.delete(key);
    next.set(key, folded);
    for (const oldest of next.keys()) {
      if (next.size <= OUTLINE_MEMORY) break;
      next.delete(oldest);
    }
    return next;
  });
}

export function toggleOutlineSymbol(path: string): void {
  setFolded(folded => { if (!folded.delete(path)) folded.add(path); });
}

export const outlineHasFolders = computed(() => outlineSymbols().some(row => row.folder));
export const outlineAllFolded = computed(() => {
  const folders = outlineSymbols().filter(row => row.folder);
  return folders.length > 0 && folders.every(row => row.folded);
});

export function toggleAllOutlineSymbols(): void {
  const unfold = outlineAllFolded();
  const paths = outlineSymbols().filter(row => row.folder).map(row => row.path);
  setFolded(folded => {
    folded.clear();
    if (!unfold) for (const path of paths) folded.add(path);
  });
}

async function readOutline(key: string, path: string, content: string): Promise<void> {
  const ticket = ++outlineTicket;
  let answer: OutlineAnswer;
  try {
    // Only the text counts, so the host the client is attached to answers: a
    // remote file does not need an up-to-date host on its own device.
    const entry = entryDeviceId();
    const reply = await invokeLocalOwnerCommand<{ symbols?: OutlineSymbol[]; truncated?: boolean }>(
      "get_document_outline", { path, content }, entry ? { target: entry } : undefined);
    answer = { key, symbols: Array.isArray(reply?.symbols) ? reply.symbols : [], truncated: reply?.truncated === true, error: "" };
  } catch (error) {
    answer = {
      key, symbols: [], truncated: false,
      error: isCommandUnavailable(error, "get_document_outline") ? tr("outline.hostOutdated") : localizeHostError(error),
    };
  }
  if (ticket === outlineTicket) outlineAnswer.set(answer);
}

/** Reads the outline while it is on screen: at once for another file, after a pause for edits. */
export function watchOutline(): void {
  let read = { key: "", content: "" };
  effect(() => {
    const source = outlineSource();
    if (!outlineOpen() || !("key" in source)) {
      outlineTicket += 1;
      read = { key: "", content: "" };
      return;
    }
    const content = editingContent() ?? openFile()?.content ?? "";
    if (read.key === source.key && read.content === content) return;
    if (content.length > LARGE_FILE_BYTES) {
      outlineTicket += 1;
      read = { key: source.key, content };
      outlineAnswer.set({ key: source.key, symbols: [], truncated: false, error: tr("outline.tooLarge") });
      return;
    }
    const start = () => {
      read = { key: source.key, content };
      void readOutline(source.key, source.path, content);
    };
    if (read.key !== source.key) {
      untracked(start);
      return;
    }
    const timer = setTimeout(start, OUTLINE_DELAY_MS);
    cleanup(() => clearTimeout(timer));
  });
}

// ── Search results ──────────────────────────────────────────────────────────

export interface SearchRow {
  key: string;
  kind: "directory" | "file" | "match";
  path: string;
  label: string;
  depth: number;
  /** Matches in the file or below the folder; absent for a search by name. */
  count?: number;
  folder: boolean;
  folded: boolean;
  /** The match to open; absent for a folder. */
  hit?: SearchHit;
}

interface SearchTreeRow { path: string; label: string; depth: number; file?: number; matches: number }

const searchTree = signal<{ of: readonly SearchHit[]; rows: SearchTreeRow[] | null } | null>(null);
/** Why results are a list although the tree is chosen; empty otherwise. */
export const searchTreeNote = signal("");
const foldedResults = signal<ReadonlySet<string>>(new Set());

/** The hits of each file, in the order the host found them. */
const searchFiles = computed(() => {
  const groups = new Map<string, SearchHit[]>();
  for (const hit of searchResults()) {
    const list = groups.get(hit.path);
    if (list) list.push(hit);
    else groups.set(hit.path, [hit]);
  }
  return [...groups].map(([path, hits]) => {
    const matches = hits.filter(hit => hit.line !== undefined);
    // A file-name hit may precede the content hits for this file.
    return { path, first: matches[0] ?? hits[0]!, matches };
  });
});

export const searchFileCount = computed(() => searchFiles().length);

/** Projects new results into a tree; a client's own host answers, as for the outline. */
export function watchSearchTree(): void {
  effect(() => {
    const hits = searchResults();
    if (searchView() !== "tree" || hits.length === 0 || untracked(searchTree)?.of === hits) return;
    const files = untracked(searchFiles).map(file => ({ path: file.path, matches: file.matches.length }));
    const entry = untracked(entryDeviceId);
    void invokeLocalOwnerCommand<SearchTreeRow[]>(
      "build_search_tree", { root: untracked(toolWorkspaceRoot), files }, entry ? { target: entry } : undefined,
    ).then(rows => {
      if (searchResults() !== hits) return;
      searchTreeNote.set("");
      searchTree.set({ of: hits, rows: Array.isArray(rows) ? rows : null });
    }, error => {
      if (searchResults() !== hits) return;
      searchTreeNote.set(isCommandUnavailable(error, "build_search_tree")
        ? tr("files.searchTreeHostOutdated") : localizeHostError(error));
      searchTree.set({ of: hits, rows: null });
    });
  });
  effect(() => {
    if (searchResults().length === 0) foldedResults.set(new Set());
  });
}

export function toggleSearchRow(key: string): void {
  foldedResults.update(current => {
    const next = new Set(current);
    if (!next.delete(key)) next.add(key);
    return next;
  });
}

/** One native cell per folder, file or match, even if all hits are in one file. */
export const searchRows = computed<SearchRow[]>(() => {
  const files = searchFiles();
  const folded = foldedResults();
  const rows: SearchRow[] = [];
  const pushFile = (file: (typeof files)[number], label: string, depth: number) => {
    const key = `file:${file.path}`;
    const folder = file.matches.length > 0;
    const closed = folder && folded.has(key);
    rows.push({
      key, kind: "file", path: file.path, label, depth, folder, folded: closed, hit: file.first,
      ...(folder ? { count: file.matches.length } : {}),
    });
    if (closed) return;
    for (const hit of file.matches) {
      rows.push({
        key: `line:${hit.line}:${file.path}`, kind: "match", path: file.path, label: "", depth: depth + 1,
        folder: false, folded: false, hit,
      });
    }
  };
  const list = () => {
    for (const file of files) pushFile(file, basename(file.path), 0);
    return rows;
  };
  if (searchView() === "list") return list();
  const tree = searchTree();
  // The tree of these results is on its way; the last one is of other results.
  if (tree?.of !== searchResults()) return rows;
  if (!tree.rows) return list();
  let hiddenBelow = Infinity;
  for (const row of tree.rows) {
    if (row.depth > hiddenBelow) continue;
    hiddenBelow = Infinity;
    if (row.file !== undefined) {
      const file = files[row.file];
      if (file) pushFile(file, row.label, row.depth);
      continue;
    }
    const key = `directory:${row.path}`;
    const closed = folded.has(key);
    if (closed) hiddenBelow = row.depth;
    rows.push({
      key, kind: "directory", path: row.path, label: row.label, depth: row.depth, folder: true, folded: closed,
      ...(row.matches > 0 ? { count: row.matches } : {}),
    });
  }
  return rows;
});
