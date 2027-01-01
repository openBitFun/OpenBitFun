// Headless harness verifying the desktop Remote Desktop connecting toast lifecycle.
import { host, mount, signal, Text, View } from "nsh";
import type { BackendConnection } from "../../src/backendConnection";
import { installBackendConnection } from "../../src/bridge";
import { closeRemoteDesktop, openRemoteDesktop } from "../../src/remoteDesktopStore";
import { installRemoteDesktopWindowDriver, startRemoteDesktopWindow } from "../../src/remoteDesktopWindow";
import { palette } from "../../src/theme";
import { ToastHost } from "../../src/ui/overlays";

type PendingOpen = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};

let pendingOpen: PendingOpen | null = null;
let openCount = 0;
let emitEvent: ((events: Array<{ seq: number; origin?: string; event: string; payload: unknown }>) => void) | null = null;
const openCountLabel = signal("opens:0");

const fakeConn: BackendConnection = {
  kind: "native",
  state: () => "connected",
  error: () => "",
  lastSeq: () => 0,
  async ready() {
    return { version: "2.0.0", platform: "macos", dataDir: "/tmp" };
  },
  async invoke<T>(command: string): Promise<T> {
    if (command === "remote_desktop_local_viewer_open") {
      openCount += 1;
      openCountLabel.set(`opens:${openCount}`);
      return await new Promise<T>((resolve, reject) => {
        pendingOpen = { resolve: value => resolve(value as T), reject };
      });
    }
    return { closed: true } as T;
  },
  subscribe(handler) {
    emitEvent = handler as typeof emitEvent;
    return () => {
      emitEvent = null;
    };
  },
};

installBackendConnection(fakeConn);
installRemoteDesktopWindowDriver({
  open() {
    return {
      focus: () => undefined,
      show: () => undefined,
      close: () => undefined,
      setTitle: () => undefined,
      titleBarLeft: () => 78,
      titleBarRight: () => 0,
      isFullscreen: () => false,
      toggleFullscreen: () => undefined,
    };
  },
});

function resolvePending(payload: Record<string, unknown>) {
  const current = pendingOpen;
  pendingOpen = null;
  current?.resolve({
    viewerId: `rdv-${openCount}`,
    sessionId: `rd-${openCount}`,
    viewerUrl: "",
    nativeWindow: true,
    transportMode: "rustdesk_link",
    routeTier: "direct_lan",
    codec: "hevc",
    chroma444: false,
    displays: [],
    ...payload,
  });
}

function rejectPending(code: string) {
  const current = pendingOpen;
  pendingOpen = null;
  current?.reject(new Error(code));
}

function LaunchToastHarness() {
  startRemoteDesktopWindow({ force: true });
  const deviceName = typeof host.params.deviceName === "string" ? host.params.deviceName : "Studio Mac";
  return (
    <View style={{ flex: 1, backgroundColor: palette().canvas }}>
      <Text testID="open-count">{openCountLabel()}</Text>
      <View role="button" accessibilityLabel="open-desktop" onPress={() => void openRemoteDesktop("dev-remote-1", deviceName)}>
        <Text>open-desktop</Text>
      </View>
      <View role="button" accessibilityLabel="open-unnamed" onPress={() => void openRemoteDesktop("dev-remote-2", "   ")}>
        <Text>open-unnamed</Text>
      </View>
      <View role="button" accessibilityLabel="resolve-native" onPress={() => resolvePending({ nativeWindow: true })}>
        <Text>resolve-native</Text>
      </View>
      <View role="button" accessibilityLabel="resolve-native-locked" onPress={() => resolvePending({ nativeWindow: true, screenLocked: true })}>
        <Text>resolve-native-locked</Text>
      </View>
      <View role="button" accessibilityLabel="resolve-webview" onPress={() => resolvePending({
        nativeWindow: false,
        viewerUrl: "http://127.0.0.1:49996/#v2." + "a".repeat(64),
      })}>
        <Text>resolve-webview</Text>
      </View>
      <View role="button" accessibilityLabel="reject-disabled" onPress={() => rejectPending("remote_desktop_access_disabled")}>
        <Text>reject-disabled</Text>
      </View>
      <View role="button" accessibilityLabel="emit-viewer-closed" onPress={() => {
        emitEvent?.([{
          seq: 1,
          event: "remote-desktop://viewer-closed",
          payload: { viewerId: `rdv-${openCount}`, sessionId: `rd-${openCount}` },
        }]);
      }}>
        <Text>emit-viewer-closed</Text>
      </View>
      <View role="button" accessibilityLabel="close-desktop" onPress={() => void closeRemoteDesktop()}>
        <Text>close-desktop</Text>
      </View>
      <ToastHost />
    </View>
  );
}

mount(LaunchToastHarness);
