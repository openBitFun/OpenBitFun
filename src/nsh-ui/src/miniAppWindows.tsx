// Standalone native NSH windows for Spaces (MiniApps).
//
// Replaces the retired Tauri `openbitfun-miniapp-shell` sidecar: each
// standalone Space window is a real OS window opened via `nsh/desktop`'s
// `Window.open(...)`, installed once by the native desktop shell
// (`nshDesktopShell.ts`) so windows outlive main-window scene switches and
// never exist on a phone or in a browser.
//
// Each window drives a `SpaceFrameSession` in `"window"` mode over
// `miniapp_inline`, providing full local desktop adapters (native OS file
// open/save dialogs with host path grants, in-window message dialogs,
// clipboard read/write, external URLs, reveal in folder, OS notifications,
// permission approvals, custom titlebar actions, transfer back to main window,
// and unified companion floating chat via `miniAppChatBridge`).

import {
  cleanup,
  Clipboard,
  effect,
  openUrl,
  platform,
  signal,
  Text,
  View,
  WebView,
  type JSX,
  type WebViewRef,
} from "nsh";
import { isAvailable, Window, type WindowOptions, type WindowRef } from "nsh/desktop";
import {
  backendConnection,
  entryDeviceId,
  fleetActive,
  invokeCommand,
  localBinaryFileExport,
  localTextFileExport,
  settleFleetHandshake,
} from "./bridge";
import { localizeHostError, tr } from "./i18n";
import { resolvedScheme, palette, space, textStyle, uiFontWeight } from "./theme";
import {
  SPACE_FRAME_SHIM,
  SpaceFrameSession,
  spaceDeliverScript,
  type SpaceChromeAction,
  type SpaceFrameDeps,
  type SpacePermissionRequest,
} from "./spaceFrame";
import { openSpacePage } from "./spaceViewStore";
import {
  activeCompanionMiniAppClaim,
  createNormalSessionChatHooks,
  toggleMiniAppCompanionChat,
} from "./miniAppChatBridge";
import { openLibrary } from "./state";
import { spacesView } from "./miniAppMarketStore";
import { Icon, type IconName } from "./ui/icons";
import { Spinner } from "./ui/motion";
import { ModalDialog } from "./ui/overlays";
import { Button, IconButton } from "./ui/primitives";
import type { FileDialogOptions } from "./windowShell";

// ── Window driver (injectable for headless tests) ───────────────────────────

export interface MiniAppWindowHandle {
  focus(): void;
  show(): void;
  close(): void;
  minimize(): void;
  toggleMaximize(): void;
  toggleFullscreen(): void;
  setTitle(title: string): void;
  titleBarLeft(): number;
  titleBarRight(): number;
  isMaximized(): boolean;
}

export interface MiniAppWindowEvents {
  onClosePress?: () => void;
  onClose?: () => void;
}

export interface MiniAppWindowDriver {
  open(render: () => JSX.Element, options: WindowOptions, events: MiniAppWindowEvents): MiniAppWindowHandle;
}

const nshMiniAppWindowDriver: MiniAppWindowDriver = {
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
      minimize: () => ref.minimize(),
      toggleMaximize: () => {
        const mode = ref.state()?.mode;
        ref.setMode(mode === "maximized" || mode === "fullScreen" ? "normal" : "maximized");
      },
      toggleFullscreen: () => {
        const mode = ref.state()?.mode;
        ref.setMode(mode === "fullScreen" ? "normal" : "fullScreen");
      },
      setTitle: title => ref.set({ title }),
      titleBarLeft: () => ref.titleBar().left,
      titleBarRight: () => ref.titleBar().right,
      isMaximized: () => {
        const mode = ref.state()?.mode;
        return mode === "maximized" || mode === "fullScreen";
      },
    };
  },
};

let windowDriver: MiniAppWindowDriver = nshMiniAppWindowDriver;

/** Replaces the window driver (headless tests). Returns the previous driver. */
export function installMiniAppWindowDriver(next: MiniAppWindowDriver | null): MiniAppWindowDriver {
  const previous = windowDriver;
  windowDriver = next ?? nshMiniAppWindowDriver;
  return previous;
}

// ── Types & State ───────────────────────────────────────────────────────────

export const MINIAPP_WINDOW_PREFIX = "miniapp-window-";

export interface MiniAppWindowsHostDeps {
  showMain(): void;
  pickFileDialog?: (options: FileDialogOptions) => Promise<string | string[] | null>;
  showNotification?: (title: string, body: string) => Promise<void>;
}

interface OpenWindowRequest {
  appId: string;
  workspacePath: string | null;
  name: string;
  launchId?: string;
}

interface MessageDialogState {
  title: string;
  message: string;
  resolve: (answer: boolean) => void;
}

interface OpenMiniAppWindow {
  key: string;
  windowId: string;
  appId: string;
  workspacePath: string | null;
  handle: MiniAppWindowHandle;
  closeRequested: () => void;
}

const hostDeps = signal<MiniAppWindowsHostDeps | null>(null);
const windowRegistry = signal(new Map<string, OpenMiniAppWindow>());
const openWindows = windowRegistry();

function windowKey(appId: string, workspacePath: string | null): string {
  return `${appId}::${workspacePath ?? ""}`;
}

function windowIdFor(appId: string, launchId?: string): string {
  const raw = (launchId || appId).replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 64);
  return `${MINIAPP_WINDOW_PREFIX}${raw}`;
}

function mapActionIcon(name?: string): IconName {
  if (!name) return "sparkles";
  const normalized = name.trim().toLowerCase();
  const known: Record<string, IconName> = {
    refresh: "refresh",
    "refresh-cw": "refresh",
    "rotate-cw": "refresh",
    plus: "plus",
    settings: "settings",
    download: "download",
    upload: "upload",
    copy: "copy",
    search: "search",
    edit: "edit",
    play: "play",
    stop: "stop",
    folder: "folder",
    file: "file",
    info: "info",
    sparkles: "sparkles",
    chat: "chat",
    "message-circle": "message-circle",
    "external-link": "external-link",
  };
  return known[normalized] ?? "sparkles";
}

// ── Window Component ────────────────────────────────────────────────────────

/** A standalone window belongs to the native host, even while the main window drives a peer. */
export function createMiniAppWindowSession(
  request: OpenWindowRequest,
  deps: Omit<SpaceFrameDeps, "kind" | "deviceId" | "invoke" | "chat">,
) {
  const connection = backendConnection();
  const fleet = fleetActive();
  const deviceId = fleet ? entryDeviceId() ?? "" : "";
  const isCurrent = () => backendConnection() === connection && fleet === fleetActive()
    && (!fleet || entryDeviceId() === deviceId);
  const route = { target: deviceId, requireTarget: fleet, isCurrent };
  let sessionRef: SpaceFrameSession | null = null;
  const session = new SpaceFrameSession(request.appId, request.workspacePath, {
    ...deps,
    kind: "window",
    deviceId,
    invoke: (method, params) => invokeCommand<unknown>("miniapp_inline", { method, params }, route),
    chat: createNormalSessionChatHooks({
      appId: request.appId,
      appName: () => sessionRef?.bootstrap()?.name || request.name,
      deviceId: () => deviceId,
      hostMode: () => "standalone",
      getSession: () => sessionRef,
    }),
  });
  sessionRef = session;

  function companionClaimId(): string | null {
    const claim = activeCompanionMiniAppClaim();
    return claim?.appId === request.appId && claim.deviceId === deviceId ? claim.id : null;
  }

  async function transferToMain(showMain: () => void): Promise<void> {
    await session.transferToTab();
    if (session.status() === "closed") return;
    if (!isCurrent()) throw new Error("entry_lost");
    showMain();
    openLibrary("spaces");
    spacesView.set("library");
    openSpacePage({
      appId: request.appId,
      name: session.bootstrap()?.name || request.name,
      deviceId,
      transferredWorkspacePath: request.workspacePath,
    });
  }
  return { session, transferToMain, companionClaimId };
}

function MiniAppWindowView(props: {
  request: OpenWindowRequest;
  windowId: string;
  deps: MiniAppWindowsHostDeps;
  getHandle: () => MiniAppWindowHandle | null;
  onFinished: () => void;
  registerClose: (fn: () => void) => void;
}) {
  const os = platform.os;
  let webViewRef: WebViewRef | null = null;
  const pendingScripts: string[] = [];
  const permissions = signal<SpacePermissionRequest[]>([]);
  const messageDialog = signal<MessageDialogState | null>(null);
  const transferring = signal(false);
  let closed = false;

  function deliver(message: unknown): void {
    const script = spaceDeliverScript(message);
    if (webViewRef) webViewRef.injectJavaScript(script);
    else if (pendingScripts.length < 64) pendingScripts.push(script);
  }

  const { session, transferToMain, companionClaimId } = createMiniAppWindowSession(props.request, {
    deliver,
    openUrl: url => void openUrl(url).catch(() => undefined),
    writeClipboard: text => void Clipboard.writeText(text).catch(() => undefined),
    readClipboard: () => Clipboard.readText(),
    saveTextFile: options => {
      const exporter = localTextFileExport();
      if (!exporter) return Promise.reject(new Error("File export is not available in this host"));
      return exporter.run(options);
    },
    saveBinaryFile: options => {
      const exporter = localBinaryFileExport();
      if (!exporter) return Promise.reject(new Error("File export is not available in this host"));
      return exporter.run(options);
    },
    showNotification: props.deps.showNotification,
    pickFileDialog: props.deps.pickFileDialog,
    showMessageDialog: options =>
      new Promise<boolean>(resolve => {
        const previous = messageDialog();
        previous?.resolve(false);
        messageDialog.set({ ...options, resolve });
      }),
    onFocus: () => props.getHandle()?.focus(),
    onPermissions: requests => permissions.set(requests),
  });

  function closeNow(): void {
    if (closed) return;
    closed = true;
    const pendingDialog = messageDialog();
    if (pendingDialog) {
      messageDialog.set(null);
      pendingDialog.resolve(false);
    }
    void session.close().finally(() => {
      props.onFinished();
      props.getHandle()?.close();
    });
  }

  props.registerClose(closeNow);

  async function moveToMainWindow(): Promise<void> {
    if (transferring()) return;
    transferring.set(true);
    try {
      await transferToMain(props.deps.showMain);
      closeNow();
    } catch (error) {
      transferring.set(false);
      if (closed) return;
      messageDialog()?.resolve(false);
      messageDialog.set({
        title: tr("spaces.window.openInMain"),
        message: localizeHostError(error instanceof Error ? error.message : String(error)),
        resolve: () => {},
      });
    }
  }

  effect(() => {
    const boot = session.bootstrap();
    if (!boot) return;
    const title = boot.chrome?.titlebar?.title || boot.name || props.request.name;
    props.getHandle()?.setTitle(title);
  });

  effect(() => {
    const status = session.status();
    if ((status === "released" || status === "replaced") && !closed) {
      closed = true;
      props.onFinished();
      props.getHandle()?.close();
    }
  });

  void session.open(resolvedScheme());

  cleanup(() => {
    if (!closed) {
      closed = true;
      void session.close();
      props.onFinished();
    }
  });

  const displayTitle = () => session.bootstrap()?.chrome?.titlebar?.title || session.bootstrap()?.name || props.request.name;
  const chromeActions = (): SpaceChromeAction[] => session.bootstrap()?.chrome?.titlebar?.actions ?? [];
  const showCustomWindowButtons = () => os !== "macos" && (props.getHandle()?.titleBarRight() ?? 0) === 0;
  const leftInset = () => (os === "macos" ? Math.max(76, props.getHandle()?.titleBarLeft() ?? 76) : space.md);
  return (
    <View
      accessibilityLabel={`miniapp-window-root-${props.request.appId}`}
      style={{
        flex: 1,
        backgroundColor: palette().canvas,
        minHeight: 0,
      }}
    >
      {/* Native titlebar */}
      <View
        accessibilityLabel="miniapp-window-titlebar"
        desktop={{ windowDrag: true }}
        style={{
          minHeight: 40,
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
          paddingLeft: leftInset(),
          paddingRight: space.sm,
          backgroundColor: palette().canvasSubtle,
          borderBottomWidth: 1,
          borderBottomColor: palette().borderSubtle,
        }}
      >
        <Icon name="layout-grid" size={14} color={palette().textSecondary} />
        <Text
          accessibilityLabel="miniapp-window-title"
          style={{
            ...textStyle("label", { color: palette().text }),
            fontWeight: uiFontWeight("600"),
            flexShrink: 1,
            minWidth: 0,
            numberOfLines: 1,
            textOverflow: "ellipsis",
          }}
        >
          {displayTitle()}
        </Text>
        <View style={{ flex: 1 }} />
        <Each of={chromeActions()} key={action => action.id}>
          {action => (
            <IconButton
              icon={mapActionIcon(action().icon)}
              size="sm"
              tooltip={action().tooltip || action().label}
              accessibilityLabel={`miniapp-chrome-action-${action().id}`}
              onPress={() => session.sendEvent("chrome:action", { actionId: action().id })}
            />
          )}
        </Each>
        <If when={companionClaimId()}>
          <IconButton
            icon="message-circle"
            size="sm"
            tooltip={tr("spaces.window.toggleChat")}
            accessibilityLabel="miniapp-window-toggle-chat"
              onPress={() => {
                const claimId = companionClaimId();
                if (claimId) toggleMiniAppCompanionChat({ claimId });
              }}
          />
        </If>
        <IconButton
          icon="arrow-up-right"
          size="sm"
          tooltip={tr("spaces.window.openInMain")}
          accessibilityLabel="miniapp-window-open-in-main"
          disabled={transferring()}
          onPress={() => void moveToMainWindow()}
        />
        <If when={showCustomWindowButtons()}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.hair }}>
            <IconButton
              icon="minus"
              size="sm"
              tooltip={tr("shell.window.minimize")}
              accessibilityLabel="miniapp-window-minimize"
              onPress={() => props.getHandle()?.minimize()}
            />
            <IconButton
              icon="maximize"
              size="sm"
              tooltip={tr("shell.menu.zoom")}
              accessibilityLabel="miniapp-window-maximize"
              onPress={() => props.getHandle()?.toggleMaximize()}
            />
            <IconButton
              icon="close"
              size="sm"
              tooltip={tr("spaces.p4.close")}
              accessibilityLabel="miniapp-window-close"
              onPress={closeNow}
            />
          </View>
        </If>
      </View>

      {/* Main body: WebView (chat runs in the unified floating companion window) */}
      <View style={{ flex: 1, minHeight: 0, position: "relative" }}>
        <If when={session.bootstrap()}>
          {boot => (
            <WebView
              ref={node => {
                webViewRef = node;
                if (node) {
                  for (const script of pendingScripts.splice(0)) node.injectJavaScript(script);
                }
              }}
              accessibilityLabel={`miniapp-window-webview-${props.request.appId}`}
              html={boot().html}
              baseUrl={boot().baseUrl}
              incognito
              injectedJavaScriptBeforeContentLoaded={SPACE_FRAME_SHIM}
              onMessage={event => void session.receive(event.data)}
              onLoad={() => void session.pageLoaded()}
              onError={event => {
                const message = event.message || "error";
                if (session.status() === "ready" && /navigation to .* is not granted/i.test(message)) {
                  return;
                }
                session.status.set("failed");
                session.error.set(message);
              }}
              style={{ flex: 1, minHeight: 0, alignSelf: "stretch", backgroundColor: palette().canvas }}
            />
          )}
        </If>

        <If when={session.status() === "opening" || session.status() === "failed"}>
          <View
            accessibilityLabel={`miniapp-window-state-${session.status()}`}
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              top: 0,
              bottom: 0,
              alignItems: "center",
              justifyContent: "center",
              gap: space.md,
              padding: space.xxl,
              backgroundColor: palette().canvas,
            }}
          >
            <If when={session.status() === "opening"}>
              <Spinner size={16} />
            </If>
            <Text style={{ ...textStyle("body", { color: palette().textSecondary }), textAlign: "center", maxWidth: 380 }}>
              {session.status() === "opening"
                ? tr("spaces.p4.opening", { space: displayTitle() })
                : tr("spaces.p4.failed", { error: localizeHostError(session.error()) })}
            </Text>
            <If when={session.status() === "failed"}>
              <Button
                label={tr("spaces.p4.tryAgain")}
                variant="secondary"
                size="sm"
                accessibilityLabel="miniapp-window-retry"
                onPress={() => void session.open(resolvedScheme())}
              />
            </If>
          </View>
        </If>
      </View>

      {/* Permission approval bar */}
      <If when={permissions().length > 0}>
        <View
          accessibilityLabel="miniapp-window-permissions"
          style={{
            padding: space.md,
            gap: space.sm,
            borderTopWidth: 1,
            borderTopColor: palette().borderSubtle,
            backgroundColor: palette().canvasSubtle,
          }}
        >
          <Each of={permissions()} key={req => req.requestId}>
            {req => (
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                <View style={{ flex: 1, minWidth: 0, gap: space.hair }}>
                  <Text style={{ ...textStyle("label", { color: palette().text }), fontWeight: uiFontWeight("600") }}>
                    {tr("spaces.window.permissionTitle")}
                  </Text>
                  <Text style={textStyle("caption", { color: palette().textSecondary })}>
                    {[req().action, req().projectPath, ...(req().resources ?? [])].filter(Boolean).join(" · ")}
                  </Text>
                </View>
                <Button
                  label={tr("spaces.window.allowOnce")}
                  variant="primary"
                  size="sm"
                  accessibilityLabel={`miniapp-perm-allow-${req().requestId}`}
                  onPress={() => void session.respondPermission(req().requestId, "once")}
                />
                <Button
                  label={tr("spaces.window.reject")}
                  variant="ghost"
                  size="sm"
                  accessibilityLabel={`miniapp-perm-reject-${req().requestId}`}
                  onPress={() => void session.respondPermission(req().requestId, "reject")}
                />
              </View>
            )}
          </Each>
        </View>
      </If>

      {/* In-window message dialog (`dialog.message`) */}
      <If when={messageDialog()}>
        {dialog => (
          <ModalDialog
            open
            title={dialog().title}
            accessibilityLabel="miniapp-window-message-dialog"
            onClose={() => {
              const current = messageDialog();
              messageDialog.set(null);
              current?.resolve(false);
            }}
            footer={
              <Button
                label={tr("spaces.window.ok")}
                variant="primary"
                size="sm"
                accessibilityLabel="miniapp-window-message-ok"
                onPress={() => {
                  const current = messageDialog();
                  messageDialog.set(null);
                  current?.resolve(true);
                }}
              />
            }
          >
            <Text style={textStyle("body", { color: palette().text })}>{dialog().message}</Text>
          </ModalDialog>
        )}
      </If>
    </View>
  );
}

// ── Controller & Shell Operations ───────────────────────────────────────────

function openOrFocusMiniAppWindow(request: OpenWindowRequest): { windowId: string; reused: boolean } {
  const deps = hostDeps();
  if (!deps) {
    throw new Error("unsupported_in_native_host: standalone MiniApp windows are not installed in this shell");
  }
  const key = windowKey(request.appId, request.workspacePath);
  const existing = openWindows.get(key);
  if (existing) {
    existing.handle.focus();
    return { windowId: existing.windowId, reused: true };
  }
  const windowId = windowIdFor(request.appId, request.launchId);
  let handle: MiniAppWindowHandle | null = null;
  let closeRequested: () => void = () => handle?.close();

  handle = windowDriver.open(
    () => (
      <MiniAppWindowView
        request={request}
        windowId={windowId}
        deps={deps}
        getHandle={() => handle}
        onFinished={() => {
          openWindows.delete(key);
        }}
        registerClose={fn => {
          closeRequested = fn;
        }}
      />
    ),
    {
      id: windowId,
      title: request.name || "MiniApp",
      kind: "normal",
      titleBar: { style: "hidden", height: 40 },
      resizable: true,
      minimizable: true,
      maximizable: true,
      closeOnPress: false,
      defaultSize: { width: 1050, height: 760 },
      minSize: { width: 480, height: 360 },
      defaultPosition: "center",
    },
    {
      onClosePress: () => closeRequested(),
      onClose: () => {
        openWindows.delete(key);
      },
    },
  );
  openWindows.set(key, {
    key,
    windowId,
    appId: request.appId,
    workspacePath: request.workspacePath,
    handle,
    closeRequested: () => closeRequested(),
  });
  return { windowId, reused: false };
}

/** Shell operations announced to the backend via `host_shell_attach`. */
export const MINIAPP_WINDOW_SHELL_OPERATIONS: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {
  "miniapp.window.open": async args => {
    const appId = typeof args.appId === "string" ? args.appId.trim() : "";
    if (!appId) throw new Error("miniapp.window.open requires an appId");
    const workspacePath = typeof args.workspacePath === "string" && args.workspacePath ? args.workspacePath : null;
    const name = typeof args.name === "string" && args.name.trim() ? args.name.trim() : appId;
    const launchId = typeof args.launchId === "string" && args.launchId.trim() ? args.launchId.trim() : undefined;
    await settleFleetHandshake();
    return openOrFocusMiniAppWindow({ appId, workspacePath, name, launchId });
  },
  "miniapp.window.focus": async args => {
    const appId = typeof args.appId === "string" ? args.appId.trim() : "";
    const workspacePath = typeof args.workspacePath === "string" && args.workspacePath ? args.workspacePath : null;
    const entry = openWindows.get(windowKey(appId, workspacePath));
    if (!entry) return { focused: false };
    entry.handle.focus();
    return { focused: true };
  },
  "miniapp.window.close": async args => {
    const appId = typeof args.appId === "string" ? args.appId.trim() : "";
    const workspacePath = typeof args.workspacePath === "string" && args.workspacePath ? args.workspacePath : null;
    const entry = openWindows.get(windowKey(appId, workspacePath));
    if (!entry) return { closed: false };
    entry.closeRequested();
    return { closed: true };
  },
};

/** Installs the standalone MiniApp windows controller on the native desktop shell. */
export function startMiniAppWindows(deps: MiniAppWindowsHostDeps, options: { force?: boolean } = {}): () => void {
  if (!isAvailable && !options.force) return () => undefined;
  hostDeps.set(deps);
  return stopMiniAppWindows;
}

function stopMiniAppWindows(): void {
  hostDeps.set(null);
  for (const entry of [...openWindows.values()]) entry.closeRequested();
  openWindows.clear();
}

/** Open MiniApp window ids (tests). */
export function openMiniAppWindowIds(): string[] {
  return [...openWindows.values()].map(entry => entry.windowId);
}

/** Resets state between headless tests. */
export function resetMiniAppWindowsForTests(): void {
  stopMiniAppWindows();
}
