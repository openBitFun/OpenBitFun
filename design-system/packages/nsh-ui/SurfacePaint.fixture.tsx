import { mount, signal, Text, View } from "nsh";
import systemTokens from "../design-tokens/dist/tokens.json";
import theme from "../theme-openbitfun/dist/theme-data.json";
import * as ui from "./src/index";
import { ToastSurface } from "./src/toastSurface";
import { fieldInputColors } from "./src/fieldSurface";

const colors = theme.light;
const base = {
  tokens: { ...systemTokens, ...colors },
  fontFamily: systemTokens["font.family.sans"],
  monospace: systemTokens["font.family.mono"],
};
const painted: ui.UiAppearance = {
  ...base,
  surfacePaint(role, state) {
    const row = role === "menuItem" || role === "pickerItem" || role === "tab";
    const borderRadius = row ? 2 : 3;
    if (state?.danger || state?.disabled || role === "tabBar") return { style: { borderRadius } };
    if (role === "toolbar" || ((role === "field" || role === "tab") && state?.hovered && !state.selected)) {
      return { style: { borderRadius, backgroundColor: colors["color.field.background"] }, ink: colors["color.accent.default"] };
    }
    if (state?.selected) return { style: { borderRadius, backgroundColor: colors["color.accent.default"] },
      ink: colors["color.action.primary.content"] };
    if (row) return { style: { borderRadius }, ink: state?.hovered ? colors["color.accent.default"] : undefined };
    return { style: { borderRadius, backgroundColor: colors["color.accent.default"] }, ink: colors["color.action.primary.content"] };
  },
};
const styled = signal(true);
const opened = signal(false);
const selected = signal("a");
const dialog = signal(false);
const search = signal("");
const options = [{ value: "a", label: "Alpha" }, { value: "b", label: "Beta" }];

// Headless NSH exposes text spans, not the native editor's resolved caret color.
function Editor(props: { id: string }) {
  const original = colors["color.status.danger.content"];
  return <>
    <ui.FieldInput testID={props.id} value="Text" style={{ color: original, caretColor: original }} />
    <Text testID={props.id + "-ink"} style={{ color: fieldInputColors()?.color ?? original }}>Text color</Text>
    <Text testID={props.id + "-caret"} style={{ color: fieldInputColors()?.caretColor ?? original }}>Caret</Text>
  </>;
}
mount(() => <ui.UiTheme.Provider value={styled() ? painted : base}>
  <View style={{ width: 340, gap: 8 }}>
    <ui.Button label="Change appearance" onPress={() => styled.set(!styled())} />
    <ui.Button label="Actions" variant="ghost" onPress={() => opened.set(true)} />
    <ui.DropdownMenu open={opened()} anchor={{ x: 100, y: 100 }} onClose={() => opened.set(false)}
      itemShape="pill" instantMotion confirmationLabels={{ cancel: "Cancel", confirm: "Confirm" }}
      items={[
        { id: "first", label: "First" },
        { id: "chosen", label: "Selected", active: true, hint: "Current", trailingHint: "Hint", icon: "plus" },
        { id: "blocked", label: "Blocked", disabled: true },
        { id: "remove", label: "Remove", danger: true },
        { id: "more", label: "More", submenu: [{ id: "child", label: "Child", active: true }] },
      ]} />
    <ui.SelectDropdown testID="choice" options={options} instantMotion value={selected()} onChange={selected.set}
      labels={{ selection: "Selection", filter: "Filter", filterPlaceholder: "Filter options", empty: "Empty" }} />
    <ui.SearchInput testID="search" variant="embedded" value={search()} onChange={search.set} countLabel="Matches"
      searchLabel="Search" searchPlaceholder="Search" clearLabel="Clear" />
    <Editor id="bare" />
    <ui.FieldSurface testID="painted-field">
      <Editor id="painted-input" />
    </ui.FieldSurface>
    <ui.StatusPill label="Ready" accessibilityLabel="State" />
    <ui.TabGroup items={options} value={selected()} onChange={selected.set} label="Mode" />
    <ui.SegmentedControl label="Interval" variant="segmented" value={selected()} onValueChange={selected.set}
      options={[{ value: "a", label: "Daily" }, { value: "b", label: "Weekly" }, { value: "c", label: "Deny", tone: "danger" }]} />
    <ui.UnderlineTabs value={selected()} onChange={selected.set} instantMotion
      options={[{ value: "a", label: "Timeline" }, { value: "b", label: "Schedule", badge: "7", accessibilityLabel: "Schedule" }]} />
    <ToastSurface testID="message" message="Saved" />
    <ui.Toolbar testID="tools" size="sm" leading={<ui.TextLabel>Tools</ui.TextLabel>} trailing={<>
      <ui.Button size="xs" variant="ghost" label="Quiet" onPress={() => {}} />
      <ui.Button size="xs" variant="primary" label="Filled" onPress={() => {}} />
      <ui.Button size="xs" variant="ghost" tone="danger" label="Danger" onPress={() => {}} />
      <ui.IconButton name="plus" size="xs" label="Plus" onPress={() => {}} />
    </>} />
    <ui.Toolbar size="sm"
      leading={<ui.TabGroup variant="quiet" items={[{ value: "one", label: "Here" }, { value: "two", label: "Away" }]}
        value="one" onChange={() => {}} />}
      trailing={<ui.FieldSurface appearance="embedded">
        <ui.Button size="xs" variant="ghost" label="In field" onPress={() => {}} />
      </ui.FieldSurface>} />
    <ui.Button label="Show dialog" onPress={() => dialog.set(true)} />
    <ui.ModalDialog title="Dialog title" open={dialog()} onClose={() => dialog.set(false)} />
  </View>
</ui.UiTheme.Provider>);
