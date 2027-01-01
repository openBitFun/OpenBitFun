// The MiniApp overlay and the main window share session stores. Render both
// surfaces so a misrouted recovery has a real split session to land in.
import "./installObpSocket";
import { subscribeAgentEvents } from "../../src/agentEvents";
import { mount, Text, View } from "nsh";
import { openHostEventChannel } from "../../src/bridge";
import { companionTurnError, loadCompanionTurns, selectCompanionSession } from "../../src/companionSessionStore";
import { fleetDeviceById } from "../../src/fleetStore";
import { MiniAppCompanionSessionScene, SessionsScene } from "../../src/scenes/SessionsScene";
import { secondaryTurnError, selectSecondarySession } from "../../src/splitSessionStore";
import {
  companionChatOpen, focusedPane, focusPane, loadTurns, loadWorkspaces, navigateScene, selectSession, turnError,
} from "../../src/state";

openHostEventChannel();
subscribeAgentEvents();
void loadWorkspaces();

function CompanionHarness() {
  return <View style={{ flex: 1 }}>
    <Text role="button" onPress={() => {
      navigateScene("sessions");
      selectSession("session-1", "entry");
      selectSecondarySession("shared-id", "entry", "workspace-1");
      focusPane(0);
      companionChatOpen.set(true);
      selectCompanionSession("shared-id", "owner", "companion-workspace");
    }}>{fleetDeviceById("owner") ? "Open both" : "Loading"}</Text>
    <Text role="button" onPress={() => {
      selectSession("mirror", "entry", "workspace-1", { freshlyCreated: true });
      selectCompanionSession("mirror", "entry", "workspace-1", { freshlyCreated: true });
    }}>Mirror session</Text>
    <Text role="button" onPress={async () => {
      await loadTurns("mirror");
      await loadCompanionTurns("mirror");
    }}>Reload both</Text>
    <Text>{`Focus: ${focusedPane()}`}</Text>
    <Text>{`Main: ${turnError()} | Split: ${secondaryTurnError()} | Companion: ${companionTurnError()}`}</Text>
    <View style={{ flex: 1, flexDirection: "row" }}>
      <View style={{ flex: 2 }}><SessionsScene /></View>
      <View style={{ flex: 1 }}><MiniAppCompanionSessionScene /></View>
    </View>
  </View>;
}

mount(CompanionHarness);
