// A row of tools whose last ones slide into the "⋯" button, one by one, when
// the row gets narrow, and back out when there is room again.
//
// The layout is always the final one, so presses, tooltips and menus never wait
// for the animation. Each tool has a degree from 0 (folded) to 1 (shown), and
// only transforms and opacity follow it. A divider drag changes the target in
// flight: the degrees then go on from where they are.
//
// Adapted from Winc v0.1.970, Copyright 2026 Chenyme and DEEIX AI, licensed
// under Apache-2.0. See THIRD_PARTY_NOTICES.md.
import {
  Animated, cleanup, computed, createAnimatedValue, effect, signal, untracked,
  type AnimatedNode, type AnimatedValue, type CompositeAnimation, type ViewStyle,
} from "nsh";
import { isHeadlessMotionSync, motionReduced } from "./motion";

/** Shorter hides the slide, longer makes the user wait. */
const FOLD_MS = 160;
/** `t * t * (3 - 2 * t)`. */
const SMOOTHSTEP: [number, number, number, number] = [1 / 3, 0, 2 / 3, 1];
const MORE = "\u0000more";

/** The tools that do not fit in `room`: from the end, except `keep`. */
export function foldedTools(row: {
  ids: readonly string[];
  /** Width by id; nothing folds before every tool is measured. */
  widths: Readonly<Record<string, number>>;
  gap: number;
  room: number;
  moreWidth: number;
  /** Whether "⋯" is there even if nothing is folded. */
  moreAlways?: boolean;
  keep?: string | null;
}): string[] {
  if (row.room <= 0 || row.ids.some(id => row.widths[id] === undefined)) return [];
  const more = row.moreWidth + row.gap;
  let used = row.ids.reduce((sum, id) => sum + row.widths[id]! + row.gap, -row.gap) + (row.moreAlways ? more : 0);
  if (used <= row.room) return [];
  if (!row.moreAlways) used += more;
  const folded: string[] = [];
  for (let index = row.ids.length - 1; index >= 0 && used > row.room; index -= 1) {
    const id = row.ids[index]!;
    if (id === row.keep) continue;
    folded.unshift(id);
    used -= row.widths[id]! + row.gap;
  }
  return folded;
}

export interface FoldingTools {
  folded: () => readonly string[];
  /** For the view around a tool; report its width with `measure`. */
  itemStyle: (id: string) => ViewStyle;
  measure: (id: string, width: number) => void;
  /** For the view around "⋯", which follows the tools. */
  moreStyle: () => ViewStyle;
}

export function createFoldingTools(options: {
  ids: () => readonly string[];
  gap: () => number;
  /** Width the tools and "⋯" may take; 0 until it is known. */
  room: () => number;
  moreWidth: () => number;
  moreAlways?: boolean;
  /** A tool that never folds, such as the selected tab. */
  keep?: () => string | null;
  /** The side of the row that stays in place. */
  align?: "start" | "end";
}): FoldingTools {
  const widths = signal<Readonly<Record<string, number>>>({});
  const moving = signal(false);
  const degrees = new Map<string, AnimatedValue>();
  const degree = (id: string) => {
    let value = degrees.get(id);
    if (!value) degrees.set(id, value = createAnimatedValue(id === MORE && !options.moreAlways ? 0 : 1));
    return value;
  };
  const measured = computed(() => options.room() > 0 && options.ids().every(id => widths()[id] !== undefined));
  const foldedKey = computed(() => foldedTools({
    ids: options.ids(), widths: widths(), gap: options.gap(), room: options.room(),
    moreWidth: options.moreWidth(), moreAlways: options.moreAlways, keep: options.keep?.(),
  }).join("\n"));
  const folded = computed(() => foldedKey() ? foldedKey().split("\n") : []);
  const isFolded = (id: string) => id === MORE ? !options.moreAlways && folded().length === 0 : folded().includes(id);

  let placed = false;
  let flight: CompositeAnimation | null = null;
  effect(() => {
    const ready = measured();
    const targets = [...options.ids(), MORE].map(id => ({ value: degree(id), to: isFolded(id) ? 0 : 1 }));
    const still = !placed || motionReduced() || isHeadlessMotionSync();
    placed = ready;
    if (still) {
      flight = null;
      for (const { value, to } of targets) value.set(to);
      moving.set(false);
      return;
    }
    const animation = Animated.parallel(targets.map(({ value, to }) =>
      Animated.timing(value, { toValue: to, duration: FOLD_MS, easing: SMOOTHSTEP })));
    flight = animation;
    moving.set(true);
    void animation.start(() => {
      if (flight === animation) moving.set(false);
    });
  });
  cleanup(() => {
    const last = flight;
    flight = null;
    last?.stop();
  });

  /** How far a view is from its final place: what is before it, by degree, less what the layout has there. */
  const offset = (id: string): number | AnimatedNode => {
    if (!moving()) return 0;
    const ids = options.ids();
    const step = (other: string) => (other === MORE ? options.moreWidth() : widths()[other] ?? 0) + options.gap();
    const end = options.align === "end";
    const before = id === MORE ? (end ? [] : ids)
      : end ? [...ids.slice(ids.indexOf(id) + 1), MORE] : ids.slice(0, ids.indexOf(id));
    if (before.length === 0) return 0;
    // A folded view is out of the flow, at the edge that stays in place.
    const final = isFolded(id) ? 0 : before.reduce((sum, other) => sum + (isFolded(other) ? 0 : step(other)), 0);
    const shown = before.map(other => degree(other).mul(step(other)) as AnimatedNode).reduce((sum, next) => Animated.add(sum, next));
    return end ? Animated.multiply(Animated.add(shown, -final), -1) : Animated.add(shown, -final);
  };
  const style = (id: string): ViewStyle => {
    const away = isFolded(id);
    return {
      flexShrink: 0,
      opacity: moving() ? degree(id) : away ? 0 : 1,
      transform: [{ translateX: offset(id) }],
      ...(away ? {
        position: "absolute", top: 0, bottom: 0, justifyContent: "center", pointerEvents: "none",
        ...(options.align === "end" ? { right: 0 } : { left: 0 }),
        // Out of reach of the keyboard as well, but still measured.
        visibility: moving() ? "visible" : "hidden",
      } : {}),
    };
  };
  return {
    folded,
    itemStyle: style,
    moreStyle: () => style(MORE),
    measure: (id, width) => {
      if (width > 0 && untracked(widths)[id] !== width) widths.update(current => ({ ...current, [id]: width }));
    },
  };
}
