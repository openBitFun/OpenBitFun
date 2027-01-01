// The outline of the open file, at the bottom of the explorer.
import { computed, effect, List, signal, Text, untracked, View, type ListRef } from "nsh";
import { DesignSystemProvider } from "../../../../design-system/packages/nsh-ui/src/appearance";
import { ActionItem } from "../../../../design-system/packages/nsh-ui/src/actions";
import {
  OUTLINE_DEFAULT_ROWS,
  OUTLINE_MIN_ROWS,
  outlineAllFolded,
  outlineEmptyReason,
  outlineHasFolders,
  outlineHeight,
  outlineLoading,
  outlineOpen,
  outlineRowAt,
  outlineRows,
  outlineSymbolCount,
  outlineTruncated,
  setOutlineHeight,
  setOutlineOpen,
  toggleAllOutlineSymbols,
  toggleOutlineSymbol,
  watchOutline,
  type OutlineRow,
  type OutlineSymbolKind,
} from "../explorerStore";
import { formatCount } from "../format";
import { tr } from "../i18n";
import {
  compactLayout, componentWorkbenchAppearance, layout, palette, radii, space, textStyle, uiFontWeight,
} from "../theme";
import { Icon, type IconName } from "../ui/icons";
import { desktopWheelLineHeight, MOTION_DURATION, paintTransition, rotatingChevronStyle, Spinner } from "../ui/motion";
import { focusRingStyle, IconButton, SplitHandle, TooltipBubble } from "../ui/primitives";
import { navigationAppearance, paneSelectionText, toolRowStyle } from "../ui/skinStyle";
import { WORKBENCH_TOUCH_MIN } from "../ui/workbenchLayout";

const MAX_INDENT_DEPTH = 6;

const KIND_ICON: Record<OutlineSymbolKind, IconName> = {
  function: "code",
  method: "code",
  type: "shapes",
  module: "package",
  variable: "circle-dot",
  heading: "file-text",
  section: "list",
};

const rowHeight = () => compactLayout() ? WORKBENCH_TOUCH_MIN : layout.navItemHeight;

function OutlineSymbolRow(props: { row: OutlineRow; current: boolean; onOpen: () => void }) {
  const ink = () => paneSelectionText(props.current);
  return (
    <DesignSystemProvider appearance={navigationAppearance(props.current, componentWorkbenchAppearance())}>
      <ActionItem
        layout="row"
        touch={compactLayout()}
        label={`outline-${props.row.name}`}
        selected={props.current}
        tooltip={<TooltipBubble text={props.row.container ? `${props.row.container} › ${props.row.name}` : props.row.name} />}
        style={{
          borderRadius: radii.md,
          minHeight: rowHeight(),
          paddingVertical: space.hair,
          paddingLeft: space.xs + Math.min(props.row.depth, MAX_INDENT_DEPTH) * space.md,
          ...toolRowStyle(props.current),
        }}
        onPress={props.onOpen}
        accessory={
          <View style={{ width: 14, alignItems: "center", flexShrink: 0 }}>
            <If when={props.row.folder}>
              <View
                role="button"
                accessibilityLabel={`outline-fold-${props.row.name}`}
                accessibilityState={{ expanded: !props.row.folded }}
                hitSlop={space.xs}
                onPress={() => toggleOutlineSymbol(props.row.path)}
                style={{ cursor: "pointer", ...rotatingChevronStyle(!props.row.folded) }}
              >
                <Icon name="chevron-right" size={12} color={ink() ?? palette().textMuted} />
              </View>
            </If>
          </View>
        }
      >
        <Icon name={KIND_ICON[props.row.kind] ?? "code"} size={13} color={ink() ?? palette().textMuted} />
        <Text
          style={{
            flex: 1,
            minWidth: 0,
            ...textStyle("label", { color: ink() ?? (props.current ? palette().text : palette().textSecondary) }),
            fontWeight: uiFontWeight(props.current ? "600" : props.row.kind === "type" || props.row.kind === "module" ? "500" : "400"),
            numberOfLines: 1,
            textOverflow: "ellipsis",
          }}
        >
          {props.row.name}
        </Text>
        <Text style={{ flexShrink: 0, ...textStyle("caption", { color: ink() ?? palette().textMuted, tabular: true }) }}>
          {formatCount(props.row.line)}
        </Text>
      </ActionItem>
    </DesignSystemProvider>
  );
}

export function FileOutline(props: {
  /** The line of the caret, from 1; `null` without one. */
  caretLine: number | null;
  /** Height of the whole explorer, of which the list takes at most half. */
  room: number;
  onOpenLine: (line: number) => void;
}) {
  watchOutline();
  let list: ListRef | null = null;
  const dragging = signal(false);
  const current = computed(() => props.caretLine === null ? -1 : outlineRowAt(props.caretLine));
  /** The rows on screen, first and last. */
  let visible: [number, number] = [0, 0];
  const minHeight = () => OUTLINE_MIN_ROWS * rowHeight();
  const maxHeight = () => Math.max(minHeight(), props.room / 2);
  // Until it is dragged, the list is as high as its symbols. Folded ones count
  // too, so the header does not move away under the pointer that folds them.
  const naturalHeight = () => Math.min(OUTLINE_DEFAULT_ROWS, outlineSymbolCount()) * rowHeight() + space.xs;
  const height = () => Math.max(minHeight(), Math.min(maxHeight(), outlineHeight() || naturalHeight()));

  // The list follows the caret from symbol to symbol, not the user's scrolling.
  effect(() => {
    const index = current();
    if (index < 0 || !outlineOpen()) return;
    if (index > visible[0] && index < visible[1]) return;
    untracked(() => list?.scrollToIndex({ index, viewPosition: 0.5 }));
  });

  return (
    <View style={{ flexShrink: 0 }}>
      <If when={outlineOpen()} else={<View style={{ height: 1, backgroundColor: palette().borderSubtle }} />}>
        <SplitHandle
          orientation="horizontal"
          accessibilityLabel="Resize outline"
          onReset={() => setOutlineHeight(0, true)}
          onDragStateChange={next => {
            dragging.set(next);
            if (!next) setOutlineHeight(height(), true);
          }}
          onDelta={dy => setOutlineHeight(Math.max(minHeight(), Math.min(maxHeight(), height() - dy)))}
        />
      </If>
      <View style={{ flexDirection: "row", alignItems: "center", paddingRight: space.sm }}>
        <View
          role="button"
          accessibilityLabel="outline-toggle"
          accessibilityState={{ expanded: outlineOpen() }}
          onPress={() => setOutlineOpen(!outlineOpen())}
          style={{
            flex: 1,
            minWidth: 0,
            flexDirection: "row",
            alignItems: "center",
            gap: space.xs,
            minHeight: compactLayout() ? WORKBENCH_TOUCH_MIN : layout.navItemHeight,
            paddingHorizontal: space.md,
            cursor: "pointer",
            userSelect: "none",
            ...paintTransition(MOTION_DURATION.fast),
          }}
          hoverStyle={compactLayout() ? undefined : { backgroundColor: palette().panelHover }}
          focusVisibleStyle={focusRingStyle()}
        >
          <View style={rotatingChevronStyle(outlineOpen())}>
            <Icon name="chevron-right" size={12} color={palette().textMuted} />
          </View>
          <Text style={{ ...textStyle("caption", { color: palette().textSecondary }), fontWeight: uiFontWeight("600"), numberOfLines: 1 }}>
            {tr("outline.title")}
          </Text>
          <If when={outlineOpen() && outlineTruncated()}>
            <Text style={{ flex: 1, minWidth: 0, ...textStyle("caption", { color: palette().textMuted }), numberOfLines: 1, textOverflow: "ellipsis" }}>
              {tr("outline.truncated")}
            </Text>
          </If>
        </View>
        <If when={outlineOpen() && outlineHasFolders()}>
          <IconButton
            icon={outlineAllFolded() ? "chevron-down" : "chevron-up"}
            size={compactLayout() ? "md" : "xs"}
            iconSize={compactLayout() ? undefined : 12}
            tooltip={tr(outlineAllFolded() ? "outline.unfoldAll" : "outline.foldAll")}
            accessibilityLabel="outline-fold-all"
            onPress={toggleAllOutlineSymbols}
          />
        </If>
      </View>
      <If when={outlineOpen()}>
        <View style={{ height: height(), minHeight: 0 }}>
          <If
            when={outlineRows().length > 0}
            else={
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: space.md, paddingVertical: space.sm }}>
                <If when={outlineLoading()}>
                  <Spinner size={12} />
                </If>
                <Text style={{ flex: 1, minWidth: 0, ...textStyle("caption", { color: palette().textMuted }) }}>
                  {outlineLoading() ? tr("common.loading") : outlineEmptyReason() ?? ""}
                </Text>
              </View>
            }
          >
            <List<OutlineRow>
              ref={node => { list = node; }}
              testID="outline-list"
              each={outlineRows()}
              keyExtractor={row => String(row.index)}
              estimatedItemSize={rowHeight()}
              onViewableItemsChange={info => {
                const indexes = info.viewableItems.map(token => token.index ?? 0);
                visible = [Math.min(...indexes), Math.max(...indexes)];
              }}
              wheelLineHeight={desktopWheelLineHeight()}
              smoothWheel
              style={{ flex: 1, minHeight: 0 }}
              contentStyle={{ paddingHorizontal: space.sm, paddingBottom: space.xs }}
            >
              {(row, index) => (
                <OutlineSymbolRow row={row()} current={current() === index()} onOpen={() => props.onOpenLine(row().line)} />
              )}
            </List>
          </If>
        </View>
      </If>
    </View>
  );
}
