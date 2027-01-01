// How the terminals of a workspace are arranged: groups side by side, each with
// its own tabs, and tabs that show several terminals at once.
//
// The host owns the shells; this is only their place on this surface. Every
// change names terminals by id, so an arrangement read back from storage stays
// valid while the host still lists its shells, and a terminal it no longer runs
// drops out without moving the others.
//
// The rules are adapted from Winc v0.1.970, Copyright 2026 Chenyme and DEEIX AI,
// licensed under Apache-2.0. See THIRD_PARTY_NOTICES.md.
import { signal, Storage } from "nsh";

/** Smallest length of a terminal and of a group along the split, in points. */
export const TERMINAL_PANE_MIN = 80;
export const TERMINAL_GROUP_MIN = 160;
/** A tab dropped this close to a group's end makes a new group there. */
const DROP_EDGE = 1 / 3;

/** The launch label or a user rename. Titles reported by the shell stay in memory. */
export interface TerminalLabel { title: string; named: boolean }
export interface TerminalPane { id: string; share: number; label?: TerminalLabel }
/** One tab. */
export interface TerminalStack { panes: TerminalPane[]; active: string }
export interface TerminalGroup { stacks: TerminalStack[]; active: string; share: number }
export interface TerminalLayout {
  groups: TerminalGroup[];
  /** The terminal used last, which the next launch selects. */
  focused?: string;
}

export const EMPTY_TERMINAL_LAYOUT: TerminalLayout = { groups: [] };

const stackHas = (stack: TerminalStack, id: string | null | undefined) => stack.panes.some(pane => pane.id === id);
const groupHas = (group: TerminalGroup, id: string | null | undefined) => group.stacks.some(stack => stackHas(stack, id));

export function groupOf(layout: TerminalLayout, id: string | null | undefined): number {
  return layout.groups.findIndex(group => groupHas(group, id));
}

export function stackOf(layout: TerminalLayout, id: string | null | undefined): TerminalStack | undefined {
  return layout.groups[groupOf(layout, id)]?.stacks.find(stack => stackHas(stack, id));
}

export function paneOf(layout: TerminalLayout, id: string): TerminalPane | undefined {
  return stackOf(layout, id)?.panes.find(pane => pane.id === id);
}

/** The tab a group shows. */
export function shownStack(group: TerminalGroup): TerminalStack | undefined {
  return group.stacks.find(stack => stackHas(stack, group.active)) ?? group.stacks[0];
}

export function terminalIds(layout: TerminalLayout): string[] {
  return layout.groups.flatMap(group => group.stacks.flatMap(stack => stack.panes.map(pane => pane.id)));
}

const single = (id: string): TerminalStack => ({ panes: [{ id, share: 1 }], active: id });

/** Drops what `keep` refuses, then the tabs and groups that are empty. */
function filtered(layout: TerminalLayout, keep: (id: string) => boolean): TerminalLayout {
  const groups = layout.groups.map(group => {
    const stacks = group.stacks.map(stack => {
      const at = stack.panes.findIndex(pane => pane.id === stack.active);
      const panes = stack.panes.filter(pane => keep(pane.id));
      // The neighbour before a closed terminal takes over, or the one after the first.
      const active = keep(stack.active) ? stack.active
        : (stack.panes.slice(0, Math.max(0, at)).findLast(pane => keep(pane.id)) ?? panes[0])?.id ?? "";
      return { panes, active };
    });
    const shown = group.stacks.findIndex(stack => stackHas(stack, group.active));
    const kept = stacks.filter(stack => stack.panes.length > 0);
    const next = stacks[shown]?.panes.length ? stacks[shown] : kept[kept.length - 1];
    return { ...group, stacks: kept, active: next && stackHas(next, group.active) ? group.active : next?.active ?? "" };
  }).filter(group => group.stacks.length > 0);
  return { ...layout, groups };
}

/** Adds the terminals the arrangement does not know, as tabs of the group `near` is in. */
export function withTerminals(layout: TerminalLayout, ids: readonly string[], near?: string | null): TerminalLayout {
  const known = new Set(terminalIds(layout));
  const added = ids.filter(id => !known.has(id)).map(single);
  if (added.length === 0) return layout;
  if (layout.groups.length === 0) return { ...layout, groups: [{ stacks: added, active: added[added.length - 1]!.active, share: 1 }] };
  const at = Math.max(0, groupOf(layout, near));
  return { ...layout, groups: layout.groups.map((group, index) => index === at ? { ...group, stacks: [...group.stacks, ...added] } : group) };
}

/** The arrangement of exactly `ids`. */
export function visibleLayout(layout: TerminalLayout, ids: readonly string[], near?: string | null): TerminalLayout {
  const listed = new Set(ids);
  return withTerminals(filtered(layout, id => listed.has(id)), ids, near);
}

/** One group with a tab per terminal, for a view too small to split. */
export function flatLayout(layout: TerminalLayout, focused: string | null): TerminalLayout {
  const ids = terminalIds(layout);
  if (ids.length === 0) return EMPTY_TERMINAL_LAYOUT;
  const active = focused !== null && ids.includes(focused) ? focused : ids[ids.length - 1]!;
  return { groups: [{ stacks: ids.map(single), active, share: 1 }] };
}

export function showTerminal(layout: TerminalLayout, id: string): TerminalLayout {
  if (groupOf(layout, id) < 0) return layout;
  return {
    focused: id,
    groups: layout.groups.map(group => groupHas(group, id)
      ? { ...group, active: id, stacks: group.stacks.map(stack => stackHas(stack, id) ? { ...stack, active: id } : stack) }
      : group),
  };
}

export function removeTerminal(layout: TerminalLayout, id: string): TerminalLayout {
  return filtered(layout, other => other !== id);
}

/** What to show once `id` is gone: its neighbour in the tab, or the last tab of its group, or of the last group. */
export function terminalAfter(layout: TerminalLayout, id: string): string | null {
  const at = groupOf(layout, id);
  const rest = removeTerminal(layout, id);
  const stack = stackOf(layout, id);
  const beside = stack?.panes.find(pane => pane.id !== id);
  if (beside) return stackOf(rest, beside.id)!.active;
  const group = layout.groups[at];
  if (group && group.stacks.length > 1) return group.stacks.filter(other => other !== stack).at(-1)!.active;
  const last = rest.groups[Math.min(Math.max(0, at - 1), rest.groups.length - 1)];
  return last ? shownStack(last)?.active ?? null : null;
}

/** Shows `id` in the tab of `beside`, after it; the terminals of the tab then share it equally. */
export function splitTerminal(layout: TerminalLayout, beside: string, id: string): TerminalLayout {
  if (beside === id || groupOf(layout, beside) < 0) return layout;
  const pane = paneOf(layout, id) ?? { id, share: 1 };
  const rest = removeTerminal(layout, id);
  return showTerminal({
    ...rest,
    groups: rest.groups.map(group => ({
      ...group,
      stacks: group.stacks.map(stack => {
        const at = stack.panes.findIndex(pane => pane.id === beside);
        if (at < 0) return stack;
        const panes = [...stack.panes.slice(0, at + 1), pane, ...stack.panes.slice(at + 1)];
        return { ...stack, panes: panes.map(pane => ({ ...pane, share: 1 })) };
      }),
    })),
  }, id);
}

/** Gives a terminal of a split tab a tab of its own, after it. */
export function detachTerminal(layout: TerminalLayout, id: string): TerminalLayout {
  const stack = stackOf(layout, id);
  if (!stack || stack.panes.length < 2) return layout;
  const beside = stack.panes.find(pane => pane.id !== id)!.id;
  const detached = { active: id, panes: [{ ...paneOf(layout, id)!, share: 1 }] };
  const rest = removeTerminal(layout, id);
  return showTerminal({
    ...rest,
    groups: rest.groups.map(group => ({
      ...group, stacks: group.stacks.flatMap(other => stackHas(other, beside) ? [other, detached] : [other]),
    })),
  }, id);
}

/** Where a tab goes: named by a terminal of the group, and of the tab it comes before. */
export type TerminalDrop =
  | { kind: "into"; group: string; before?: string }
  | { kind: "new"; beside: string; side: "before" | "after" };

const order = (layout: TerminalLayout) =>
  JSON.stringify(layout.groups.map(group => group.stacks.map(stack => stack.panes.map(pane => pane.id))));

/** Moves the tab `id` is in; the same layout if it is there already. */
export function moveTerminalTab(layout: TerminalLayout, id: string, drop: TerminalDrop): TerminalLayout {
  const stack = stackOf(layout, id);
  const from = groupOf(layout, id);
  const to = groupOf(layout, drop.kind === "into" ? drop.group : drop.beside);
  if (!stack || from < 0 || to < 0) return layout;
  if (drop.kind === "into" && drop.before !== undefined && stackHas(stack, drop.before)) return layout;
  const groups = layout.groups.map((group, index) => {
    let stacks = group.stacks.filter(other => other !== stack);
    if (drop.kind === "into" && index === to) {
      const at = drop.before === undefined ? -1 : stacks.findIndex(other => stackHas(other, drop.before));
      stacks = at < 0 ? [...stacks, stack] : [...stacks.slice(0, at), stack, ...stacks.slice(at)];
    }
    const shown = groupHas({ ...group, stacks }, group.active) ? group.active : stacks[stacks.length - 1]?.active ?? "";
    return { ...group, stacks, active: shown };
  });
  if (drop.kind === "new") groups.splice(drop.side === "before" ? to : to + 1, 0, { stacks: [stack], active: stack.active, share: 1 });
  const kept = groups.filter(group => group.stacks.length > 0);
  // With a new group all get an equal part.
  const moved = { ...layout, groups: drop.kind === "new" ? kept.map(group => ({ ...group, share: 1 })) : kept };
  return order(moved) === order(layout) ? layout : showTerminal(moved, stack.active);
}

/** Moves the line after part `index` by `delta` points; the other parts keep their size. */
export function movedShares(shares: readonly number[], index: number, delta: number, length: number, min: number): number[] {
  const next = [...shares];
  const total = shares.reduce((sum, share) => sum + share, 0);
  if (index < 0 || index + 1 >= shares.length || length <= 0 || total <= 0) return next;
  const pair = shares[index]! + shares[index + 1]!;
  const size = pair / total * length;
  if (size < min * 2) return next;
  const first = Math.max(min, Math.min(size - min, shares[index]! / total * length + delta));
  next[index] = pair * first / size;
  next[index + 1] = pair - next[index]!;
  return next;
}

/** Both parts beside the line get the same size. */
export function evenShares(shares: readonly number[], index: number): number[] {
  if (index < 0 || index + 1 >= shares.length) return [...shares];
  const half = (shares[index]! + shares[index + 1]!) / 2;
  return shares.map((share, at) => at === index || at === index + 1 ? half : share);
}

export function withGroupShares(layout: TerminalLayout, shares: readonly number[]): TerminalLayout {
  return { ...layout, groups: layout.groups.map((group, index) => ({ ...group, share: shares[index] ?? group.share })) };
}

function mapPanes(layout: TerminalLayout, id: string, change: (pane: TerminalPane, index: number) => TerminalPane): TerminalLayout {
  return {
    ...layout,
    groups: layout.groups.map(group => ({
      ...group,
      stacks: group.stacks.map(stack => stackHas(stack, id) ? { ...stack, panes: stack.panes.map(change) } : stack),
    })),
  };
}

export function withPaneShares(layout: TerminalLayout, id: string, shares: readonly number[]): TerminalLayout {
  return mapPanes(layout, id, (pane, index) => ({ ...pane, share: shares[index] ?? pane.share }));
}

export function withTerminalLabel(layout: TerminalLayout, id: string, label: TerminalLabel): TerminalLayout {
  return mapPanes(layout, id, pane => pane.id === id ? { ...pane, label } : pane);
}

/** The least length a group needs. */
export function groupMin(group: TerminalGroup, groups: number): number {
  const panes = shownStack(group)?.panes.length ?? 1;
  return Math.max(groups > 1 ? TERMINAL_GROUP_MIN : 0, panes > 1 ? panes * TERMINAL_PANE_MIN : 0);
}

/** Whether every part of the arrangement gets its smallest size in `length`; true while that is unknown. */
export function layoutFits(layout: TerminalLayout, length: number): boolean {
  return length <= 0 || layout.groups.reduce((sum, group) => sum + groupMin(group, layout.groups.length), 0) <= length;
}

/**
 * Where the tab of `id` goes when it is let go over the terminals of the group
 * of `target`, `part` (0 to 1) along the direction groups follow: into that
 * group, or within a third of its ends into a new group there. `null` if nothing
 * would change.
 */
export function terminalDropOver(layout: TerminalLayout, id: string, target: string, part: number): TerminalDrop | null {
  const drop: TerminalDrop = Math.min(part, 1 - part) < DROP_EDGE
    ? { kind: "new", beside: target, side: part < 0.5 ? "before" : "after" }
    : { kind: "into", group: target };
  if (drop.kind === "into" && groupOf(layout, id) === groupOf(layout, target)) return null;
  return moveTerminalTab(layout, id, drop) === layout ? null : drop;
}

// ── Per workspace, kept on this surface ─────────────────────────────────────

const STORAGE_KEY = "openbitfun.nsh.terminal-layout.v1";
/** Workspaces whose arrangement is remembered. */
const MAX_SCOPES = 50;

const layouts = signal<ReadonlyMap<string, TerminalLayout>>(new Map());
let loading: Promise<void> | null = null;

/** A stored arrangement; anything malformed is left out, never fatal. */
export function readTerminalLayout(raw: unknown): TerminalLayout | null {
  const list = (value: unknown): Record<string, unknown>[] =>
    Array.isArray(value) ? value.filter(item => item !== null && typeof item === "object") : [];
  const share = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 1;
  const text = (value: unknown) => typeof value === "string" ? value : "";
  if (raw === null || typeof raw !== "object") return null;
  const doc = raw as Record<string, unknown>;
  const seen = new Set<string>();
  const groups = list(doc.groups).map(group => {
    const stacks = list(group.stacks).map(stack => {
      const panes = list(stack.panes).map(pane => {
        const result: TerminalPane = { id: text(pane.id), share: share(pane.share) };
        const label = pane.label as Partial<TerminalLabel> | undefined;
        const title = text(label?.title).trim();
        if (title) result.label = { title, named: label?.named === true };
        return result;
      })
        .filter(pane => pane.id && !seen.has(pane.id) && seen.add(pane.id));
      return { panes, active: panes.find(pane => pane.id === stack.active)?.id ?? panes[0]?.id ?? "" };
    }).filter(stack => stack.panes.length > 0);
    return { stacks, share: share(group.share), active: stacks.find(stack => stackHas(stack, text(group.active))) ? text(group.active) : stacks[0]?.active ?? "" };
  }).filter(group => group.stacks.length > 0);
  if (groups.length === 0) return null;
  return { groups, ...(seen.has(text(doc.focused)) ? { focused: text(doc.focused) } : {}) };
}

export function loadTerminalLayouts(): Promise<void> {
  loading ??= (async () => {
    try {
      const doc = JSON.parse(await Storage.getItem(STORAGE_KEY) ?? "{}") as { scopes?: unknown };
      const stored = Array.isArray(doc.scopes) ? doc.scopes : [];
      const next = new Map<string, TerminalLayout>();
      for (const entry of stored) {
        if (!Array.isArray(entry) || typeof entry[0] !== "string") continue;
        const layout = readTerminalLayout(entry[1]);
        if (layout) next.set(entry[0], layout);
      }
      // What was arranged while this was read is newer.
      for (const [scope, layout] of layouts()) next.set(scope, layout);
      layouts.set(next);
    } catch {
      // An unreadable document keeps the default arrangement.
    }
  })();
  return loading;
}

export function terminalLayoutOf(scope: string): TerminalLayout {
  return layouts().get(scope) ?? EMPTY_TERMINAL_LAYOUT;
}

/** `keep: false` while a line is dragged: only where it ends is written. */
export function setTerminalLayout(scope: string, layout: TerminalLayout, keep = true): void {
  if (layouts().get(scope) !== layout) {
    layouts.update(current => {
      const next = new Map(current);
      next.delete(scope);
      if (layout.groups.length > 0) next.set(scope, layout);
      for (const oldest of next.keys()) {
        if (next.size <= MAX_SCOPES) break;
        next.delete(oldest);
      }
      return next;
    });
  }
  if (keep) void Storage.setItem(STORAGE_KEY, JSON.stringify({ scopes: [...layouts()] })).catch(() => undefined);
}

/** Drops the terminals the host no longer runs. */
export function pruneTerminalLayout(scope: string, ids: readonly string[]): void {
  const listed = new Set(ids);
  const current = terminalLayoutOf(scope);
  if (terminalIds(current).some(id => !listed.has(id))) setTerminalLayout(scope, filtered(current, id => listed.has(id)));
}
