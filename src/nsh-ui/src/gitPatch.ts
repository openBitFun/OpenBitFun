// Maps what the user points at in a `DiffView` (a change, selected line numbers)
// onto the hunks of the patch it draws, the form `git_stage_lines` takes.
import { Buffer } from "buffer";
import type { DiffHunk, DiffLineRange } from "nsh/base";

/** Lines of one displayed hunk: its exact text, and line indices after its header. */
export interface HunkSelection {
  hunk: string;
  lines: number[];
}

interface SideLine {
  hunk: number;
  /** Index among the lines after the hunk's header. */
  line: number;
  changed: boolean;
  /** The matching line of a one-for-one replacement, when present. */
  counterpart?: number;
}

interface PatchHunk {
  text: string;
}

export interface PatchFile {
  path: string;
  hunks: PatchHunk[];
  old: SideLine[];
  new: SideLine[];
}

export interface PatchPick {
  path: string;
  selections: HunkSelection[];
  /** Changed lines picked. */
  count: number;
}

const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
const ESCAPES: Record<string, number> = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11, "\"": 34, "\\": 92 };

/** A path as Git writes it in a header: quoted with octal bytes when it is not plain ASCII. */
function headerPath(raw: string): string {
  let text = raw.replace(/[\t\r]+$/, "");
  if (text.startsWith("\"") && text.endsWith("\"")) {
    const bytes: number[] = [];
    const inner = text.slice(1, -1);
    for (let at = 0; at < inner.length; at++) {
      if (inner[at] !== "\\") {
        bytes.push(...Buffer.from(String.fromCodePoint(inner.codePointAt(at)!), "utf8"));
        if (inner.codePointAt(at)! > 0xffff) at++;
        continue;
      }
      const octal = /^[0-7]{3}/.exec(inner.slice(at + 1))?.[0];
      if (octal) {
        bytes.push(parseInt(octal, 8));
        at += 3;
      } else {
        bytes.push(ESCAPES[inner[at + 1]] ?? inner.charCodeAt(at + 1));
        at++;
      }
    }
    text = Buffer.from(bytes).toString("utf8");
  }
  return text.replace(/^[ab]\//, "");
}

/** Pair a replacement once when it ends, avoiding a scan per selected line. */
function pairReplacement(file: PatchFile, oldStart: number, newStart: number): void {
  const count = file.old.length - oldStart;
  if (count !== file.new.length - newStart) return;
  for (let i = 0; i < count; i++) {
    const oldLine = file.old[oldStart + i];
    const newLine = file.new[newStart + i];
    oldLine.counterpart = newLine.line;
    newLine.counterpart = oldLine.line;
  }
}

/** The files of a unified diff, in order, with the changed lines of each side. */
export function parsePatch(patch: string): PatchFile[] {
  const files: PatchFile[] = [];
  let file: PatchFile | null = null;
  // Only `\n` ends a line: a `\r` before it belongs to the content.
  const lines = patch.split("\n");
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at];
    if (line.startsWith("diff --git ")) {
      // `a/x b/x`: both halves are the same unless the file was renamed.
      const names = line.slice("diff --git ".length);
      file = { path: headerPath(names.slice(Math.ceil(names.length / 2))), hunks: [], old: [], new: [] };
      files.push(file);
      continue;
    }
    if (file && !file.hunks.length && (line.startsWith("--- ") || line.startsWith("+++ "))) {
      const name = line.slice(4);
      if (name.trimEnd() !== "/dev/null") file.path = headerPath(name);
      continue;
    }
    const header = HUNK_HEADER.exec(line);
    if (!header) continue;
    if (!file) {
      file = { path: "", hunks: [], old: [], new: [] };
      files.push(file);
    }
    let oldLeft = Number(header[1] ?? 1);
    let newLeft = Number(header[2] ?? 1);
    const hunk = file.hunks.length;
    let oldStart = file.old.length;
    let newStart = file.new.length;
    const start = at;
    // The counts say where the hunk ends: a removed line may itself read `-- a/x`.
    while (at + 1 < lines.length && (oldLeft > 0 || newLeft > 0 || lines[at + 1].startsWith("\\"))) {
      at++;
      const kind = lines[at][0] ?? " ";
      const index = at - start - 1;
      if (kind === "\\") continue;
      if (kind === " ") {
        pairReplacement(file, oldStart, newStart);
        oldStart = file.old.length + 1;
        newStart = file.new.length + 1;
      }
      if (kind !== "+") {
        oldLeft--;
        file.old.push({ hunk, line: index, changed: kind === "-" });
      }
      if (kind !== "-") {
        newLeft--;
        file.new.push({ hunk, line: index, changed: kind === "+" });
      }
    }
    pairReplacement(file, oldStart, newStart);
    file.hunks.push({ text: lines.slice(start, at + 1).join("\n") + "\n" });
  }
  return files;
}

function pick(file: PatchFile, lines: ReadonlyArray<SideLine>, includeCounterparts = false): PatchPick | null {
  const byHunk = new Map<number, Set<number>>();
  for (const { hunk, line, changed, counterpart } of lines) {
    if (!changed) continue;
    if (!byHunk.has(hunk)) byHunk.set(hunk, new Set());
    byHunk.get(hunk)!.add(line);
    if (includeCounterparts && counterpart !== undefined) byHunk.get(hunk)!.add(counterpart);
  }
  if (!byHunk.size) return null;
  const selections = [...byHunk].map(([hunk, picked]) => ({
    hunk: file.hunks[hunk].text,
    lines: [...picked].sort((a, b) => a - b),
  }));
  return { path: file.path, selections, count: selections.reduce((sum, item) => sum + item.lines.length, 0) };
}

/** The lines of one change, as `renderHunkActions` hands it over. */
export function pickChange(files: ReadonlyArray<PatchFile>, change: DiffHunk): PatchPick | null {
  const file = files[change.file];
  if (!file) return null;
  return pick(file, [
    ...file.old.slice(change.oldStart, change.oldStart + change.oldLines),
    ...file.new.slice(change.newStart, change.newStart + change.newLines),
  ]);
}

/** The changed lines among the selected line numbers, one entry per file. */
export function pickLines(files: ReadonlyArray<PatchFile>, range: DiffLineRange | null): PatchPick[] {
  if (!range) return [];
  const picks: PatchPick[] = [];
  let offset = 0;
  for (const file of files) {
    const side = range.side === "old" ? file.old : file.new;
    const lines = side.slice(Math.max(0, range.start - offset), Math.max(0, range.end + 1 - offset));
    offset += side.length;
    const picked = lines.length ? pick(file, lines, true) : null;
    if (picked) picks.push(picked);
  }
  return picks;
}
