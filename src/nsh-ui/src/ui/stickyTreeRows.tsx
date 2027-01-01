// Pins the folders around the first visible row of a `Tree` to its top.
//
// `Tree` owns its scroll view and does not report where it is. Its `header`
// slot scrolls with the rows, so an unpainted list with rows of the same height
// is laid over them there: the rows it reports as visible are the tree's.
import { cleanup, computed, effect, List, signal, View, type JSX, type ListRef } from "nsh";
import type { TreeEntry, TreeItem } from "nsh/base";
import { palette, space } from "../theme";

/** Pinned rows never take more than this share of the tree. */
const MAX_SHARE = 0.4;
const MAX_ROWS = 5;

interface ShownRow extends TreeEntry {
  /** The row of the item around it; -1 at the top. */
  parent: number;
}

export interface StickyTreeRows {
  /** For the tree's `header`. */
  header: JSX.Element;
  /** Lies over the tree, in a parent both fill. */
  overlay: () => JSX.Element;
  onLayout: (event: { bounds: { size: { height: number } } }) => void;
  /** Scrolls until the row shows below the pinned rows; call it once the row exists. */
  uncover: (id: string) => void;
}

export function createStickyTreeRows(options: {
  items: () => readonly TreeItem[];
  expanded: () => ReadonlySet<string>;
  rowHeight: () => number;
  /** The tree's own padding above its rows. */
  inset: () => number;
  background: () => string;
  renderRow: (entry: TreeEntry) => JSX.Element;
}): StickyTreeRows {
  let list: ListRef | null = null;
  const first = signal(0);
  const height = signal(0);

  const rows = computed<ShownRow[]>(() => {
    const out: ShownRow[] = [];
    const expanded = options.expanded();
    const visit = (items: readonly TreeItem[], depth: number, parent: number) => {
      for (const item of items) {
        const folder = Boolean(item.expandable || item.children?.length);
        const index = out.length;
        out.push({ id: item.id, label: item.label, depth, folder, disabled: item.disabled ?? false, parent });
        if (folder && item.children && expanded.has(item.id)) visit(item.children, depth + 1, index);
      }
    };
    visit(options.items(), 0, -1);
    return out;
  });

  const pinned = computed<number[]>(() => {
    const shown = rows();
    const limit = Math.min(MAX_ROWS, Math.floor(height() * MAX_SHARE / options.rowHeight()));
    const top = Math.min(first(), shown.length - 1);
    const out: number[] = [];
    // The row under each pinned one decides the next: it is what shows below.
    for (let level = 0; level < limit; level += 1) {
      let at = top + level;
      while (shown[at] && shown[at]!.depth > level) at = shown[at]!.parent;
      if (!shown[at] || shown[at]!.depth !== level || at >= top + level) break;
      out.push(at);
    }
    return out;
  });

  const scrollToRow = (index: number) => {
    // The pinned folders of a row are as many as its depth.
    const depth = Math.min(rows()[index]?.depth ?? 0, MAX_ROWS);
    list?.scrollToIndex({ index: Math.max(0, index - depth), viewPosition: 0 });
  };

  return {
    header: (
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ height: 0 }}>
        <View style={{ position: "absolute", top: 0, left: 0, width: 1, pointerEvents: "none" }}>
          <List<ShownRow>
            ref={node => { list = node; }}
            viewport="parent"
            each={rows()}
            keyExtractor={row => row.id}
            estimatedItemSize={options.rowHeight()}
            onViewableItemsChange={info => {
              let index = Infinity;
              for (const token of info.viewableItems) index = Math.min(index, token.index ?? Infinity);
              if (Number.isFinite(index)) first.set(index);
            }}
          >
            {() => <View style={{ height: options.rowHeight(), width: 1 }} />}
          </List>
        </View>
      </View>
    ),
    onLayout: event => height.set(event.bounds.size.height),
    overlay: () => (
      <If when={pinned().length > 0}>
        <View
          testID="sticky-tree-rows"
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            paddingHorizontal: options.inset(),
            backgroundColor: options.background(),
            borderBottomWidth: 1,
            borderColor: palette().borderSubtle,
          }}
        >
          <Each of={pinned().map(index => ({ index, row: rows()[index]! }))} key={item => item.row.id}>
            {item => (
              <View testID={`sticky-row-${item().row.label}`} onPress={() => scrollToRow(item().index)}
                style={{ height: options.rowHeight(), cursor: "pointer" }}>
                {options.renderRow(item().row)}
              </View>
            )}
          </Each>
        </View>
      </If>
    ),
    uncover: id => {
      const index = rows().findIndex(row => row.id === id);
      if (index >= 0 && index >= first() && index < first() + pinned().length) scrollToRow(index);
    },
  };
}
