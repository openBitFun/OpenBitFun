import "./installObpSocket";
import { effect, host, lifecycle, mount, signal, Text, View } from "nsh";
import { subscribeAgentEvents } from "../../src/agentEvents";
import { fleetActive, installWindowShell, openHostEventChannel } from "../../src/bridge";
import { createBrowserShell } from "../../src/browserShell";
import { MiniAppCompanionSurface } from "../../src/compactChatWindow";
import { selectCompanionSession } from "../../src/companionSessionStore";
import { deviceTree } from "../../src/deviceTree";
import { companionChatOpen, loadWorkspaces, navigateScene, selectSession } from "../../src/state";

const native = host.params.native === true;
const focused = signal(true);
const browser = createBrowserShell();
installWindowShell(native ? { ...browser, isFocused: async () => !focused() } : browser);
openHostEventChannel();
subscribeAgentEvents();
void loadWorkspaces();

function CompanionReadApp() {
  const pageFocus = signal("");
  if (!native) effect(() => {
    const state = lifecycle();
    void browser.isFocused().then(value => pageFocus.set(`${state} / ${value ? "focused" : "blurred"}`));
  });
  const mark = (device: string) => fleetActive()
    ? deviceTree().find(row => row.deviceId === device)?.workspaces[0]?.sessions[0]?.mark
    : deviceTree()[0]?.workspaces[0]?.sessions.find(row => row.sessionId === device)?.mark;
  return <View style={{ flex: 1 }}>
    <Text>{pageFocus()}</Text>
    <Text role="button" onPress={() => {
      selectSession(fleetActive() ? "shared" : "entry", "entry", "workspace-1");
      navigateScene(native ? "sessions" : "library");
      if (fleetActive()) selectCompanionSession("shared", "peer", "workspace-2");
      else selectCompanionSession("peer", "", "workspace-1");
    }}>{mark("peer") ? "Bind" : "Loading"}</Text>
    <Text role="button" onPress={() => companionChatOpen.set(true)}>Show chat</Text>
    <Text role="button" onPress={() => focused.update(value => !value)}>Switch focus</Text>
    <Text>{`Main ${mark("entry")} / Chat ${mark("peer")}`}</Text>
    <If when={companionChatOpen()}>
      <MiniAppCompanionSurface nativeWindow={native} getHandle={() => ({
        isFocused: focused, focus() {}, show() {}, close() {}, setLevel() {}, titleBarLeft: () => 0, titleBarRight: () => 0,
      })} />
    </If>
  </View>;
}

mount(CompanionReadApp);
