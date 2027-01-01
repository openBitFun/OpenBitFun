// Already connected, as a controller or a device-served tab. Keep the OBP transport identical.
import "./installObpSocket";
import "../../src/agentEvents";
import { cleanup, host, mount, View } from "nsh";
import { initAccountSync } from "../../src/accountSyncStore";
import { openHostEventChannel } from "../../src/bridge";
import { installControllerPort } from "../../src/controller/controllerPort";
import { createWebController } from "../../src/controller/webController";
import { installControlPresenter } from "../../src/controlPresenter";
import { SettingsScene } from "../../src/scenes/SettingsScene";
import { controllerParams } from "../../src/servedBackend";
import { loadWorkspaces } from "../../src/state";
import { compactLayout, palette } from "../../src/theme";
import { loadAppearance, syncAppearanceFromHost } from "../../src/themeStore";

const params = controllerParams(host.params);
if (params) {
  const web = createWebController(params);
  installControllerPort(host.params.viewer === "phone" ? { ...web, kind: "native" } : web);
}
mount(() => {
  compactLayout.set(host.params.viewer === "phone");
  openHostEventChannel();
  void loadWorkspaces();
  void loadAppearance().then(() => syncAppearanceFromHost({ initial: true }));
  initAccountSync();
  cleanup(installControlPresenter({ openSettingsPage() {}, openFolder() {}, newWorkspace() {}, newSession() {} }));
  return <View testID="surface" style={{ flex: 1, backgroundColor: palette().canvas }}><SettingsScene /></View>;
});
