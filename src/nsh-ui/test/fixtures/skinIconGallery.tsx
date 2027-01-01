import { mount, signal, Text, View } from "nsh";
import { Glyph, UiTheme } from "../../../../design-system/packages/nsh-ui/src/appearance";
import { Icon as LibraryIcon } from "../../../../design-system/packages/nsh-ui/src/icon";
import { noteFleetEntryDevice } from "../../src/bridge";
import { retryFailedSkinIcons } from "../../src/skinIcons";
import { componentAppearance, SkinRegionContext, type SkinRegion } from "../../src/theme";
import { currentAppearanceSelection, loadAppearance, syncAppearanceFromHost } from "../../src/themeStore";
import { Icon } from "../../src/ui/icons";

function Gallery() {
  const visible = signal(true);
  const regions: SkinRegion[] = ["session", "navigation", "auxiliary"];
  noteFleetEntryDevice("first");
  void loadAppearance().then(() => syncAppearanceFromHost());
  return <View>
    <Text>{currentAppearanceSelection()}</Text>
    <If when={visible()}>
      <Each of={regions}>{region => <SkinRegionContext.Provider value={region()}>
        <Icon name="plus" testID={region() + "-app"} />
        <UiTheme.Provider value={componentAppearance()}>
          <LibraryIcon name="plus" testID={region() + "-shared"} />
          <Glyph paths="plus" size={16} testID={region() + "-glyph"} />
        </UiTheme.Provider>
      </SkinRegionContext.Provider>}</Each>
    </If>
    <View role="button" onPress={() => visible.update(value => !value)}><Text>Toggle icons</Text></View>
    <View role="button" onPress={() => void syncAppearanceFromHost()}><Text>Reload</Text></View>
    <View role="button" onPress={retryFailedSkinIcons}><Text>Repair</Text></View>
    <View role="button" onPress={() => noteFleetEntryDevice("second")}><Text>Change entry</Text></View>
  </View>;
}

mount(Gallery);
