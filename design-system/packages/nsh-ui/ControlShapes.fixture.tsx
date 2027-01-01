import { mount, signal, Text, View } from "nsh";
import systemTokens from "../design-tokens/dist/tokens.json";
import theme from "../theme-openbitfun/dist/theme-data.json";
import * as ui from "./src/index";

const appearance = {
  tokens: { ...systemTokens, ...theme.light },
  fontFamily: systemTokens["font.family.sans"],
  monospace: systemTokens["font.family.mono"],
};
const options = [{ value: "one", label: "One" }, { value: "two", label: "Two" }];
const noop = () => {};
const skin = signal<"default" | "square" | "cut" | "rounded">("default");
const dialog = signal(false);
const themed: ui.UiAppearance = {
  ...appearance,
  shapeStyle(role) {
    if (skin() === "rounded" && role !== "control") return { borderRadius: role === "card" ? 12 : 7 };
    return { borderRadius: 0, clipPath: skin() === "square" ? undefined
      : "polygon(0 0, calc(100% - 6px) 0, 100% 6px, 100% 100%, 6px 100%, 0 calc(100% - 6px))" };
  },
  surfacePaint(role) {
    return { style: skin() === "rounded" && role === "field" ? { borderRadius: 5 } : themed.shapeStyle!("control") };
  },
};

mount(() => <ui.UiTheme.Provider value={skin() === "default" ? appearance : themed}>
  <View style={{ alignItems: "flex-start", gap: 8 }}>
    {/* A sibling under the controls makes a hit outside a cut mask observable. */}
    <View testID="behind" style={{ position: "absolute", width: "100%", height: "100%" }} />
    <ui.Button label="Save" variant="primary" onPress={noop} />
    <ui.Button label="Small" size="xs" testID="small" touch onPress={noop} />
    <ui.Button label="Explicit" pill onPress={noop} />
    <ui.TouchButton label="Touch" onPress={noop} />
    <ui.IconButton label="Circle" name="plus" shape="circle" onPress={noop} />
    <ui.Capsule label="Split" layout="split" onPress={noop} action={{ label: "Action", onPress: noop }} />
    <ui.SearchInput testID="search" searchLabel="Search" searchPlaceholder="Search" clearLabel="Clear" value="" onChange={noop} />
    <ui.NavigationItem label="Find" variant="search" onPress={noop} />
    <ui.TabGroup label="Modes" variant="compact" items={options} value="one" onChange={noop} />
    <ui.SegmentedControl label="Scope" options={[{ value: "all", label: "All" }]} />
    <ui.PillTabs items={[{ id: "files", label: "Files" }]} activeId="files" onSelect={noop} />
    <ui.StatusPill accessibilityLabel="Status" label="Ready" />
    <ui.StatusPill compact accessibilityLabel="Compact" label="New" />
    <ui.StatusPill shape="pill" accessibilityLabel="Legacy" label="Custom" />
    <ui.NumberBadge label="Count" value={123} />
    <ui.StatusDot size={12} accessibilityLabel="Online" />
    <ui.Avatar label="Profile" name="User" size={40} />
    <View style={{ flexDirection: "row", pointerEvents: "box-none" }}>
      <ui.IconButton label="Icon" name="plus" testID="icon" boxSize={44} surfaceSize={28} onPress={noop} />
      <ui.Button label="Local" testID="local" touch style={[[{ borderRadius: 4 }], { minWidth: 60 }]} onPress={noop} />
      <ui.FieldSurface shape="pill" surfaceHeight={26} style={{ width: 72, height: 44 }} testID="inset" />
      <ui.Card testID="card"><Text>Card</Text></ui.Card>
    </View>
    <ui.RadioOptions label="Layout" items={[{ value: "n", label: "Narrow" }, { value: "w", label: "Wide" }]} value="n" onChange={noop} axis="horizontal">
      {item => <Text>{item().label}</Text>}
    </ui.RadioOptions>
    <View style={{ flexDirection: "row" }}>
      <Each of={["square", "cut", "rounded", "default"] as const}>{value => (
        <ui.Button size="xs" label={value()} onPress={() => skin.set(value())} />
      )}</Each>
      <ui.Button size="xs" label="Dialog" onPress={() => dialog.set(true)} />
    </View>
    <ui.ModalDialog title="Corners" open={dialog()} onClose={() => dialog.set(false)} />
  </View>
</ui.UiTheme.Provider>);
