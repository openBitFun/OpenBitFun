import { computed, View, type JSX, type StyleProp, type ViewStyle } from "nsh";
import { SurfaceInk, surfaceInk } from "../../../../design-system/packages/nsh-ui/src/appearance";
import { designTokens } from "../generated/designTokens";
import { compactLayout, layout, palette, skinPaint, textStyle, type TextRole, type TextStyleOptions } from "../theme";

const metrics = designTokens.metrics.toolbar;

export { surfaceInk as toolbarInk };

export function toolbarTextStyle(role: TextRole, fallback?: TextStyleOptions) {
  const color = surfaceInk();
  return textStyle(role, color ? { ...fallback, color } : fallback);
}

export function Toolbar(props: {
  size?: "sm" | "md";
  leading: JSX.Element;
  trailing?: JSX.Element;
  style?: StyleProp<ViewStyle>;
}) {
  const height = () => props.size === "md" ? metrics.mdHeight : metrics.smHeight;
  const paint = computed(() => skinPaint("toolbar"));
  const padding = () => props.size === "md" ? {
    paddingTop: metrics.mdPaddingTop, paddingBottom: metrics.mdPaddingBottom,
    paddingLeft: metrics.mdPaddingLeft, paddingRight: metrics.mdPaddingRight,
  } : { paddingHorizontal: metrics.smPaddingInline, paddingVertical: metrics.smPaddingBlock };
  return (
    <SurfaceInk.Provider value={() => paint().ink}>
      <View style={[{
        width: "100%", minWidth: 0, flexShrink: 0, flexDirection: "row", alignItems: "center",
        minHeight: compactLayout() ? Math.max(height(), layout.touchTarget) : height(),
        gap: metrics.groupGapMd, ...padding(), borderBottomWidth: 1,
        borderColor: palette().borderSubtle, backgroundColor: palette().panelRaised,
      }, props.style, paint().style]}>
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: metrics.groupGapMd }}>
          {props.leading}
        </View>
        <If when={Boolean(props.trailing)}>
          <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", gap: metrics.groupGapSm }}>
            {props.trailing}
          </View>
        </If>
      </View>
    </SurfaceInk.Provider>
  );
}

export function ToolbarSeparator(props: { testID?: string } = {}) {
  return <View testID={props.testID} accessibilityElementsHidden style={{ width: 1, height: metrics.separatorHeight,
    flexShrink: 0, backgroundColor: palette().borderSubtle }} />;
}
