import { ToolPaneHeader } from "../ui/toolPane";
import { cleanup, Clipboard, computed, effect, fontScale, keymap, pixelRatio, platform, Scroll, signal, Text, untracked, View, type Point, type ViewRef } from "nsh";
import { Terminal, type TerminalRef } from "nsh/base";
import { UiTheme } from "../../../../design-system/packages/nsh-ui/src/appearance";
import { OverflowText } from "../../../../design-system/packages/nsh-ui/src/content";
import { DocumentTabTrigger, onMiddleClick } from "../../../../design-system/packages/nsh-ui/src/navigation";
import { fleetDeviceById } from "../fleetStore";
import { unnamedHostLabel } from "../shared/deviceScope";
import { formatCount } from "../format";
import { localizeHostError, tr } from "../i18n";
import { bindShortcutById, terminalFocused } from "../shortcutsStore";
import {
  toolDeviceId as deviceContext,
  toolWorkspace as activeWorkspace,
  toolWorkspaceId as activeWorkspaceId,
  toolWorkspaceRoot as activeWorkspaceRoot,
} from "../auxScope";
import { settingsValues } from "../settingsStore";
import { isRemoteWorkspace } from "../shared/workspaceUtils";
import {
  activeTerminalTab,
  applyTerminalTitle,
  catchUpTerminal,
  chooseShell,
  clearTerminalView,
  closeTerminalTab,
  cycleTerminalPane,
  detachTerminalPane,
  ensureTerminal,
  findConfiguredTerminalShell,
  getTerminalScrollback,
  renameTerminalTab,
  renamingTerminal,
  visibleTerminalTabs,
  loadTerminalPreferences,
  loadTerminalShells,
  openProfile,
  openTerminal,
  prepareTerminalClose,
  selectedShellId,
  selectTerminal,
  sendTerminalInput,
  placeTerminalTab,
  registerTerminalRenderer,
  registerTerminalViewport,
  restartTerminal,
  setTerminalGroupShares,
  setTerminalPaneShares,
  splitTerminalPane,
  terminalLayout,
  shellChoices,
  shellTypeOf,
  terminalId,
  terminalMessage,
  terminalPreferences,
  terminalStatus,
} from "../terminalStore";
import {
  evenShares,
  flatLayout,
  groupMin,
  layoutFits,
  movedShares,
  moveTerminalTab,
  shownStack,
  splitTerminal,
  TERMINAL_GROUP_MIN,
  TERMINAL_PANE_MIN,
  terminalDropOver,
  type TerminalDrop,
  type TerminalGroup,
  type TerminalStack,
} from "../terminalLayout";
import {
  closeProfileDraft,
  deleteProfile,
  loadTerminalProfiles,
  openProfileDraft,
  profileDraft,
  profileNotice,
  profileNoticeKind,
  profilesFor,
  saveProfileDraft,
  updateProfileDraft,
} from "../terminalProfiles";
import {
  compactLayout,
  componentAppearance,
  concentricRadius,
  controlHeight,
  isLightAppearance,
  layout,
  palette,
  radii,
  space,
  textLineHeight,
  textSize,
  terminalFontFamily,
  textStyle,
  uiFontWeight,
} from "../theme";
import { deviceException, stateColor, StateMark, type MarkState } from "../ui/fleet";
import { Icon } from "../ui/icons";
import { createContextMenuTrigger, touchAwareHoverStyle, triggerTouchHaptic } from "../ui/touchInteraction";
import {
  MOTION_DURATION,
  paintTransition,
  pressTransition,
  Spinner,
  tactileActiveStyle,
  desktopWheelLineHeight,
} from "../ui/motion";
import {
  FloatingNotice,
  ContextMenuOverlay,
  DropdownMenu,
  ModalDialog,
  pushToast,
  SelectDropdown,
  type DropdownMenuItem,
  type SelectDropdownOption,
} from "../ui/overlays";
import {
  Button,
  EmptyStateCard,
  focusRingStyle,
  IconButton,
  InputBox,
  SplitHandle,
  TooltipBubble,
  type InlineBannerTone,
} from "../ui/primitives";
import { RemoteWorkspaceStatusBanner } from "../ui/RemoteWorkspaceStatusBanner";
import { createSceneWidth, DocumentTabSurface, documentTabStyle, toolBarStyle, WORKBENCH_TOUCH_MIN } from "../ui/workbenchLayout";
import { paneSelectionFill, paneSelectionText } from "../ui/skinStyle";
import { ToolbarSeparator } from "../ui/Toolbar";
import { createTerminalColorOutput, encodeTerminalPaste } from "../ui/terminalColors";

/** Terminal views on screen, in every place that shows them. */
let mountedViews = 0;

const profileModalOpen = signal(false);

function terminalMarkState(status: string): MarkState {
  const lower = status.toLowerCase();
  if (lower === "starting") return "queued";
  if (lower === "failed") return "failed";
  if (lower.startsWith("exited") || lower === "closed") return "stopped";
  return "idle";
}

function localizedTabStatus(status: string): string {
  const trimmed = status.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "running") return "";
  if (lower === "starting") return tr("terminal.statusStarting");
  if (lower === "exited") return tr("terminal.statusExited");
  const exitedMatch = /^exited\s*\((-?\d+)\)$/i.exec(trimmed);
  if (exitedMatch) return tr("terminal.statusExitedCode", { code: exitedMatch[1] });
  if (lower === "failed") return tr("terminal.statusFailed");
  if (lower === "closed") return tr("terminal.statusClosed");
  return status;
}

function profileNoticeTone(): InlineBannerTone {
  // The tone travels with the notice: translated text is never sniffed.
  return profileNoticeKind();
}

function profileSpecLabel(profile: {
  shellType: string;
  shellId: string;
  startupCommand: string;
}): string {
  const shellLabel = profile.shellType || profile.shellId || tr("terminal.defaultShellName");
  return `${shellLabel}${profile.startupCommand ? ` · ${profile.startupCommand}` : ""}`;
}

/**
 * Terminal tab chip using sibling pressable tab label and sibling close
 * IconButton (avoiding nested interactive buttons).
 */
function TabChip(props: {
  tabId: string;
  /** Terminals the tab shows. */
  panes: number;
  /** In a group other than the one in use. */
  quiet?: boolean;
  menu: () => DropdownMenuItem[];
  onClose: () => void;
  /** Another tab can be dropped before or after this one. */
  draggable: boolean;
  dropAt: (id: string, side: "before" | "after") => TerminalDrop | null;
  index: number;
  title: string;
  status: string;
  active: boolean;
  maxWidth: number;
  compact?: boolean;
  agent?: boolean;
}) {
  const hovered = signal(false);
  const menuPosition = signal<Point | null>(null);
  const dropSide = signal<"before" | "after" | null>(null);
  const chipRef = signal<ViewRef | null>(null);
  const innerRadius = () => concentricRadius(radii.sm, space.hair);
  effect(() => {
    if (!props.active) return;
    const node = chipRef();
    if (!node) return;
    try {
      node.reveal({ horizontal: "nearest", animated: false });
    } catch {
      // Layout may not be measured yet on initial mount.
    }
  });
  const statusLabel = () => localizedTabStatus(props.status);
  const fallbackTitle = () => tr("pane.terminal.tab", { n: props.index + 1 });
  const displayTitle = () => props.title || fallbackTitle();

  const startRename = () => {
    renameDraft.set(displayTitle());
    renamingTerminal.set(props.tabId);
  };
  const tabMenuTrigger = createContextMenuTrigger(pos => menuPosition.set(pos));

  return (
    <View
      ref={el => chipRef.set(el)}
      onContextMenu={tabMenuTrigger.onContextMenu}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      onMouseUp={onMiddleClick(() => {
        if (renamingTerminal() === props.tabId) renamingTerminal.set(null);
        props.onClose();
      })}
      dragValue={props.draggable ? { [DRAGGED_TAB]: props.tabId } : undefined}
      dragPreview={<View style={{
        maxWidth: props.maxWidth, paddingHorizontal: space.md, paddingVertical: space.xs,
        borderRadius: radii.md, borderCurve: "continuous", borderWidth: 1, borderColor: palette().borderSubtle,
        backgroundColor: palette().panelRaised,
      }}>
        <Text style={{ ...textStyle("caption", { color: palette().text }), numberOfLines: 1, textOverflow: "ellipsis" }}>{displayTitle()}</Text>
      </View>}
      canDrop={value => props.draggable && draggedTab(value) !== null}
      onDragOver={event => {
        const side = event.x < event.width / 2 ? "before" : "after";
        dropSide.set(props.dropAt(draggedTab(event.value)!, side) ? side : null);
      }}
      onDragLeave={() => dropSide.set(null)}
      onDrop={event => {
        const id = draggedTab(event.value)!;
        const drop = props.dropAt(id, event.x < event.width / 2 ? "before" : "after");
        dropSide.set(null);
        if (drop) placeTerminalTab(id, drop);
      }}
      style={{
        boxSizing: "border-box",
        ...documentTabStyle(props.active),
        maxWidth: props.maxWidth,
        ...paintTransition(MOTION_DURATION.fast),
      }}
      hoverStyle={touchAwareHoverStyle({ backgroundColor: paneSelectionFill(props.active)
        ?? (props.active ? palette().panelHover : palette().surfaceSubtle) })}
    >
      <DocumentTabSurface active={props.active} testID="terminal-tab-surface" />
      <If when={dropSide()}>
        {side => <View testID="terminal-tab-drop" style={{
          position: "absolute", top: space.xs, bottom: space.xs, width: space.hair, zIndex: 1, pointerEvents: "none",
          borderRadius: radii.pill, backgroundColor: palette().accent,
          ...(side() === "before" ? { left: -space.hair } : { right: -space.hair }),
        }} />}
      </If>
      <UiTheme.Provider value={componentAppearance()}><DocumentTabTrigger
        tooltip={
          !compactLayout() ? (
            <TooltipBubble text={statusLabel() ? `${displayTitle()} · ${statusLabel()}` : displayTitle()} />
          ) : undefined
        }
        selected={props.active}
        label={`terminal-tab-${displayTitle()}`}
        onLongPress={tabMenuTrigger.onLongPress}
        onPress={event => {
          if (event?.clickCount === 2) {
            startRename();
            return;
          }
          selectTerminal(props.tabId);
        }}
        style={{
          flexDirection: "row",
          alignItems: "center",
          minHeight: compactLayout() ? layout.touchTarget : undefined,
          minWidth: compactLayout() ? layout.touchTarget : 0,
          maxWidth: props.maxWidth,
          flexShrink: 1,
          gap: space.chip,
          paddingVertical: space.hair,
          paddingLeft: compactLayout() ? space.md : space.hair,
          paddingRight: space.hair,
          borderRadius: innerRadius(),
          borderCurve: "continuous",
          cursor: "pointer",
          userSelect: "none",
          ...pressTransition(MOTION_DURATION.fast),
        }}
        activeStyle={tactileActiveStyle(0.97)}
        focusVisibleStyle={focusRingStyle()}
      >
        <If
          when={renamingTerminal() === props.tabId}
          else={
            <OverflowText behavior="fade" overflowStyle="ellipsis-middle" title=""
              style={{ maxWidth: props.compact ? 112 : 168 }}
              textStyle={{
                userSelect: "none",
                color: paneSelectionText(props.active) ?? (props.active && !props.quiet ? palette().text : palette().textSecondary),
                fontSize: textSize(12),
                lineHeight: textLineHeight(12, 16 / 12),
                fontWeight: uiFontWeight(props.active ? "600" : "500"),
              }}
            >
              {displayTitle()}
            </OverflowText>
          }
        >
          <View style={{ width: props.compact ? 112 : 150, minWidth: 0, flexShrink: 1 }}>
            <InputBox
              size="sm"
              value={renameDraft()}
              placeholder={fallbackTitle()}
              accessibilityLabel="terminal-rename-input"
              autoFocus={true}
              onChange={value => renameDraft.set(value)}
              onSubmit={() => renameTerminalTab(props.tabId, renameDraft() || displayTitle())}
              onKeyPress={event => {
                if (event.key === "Escape") renamingTerminal.set(null);
              }}
            />
          </View>
        </If>
        <If when={props.panes > 1}>
          <View testID={`terminal-tab-panes-${props.panes}`} style={{ flexDirection: "row", alignItems: "center", gap: space.hair, flexShrink: 0 }}>
            <Icon name="columns" size={12} color={paneSelectionText(props.active) ?? palette().textMuted} />
            <Text style={{
              userSelect: "none", color: paneSelectionText(props.active) ?? palette().textMuted, fontSize: textSize(11),
              lineHeight: textLineHeight(11, 14 / 11), fontVariant: ["tabular-nums"],
            }}>{formatCount(props.panes)}</Text>
          </View>
        </If>
        <If when={props.agent}>
          <View
            tooltip={compactLayout() ? undefined : <TooltipBubble text={tr("terminal.agentCreatedHint")} />}
            style={{ flexShrink: 0 }}
          >
            <Text
              style={{
                userSelect: "none",
                color: paneSelectionText(props.active) ?? palette().textMuted,
                fontSize: textSize(11),
                lineHeight: textLineHeight(11, 14 / 11),
              }}
            >
              {tr("terminal.agentBadge")}
            </Text>
          </View>
        </If>
        <If when={statusLabel()}>
          <Text
            style={{
              userSelect: "none",
              color: paneSelectionText(props.active) ?? stateColor(terminalMarkState(props.status)),
              fontSize: textSize(11),
              lineHeight: textLineHeight(11, 14 / 11),
              fontVariant: ["tabular-nums"],
              flexShrink: 0,
            }}
          >
            {statusLabel()}
          </Text>
        </If>
      </DocumentTabTrigger></UiTheme.Provider>
      <IconButton
        icon="close"
        iconColor={paneSelectionText(props.active)}
        size="xs"
        boxSize={compactLayout() ? layout.touchTarget : undefined}
        iconSize={12}
        tooltip={tr(props.panes > 1 ? "terminal.closeTab" : "terminal.closeShell")}
        accessibilityLabel={"\u00d7"}
        style={{
          borderRadius: innerRadius(),
          opacity: compactLayout() || props.active || hovered() ? 0.86 : 0.34,
        }}
        onPress={() => props.onClose()}
      />
      <ContextMenuOverlay
        open={menuPosition() !== null}
        position={menuPosition()}
        items={[
          {
            id: "rename",
            label: tr("common.rename"),
            icon: "edit",
            accessibilityLabel: "terminal-rename-tab",
            onSelect: startRename,
          },
          {
            id: "clear",
            label: tr("terminal.clear"),
            icon: "trash",
            accessibilityLabel: "terminal-clear",
            onSelect: () => void clearTerminalView(props.tabId),
          },
          ...props.menu(),
        ]}
        onClose={() => menuPosition.set(null)}
      />
    </View>
  );
}

const renameDraft = signal("");

const DRAGGED_TAB = "terminalTab";

/** The terminal whose tab is dragged, or null for anything else. */
function draggedTab(value: unknown): string | null {
  const id = value !== null && typeof value === "object" ? (value as Record<string, unknown>)[DRAGGED_TAB] : undefined;
  return typeof id === "string" && visibleTerminalTabs().some(tab => tab.id === id) ? id : null;
}

function shellOptions(): SelectDropdownOption<string>[] {
  const remote = isRemoteWorkspace(activeWorkspace());
  const saved = remote ? undefined : findConfiguredTerminalShell(terminalPreferences()?.defaultShell ?? "");
  const defaultName = remote ? tr("terminal.sshDefaultShell") : saved?.name || saved?.type;
  return [
    {
      value: "__default__",
      label: defaultName ? tr("terminal.shellLabel", { name: defaultName }) : tr("terminal.defaultShellLabel"),
      description: remote ? undefined : tr("terminal.hostDefaultShell"),
      icon: "terminal",
      accessibilityLabel: "shell-option-default",
    },
    ...(remote ? [] : shellChoices()).map(shell => ({
      value: shell.key,
      label: tr("terminal.shellLabel", { name: shell.name || shell.path || shell.type }),
      description: shell.path || shell.type,
      icon: "terminal" as const,
      accessibilityLabel: `shell-option-${shell.key}`,
    })),
  ];
}

function NewTerminalButton(props: { disabled: boolean; onCreate: (shellId?: string) => void }) {
  const open = signal(false);
  const anchor = signal<ViewRef | null>(null);
  const menuItems = (): DropdownMenuItem[] => [
    { id: "new", label: tr("pane.terminal.new"), onSelect: () => props.onCreate() },
    ...shellChoices().map((shell, index) => ({
      id: `shell-${shell.key}`,
      label: shell.name || shell.path || shell.type,
      separator: index === 0,
      onSelect: () => props.onCreate(shell.key),
    })),
  ];

  return (
    <View
      ref={el => anchor.set(el)}
      style={{ flexDirection: "row", alignItems: "center", borderRadius: radii.md, borderCurve: "continuous", backgroundColor: palette().panelHover }}
    >
      <IconButton
        icon="plus"
        size="sm"
        iconSize={18}
        disabled={props.disabled}
        tooltip={tr("pane.terminal.new")}
        accessibilityLabel={tr("terminal.newShell")}
        onPress={() => {
          open.set(false);
          props.onCreate();
        }}
      />
      <IconButton
        icon="chevron-down"
        size="sm"
        iconSize={13}
        style={{ width: controlHeight.xs }}
        active={open()}
        expanded={open() && !props.disabled}
        disabled={props.disabled}
        tooltip={tr("terminal.newWithShell")}
        accessibilityLabel={tr("terminal.newWithShell")}
        onPress={() => open.set(!open())}
      />
      <DropdownMenu
        open={open() && !props.disabled}
        anchor={anchor()}
        align="end"
        items={menuItems()}
        onClose={() => open.set(false)}
      />
    </View>
  );
}

function quickProfileOptions(): SelectDropdownOption<string>[] {
  return profilesFor(activeWorkspaceRoot()).map(profile => ({
    value: profile.id,
    label: profile.name,
    description: profileSpecLabel(profile),
    icon: "terminal-square" as const,
    accessibilityLabel: `profile-quick-${profile.name}`,
  }));
}

export interface TerminalGrid {
  fontFamily: string;
  /** Unscaled base font size; NSH 0.9+ scales both cell metrics and row text by `fontScale()`. */
  fontSize: number;
  /** Unscaled base line height aligned so `lineHeight * fontScale()` lands on whole device pixels. */
  lineHeight: number;
  scrollback: number;
}

/**
 * Resolves `<Terminal>` grid metrics for the active display density and OS text scale.
 *
 * NSH 0.9+ scales `<Terminal>` cell width, row height, and row `<Text>` by `fontScale()`
 * directly, so we pass unscaled `fontSize` and `lineHeight` aligned to whole device pixels
 * after scaling.
 */
export function resolveTerminalGrid(options: {
  fontFamily?: string | null;
  fontSize: number;
  scrollback?: number;
  pixelRatio: number;
  fontScale: number;
}): TerminalGrid {
  const scale = Number.isFinite(options.pixelRatio) && options.pixelRatio > 0 ? options.pixelRatio : 1;
  const textScale = Number.isFinite(options.fontScale) && options.fontScale > 0 ? options.fontScale : 1;
  const baseLineHeight = Math.round(options.fontSize * (18 / 13));
  return {
    fontFamily: terminalFontFamily(options.fontFamily),
    fontSize: options.fontSize,
    // NSH lays out each rendered row on whole device pixels. Align the unscaled
    // base line height so `lineHeight * fontScale()` lands on whole device pixels
    // on fractional displays and non-100% OS text scales.
    lineHeight: Math.round(baseLineHeight * textScale * scale) / (textScale * scale),
    scrollback: options.scrollback ?? 10_000,
  };
}

interface TerminalViewportProps extends TerminalGrid {
  /** The terminal shown; it may change while the view stays. */
  terminal: () => string | null;
  canPaste: () => boolean;
  onPasteAction?: (paste: (() => Promise<void>) | null, owner?: () => Promise<void>) => void;
}

function TerminalViewport(props: TerminalViewportProps) {
  const cursorStyle = () => {
    const accent = palette().accent;
    // Beside others, only the terminal with the keyboard has a full cursor.
    const common = { backgroundColor: accent, opacity: props.terminal() === terminalId() ? 0.72 : 0.28 };
    switch (terminalPreferences()?.cursor) {
      case "bar": return { ...common, width: space.hair };
      case "underline": return { opacity: common.opacity, borderBottomWidth: space.hair, borderBottomColor: accent };
      default: return { ...common, borderRadius: radii.xs };
    }
  };
  let mounted = true;
  let bound: TerminalRef | undefined;
  let wrapperRef: ViewRef | null = null;
  let attachFrame: number | undefined;
  let light = isLightAppearance();
  let bracketedPaste = false;
  let alternateScreen = false;
  let columns = 0;
  let clippedWidth = 0;
  let drawnChars = 0;
  let skipNextCloseFocus = false;
  const selectedText = signal("");
  const menuPosition = signal<Point | null>(null);
  const menuSelection = signal("");
  const viewportFocused = signal(false);
  const newProjection = () => createTerminalColorOutput(light ? "light" : "dark", {
    onBracketedPasteChange: enabled => {
      bracketedPaste = enabled;
    },
    onAlternateScreenChange: enabled => {
      alternateScreen = enabled;
    },
  });
  let projectOutput = newProjection();
  let attached = false;
  const viewport = registerTerminalViewport(props.terminal);
  mountedViews += 1;
  terminalFocused.set(true);
  const renderer = {
    id: props.terminal,
    write(data: string, repaint = false) {
      drawnChars += data.length;
      const output = projectOutput(data, repaint);
      if (output) bound?.write(output);
    },
    reset() {
      bracketedPaste = false;
      alternateScreen = false;
      clippedWidth = 0;
      drawnChars = 0;
      projectOutput = newProjection();
      bound?.reset();
    },
  };
  let unregister: (() => void) | undefined;
  const appleKeys = () => platform.os === "macos" || platform.os === "ios" || keymap.label("mod+v").includes("⌘");
  const copyShortcut = () => keymap.label(appleKeys() ? "mod+c" : "ctrl+shift+c");
  const pasteShortcut = () => keymap.label(appleKeys() ? "mod+v" : "ctrl+shift+v");

  async function copyTerminalSelection(text = selectedText()): Promise<void> {
    if (!text) return;
    try {
      if (await Clipboard.writeText(text) === "failed") {
        if (mounted) pushToast(tr("common.copyFailed"), "error");
      }
    } catch {
      if (mounted) pushToast(tr("common.copyFailed"), "error");
    }
  }

  async function pasteIntoTerminal(): Promise<void> {
    if (!mounted || !props.canPaste()) return;
    const targetId = props.terminal();
    const targetDevice = deviceContext();
    try {
      const text = await Clipboard.readText();
      if (!mounted || !props.canPaste() || props.terminal() !== targetId || deviceContext() !== targetDevice) return;
      const encoded = encodeTerminalPaste(text, bracketedPaste);
      if (encoded) {
        viewport.input();
        sendTerminalInput(encoded, targetId);
        bound?.focus();
        return;
      }
    } catch {
      // Browsers can refuse a clipboard read outside a system paste gesture.
    }
    if (mounted) pushToast(tr("sessions.pasteUnavailable", { shortcut: pasteShortcut() }), "warning");
    bound?.focus();
  }

  props.onPasteAction?.(pasteIntoTerminal);

  const terminalMenuItems = (): DropdownMenuItem[] => {
    const selection = menuSelection();
    return [
      {
        id: "copy",
        label: tr("common.copy"),
        icon: "copy",
        shortcut: copyShortcut(),
        disabled: !selection,
        accessibilityLabel: "terminal-context-copy",
        onSelect: () => void copyTerminalSelection(selection),
      },
      {
        id: "paste",
        label: tr("common.paste"),
        icon: "clipboard-paste",
        shortcut: pasteShortcut(),
        disabled: !props.canPaste(),
        accessibilityLabel: "terminal-context-paste",
        onSelect: () => void pasteIntoTerminal(),
      },
      {
        id: "select-all",
        label: tr("shell.menu.selectAll"),
        icon: "scan-text",
        shortcut: appleKeys() ? keymap.label("mod+a") : undefined,
        accessibilityLabel: "terminal-context-select-all",
        onSelect: () => {
          skipNextCloseFocus = true;
          wrapperRef?.selectAll();
        },
      },
      {
        id: "clear",
        label: tr("terminal.clear"),
        icon: "trash",
        separator: true,
        disabled: !props.terminal(),
        accessibilityLabel: "terminal-context-clear",
        onSelect: () => {
          const id = props.terminal();
          if (id) void clearTerminalView(id);
        },
      },
    ];
  };

  function replayScrollback() {
    const active = visibleTerminalTabs().find(tab => tab.id === props.terminal());
    if (active) renderer.write(getTerminalScrollback(active.id, active.deviceId));
  }
  function resizeGrid(cols: number, rows: number) {
    if (!mounted || cols <= 0 || rows <= 0) return;
    viewport.resize(cols, rows);
    const previous = columns;
    columns = cols;
    if (!attached || !drawnChars || cols === previous) return;
    // NSH 0.12 settles the grid before onResize, but narrowing discards
    // the right side of screen rows. Recover it only as the grid widens.
    if (cols < previous) {
      clippedWidth = Math.max(clippedWidth, previous);
      return;
    }
    const id = props.terminal();
    if (!id || !clippedWidth || alternateScreen) return;
    const data = getTerminalScrollback(id);
    // Resetting from an evicted prefix would erase older rows still in NSH.
    if (data.length < drawnChars) return;
    const originalWidth = clippedWidth;
    renderer.reset();
    renderer.write(data, true);
    if (cols < originalWidth) clippedWidth = originalWidth;
  }
  effect(() => {
    const id = props.terminal();
    deviceContext();
    selectedText.set("");
    menuSelection.set("");
    menuPosition.set(null);
    untracked(() => {
      if (attached) {
        renderer.reset();
        replayScrollback();
        viewport.retarget();
      }
      if (id) catchUpTerminal(id);
    });
  });
  effect(() => {
    const id = props.terminal();
    deviceContext();
    // Of the terminals on screen, the one in use has the keyboard.
    if (id !== terminalId()) return;
    // A new tab may reuse the viewport, so ref attachment alone is not
    // enough. Focus after layout without opening a phone's soft keyboard.
    if (!id || compactLayout()) return;
    const frame = requestAnimationFrame(() => {
      if (mounted && !renamingTerminal() && !profileDraft()) bound?.focus();
    });
    return () => cancelAnimationFrame(frame);
  });
  effect(() => {
    if (!viewportFocused() || appleKeys() || menuPosition() !== null) return;
    return keymap.bind({
      "ctrl+shift+v": () => void pasteIntoTerminal(),
      "ctrl+shift+c": () => {
        if (selectedText()) void copyTerminalSelection();
      },
    }, { when: "always", forFocus: true });
  });
  effect(() => {
    const nextLight = isLightAppearance();
    if (nextLight === light) return;
    light = nextLight;
    // Recolor existing history from the original bytes without restarting the shell.
    if (attached) untracked(() => {
      renderer.reset();
      replayScrollback();
    });
  });
  cleanup(() => {
    mounted = false;
    props.onPasteAction?.(null, pasteIntoTerminal);
    if (attachFrame !== undefined) cancelAnimationFrame(attachFrame);
    viewport.dispose();
    unregister?.();
    mountedViews -= 1;
    terminalFocused.set(mountedViews > 0);
  });

  const viewportMenuTrigger = createContextMenuTrigger(pos => {
    menuSelection.set(selectedText());
    menuPosition.set(pos);
  });

  return (
    <>
      {/* Outer selectable view intercepts right-clicks from Terminal's inner selectable
          list so the terminal menu includes Paste and Clear alongside Copy / Select All. */}
      <View
        ref={node => { wrapperRef = node; }}
        selectable
        onSelectionChange={event => selectedText.set(event.text)}
        onContextMenu={viewportMenuTrigger.onContextMenu}
        onLongPress={viewportMenuTrigger.onLongPress}
        style={{
          flex: 1, minHeight: 0, minWidth: 0,
          // Keep measuring the grid while attaching, without exposing the
          // previous workspace's scrollback behind a transparent empty state.
          visibility: visibleTerminalTabs().some(tab => tab.id === props.terminal()) ? "visible" : "hidden",
        }}
        onFocusIn={() => {
          viewportFocused.set(true);
          viewport.focus();
          const id = props.terminal();
          if (id && id !== terminalId()) selectTerminal(id, false);
        }}
        onFocusOut={() => viewportFocused.set(false)}
      >
        <Terminal
          ref={ref => {
            if (!ref || bound === ref) return;
            if (attachFrame !== undefined) cancelAnimationFrame(attachFrame);
            unregister?.();
            attached = false;
            columns = 0;
            bound = ref;
            // Refs can arrive before the native component has been mounted. Replay
            // the current buffer once the renderer exists, then receive live output.
            attachFrame = requestAnimationFrame(() => {
              attachFrame = undefined;
              renderer.reset();
              replayScrollback();
              attached = true;
              unregister = registerTerminalRenderer(renderer);
            });
          }}
          style={{ flex: 1, minHeight: 0, minWidth: 0 }}
          fontFamily={props.fontFamily}
          fontSize={props.fontSize}
          lineHeight={props.lineHeight}
          cursorStyle={cursorStyle()}
          accessibilityLabel="terminal-viewport"
          scrollback={props.scrollback}
          onData={event => {
            viewport.input();
            sendTerminalInput(event.data, props.terminal());
          }}
          onResize={event => resizeGrid(event.cols, event.rows)}
          onTitleChange={event => {
            const id = props.terminal();
            if (id) applyTerminalTitle(id, event.title);
          }}
        />
      </View>
      <ContextMenuOverlay
        open={menuPosition() !== null}
        position={menuPosition()}
        items={menuPosition() ? terminalMenuItems() : []}
        onClose={() => {
          menuPosition.set(null);
          if (skipNextCloseFocus) skipNextCloseFocus = false;
          else bound?.focus();
        }}
      />
    </>
  );
}

const NO_GROUP: TerminalGroup = { stacks: [], active: "", share: 1 };
/** Stands for the terminal a split would open. */
const NEW_TERMINAL = "\0new";
type TerminalLayoutValue = ReturnType<typeof terminalLayout>;

/** Positions to show, one at least: a view measures the grid before there is a shell. */
const places = (count: number) => Array.from({ length: Math.max(1, count) }, (_, index) => index);

export function TerminalScene(props: { compact?: boolean } = {}) {
  const grid = computed<TerminalGrid>(() => {
    const prefs = terminalPreferences();
    return resolveTerminalGrid({
      fontFamily: prefs?.fontFamily,
      fontSize: prefs?.fontSize ?? textSize(13),
      scrollback: prefs?.scrollback,
      pixelRatio: pixelRatio(),
      fontScale: fontScale(),
    });
  });
  const sceneWidth = createSceneWidth();
  /** The area groups share. */
  const area = createSceneWidth();
  /** Terminals and groups follow the longer side of the pane. */
  const column = () => area.height() > area.width();
  const areaLength = () => column() ? area.height() : area.width();
  const roomFor = (next: TerminalLayoutValue) => !compactLayout() && layoutFits(next, areaLength());
  const arranged = computed(() => roomFor(terminalLayout()));
  // A phone, or a pane too small for all of them, shows one terminal and lists
  // the rest as tabs. The arrangement stays for when there is room.
  const shown = computed(() => arranged() ? terminalLayout() : flatLayout(terminalLayout(), terminalId()));
  /** Terminals of the tab that is about to close. */
  const closing = signal<ReturnType<typeof prepareTerminalClose> | null>(null);
  effect(() => {
    const pending = closing();
    if (pending && !pending.isCurrent()) closing.set(null);
  });
  const pasters = new Map<() => Promise<void>, () => string | null>();
  const pasteIntoActive = () => {
    for (const [paste, id] of pasters) if (id() === terminalId()) return void paste();
  };

  const scopeDevice = () => fleetDeviceById(deviceContext());
  const deviceOffline = () => deviceException(scopeDevice()?.state) === "offline";
  const deviceLabel = () => scopeDevice()?.name || unnamedHostLabel();

  // The host resolves a terminal through its workspace, and the workspace list
  // arrives after this scene mounts: create the shell when the workspace is known
  // rather than once with nothing to attach it to.
  const savedTerminalSettings = () => Object.entries(settingsValues()).filter(([path]) => path.startsWith("terminal."));
  let previousSettingKey = "";
  effect(() => {
    const key = JSON.stringify([deviceContext(), savedTerminalSettings()]);
    if (key === previousSettingKey) return;
    const force = previousSettingKey !== "";
    previousSettingKey = key;
    void loadTerminalPreferences(force);
  });
  effect(() => {
    deviceContext();
    if (!isRemoteWorkspace(activeWorkspace())) void loadTerminalShells();
  });
  void loadTerminalProfiles();
  effect(() => {
    const workspaceId = activeWorkspaceId();
    if (!workspaceId || deviceOffline()) return;
    void ensureTerminal(workspaceId);
  });
  effect(() => {
    const next = profileDraft() !== null;
    if (profileModalOpen() !== next) profileModalOpen.set(next);
  });

  const startNewShell = (shellId?: string, group?: string) => {
    if (deviceOffline()) return;
    void openTerminal(activeWorkspaceId(), { shellId, group });
  };
  const canSplit = (id: string) => !deviceOffline() && arranged() && roomFor(splitTerminal(terminalLayout(), id, NEW_TERMINAL));
  const split = (id: string | null) => {
    if (id && canSplit(id)) void splitTerminalPane(id);
  };
  const closeStack = (stack: TerminalStack) => {
    if (stack.panes.length > 1) closing.set(prepareTerminalClose(stack.panes.map(pane => pane.id)));
    else void closeTerminalTab(stack.active);
  };
  const closeAll = () => {
    const pending = closing();
    closing.set(null);
    void pending?.close();
  };
  bindShortcutById("terminal.split", () => split(terminalId()), { active: () => terminalId() !== null, overFocused: true });
  bindShortcutById("terminal.nextPane", () => cycleTerminalPane(1), { active: () => terminalId() !== null, overFocused: true });
  bindShortcutById("terminal.previousPane", () => cycleTerminalPane(-1), { active: () => terminalId() !== null, overFocused: true });
  const toggleProfileModal = () =>
    profileDraft()
      ? closeProfileDraft()
      : openProfileDraft(selectedShellHere() ?? "", shellTypeOf(selectedShellHere()));
  const openQuickProfile = (id: string) => {
    const match = profilesFor(activeWorkspaceRoot()).find(p => p.id === id);
    if (match) void openProfile(activeWorkspaceId(), match);
  };
  const activeExited = () => {
    const active = activeTerminalTab();
    if (!active) return false;
    return active.status.toLowerCase().startsWith("exited");
  };
  const tabOf = (id: string | null) => visibleTerminalTabs().find(tab => tab.id === id) ?? null;
  const exited = (id: string | null) => tabOf(id)?.status.toLowerCase().startsWith("exited") ?? false;
  const canPasteInto = (id: string | null) => Boolean(id) && !deviceOffline() && !exited(id);
  const exitedText = (id: string | null) => {
    const active = tabOf(id);
    if (!active) return "";
    if (typeof active.exitCode === "number") {
      return tr("pane.terminal.exited", { code: active.exitCode });
    }
    const parsed = /^exited\s*\((-?\d+)\)$/i.exec(active.status.trim());
    if (parsed) return tr("pane.terminal.exited", { code: parsed[1] });
    return tr("terminal.statusExited");
  };

  const selectedShellHere = () => {
    const id = selectedShellId();
    return !isRemoteWorkspace(activeWorkspace()) && shellChoices().some(shell => shell.key === id) ? id : null;
  };
  const compactMenuItems = (): DropdownMenuItem[] => {
    const currentShell = selectedShellHere();
    const profiles = profilesFor(activeWorkspaceRoot());
    const items: DropdownMenuItem[] = [];
    if (terminalId()) {
      items.push(
        {
          id: "paste",
          label: tr("common.paste"),
          icon: "clipboard-paste",
          disabled: !canPasteInto(terminalId()),
          accessibilityLabel: "terminal-compact-paste",
          onSelect: pasteIntoActive,
        },
        { id: "sep-shells", label: "", separator: true },
      );
    }
    items.push(...shellOptions().map(option => ({
      id: `shell-${option.value}`,
      label: option.label,
      hint: option.description,
      icon: ((currentShell ?? "__default__") === option.value ? "check" : "terminal") as "check" | "terminal",
      accessibilityLabel: option.accessibilityLabel,
      disabled: isRemoteWorkspace(activeWorkspace()),
      onSelect: () => chooseShell(option.value === "__default__" ? null : option.value),
    })));

    if (profiles.length > 0) {
      items.push({ id: "sep-profiles-quick", label: "", separator: true });
      for (const profile of profiles) {
        items.push({
          id: `quick-profile-${profile.id}`,
          label: tr("terminal.openProfile", { name: profile.name }),
          icon: "play",
          accessibilityLabel: `profile-quick-${profile.name}`,
          onSelect: () => void openProfile(activeWorkspaceId(), profile),
        });
      }
    }

    items.push({ id: "sep-manage", label: "", separator: true });
    items.push({
      id: "manage-profiles",
      label: tr("terminal.profilesCount", { count: formatCount(profiles.length) }),
      icon: "sliders",
      accessibilityLabel: "profiles-toggle",
      onSelect: toggleProfileModal,
    });
    return items;
  };

  const runProfileItems = (): DropdownMenuItem[] =>
    quickProfileOptions().map(option => ({
      id: `run-profile-${option.value}`,
      label: option.label,
      hint: option.description,
      icon: "play",
      accessibilityLabel: option.accessibilityLabel,
      onSelect: () => openQuickProfile(option.value),
    }));

  const groupAt = (index: number): TerminalGroup => shown().groups[index] ?? NO_GROUP;
  const groupShares = () => shown().groups.map(group => group.share);
  const part = (share: number, shares: readonly number[]) => share / (shares.reduce((sum, item) => sum + item, 0) || 1);

  /** The menu of a tab, below renaming and clearing. */
  const stackMenu = (index: number, stack: TerminalStack): DropdownMenuItem[] => {
    const id = stack.active;
    const several = stack.panes.length > 1;
    const close: DropdownMenuItem = {
      id: "close", label: tr(several ? "terminal.closeTab" : "terminal.closeShell"), icon: "close", separator: true,
      accessibilityLabel: "terminal-close-tab", onSelect: () => closeStack(stack),
    };
    if (compactLayout()) return [close];
    const alone: TerminalDrop = { kind: "new", beside: id, side: "after" };
    const regrouped = moveTerminalTab(terminalLayout(), id, alone);
    const splittable = canSplit(id);
    return [
      {
        id: "split", label: tr("terminal.split"), icon: "columns", separator: true, disabled: !splittable,
        hint: splittable || deviceOffline() ? undefined : tr("terminal.splitNoRoom"),
        accessibilityLabel: "terminal-split-tab", onSelect: () => split(id),
      },
      ...(several && arranged() ? [{
        id: "detach", label: tr("terminal.detachPane"), icon: "external-link" as const,
        accessibilityLabel: "terminal-detach-pane", onSelect: () => detachTerminalPane(id),
      }] : []),
      ...(groupAt(index).stacks.length > 1 ? [{
        id: "new-group", label: tr("terminal.moveToNewGroup"), icon: "panel-right" as const,
        disabled: !arranged() || !roomFor(regrouped), accessibilityLabel: "terminal-move-new-group",
        onSelect: () => placeTerminalTab(id, alone),
      }] : []),
      ...shown().groups.flatMap((group, other) => other === index ? [] : [{
        id: `group-${other}`, label: tr("terminal.moveToGroup", { n: formatCount(other + 1) }), icon: "arrow-right" as const,
        accessibilityLabel: `terminal-move-group-${other + 1}`,
        onSelect: () => placeTerminalTab(id, { kind: "into", group: group.active }),
      }]),
      close,
    ];
  };

  function GroupView(view: { index: number }) {
    const group = () => groupAt(view.index);
    const stack = () => shownStack(group());
    const panes = () => stack()?.panes ?? [];
    const size = createSceneWidth();
    const body = createSceneWidth();
    const tabStrip = createSceneWidth();
    const compactMenuOpen = signal(false);
    const compactMenuAnchor = signal<ViewRef | null>(null);
    const runProfileOpen = signal(false);
    const runProfileAnchor = signal<ViewRef | null>(null);
    /** Where a dragged tab would go: a side of the group, or all of it. */
    const dropMark = signal<"before" | "after" | "into" | null>(null);
    const appendMark = signal(false);
    const paneShares = () => panes().map(pane => pane.share);
    const paneLength = () => column() ? body.height() : body.width();
    const several = () => shown().groups.length > 1;
    const inUse = () => !several() || group().stacks.some(item => item.panes.some(pane => pane.id === terminalId()));
    // The actions of the whole panel are where its corner is.
    const main = () => view.index === (column() ? 0 : Math.max(0, shown().groups.length - 1));

    // Width-driven: wide groups (>= 680 pt, including bottom-docked AuxPane) show the full toolbar;
    // narrow ones (< 680 pt or phone) collapse extras into the compact `+` / `⋯` menu.
    const narrow = () => compactLayout() || size.stacked() || (size.width() > 0 && size.width() < 680);

    // Share the space the toolbar actually leaves. With many shells, keep
    // each title readable and let the strip scroll to the selected tab.
    const tabMaxWidth = computed(() => {
      const cap = narrow() ? 176 : 240;
      const count = group().stacks.length;
      if (!count || !tabStrip.width()) return cap;
      const share = (tabStrip.width() - (count - 1) * space.hair) / count;
      return Math.min(cap, Math.max(128, Math.floor(share)));
    });

    /** A drop that changes something and leaves every terminal its room. */
    const allowed = (id: string, drop: TerminalDrop | null): TerminalDrop | null => {
      const current = terminalLayout();
      const next = drop && moveTerminalTab(current, id, drop);
      return next && next !== current && roomFor(next) ? drop : null;
    };
    const appendDrop = (id: string) => allowed(id, { kind: "into", group: group().active });
    const bodyDrop = (event: { value: unknown; x: number; y: number; width: number; height: number }) => {
      const id = draggedTab(event.value)!;
      const at = column() ? event.y / Math.max(1, event.height) : event.x / Math.max(1, event.width);
      return allowed(id, terminalDropOver(terminalLayout(), id, group().active, at));
    };
    const takesTabs = (value: unknown) => arranged() && group().stacks.length > 0 && draggedTab(value) !== null;

    return (
      <View
        testID={`terminal-group-${view.index + 1}`}
        onLayout={size.onLayout}
        style={{
          position: "relative", flexDirection: "column",
          minWidth: column() ? 0 : groupMin(group(), shown().groups.length),
          minHeight: column() ? groupMin(group(), shown().groups.length) : 0,
          flexGrow: part(group().share, groupShares()), flexShrink: 1, flexBasis: 0,
        }}
      >
        <View style={toolBarStyle()}>
          <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel horizontal scrollbar={false} onLayout={tabStrip.onLayout}
            canDrop={takesTabs}
            onDragOver={event => appendMark.set(appendDrop(draggedTab(event.value)!) !== null)}
            onDragLeave={() => appendMark.set(false)}
            onDrop={event => {
              const id = draggedTab(event.value)!;
              const drop = appendDrop(id);
              appendMark.set(false);
              if (drop) placeTerminalTab(id, drop);
            }}
            style={{ flex: 1, minWidth: 0, overflow: "hidden" }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.hair }}>
              <Each of={group().stacks} key={item => item.panes[0]!.id}>
                {(item, at) => (
                  <TabChip
                    tabId={item().active}
                    panes={item().panes.length}
                    index={visibleTerminalTabs().findIndex(tab => tab.id === item().active)}
                    title={tabOf(item().active)?.title ?? ""}
                    status={tabOf(item().active)?.status ?? ""}
                    active={item() === stack()}
                    quiet={!inUse()}
                    maxWidth={tabMaxWidth()}
                    compact={narrow() || tabMaxWidth() < 176}
                    agent={Boolean(tabOf(item().active)?.agentCreated)}
                    menu={() => stackMenu(view.index, item())}
                    onClose={() => closeStack(item())}
                    draggable={arranged()}
                    dropAt={(id, side) => {
                      const next = side === "before" ? item() : group().stacks[at() + 1];
                      return allowed(id, { kind: "into", group: group().active, ...(next ? { before: next.active } : {}) });
                    }}
                  />
                )}
              </Each>
              <If when={appendMark()}>
                <View testID="terminal-tab-drop" style={{ width: space.hair, height: layout.navItemHeight - space.sm, borderRadius: radii.pill, backgroundColor: palette().accent }} />
              </If>
              <If when={visibleTerminalTabs().length === 0}>
                <Text style={{ ...textStyle("caption"), paddingHorizontal: space.xs }}>
                  {terminalStatus() === "starting" ? tr("terminal.startingShell") : tr("terminal.noActiveShell")}
                </Text>
              </If>
            </View>
          </Scroll>

          <View style={{ flexDirection: "row", alignItems: "center", gap: narrow() ? space.hair : space.xs, flexShrink: 0 }}>
            <If when={main() && !narrow() && profilesFor(activeWorkspaceRoot()).length > 0}>
              <View ref={el => runProfileAnchor.set(el)} style={{ flexShrink: 0 }}>
                <IconButton
                  icon="play"
                  size="sm"
                  active={runProfileOpen()}
                  tooltip={tr("terminal.runProfile")}
                  accessibilityLabel="profiles-picker"
                  onPress={() => runProfileOpen.set(!runProfileOpen())}
                />
              </View>
              <DropdownMenu
                open={runProfileOpen()}
                anchor={runProfileAnchor()}
                align="end"
                items={runProfileItems()}
                onClose={() => runProfileOpen.set(false)}
              />
            </If>
            <If when={main() && !narrow()}>
              <Button
                label={tr("terminal.profilesCount", { count: formatCount(profilesFor(activeWorkspaceRoot()).length) })}
                variant="ghost"
                size="sm"
                accessibilityLabel="profiles-toggle"
                onPress={toggleProfileModal}
              />
              <ToolbarSeparator />
            </If>
            <If when={compactLayout() ? undefined : stack()}>
              {active => (
                <IconButton
                  icon="columns"
                  size="sm"
                  disabled={!canSplit(active().active)}
                  tooltip={canSplit(active().active) || deviceOffline() ? tr("terminal.split") : tr("terminal.splitNoRoom")}
                  accessibilityLabel={`terminal-split-${view.index + 1}`}
                  onPress={() => split(active().active)}
                />
              )}
            </If>
            <If when={!narrow()}>
              <NewTerminalButton disabled={deviceOffline()} onCreate={shellId => startNewShell(shellId, group().active || undefined)} />
            </If>
            <If when={narrow()}>
              <IconButton
                icon="plus"
                size={compactLayout() ? "md" : "sm"}
                disabled={deviceOffline()}
                tooltip={tr("pane.terminal.new")}
                accessibilityLabel={tr("terminal.newShell")}
                onPress={() => startNewShell(undefined, group().active || undefined)}
              />
            </If>
            <If when={main() && narrow()}>
              <View ref={el => compactMenuAnchor.set(el)} style={{ flexShrink: 0 }}>
                <IconButton
                  icon="more"
                  size={compactLayout() ? "md" : "sm"}
                  active={compactMenuOpen() || Boolean(profileDraft())}
                  tooltip={tr("terminal.shellOptions")}
                  accessibilityLabel="terminal-compact-menu"
                  onPress={() => compactMenuOpen.set(!compactMenuOpen())}
                />
              </View>
              <DropdownMenu
                open={compactMenuOpen()}
                anchor={compactMenuAnchor()}
                align="end"
                items={compactMenuItems()}
                onClose={() => compactMenuOpen.set(false)}
              />
            </If>
          </View>
        </View>

        <View
          onLayout={body.onLayout}
          canDrop={takesTabs}
          onDragOver={event => {
            const drop = bodyDrop(event);
            dropMark.set(drop === null ? null : drop.kind === "new" ? drop.side : "into");
          }}
          onDragLeave={() => dropMark.set(null)}
          onDrop={event => {
            const drop = bodyDrop(event);
            dropMark.set(null);
            if (drop) placeTerminalTab(draggedTab(event.value)!, drop);
          }}
          style={{ position: "relative", flex: 1, minWidth: 0, minHeight: 0, flexDirection: column() ? "column" : "row" }}
        >
          <Each of={places(panes().length)} key={index => index}>
            {index => (
              <>
                <If when={index() > 0}>
                  <SplitHandle
                    orientation={column() ? "horizontal" : "vertical"}
                    accessibilityLabel={`terminal-pane-handle-${index()}`}
                    onDelta={delta => setTerminalPaneShares(stack()!.active,
                      movedShares(paneShares(), index() - 1, delta, paneLength(), TERMINAL_PANE_MIN), false)}
                    onDragStateChange={dragging => {
                      const active = stack()?.active;
                      if (!dragging && active) setTerminalPaneShares(active, paneShares(), true);
                    }}
                    onReset={() => setTerminalPaneShares(stack()!.active, evenShares(paneShares(), index() - 1), true)}
                    style={column() ? { marginVertical: -4, zIndex: 2 } : { marginHorizontal: -4, zIndex: 2 }}
                  />
                </If>
                <PaneView id={panes()[index()]?.id ?? null} split={panes().length > 1}
                  share={panes().length > 1 ? part(panes()[index()]?.share ?? 1, paneShares()) : 1} />
              </>
            )}
          </Each>
          <If when={dropMark()}>
            {mark => (
              <View testID={`terminal-drop-${mark()}`} style={{
                position: "absolute", zIndex: 3, pointerEvents: "none", opacity: 0.16, backgroundColor: palette().accent,
                left: !column() && mark() === "after" ? "50%" : 0, right: !column() && mark() === "before" ? "50%" : 0,
                top: column() && mark() === "after" ? "50%" : 0, bottom: column() && mark() === "before" ? "50%" : 0,
              }} />
            )}
          </If>
        </View>
      </View>
    );
  }

  function PaneView(view: { id: string | null; split: boolean; share: number }) {
    // Dragging a divider changes the pane layout, not the shell to replay.
    const id = computed(() => view.id);
    const title = () => tabOf(id())?.title
      || tr("pane.terminal.tab", { n: visibleTerminalTabs().findIndex(tab => tab.id === id()) + 1 });
    const active = () => id() === terminalId();
    return (
      <View
        testID={id() ? `terminal-pane-${id()}` : undefined}
        style={{
          minWidth: view.split && !column() ? TERMINAL_PANE_MIN : 0, minHeight: view.split && column() ? TERMINAL_PANE_MIN : 0,
          flexDirection: "column", flexGrow: view.share, flexShrink: 1, flexBasis: 0,
        }}
      >
        <If when={view.split}>
          <View
            accessibilityLabel={`terminal-pane-title-${id()}`}
            onPress={() => { const target = id(); if (target) selectTerminal(target); }}
            style={{
              flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 0,
              minHeight: controlHeight.sm, paddingLeft: space.md, paddingRight: space.xs,
              backgroundColor: active() ? palette().panelHover : palette().surfaceSubtle, userSelect: "none",
            }}
          >
            <Text style={{
              ...textStyle("caption", { color: active() ? palette().text : palette().textSecondary }),
              flex: 1, minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis",
            }}>{title()}</Text>
            <IconButton
              icon="close"
              size="xs"
              iconSize={12}
              tooltip={tr("terminal.closeShell")}
              accessibilityLabel={`terminal-pane-close-${id()}`}
              onPress={() => { const target = id(); if (target) void closeTerminalTab(target); }}
            />
          </View>
        </If>
        {/* The widget draws its cells in the theme's text colour and paints no
            background of its own, so the surface behind it must follow the scheme:
            a fixed dark panel makes every glyph invisible in the light theme. */}
        <View
          style={{
            flex: 1,
            minHeight: 0,
            minWidth: 0,
            position: "relative",
            backgroundColor: visibleTerminalTabs().length > 0 ? palette().canvas : undefined,
            padding: space.sm,
          }}
        >
          {/* NSH measures columns and rows on layout and takes its scrollback
              limit at mount. Remeasure even when the pane's bounds stay fixed. */}
          <Each of={[grid()]} key={metrics => JSON.stringify(metrics)}>
            {metrics => (
              <TerminalViewport
                {...metrics()}
                terminal={id}
                canPaste={() => canPasteInto(id())}
                onPasteAction={(paste, owner) => {
                  if (paste) pasters.set(paste, id);
                  else if (owner) pasters.delete(owner);
                }}
              />
            )}
          </Each>
          <If when={visibleTerminalTabs().length === 0}>
            <View
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                alignItems: "center",
                justifyContent: "center",
                padding: props.compact ? space.lg : space.x3l,
              }}
            >
              <If when={terminalStatus() === "starting"}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                  <Spinner size={16} color={palette().accent} />
                  <Text style={textStyle("label", { color: palette().textSecondary })}>
                    {tr("terminal.startingShell")}
                  </Text>
                </View>
              </If>
              <If when={terminalStatus() !== "starting"}>
                <EmptyStateCard
                  icon="terminal"
                  title={tr("terminal.noActiveShell")}
                  subtitle={tr("terminal.noActiveShellSubtitle")}
                  actionLabel={!deviceOffline() && activeWorkspaceId() ? tr("pane.terminal.new") : undefined}
                  onAction={!deviceOffline() && activeWorkspaceId() ? () => startNewShell() : undefined}
                />
              </If>
            </View>
          </If>
        </View>
        {/* Visual spec §4.10: 32px run-ended bar, below the terminal that ended. */}
        <If when={!deviceOffline() && exited(id())}>
          <View
            accessibilityLabel="terminal-exited-bar"
            style={{
              minHeight: controlHeight.md,
              paddingHorizontal: props.compact ? space.md : space.lg,
              flexDirection: "row",
              alignItems: "center",
              gap: space.sm,
              flexShrink: 0,
              borderTopWidth: 1,
              borderColor: palette().borderSubtle,
              backgroundColor: palette().canvasSubtle,
            }}
          >
            <StateMark state="stopped" size={12} />
            <Text
              style={{
                ...textStyle("caption", { color: palette().textSecondary, tabular: true }),
                flex: 1,
                minWidth: 0,
                numberOfLines: 1,
                textOverflow: "ellipsis",
              }}
            >
              {exitedText(id())}
            </Text>
            <Button
              label={tr("pane.terminal.restart")}
              variant="ghost"
              size="xs"
              accessibilityLabel="terminal-restart"
              onPress={() => void restartTerminal(id()!)}
            />
          </View>
        </If>
      </View>
    );
  }

  return (
    <View
      onLayout={sceneWidth.onLayout}
      style={{
        flex: 1,
        minHeight: 0,
        minWidth: 0,
        flexDirection: "column",
      }}
    >
      <If when={!props.compact}>
        <ToolPaneHeader />
      </If>
      <RemoteWorkspaceStatusBanner compact={props.compact} />
      <ModalDialog
        open={profileModalOpen()}
        title={tr("terminal.profilesTitle")}
        subtitle={tr("terminal.profilesSubtitle", {
          workspace: activeWorkspaceRoot() || tr("terminal.thisWorkspace"),
        })}
        size="md"
        accessibilityLabel="terminal-profiles-modal"
        onClose={() => closeProfileDraft()}
        footer={
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
            <Button
              label={tr("common.cancel")}
              variant="secondary"
              size="sm"
              accessibilityLabel="profile-cancel"
              onPress={() => closeProfileDraft()}
            />
            <Button
              label={tr("terminal.saveProfile")}
              variant="primary"
              size="sm"
              accessibilityLabel="profile-save"
              onPress={() => void saveProfileDraft()}
            />
          </View>
        }
      >
        <If when={Boolean(profileDraft())}>
          <View style={{ gap: space.lg }}>
            <If when={profilesFor(activeWorkspaceRoot()).length === 0}>
              <Text style={textStyle("label", { color: palette().textSecondary })}>
                {tr("terminal.noProfilesYet")}
              </Text>
            </If>
            <If when={profilesFor(activeWorkspaceRoot()).length > 0}>
              <View
                style={{
                  borderRadius: radii.lg,
                  borderCurve: "continuous",
                  borderWidth: 1,
                  borderColor: palette().borderSubtle,
                  backgroundColor: palette().panelRaised,
                  overflow: "hidden",
                }}
              >
                <Each of={profilesFor(activeWorkspaceRoot())} key={profile => profile.id}>
                  {(profile, index) => (
                    <View
                      style={{
                        position: "relative",
                        flexDirection: "column",
                        gap: space.xs,
                        minHeight: layout.touchTarget,
                        justifyContent: "center",
                        paddingHorizontal: space.lg,
                        paddingVertical: space.sm,
                      }}
                    >
                      <If when={index() > 0}>
                        <View
                          style={{
                            position: "absolute",
                            top: 0,
                            left: space.lg,
                            right: 0,
                            height: 1,
                            backgroundColor: palette().borderSubtle,
                          }}
                        />
                      </If>
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: space.sm,
                          minWidth: 0,
                        }}
                      >
                        <Button
                          label={tr("terminal.openProfile", { name: profile().name })}
                          variant="ghost"
                          size="xs"
                          leadingIcon="play"
                          accessibilityLabel={`profile-open-${profile().name}`}
                          style={{ flexShrink: 1, minWidth: 0 }}
                          onPress={() => {
                            closeProfileDraft();
                            void openProfile(activeWorkspaceId(), profile());
                          }}
                        />
                        <View style={{ flex: 1 }} />
                        <Button
                          label={tr("common.delete")}
                          variant="ghost"
                          size="xs"
                          accessibilityLabel={`profile-delete-${profile().name}`}
                          onPress={() => void deleteProfile(profile().id)}
                        />
                      </View>
                      <View
                        tooltip={compactLayout() ? undefined : <TooltipBubble text={profileSpecLabel(profile())} />}
                        style={{ minWidth: 0 }}
                      >
                        <Text
                          style={{
                            ...textStyle("mono", { color: palette().textSecondary }),
                            paddingLeft: space.hair,
                            numberOfLines: 1,
                            textOverflow: "ellipsis",
                          }}
                        >
                          {profileSpecLabel(profile())}
                        </Text>
                      </View>
                    </View>
                  )}
                </Each>
              </View>
            </If>

            <View
              style={{
                gap: space.md,
                paddingTop: space.lg,
                borderTopWidth: 1,
                borderColor: palette().borderSubtle,
              }}
            >
              <Text
                style={{
                  ...textStyle("label", { color: palette().textSecondary }),
                  fontWeight: uiFontWeight("600"),
                }}
              >
                {tr("terminal.createProfile")}
              </Text>
              <View
                style={{
                  flexDirection: "row",
                  flexWrap: "wrap",
                  alignItems: "flex-start",
                  gap: space.md,
                }}
              >
                <InputBox
                  label={tr("terminal.profileName")}
                  value={profileDraft()?.name ?? ""}
                  placeholder={tr("common.name")}
                  autoFocus={true}
                  accessibilityLabel="profile-name"
                  onChange={value => updateProfileDraft({ name: value })}
                  style={{ flex: 1, minWidth: 160 }}
                />
                <InputBox
                  label={tr("terminal.startupCommand")}
                  value={profileDraft()?.startupCommand ?? ""}
                  placeholder={tr("terminal.startupCommand")}
                  monospace={true}
                  accessibilityLabel="profile-command"
                  onChange={value => updateProfileDraft({ startupCommand: value })}
                  onSubmit={() => void saveProfileDraft()}
                  style={{ flex: 1.4, minWidth: 200 }}
                />
              </View>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.sm,
                  flexWrap: "wrap",
                }}
              >
                <Icon name="terminal" size={14} color={palette().textMuted} />
                <Text
                  style={{
                    ...textStyle("caption", { color: palette().textSecondary }),
                    fontWeight: uiFontWeight("500"),
                  }}
                >
                  {tr("terminal.profileShell")}
                </Text>
                <View style={{ flex: 1 }} />
                <SelectDropdown
                  options={shellOptions()}
                  value={profileDraft()?.shellId || "__default__"}
                  placeholder={tr("terminal.defaultShellLabel")}
                  accessibilityLabel="profile-shell-picker"
                  size="md"
                  minWidth={200}
                  maxWidth={260}
                  onChange={val => {
                    const nextId = val === "__default__" ? null : val;
                    updateProfileDraft({
                      shellId: nextId ?? "",
                      shellType: shellTypeOf(nextId),
                    });
                  }}
                />
              </View>
              <If when={profileNotice()}>
                {notice => (
                  <FloatingNotice
                    tone={profileNoticeTone()}
                    message={localizeHostError(notice())}
                  />
                )}
              </If>
            </View>
          </View>
        </If>
      </ModalDialog>

      <ModalDialog
        open={closing() !== null}
        title={tr("terminal.closeTabTitle")}
        size="sm"
        accessibilityLabel="terminal-close-tab-modal"
        onClose={() => closing.set(null)}
        footer={
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
            <Button label={tr("common.cancel")} variant="secondary" size="sm" accessibilityLabel="terminal-close-tab-cancel"
              onPress={() => closing.set(null)} />
            <Button label={tr("terminal.closeTab")} variant="danger" size="sm" accessibilityLabel="terminal-close-tab-confirm"
              onPress={closeAll} />
          </View>
        }
      >
        <Text style={textStyle("body")}>{tr("terminal.closeTabConfirm", { count: formatCount(closing()?.count ?? 0) })}</Text>
      </ModalDialog>

      <If when={terminalMessage()}>
        {message => (
          <FloatingNotice
            tone="danger"
            message={localizeHostError(message())}
            actionLabel={
              terminalStatus().toLowerCase() === "failed" || terminalStatus().toLowerCase() === "closed"
                ? tr("pane.terminal.restart")
                : undefined
            }
            onAction={
              terminalStatus().toLowerCase() === "failed" || terminalStatus().toLowerCase() === "closed"
                ? () => startNewShell()
                : undefined
            }
            onDismiss={() => terminalMessage.set("")}
          />
        )}
      </If>

      <View
        onLayout={area.onLayout}
        style={{ flex: 1, minHeight: 0, minWidth: 0, flexDirection: column() ? "column" : "row" }}
      >
        {/* Places are kept by position: another tab in a group reuses its views. */}
        <Each of={places(shown().groups.length)} key={index => index}>
          {index => (
            <>
              <If when={index() > 0}>
                <SplitHandle
                  orientation={column() ? "horizontal" : "vertical"}
                  accessibilityLabel={`terminal-group-handle-${index()}`}
                  onDelta={delta => setTerminalGroupShares(
                    movedShares(groupShares(), index() - 1, delta, areaLength(), TERMINAL_GROUP_MIN), false)}
                  onDragStateChange={dragging => { if (!dragging) setTerminalGroupShares(groupShares(), true); }}
                  onReset={() => setTerminalGroupShares(evenShares(groupShares(), index() - 1), true)}
                  style={column() ? { marginVertical: -4, zIndex: 2 } : { marginHorizontal: -4, zIndex: 2 }}
                />
              </If>
              <GroupView index={index()} />
            </>
          )}
        </Each>
      </View>

      {/* Touch accessory key bar for control and navigation keys missing on phone keyboards. */}
      <If when={compactLayout() && visibleTerminalTabs().length > 0 && !deviceOffline() && !activeExited()}>
        <View
          testID="terminal-mobile-keys"
          style={{
            flexShrink: 0,
            borderTopWidth: 1,
            borderColor: palette().borderSubtle,
            backgroundColor: palette().canvasSubtle,
            paddingHorizontal: space.sm,
            display: "grid",
            // Keep the five control keys together and the cursor keys beside Paste.
            gridTemplateColumns: sceneWidth.width() >= WORKBENCH_TOUCH_MIN * 10 + space.sm * 2
              ? "repeat(10, minmax(0, 1fr))"
              : "repeat(5, minmax(0, 1fr))",
          }}
        >
          <Each
            of={[
              { id: "esc", label: "Esc", data: "\x1b" },
              { id: "tab", label: "Tab", data: "\t" },
              { id: "ctrl-c", label: "^C", data: "\x03" },
              { id: "ctrl-d", label: "^D", data: "\x04" },
              { id: "ctrl-l", label: "^L", data: "\x0c" },
              { id: "left", label: "←", data: "\x1b[D" },
              { id: "up", label: "↑", data: "\x1b[A" },
              { id: "down", label: "↓", data: "\x1b[B" },
              { id: "right", label: "→", data: "\x1b[C" },
              { id: "paste", label: tr("common.paste"), data: null },
            ]}
            key={item => item.id}
          >
            {item => (
              <View
                role="button"
                testID={`terminal-key-${item().id}`}
                accessibilityLabel={item().label}
                onPress={() => {
                  triggerTouchHaptic("light");
                  const data = item().data;
                  if (data === null) pasteIntoActive();
                  else sendTerminalInput(data);
                }}
                activeStyle={tactileActiveStyle(0.95, { backgroundColor: palette().panelHover })}
                focusVisibleStyle={{ ...focusRingStyle(), outlineOffset: -1 }}
                style={{
                  minWidth: 0, minHeight: WORKBENCH_TOUCH_MIN, paddingHorizontal: space.hair,
                  borderRadius: radii.md, borderCurve: "continuous",
                  justifyContent: "center", cursor: "pointer", userSelect: "none",
                }}
              >
                <View style={{
                  minHeight: controlHeight.sm, borderRadius: radii.sm, borderCurve: "continuous",
                  backgroundColor: palette().panelRaised, alignItems: "center", justifyContent: "center",
                }}>
                  <Text style={{
                    ...textStyle(item().id === "paste" ? "caption" : "mono", { color: palette().text }),
                    fontWeight: uiFontWeight("500"), numberOfLines: 1, textOverflow: "ellipsis", maxWidth: "100%",
                  }}>{item().label}</Text>
                </View>
              </View>
            )}
          </Each>
        </View>
      </If>

      {/* Visual spec §4.10: 32px bottom offline bar. */}
      <If when={deviceOffline()}>
        <View
          accessibilityLabel="terminal-offline-bar"
          style={{
            minHeight: controlHeight.md,
            paddingHorizontal: props.compact ? space.md : space.lg,
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm,
            flexShrink: 0,
            borderTopWidth: 1,
            borderColor: palette().borderSubtle,
            backgroundColor: palette().canvasSubtle,
          }}
        >
          <Icon name="info" size={14} color={palette().textMuted} />
          <Text style={{ ...textStyle("caption"), flex: 1, minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis" }}>
            {tr("pane.terminal.offline", { device: deviceLabel() })}
          </Text>
        </View>
      </If>
    </View>
  );
}
