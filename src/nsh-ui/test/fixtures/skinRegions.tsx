import { mount, signal, Text, View } from "nsh";
import { noteFleetEntryDevice } from "../../src/bridge";
import { WorkspaceMediaContext, SkinRegionContext, type SkinRegion } from "../../src/theme";
import { applyAppearanceEffect, currentAppearanceSelection, loadAppearance, syncAppearanceFromHost } from "../../src/themeStore";
import { hasWorkspaceMedia, SessionSkin, SkinMediaPrompt, WorkspaceSkin } from "../../src/ui/SessionSkin";
import { wallpaperPaused } from "../../src/ui/FileMediaPlayer";

function Regions() {
  const visible = signal(true);
  const regions: SkinRegion[] = ["session", "navigation", "auxiliary"];
  noteFleetEntryDevice("first");
  void loadAppearance().then(() => syncAppearanceFromHost());
  return <View style={{ flex: 1 }}>
    <WorkspaceMediaContext.Provider value={hasWorkspaceMedia}>
      <View style={{ flexDirection: "row", flex: 1 }}>
        <WorkspaceSkin />
        <Each of={regions}>{region => <If when={region() !== "navigation" || visible()}>
          <SkinRegionContext.Provider value={region()}>
            <View style={{ flex: 1, minWidth: 0, justifyContent: "center" }}>
              <SessionSkin region={region()} />
              <SkinMediaPrompt region={region()} />
            </View>
          </SkinRegionContext.Provider>
        </If>}</Each>
      </View>
    </WorkspaceMediaContext.Provider>
    <Text>{wallpaperPaused() ? "Playback paused" : "Playback enabled"}</Text>
    <View role="button" onPress={() => visible.update(value => !value)}><Text>Toggle navigation</Text></View>
    <View role="button" onPress={() => void syncAppearanceFromHost()}><Text>Reload</Text></View>
    <View role="button" onPress={() => void applyAppearanceEffect(currentAppearanceSelection(), "theme-media")}><Text>Media saved</Text></View>
    <View role="button" onPress={() => noteFleetEntryDevice("second")}><Text>Change entry</Text></View>
  </View>;
}

mount(Regions);
