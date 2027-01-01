// Floating compact chat surfaces:
// 1. Compact Mode (`CompactChatSurface` / `startCompactChatWindow`):
//    Opened from the bottom-left account menu; hides the main window and
//    presents the main session surface in a narrow floating window.
// 2. MiniApp Companion Chat (`MiniAppCompanionSurface` / `startMiniAppCompanionWindow`):
//    Opened from standalone SpacePage or native MiniApp windows. Runs in its
//    own floating OS window (or web drawer overlay) bound exclusively to
//    `COMPANION_SLOT` (Pane 2) — never hides, blanks, or mutates the main window.

import {
  cleanup,
  computed,
  effect,
  platform,
  Scroll,
  signal,
  Text,
  View,
  type JSX,
} from "nsh";
import { displays, isAvailable, Window, type WindowOptions, type WindowRef } from "nsh/desktop";
import { fleetActive } from "./bridge";
import { fleetNavigator } from "./fleetStore";
import { tr } from "./i18n";
import {
  activeCompanionMiniAppClaim,
  closeCompactChat,
  closeMiniAppCompanionChat,
  compactChatMode,
  compactChatNativeAvailable,
  compactChatOpen,
  compactChatPinned,
  companionChatNativeAvailable,
  companionChatOpen,
  companionChatPinned,
  companionHeaderTitle,
  expandCompactChatToMainWindow,
  installCompactChatHost,
  installCompanionChatHost,
  openCompanionSessionInMainWindow,
  setCompactChatPinned,
  setCompanionChatPinned,
  type CompactChatMode,
} from "./miniAppChatBridge";
import {
  createFreshCompanionSession,
  selectCompanionSession,
} from "./companionSessionStore";
import { MiniAppCompanionSessionScene, SessionsScene } from "./scenes/SessionsScene";
import { trackCompanionReadView } from "./sessionStatusStore";
import { dockOpenSpaceInAuxPane, openSpace, spaceHostMode } from "./spaceViewStore";
import {
  activeSession,
  activeWorkspace,
  companionSessionDevice,
  companionSessionId,
  companionWorkspaceId,
  createSessionInWorkspace,
  isSessionArchived,
  sessions,
} from "./state";
import { elevationShadow, layout, palette, radii, space, textStyle, uiFontWeight } from "./theme";
import { DeviceSidebarTree } from "./ui/deviceSidebar";
import { Icon } from "./ui/icons";
import { desktopWheelLineHeight } from "./ui/motion";
import { registerEscapeDismiss } from "./ui/overlays";
import { Button, IconButton, TooltipBubble } from "./ui/primitives";
import { SessionKeyboardRoot } from "./ui/SessionKeyboard";
import { WindowsChromeTitleBar } from "./ui/titleBar";

export const COMPACT_CHAT_WINDOW_ID = "openbitfun-compact-chat";
export const MINIAPP_COMPANION_WINDOW_ID = "openbitfun-miniapp-companion-chat";
export const COMPACT_CHAT_WIDTH = 400;
export const COMPACT_CHAT_HEIGHT = 680;
export const COMPACT_CHAT_MIN_WIDTH = 340;
export const COMPACT_CHAT_MIN_HEIGHT = 480;

export interface CompactChatWindowHandle {
  focus(): void;
  show(): void;
  close(): void;
  setLevel(level: "floating" | "normal"): void;
  titleBarLeft(): number;
  titleBarRight(): number;
  isFullscreen?(): boolean;
  isFocused?(): boolean;
}

export interface CompactChatWindowDriver {
  open(
    render: () => JSX.Element,
    options: WindowOptions,
    events: { onClosePress?: () => void; onClose?: () => void },
  ): CompactChatWindowHandle;
}

const nshCompactChatWindowDriver: CompactChatWindowDriver = {
  open(render, options, events) {
    const ref: WindowRef = Window.open(render, options);
    if (events.onClosePress) ref.on("closePress", () => events.onClosePress?.());
    if (events.onClose) ref.on("close", () => events.onClose?.());
    return {
      focus: () => {
        ref.show();
        ref.focus();
      },
      show: () => ref.show(),
      close: () => ref.close(),
      setLevel: level => ref.set({ level }),
      titleBarLeft: () => ref.titleBar().left,
      titleBarRight: () => ref.titleBar().right,
      isFullscreen: () => ref.state()?.mode === "fullScreen",
      isFocused: () => {
        const state = ref.state();
        return Boolean(state?.visible && state.focused);
      },
    };
  },
};

let compactWindowDriver: CompactChatWindowDriver = nshCompactChatWindowDriver;

export function installCompactChatWindowDriver(next: CompactChatWindowDriver | null): CompactChatWindowDriver {
  const prev = compactWindowDriver;
  compactWindowDriver = next ?? nshCompactChatWindowDriver;
  return prev;
}

export interface CompactChatWindowHostDeps {
  showMain(): void;
  hideMain(): void;
  mainWindowBounds?(): { origin: { x: number; y: number }; size: { width: number; height: number } } | null;
}

export interface CompanionChatWindowHostDeps {
  mainWindowBounds?(): { origin: { x: number; y: number }; size: { width: number; height: number } } | null;
}

function floatingHeaderInsets(
  nativeWindow: boolean | undefined,
  getHandle: (() => CompactChatWindowHandle | null) | undefined,
) {
  const os = platform.os;
  const titleBarLeft = () => getHandle?.()?.titleBarLeft() ?? 0;
  const titleBarRight = () => getHandle?.()?.titleBarRight() ?? 0;
  const isFullscreen = () => getHandle?.()?.isFullscreen?.() ?? false;
  const hasWindowsTitleBar = () => Boolean(nativeWindow) && os === "windows" && !isFullscreen();
  const leftInset = () => {
    if (!nativeWindow || os !== "macos" || isFullscreen()) return space.sm;
    const left = titleBarLeft();
    return left > 0 ? Math.max(layout.trafficLightInset, Math.ceil(left) + space.sm) : layout.trafficLightInset;
  };
  const rightInset = () =>
    nativeWindow && os !== "macos" && !hasWindowsTitleBar()
      ? Math.max(space.sm, Math.ceil(titleBarRight()))
      : space.sm;
  const showCloseBtn = () =>
    !nativeWindow || (os !== "macos" && !hasWindowsTitleBar() && titleBarRight() === 0);
  return { hasWindowsTitleBar, leftInset, rightInset, showCloseBtn };
}

/**
 * Shared phone-width normal session surface rendered inside either the native
 * desktop Compact Mode floating window or its web overlay fallback.
 */
export function CompactChatSurface(props: {
  nativeWindow?: boolean;
  getHandle?: () => CompactChatWindowHandle | null;
  onExpand?: () => void;
  onClose?: () => void;
}) {
  const showSessions = signal(false);
  const { hasWindowsTitleBar, leftInset, rightInset, showCloseBtn } = floatingHeaderInsets(
    props.nativeWindow,
    props.getHandle,
  );

  const headerTitle = () => {
    const title = activeSession()?.sessionName?.trim();
    if (title) return title;
    const ws = activeWorkspace()?.name?.trim();
    return ws || tr("product.name");
  };

  const startFreshSession = async () => {
    showSessions.set(false);
    await createSessionInWorkspace(tr("nav.newSession"));
  };

  return (
    <SessionKeyboardRoot
      testID="compact-chat-surface"
      accessibilityLabel="compact-chat-surface"
      style={{
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        flexDirection: "column",
        backgroundColor: palette().canvas,
      }}
    >
      <If when={hasWindowsTitleBar()}>
        <WindowsChromeTitleBar
          testID="compact-chat-windows-title-bar"
          title={() => tr("product.name")}
        />
      </If>
      <View
        testID="compact-chat-header"
        desktop={props.nativeWindow && !hasWindowsTitleBar() ? { windowDrag: true } : undefined}
        style={{
          minHeight: layout.topBarHeight,
          flexShrink: 0,
          flexDirection: "row",
          alignItems: "center",
          gap: space.xs,
          paddingLeft: leftInset(),
          paddingRight: rightInset(),
          borderBottomWidth: 1,
          borderColor: palette().borderSubtle,
          backgroundColor: palette().canvas,
        }}
      >
        <IconButton
          icon="sidebar"
          size="xs"
          active={showSessions()}
          accessibilityLabel="compact-chat-sessions"
          tooltip={<TooltipBubble text={tr("shell.compactModeSessions")} />}
          onPress={() => showSessions.update(open => !open)}
        />
        <Text
          style={{
            ...textStyle("label", { color: palette().text }),
            fontWeight: uiFontWeight("600"),
            flex: 1,
            minWidth: 0,
            numberOfLines: 1,
            textOverflow: "ellipsis",
          }}
        >
          {headerTitle()}
        </Text>
        <IconButton
          icon="plus"
          size="xs"
          accessibilityLabel="compact-chat-new-session"
          tooltip={<TooltipBubble text={tr("nav.newSession")} />}
          onPress={() => void startFreshSession()}
        />
        <If when={Boolean(props.nativeWindow)}>
          <IconButton
            icon="pin"
            size="xs"
            active={compactChatPinned()}
            accessibilityLabel="compact-chat-pin"
            tooltip={<TooltipBubble text={tr(compactChatPinned() ? "shell.compactModeUnpin" : "shell.compactModePin")} />}
            onPress={() => setCompactChatPinned(!compactChatPinned())}
          />
        </If>
        <IconButton
          icon="maximize"
          size="xs"
          accessibilityLabel="compact-chat-expand"
          tooltip={<TooltipBubble text={tr("shell.compactModeExpand")} />}
          onPress={() => (props.onExpand ? props.onExpand() : expandCompactChatToMainWindow())}
        />
        <If when={showCloseBtn()}>
          <IconButton
            icon="close"
            size="xs"
            accessibilityLabel="compact-chat-close"
            tooltip={<TooltipBubble text={tr("common.close")} />}
            onPress={() => (props.onClose ? props.onClose() : closeCompactChat())}
          />
        </If>
      </View>

      <View style={{ flex: 1, minWidth: 0, minHeight: 0, flexDirection: "column" }}>
        <If when={showSessions()} else={<SessionsScene />}>
          <Scroll wheelLineHeight={desktopWheelLineHeight()} style={{ flex: 1, minHeight: 0 }}>
            <View style={{ paddingVertical: space.sm }}>
              <DeviceSidebarTree onNavigate={() => showSessions.set(false)} />
            </View>
          </Scroll>
        </If>
      </View>
    </SessionKeyboardRoot>
  );
}

interface CompanionSessionPickerRow {
  sessionId: string;
  deviceId: string;
  workspaceId: string;
  title: string;
  matchesApp: boolean;
}

function CompanionSessionPicker(props: { onSelect: () => void }) {
  const rows = computed<CompanionSessionPickerRow[]>(() => {
    const claim = activeCompanionMiniAppClaim();
    const targetDevice = companionSessionDevice() || claim?.deviceId || "";
    const targetWs = companionWorkspaceId() || claim?.boundWorkspaceId || "";
    const seen = new Set<string>();
    const out: CompanionSessionPickerRow[] = [];

    for (const row of sessions()) {
      if (isSessionArchived(row)) continue;
      const dev = fleetActive() ? (row.deviceId ?? "") : "";
      if (targetDevice && dev && dev !== targetDevice) continue;
      if (targetWs && row.workspaceId && row.workspaceId !== targetWs) continue;
      const key = `${dev}/${row.sessionId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        sessionId: row.sessionId,
        deviceId: dev,
        workspaceId: row.workspaceId || targetWs,
        title: row.sessionName?.trim() || row.sessionId,
        matchesApp: Boolean(claim?.appId && row.customMetadata?.miniappBinding?.appId === claim.appId),
      });
    }

    if (fleetActive()) {
      const nav = fleetNavigator();
      const devNode = targetDevice
        ? nav?.devices.find(d => d.deviceId === targetDevice)
        : nav?.devices[0];
      for (const ws of devNode?.workspaces ?? []) {
        if (targetWs && ws.workspaceId !== targetWs) continue;
        for (const s of ws.sessions ?? []) {
          const key = `${s.deviceId}/${s.sessionId}`;
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({
            sessionId: s.sessionId,
            deviceId: s.deviceId,
            workspaceId: s.workspaceId || ws.workspaceId,
            title: s.title?.trim() || s.sessionId,
            matchesApp: false,
          });
        }
      }
    }

    out.sort((a, b) => Number(b.matchesApp) - Number(a.matchesApp));
    return out.slice(0, 40);
  });

  return (
    <Scroll wheelLineHeight={desktopWheelLineHeight()} style={{ flex: 1, minHeight: 0 }}>
      <View style={{ padding: space.md, gap: space.xs }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingBottom: space.xs }}>
          <Text style={textStyle("caption", { color: palette().textMuted })}>
            {tr("shell.compactModeSessions")}
          </Text>
          <Button
            label={tr("nav.newSession")}
            variant="ghost"
            size="xs"
            leadingIcon="plus"
            accessibilityLabel="companion-picker-new-session"
            onPress={() => {
              props.onSelect();
              void createFreshCompanionSession();
            }}
          />
        </View>
        <If
          when={rows().length > 0}
          else={
            <Text style={{ ...textStyle("smallBody", { color: palette().textMuted }), paddingVertical: space.md }}>
              {tr("spaces.chat.noSessions")}
            </Text>
          }
        >
          <Each of={rows()} key={row => `${row.deviceId}/${row.sessionId}`}>
            {row => {
              const selected = () => companionSessionId() === row().sessionId;
              return (
                <View
                  role="button"
                  accessibilityLabel={`companion-session-pick-${row().sessionId}`}
                  onPress={() => {
                    selectCompanionSession(row().sessionId, row().deviceId, row().workspaceId);
                    props.onSelect();
                  }}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: space.sm,
                    paddingHorizontal: space.sm,
                    paddingVertical: space.sm,
                    borderRadius: radii.md,
                    borderCurve: "continuous",
                    backgroundColor: selected() ? palette().surfaceTertiary : "transparent",
                    cursor: "pointer",
                  }}
                  hoverStyle={{ backgroundColor: palette().panelHover }}
                >
                  <Icon
                    name={row().matchesApp ? "layout-grid" : "message-circle"}
                    size={14}
                    color={row().matchesApp ? palette().accent : palette().textMuted}
                  />
                  <Text
                    style={{
                      ...textStyle("label", { color: palette().text }),
                      flex: 1,
                      minWidth: 0,
                      numberOfLines: 1,
                      textOverflow: "ellipsis",
                    }}
                  >
                    {row().title}
                  </Text>
                </View>
              );
            }}
          </Each>
        </If>
      </View>
    </Scroll>
  );
}

/**
 * Independent MiniApp Companion Floating Chat surface bound exclusively to
 * `COMPANION_SLOT` (Pane 2). Never mutates or blanks the main window.
 */
export function MiniAppCompanionSurface(props: {
  nativeWindow?: boolean;
  getHandle?: () => CompactChatWindowHandle | null;
  onClose?: () => void;
}) {
  const showSessions = signal(false);
  const { hasWindowsTitleBar, leftInset, rightInset, showCloseBtn } = floatingHeaderInsets(
    props.nativeWindow,
    props.getHandle,
  );
  const canDockInApp = () => Boolean(openSpace()) && spaceHostMode() === "page";
  // The picker replaces the transcript. Native focus belongs to this window,
  // while the web overlay shares the page's normal focus check.
  const viewing = computed(() => !showSessions() && (!props.nativeWindow || props.getHandle?.()?.isFocused?.()));
  effect(() => {
    if (viewing()) return trackCompanionReadView(Boolean(props.nativeWindow));
  });

  return (
    <SessionKeyboardRoot
      testID="miniapp-companion-surface"
      accessibilityLabel="miniapp-companion-surface"
      style={{
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        flexDirection: "column",
        backgroundColor: palette().canvas,
      }}
    >
      <If when={hasWindowsTitleBar()}>
        <WindowsChromeTitleBar
          testID="miniapp-companion-windows-title-bar"
          title={() => activeCompanionMiniAppClaim()?.title || tr("product.name")}
        />
      </If>
      <View
        testID="miniapp-companion-header"
        desktop={props.nativeWindow && !hasWindowsTitleBar() ? { windowDrag: true } : undefined}
        style={{
          minHeight: layout.topBarHeight,
          flexShrink: 0,
          flexDirection: "row",
          alignItems: "center",
          gap: space.xs,
          paddingLeft: leftInset(),
          paddingRight: rightInset(),
          borderBottomWidth: 1,
          borderColor: palette().borderSubtle,
          backgroundColor: palette().canvas,
        }}
      >
        <IconButton
          icon="sidebar"
          size="xs"
          active={showSessions()}
          accessibilityLabel="companion-chat-sessions"
          tooltip={<TooltipBubble text={tr("shell.compactModeSessions")} />}
          onPress={() => showSessions.update(open => !open)}
        />
        <Text
          style={{
            ...textStyle("label", { color: palette().text }),
            fontWeight: uiFontWeight("600"),
            flex: 1,
            minWidth: 0,
            numberOfLines: 1,
            textOverflow: "ellipsis",
          }}
        >
          {companionHeaderTitle()}
        </Text>
        <IconButton
          icon="plus"
          size="xs"
          accessibilityLabel="companion-chat-new-session"
          tooltip={<TooltipBubble text={tr("nav.newSession")} />}
          onPress={() => {
            showSessions.set(false);
            void createFreshCompanionSession();
          }}
        />
        <If when={canDockInApp()}>
          <IconButton
            icon="panel-right"
            size="xs"
            accessibilityLabel="companion-chat-dock"
            tooltip={<TooltipBubble text={tr("spaces.aux.dockToSidebar")} />}
            onPress={() => dockOpenSpaceInAuxPane()}
          />
        </If>
        <If when={Boolean(props.nativeWindow)}>
          <IconButton
            icon="pin"
            size="xs"
            active={companionChatPinned()}
            accessibilityLabel="companion-chat-pin"
            tooltip={<TooltipBubble text={tr(companionChatPinned() ? "shell.compactModeUnpin" : "shell.compactModePin")} />}
            onPress={() => setCompanionChatPinned(!companionChatPinned())}
          />
        </If>
        <IconButton
          icon="maximize"
          size="xs"
          accessibilityLabel="companion-chat-open-main"
          tooltip={<TooltipBubble text={tr("shell.compactModeExpand")} />}
          onPress={() => openCompanionSessionInMainWindow()}
        />
        <If when={showCloseBtn()}>
          <IconButton
            icon="close"
            size="xs"
            accessibilityLabel="companion-chat-close"
            tooltip={<TooltipBubble text={tr("common.close")} />}
            onPress={() => (props.onClose ? props.onClose() : closeMiniAppCompanionChat())}
          />
        </If>
      </View>

      <View style={{ flex: 1, minWidth: 0, minHeight: 0, flexDirection: "column" }}>
        <If when={showSessions()} else={<MiniAppCompanionSessionScene />}>
          <CompanionSessionPicker onSelect={() => showSessions.set(false)} />
        </If>
      </View>
    </SessionKeyboardRoot>
  );
}

/** Floating panel fallback rendered inside `App.tsx` for Compact Mode when no native host is installed. */
export function CompactChatWebOverlay() {
  effect(() => {
    if (!compactChatOpen() || compactChatNativeAvailable()) return;
    return registerEscapeDismiss(() => closeCompactChat());
  });
  return (
    <If when={compactChatOpen() && !compactChatNativeAvailable()}>
      <View
        testID="compact-chat-web-overlay"
        accessibilityLabel="compact-chat-web-overlay"
        style={{
          position: "absolute",
          top: space.md,
          right: space.md,
          bottom: space.md,
          width: COMPACT_CHAT_WIDTH,
          maxWidth: "92%",
          zIndex: 25,
          borderRadius: radii.lg,
          borderCurve: "continuous",
          borderWidth: 1,
          borderColor: palette().border,
          backgroundColor: palette().canvas,
          boxShadow: elevationShadow(3),
          overflow: "hidden",
          flexDirection: "column",
        }}
      >
        <CompactChatSurface
          onExpand={() => expandCompactChatToMainWindow()}
          onClose={() => closeCompactChat({ restoreMain: false })}
        />
      </View>
    </If>
  );
}

/** Floating panel fallback rendered inside `App.tsx` for MiniApp Companion Chat on web/mobile. */
export function MiniAppCompanionWebOverlay() {
  effect(() => {
    if (!companionChatOpen() || companionChatNativeAvailable()) return;
    return registerEscapeDismiss(() => closeMiniAppCompanionChat());
  });
  return (
    <If when={companionChatOpen() && !companionChatNativeAvailable()}>
      <View
        testID="miniapp-companion-web-overlay"
        accessibilityLabel="miniapp-companion-web-overlay"
        style={{
          position: "absolute",
          top: space.md,
          right: space.md,
          bottom: space.md,
          width: COMPACT_CHAT_WIDTH,
          maxWidth: "92%",
          zIndex: 26,
          borderRadius: radii.lg,
          borderCurve: "continuous",
          borderWidth: 1,
          borderColor: palette().border,
          backgroundColor: palette().canvas,
          boxShadow: elevationShadow(3),
          overflow: "hidden",
          flexDirection: "column",
        }}
      >
        <MiniAppCompanionSurface onClose={() => closeMiniAppCompanionChat()} />
      </View>
    </If>
  );
}

function initialWindowOrigin(
  mainWindowBounds?: () => { origin: { x: number; y: number }; size: { width: number; height: number } } | null,
): { x: number; y: number } | undefined {
  try {
    const main = mainWindowBounds?.();
    const list = displays();
    const primary = list.find(d => d.primary) ?? list[0];
    const work = primary?.visibleBounds;
    if (main) {
      const rightEdge = main.origin.x + main.size.width;
      const desiredX = rightEdge - COMPACT_CHAT_WIDTH - space.lg;
      const desiredY = main.origin.y + Math.max(space.xxl, Math.round((main.size.height - COMPACT_CHAT_HEIGHT) / 2));
      if (work) {
        return {
          x: Math.max(work.origin.x + space.md, Math.min(work.origin.x + work.size.width - COMPACT_CHAT_WIDTH - space.md, desiredX)),
          y: Math.max(work.origin.y + space.md, Math.min(work.origin.y + work.size.height - COMPACT_CHAT_HEIGHT - space.md, desiredY)),
        };
      }
      return { x: desiredX, y: desiredY };
    }
    if (work) {
      return {
        x: Math.max(work.origin.x + space.md, work.origin.x + work.size.width - COMPACT_CHAT_WIDTH - space.xxl),
        y: Math.max(work.origin.y + space.md, work.origin.y + Math.round((work.size.height - COMPACT_CHAT_HEIGHT) / 2)),
      };
    }
  } catch {
    // Headless test hosts may not expose displays.
  }
  return undefined;
}

const stopCompactChatController = signal<(() => void) | null>(null);
const stopCompanionChatController = signal<(() => void) | null>(null);

/**
 * Installs the native desktop floating Compact Mode window controller.
 */
export function startCompactChatWindow(
  deps: CompactChatWindowHostDeps,
  options: { force?: boolean } = {},
): () => void {
  if (!isAvailable && !options.force) return () => undefined;
  const stop = stopCompactChatController();
  if (stop) return stop;
  let activeHandle: CompactChatWindowHandle | null = null;
  let closingProgrammatically = false;

  const closeWindow = (restoreMain?: boolean) => {
    const handle = activeHandle;
    activeHandle = null;
    if (handle) {
      closingProgrammatically = true;
      try {
        handle.close();
      } finally {
        closingProgrammatically = false;
      }
    }
    if (restoreMain) {
      deps.showMain();
    }
  };

  const openWindow = (mode: CompactChatMode) => {
    if (mode === "compact") {
      deps.hideMain();
    }
    if (activeHandle) {
      activeHandle.setLevel(compactChatPinned() ? "floating" : "normal");
      activeHandle.focus();
      return;
    }
    const origin = initialWindowOrigin(deps.mainWindowBounds);
    const handleSignal = signal<CompactChatWindowHandle | null>(null);
    let handleRef: CompactChatWindowHandle | null = null;
    handleRef = compactWindowDriver.open(
      () => {
        cleanup(() => {
          if (activeHandle === handleRef) {
            activeHandle = null;
          }
        });
        return (
          <CompactChatSurface
            nativeWindow
            getHandle={() => handleSignal()}
            onExpand={() => expandCompactChatToMainWindow()}
            onClose={() => closeCompactChat()}
          />
        );
      },
      {
        id: COMPACT_CHAT_WINDOW_ID,
        title: tr("product.name"),
        defaultSize: { width: COMPACT_CHAT_WIDTH, height: COMPACT_CHAT_HEIGHT },
        minSize: { width: COMPACT_CHAT_MIN_WIDTH, height: COMPACT_CHAT_MIN_HEIGHT },
        defaultPosition: origin ?? "center",
        level: compactChatPinned() ? "floating" : "normal",
        titleBar: { style: "hidden", height: layout.topBarHeight },
        resizable: true,
        closeOnPress: false,
      },
      {
        onClosePress: () => {
          closeCompactChat();
        },
        onClose: () => {
          const wasCompactMode = compactChatMode() === "compact";
          activeHandle = null;
          if (!closingProgrammatically) {
            compactChatOpen.set(false);
            compactChatMode.set(null);
            if (wasCompactMode) deps.showMain();
          }
        },
      },
    );
    activeHandle = handleRef;
    handleSignal.set(handleRef);
  };

  installCompactChatHost({
    open: openWindow,
    close: closeWindow,
    focus: () => activeHandle?.focus(),
    setPinned: pinned => activeHandle?.setLevel(pinned ? "floating" : "normal"),
  });

  const stopController = () => {
    closeWindow(false);
    installCompactChatHost(null);
    compactChatOpen.set(false);
    compactChatMode.set(null);
    stopCompactChatController.set(null);
  };
  stopCompactChatController.set(stopController);
  return stopController;
}

/**
 * Installs the native desktop floating MiniApp Companion Chat window controller.
 * Independent from Compact Mode: never hides or blanks the main window.
 */
export function startMiniAppCompanionWindow(
  deps: CompanionChatWindowHostDeps,
  options: { force?: boolean } = {},
): () => void {
  if (!isAvailable && !options.force) return () => undefined;
  const stop = stopCompanionChatController();
  if (stop) return stop;
  let activeHandle: CompactChatWindowHandle | null = null;
  let closingProgrammatically = false;

  const closeWindow = () => {
    const handle = activeHandle;
    activeHandle = null;
    if (handle) {
      closingProgrammatically = true;
      try {
        handle.close();
      } finally {
        closingProgrammatically = false;
      }
    }
  };

  const openWindow = () => {
    if (activeHandle) {
      activeHandle.setLevel(companionChatPinned() ? "floating" : "normal");
      activeHandle.focus();
      return;
    }
    const origin = initialWindowOrigin(deps.mainWindowBounds);
    const handleSignal = signal<CompactChatWindowHandle | null>(null);
    let handleRef: CompactChatWindowHandle | null = null;
    handleRef = compactWindowDriver.open(
      () => {
        cleanup(() => {
          if (activeHandle === handleRef) {
            activeHandle = null;
          }
        });
        return (
          <MiniAppCompanionSurface
            nativeWindow
            getHandle={() => handleSignal()}
            onClose={() => closeMiniAppCompanionChat()}
          />
        );
      },
      {
        id: MINIAPP_COMPANION_WINDOW_ID,
        title: activeCompanionMiniAppClaim()?.title || tr("product.name"),
        defaultSize: { width: COMPACT_CHAT_WIDTH, height: COMPACT_CHAT_HEIGHT },
        minSize: { width: COMPACT_CHAT_MIN_WIDTH, height: COMPACT_CHAT_MIN_HEIGHT },
        defaultPosition: origin ?? "center",
        level: companionChatPinned() ? "floating" : "normal",
        titleBar: { style: "hidden", height: layout.topBarHeight },
        resizable: true,
        closeOnPress: false,
      },
      {
        onClosePress: () => {
          closeMiniAppCompanionChat();
        },
        onClose: () => {
          activeHandle = null;
          if (!closingProgrammatically) {
            companionChatOpen.set(false);
          }
        },
      },
    );
    activeHandle = handleRef;
    handleSignal.set(handleRef);
  };

  installCompanionChatHost({
    open: openWindow,
    close: closeWindow,
    focus: () => activeHandle?.focus(),
    setPinned: pinned => activeHandle?.setLevel(pinned ? "floating" : "normal"),
  });

  const stopController = () => {
    closeWindow();
    installCompanionChatHost(null);
    companionChatOpen.set(false);
    stopCompanionChatController.set(null);
  };
  stopCompanionChatController.set(stopController);
  return stopController;
}
