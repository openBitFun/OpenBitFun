import { computed, Text, View, signal, type JSX, type StyleProp, type ViewStyle } from "nsh";
import { Tab, Tabs } from "nsh/base";
import { focusPaint, sizeToken, space, surfacePaint, token, useAppearance, uiFontWeight } from "./appearance";
import { Icon } from "./icon";
import { MOTION_DURATION, pressTransition, tactileActiveStyle } from "./motion";
import { SelectionCapsule, type CapsuleFrame } from "./selectionCapsule";

export interface UnderlineTabsProps<T extends string> {
  options: ReadonlyArray<{ value: T; label: string; icon?: string; badge?: string | number; accessibilityLabel?: string }>;
  hitSlop?: number;
  compact?: boolean;
  instantMotion?: boolean;
  focusVisibleStyle?: ViewStyle;
  colors?: { borderSubtle: string; text: string; textMuted: string; textSecondary: string };
  lineHeight?: (size: number, leading: number) => number;
  value: T;
  size?: "sm" | "md";
  scrollable?: boolean;
  /** Optional trailing content rendered cleanly on the right of the tab baseline. */
  extra?: JSX.Element;
  style?: StyleProp<ViewStyle>;
  onChange: (value: T) => void;
}

// Labels and the moving underline reach the strip edges. A corner mask belongs
// on the background alone so it cannot clip either of them.
function CutBackdrop(props: { style?: ViewStyle }) {
  return <If when={props.style?.clipPath ? props.style : undefined}>{style => (
    <View accessibilityElementsHidden style={{
      position: "absolute", left: 0, right: 0, top: 0, bottom: 0, pointerEvents: "none", ...style(),
    }} />
  )}</If>;
}

export function UnderlineTabs<T extends string>(props: UnderlineTabsProps<T>) {
  const textSize = (size: number) => useAppearance().scaleText?.(size) ?? size;
  const textLineHeight = (size: number, leading: number) => props.lineHeight?.(size, leading) ?? Math.round(textSize(size) * leading);
  const isSm = () => (props.size ?? "md") === "sm";
  const phoneStrip = () => props.compact && props.scrollable && isSm();
  const frames = signal<Record<string, CapsuleFrame>>({});
  const measured = () => Boolean(frames()[props.value]);
  const bar = computed(() => surfacePaint("tabBar").style);
  const selectedPaint = computed(() => surfacePaint("tab", { selected: true }));
  const selectedColor = () => selectedPaint().ink ?? props.colors?.text ?? token("color.content.primary");
  const mutedColor = () => props.colors?.textMuted ?? token("color.content.muted");
  const underline = (): ViewStyle => ({
    zIndex: 1,
    borderRadius: selectedPaint().style?.borderRadius ?? sizeToken("radius.pill"),
    backgroundColor: selectedColor(),
  });
  return (
    <View
      style={[
        {
          width: props.scrollable ? undefined : "100%",
          flexGrow: phoneStrip() ? 1 : undefined,
          minWidth: 0,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: space(3),
          borderBottomWidth: 1,
          borderColor: (props.colors?.borderSubtle ?? token("color.border.subtle")),
        },
        props.style,
        bar()?.clipPath ? undefined : bar(),
      ]}
    >
      <CutBackdrop style={bar()} />
      <Tabs orientation="horizontal"
        style={{
          position: "relative",
          flexDirection: "row",
          alignItems: "center",
          flexShrink: props.scrollable ? 0 : 1,
          minWidth: 0,
          flexGrow: phoneStrip() ? 1 : undefined,
          justifyContent: phoneStrip() ? "space-between" : undefined,
          gap: phoneStrip() ? space(2) : isSm() ? space(4) : space(5),
        }}
      >
        <SelectionCapsule
          testID="underline-tabs-indicator"
          mode="underline"
          compact={props.compact}
          instantMotion={props.instantMotion}
          value={() => props.value}
          frames={frames}
          style={underline}
        />
        <Each of={props.options} key={option => option.value}>
          {option => {
            const active = () => option().value === props.value;
            const hovered = signal(false);
            const paint = computed(() => active() ? selectedPaint() : surfacePaint("tab", { hovered: hovered() }));
            const color = () => active() ? selectedColor() : paint().ink ?? mutedColor();
            return (
              <Tab
                hitSlop={props.hitSlop}
                accessibilityLabel={option().accessibilityLabel}
                selected={active()}
                onMouseEnter={() => hovered.set(true)}
                onMouseLeave={() => hovered.set(false)}
                onPress={() => props.onChange(option().value)}
                onLayout={event => {
                  const x = event.bounds.origin.x;
                  const y = event.bounds.origin.y;
                  const width = event.bounds.size.width;
                  const h = event.bounds.size.height;
                  const held = frames()[option().value];
                  if (held && held.x === x && held.y === y && held.width === width && held.height === h) return;
                  frames.update(all => ({ ...all, [option().value]: { x, y, width, height: h } }));
                }}
                style={{
                  position: "relative",
                  flexDirection: "row",
                  alignItems: "center",
                  flexShrink: props.scrollable ? 0 : 1,
                  minWidth: phoneStrip() ? 44 : 0,
                  minHeight: phoneStrip() ? 44 : undefined,
                  justifyContent: phoneStrip() ? "center" : undefined,
                  gap: space(1),
                  paddingTop: space(1),
                  paddingBottom: isSm() ? 9 : 10,
                  cursor: "pointer",
                  userSelect: "none",
                  ...pressTransition(MOTION_DURATION.fast),
                  ...(paint().style?.clipPath ? undefined : paint().style),
                }}
                hoverStyle={paint().style?.backgroundColor ? undefined : { opacity: 0.92 }}
                activeStyle={tactileActiveStyle(0.98)}
                focusVisibleStyle={props.focusVisibleStyle ?? focusPaint()}
              >
                <CutBackdrop style={paint().style} />
                <If when={option().icon ?? ""}>
                  {iconName => (
                    <Icon
                      name={iconName()}
                      size={isSm() ? 13 : 14}
                      tint={color()}
                    />
                  )}
                </If>
                <Text
                  style={{
                    flexShrink: props.scrollable ? 0 : 1,
                    minWidth: 0,
                    color: color(),
                    fontSize: textSize(isSm() ? 13 : 14),
                    fontWeight: uiFontWeight(active() ? "600" : "500"),
                    lineHeight: textLineHeight(isSm() ? 13 : 14, 1.3),
                    numberOfLines: 1,
                    textOverflow: props.scrollable ? undefined : "ellipsis",
                  }}
                >
                  {option().label}
                </Text>
                <If
                  when={
                    option().badge !== undefined && option().badge !== null
                      ? String(option().badge)
                      : ""
                  }
                >
                  {badgeText => (
                    <Text
                      style={{
                        flexShrink: 0,
                        color: paint().ink ?? (active() ? (props.colors?.textSecondary ?? token("color.content.secondary")) : mutedColor()),
                        fontSize: textSize(11),
                        fontWeight: uiFontWeight("600"),
                        fontVariant: ["tabular-nums"],
                        lineHeight: textLineHeight(11, 1.24),
                      }}
                    >
                      {badgeText()}
                    </Text>
                  )}
                </If>
                <If when={active() && !measured()}>
                  <View
                    style={{
                      position: "absolute",
                      left: 0,
                      right: 0,
                      bottom: -1,
                      height: 2,
                      ...underline(),
                      pointerEvents: "none",
                    }}
                  />
                </If>
              </Tab>
            );
          }}
        </Each>
      </Tabs>
      <If when={Boolean(props.extra)}>
        <View style={{ flexShrink: 0, paddingBottom: space(1) }}>{props.extra}</View>
      </If>
    </View>
  );
}
