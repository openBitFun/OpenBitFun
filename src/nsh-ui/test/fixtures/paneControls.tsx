import { mount, signal, Text, View } from "nsh";
import {
  appearanceId, customThemes, getAppearancePreset, palette, SkinRegionContext,
  space, textStyle, type CustomTheme,
} from "../../src/theme";
import { Badge, Button } from "../../src/ui/primitives";
import { SidebarRow } from "../../src/ui/SidebarRow";
import { TabGroup } from "../../src/ui/TabGroup";
import { paneSelectionText, skinSurfaceStyle, toolCanvas } from "../../src/ui/skinStyle";
import { documentTabStyle } from "../../src/ui/workbenchLayout";

function PaneControls() {
  const day = getAppearancePreset("openbitfun-china-style").palette;
  const night = getAppearancePreset("openbitfun-midnight").palette;
  const metrics = { mediaOpacity: 25, patternOpacity: 8, spacing: 36 };
  const theme: CustomTheme = {
    id: "custom-columns", label: "Three columns", isLight: false, palette: {},
    skin: {
      ...metrics,
      navigation: { ...metrics, isLight: true, palette: day, buttonShape: "square",
        selection: night.canvas, selectionText: night.text, selectedShape: "cut" },
      auxiliary: { ...metrics, isLight: false, palette: night, buttonShape: "pill",
        selection: day.canvas, selectionText: day.text, selectedShape: "rounded", glow: true, glass: true },
    },
  };
  customThemes.set([theme]);
  appearanceId.set(theme.id);
  const selected = signal(true);
  const mode = signal<"name" | "content">("name");
  return <View style={{ flexDirection: "row", gap: space.md }}>
    <SkinRegionContext.Provider value="navigation">
      <View testID="left" style={{ flex: 1, backgroundColor: palette().chromeBg }}>
        <SidebarRow label="Workspace" active={selected()} onPress={() => selected.set(!selected())}
          trailing={<Badge label="Source" surface="chrome" ink={paneSelectionText(selected())} />} />
        <Button testID="left-action" label="Reset" onPress={() => appearanceId.set("openbitfun-dark")} />
      </View>
    </SkinRegionContext.Provider>
    <View testID="center" style={{ flex: 1, backgroundColor: toolCanvas() }} />
    <SkinRegionContext.Provider value="auxiliary">
      <View testID="right" style={{ flex: 1, backgroundColor: toolCanvas(), ...skinSurfaceStyle("pane") }}>
        <View testID="tab" style={documentTabStyle(true)}>
          <Text style={textStyle("label", { color: paneSelectionText(true) ?? palette().text })}>Terminal</Text>
        </View>
        <Button testID="right-action" label="Add" onPress={() => undefined} />
        <TabGroup accessibilityLabel="find" value={mode()} onChange={mode.set}
          items={[{ value: "name", label: "Filename" }, { value: "content", label: "Content" }]} />
      </View>
    </SkinRegionContext.Provider>
  </View>;
}

mount(PaneControls);
