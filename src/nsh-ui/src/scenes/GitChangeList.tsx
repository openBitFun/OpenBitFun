// The rows of the Changes list: groups, directories, files and stashes.
import { List, signal, Text, View, type JSX } from "nsh";
import { DesignSystemProvider } from "../../../../design-system/packages/nsh-ui/src/appearance";
import { ActionItem } from "../../../../design-system/packages/nsh-ui/src/actions";
import { basename, formatCount, formatTokens, formatRelativeTime } from "../format";
import {
  applyStash,
  changeRows,
  changeTotals,
  changedFiles,
  confirmingStashDrop,
  dropStash,
  expandedStash,
  gitStashes,
  gitStashNote,
  selectedStashFile,
  selectStashFile,
  stashChanges,
  stashFileRows,
  stashFilesLoading,
  stashFormOpen,
  stashIncludeUntracked,
  stashMessage,
  toggleChangeDirectory,
  toggleStash,
  type ChangeGroupKind,
  type ChangeRow,
  type GitStashEntry,
  type StashFileRow,
} from "../gitChanges";
import {
  checkedGitPaths,
  checkedGitPathSet,
  displayRepoFilePath,
  gitActionBusy,
  requestDiscardGitFile,
  selectedGitFile,
  setCheckedGitPaths,
  stageGitFiles,
  totalWorkingChanges,
  unstageGitFiles,
  type SelectedGitFile,
} from "../gitWorkbenchStore";
import { tr } from "../i18n";
import {
  compactLayout, componentWorkbenchAppearance, layout, palette, radii, space, textStyle, touchSlop, uiFontWeight,
} from "../theme";
import { ChoiceIndicator } from "../ui/ChoiceIndicator";
import { stateColor } from "../ui/fleet";
import { Icon } from "../ui/icons";
import {
  MOTION_DURATION, paintTransition, pressTransition, rotatingChevronStyle, Spinner, tactileActiveStyle,
} from "../ui/motion";
import {
  Button, focusRingStyle, IconButton, InlineConfirmBar, InputBox, ToggleSwitch, TooltipBubble,
} from "../ui/primitives";
import { navigationAppearance, paneSelectionText, toolRowStyle } from "../ui/skinStyle";
import { WORKBENCH_TOUCH_MIN } from "../ui/workbenchLayout";

/** Past this depth the indent stops growing, so a narrow pane keeps room for names. */
const MAX_INDENT_DEPTH = 6;
const treeIndent = (depth = 0) => space.sm + Math.min(depth, MAX_INDENT_DEPTH) * space.md;
/** Stashes listed before "show more". */
const STASH_PREVIEW = 5;

/** A list row's controls take the workbench colors, or the selection's when it is the open one. */
function RowAppearance(props: { selected?: boolean; children: JSX.Element }) {
  return <DesignSystemProvider appearance={navigationAppearance(props.selected ?? false, componentWorkbenchAppearance())}>
    {props.children}
  </DesignSystemProvider>;
}

/** `+12 -3`, or nothing when the host did not count (binary files, an older host). */
function LineCounts(props: { additions?: number; deletions?: number; ink?: string }) {
  const text = () => [
    props.additions ? `+${formatTokens(props.additions)}` : "",
    props.deletions ? `-${formatTokens(props.deletions)}` : "",
  ].filter(Boolean).join(" ");
  return <If when={text()}>
    {value => <Text style={{ flexShrink: 0, ...textStyle("caption", { color: props.ink ?? palette().textMuted, tabular: true }) }}>
      {value()}
    </Text>}
  </If>;
}

function splitDisplayPath(path: string): { fileName: string; dirName: string } {
  const clean = path.replace(/[\\/]+$/, "");
  const sepIdx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  if (sepIdx <= 0) return { fileName: basename(clean) || clean, dirName: "" };
  return {
    fileName: clean.slice(sepIdx + 1),
    dirName: clean.slice(0, sepIdx),
  };
}

export function fileLetterColor(tone: "danger" | "success" | "warning" | "muted"): string {
  if (tone === "danger") return stateColor("failed");
  if (tone === "muted") return palette().textMuted;
  return palette().textSecondary;
}

export function GroupHeader(props: {
  label: string;
  count: number;
  expanded: boolean;
  tone?: "accent" | "warning" | "danger" | "success" | "neutral";
  /** Stacked (narrow) layout: a full 44 pt touch row. */
  touch?: boolean;
  totals?: { additions: number; deletions: number } | null;
  /** Actions beside the count; never nested in the pressable row. */
  actions?: JSX.Element;
  onToggle: () => void;
}) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, minWidth: 0 }}>
    <View
      role="button"
      accessibilityState={{ expanded: props.expanded }}
      onPress={() => props.onToggle()}
      style={{
        flex: 1,
        minWidth: 0,
        flexDirection: "row",
        alignItems: "center",
        gap: space.xs,
        minHeight: props.touch ? WORKBENCH_TOUCH_MIN : layout.navItemHeight,
        paddingHorizontal: space.sm,
        paddingVertical: space.xs,
        borderRadius: radii.md,
        borderCurve: "continuous",
        cursor: "pointer",
        userSelect: "none",
        ...paintTransition(MOTION_DURATION.fast),
      }}
      hoverStyle={compactLayout() ? undefined : { backgroundColor: palette().panelHover }}
      activeStyle={{ opacity: 0.88 }}
      focusVisibleStyle={focusRingStyle()}
    >
      <View style={rotatingChevronStyle(props.expanded)}>
        <Icon name="chevron-right" size={12} color={palette().textMuted} />
      </View>
      <Text
        style={{
          flexShrink: 1,
          minWidth: 0,
          ...textStyle("caption", { color: palette().textSecondary }),
          fontWeight: uiFontWeight("600"),
          numberOfLines: 1,
          textOverflow: "ellipsis",
        }}
      >
        {props.label}
      </Text>
      <Text
        style={{
          flexShrink: 0,
          ...textStyle("caption", { color: palette().textMuted, tabular: true }),
        }}
      >
        {formatCount(props.count)}
      </Text>
      <View style={{ flex: 1 }} />
      <LineCounts additions={props.totals?.additions} deletions={props.totals?.deletions} />
      </View>
      {props.actions}
    </View>
  );
}

interface GitFileRowProps {
  displayPath: string;
  letter: string;
  tone: "danger" | "success" | "warning" | "muted";
  selected: boolean;
  rowLabel: string;
  primaryIcon: "plus" | "arrow-left";
  primaryLabel: string;
  primaryTooltip: string;
  discardIcon?: "undo" | "trash";
  discardLabel: string;
  discardTooltip: string;
  disabled: boolean;
  /** The name to show in a directory tree, where the rows above give the path. */
  treeLabel?: string;
  depth?: number;
  additions?: number;
  deletions?: number;
  /** The row's path, for the batch selection checkbox. */
  checkPath?: string;
  /** Stacked (narrow) layout: a 44 pt row whose actions stay visible (no hover on touch). */
  touch?: boolean;
  onSelect: () => void;
  onPrimaryAction: () => void;
  onDiscard: () => void;
}

/** A 16 px high-contrast checkbox for batch selection of working-copy rows. */
function RowCheckbox(props: { paths: readonly string[]; label: string }) {
  const picked = () => props.paths.filter(path => checkedGitPathSet().has(path)).length;
  const checked = () => props.paths.length > 0 && picked() === props.paths.length;
  const mixed = () => picked() > 0 && !checked();
  const toggle = () => {
    const paths = new Set(props.paths);
    const others = checkedGitPaths().filter(path => !paths.has(path));
    setCheckedGitPaths(checked() ? others : [...others, ...paths]);
  };
  return (
    <View
      role="checkbox"
      accessibilityLabel={`git-check-${props.label}`}
      accessibilityState={{ checked: mixed() ? "mixed" : checked() }}
      hitSlop={touchSlop(space.lg)}
      onPress={toggle}
      style={{
        width: space.lg,
        height: space.lg,
        borderRadius: radii.sm,
        borderCurve: "continuous",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        cursor: "pointer",
        ...pressTransition(MOTION_DURATION.fast),
      }}
      activeStyle={tactileActiveStyle(0.95)}
      focusVisibleStyle={focusRingStyle()}
    >
      <ChoiceIndicator kind="checkbox" checked={checked()} indeterminate={mixed()} size="lg" />
    </View>
  );
}

/** The scene scrolls all groups together. NSH recycles rows in that viewport. */
export function GitGroupRows<T>(props: {
  items: readonly T[];
  keyOf: (item: T) => string;
  testID: string;
  children: (item: () => T) => JSX.Element;
}) {
  return (
    <List<T>
      viewport="parent"
      testID={props.testID}
      each={props.items}
      keyExtractor={props.keyOf}
      estimatedItemSize={compactLayout() ? WORKBENCH_TOUCH_MIN : layout.navItemHeight}
      contentStyle={{ gap: space.hair }}
      style={{ width: "100%" }}
    >
      {item => props.children(item)}
    </List>
  );
}

/**
 * Working-copy file row using sibling pressable label and sibling hover-aligned
 * action IconButtons (never nesting interactive controls inside role="button").
 */
export function GitFileRow(props: GitFileRowProps) {
  const ink = () => paneSelectionText(props.selected);
  return (
    <RowAppearance selected={props.selected}>
      <ActionItem
        layout="row"
        touch={props.touch}
        style={{ borderRadius: radii.md,
          minHeight: props.touch ? WORKBENCH_TOUCH_MIN : layout.navItemHeight,
          paddingLeft: treeIndent(props.depth), paddingVertical: space.hair, ...toolRowStyle(props.selected) }}
        tooltip={<TooltipBubble text={props.displayPath} />}
        label={props.rowLabel}
        selected={props.selected}
        onPress={props.onSelect}
        accessory={
          <If when={props.checkPath}>
            {checkPath => <RowCheckbox paths={[checkPath()]} label={props.displayPath} />}
          </If>
        }
        actions={<>
          <IconButton
            icon={props.primaryIcon}
            iconColor={ink()}
            size={props.touch ? "md" : "xs"}
            iconSize={props.touch ? undefined : 12}
            accessibilityLabel={props.primaryLabel}
            tooltip={props.primaryTooltip}
            disabled={props.disabled}
            onPress={props.onPrimaryAction}
          />
          <IconButton
            icon={props.discardIcon ?? "undo"}
            iconColor={ink()}
            size={props.touch ? "md" : "xs"}
            iconSize={props.touch ? undefined : 12}
            tone="danger"
            accessibilityLabel={props.discardLabel}
            tooltip={props.discardTooltip}
            disabled={props.disabled}
            onPress={props.onDiscard}
          />
        </>}
      >
        <View
          style={{
            minWidth: space.lg,
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
          }}
        >
          <Text
            style={{
              ...textStyle("mono", {
                color: ink() ?? fileLetterColor(props.tone),
              }),
              fontWeight: "600",
              textAlign: "center",
            }}
          >
            {props.letter}
          </Text>
        </View>
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "baseline", gap: space.xs }}>
          <Text
            style={{
              ...textStyle("label", {
                color: ink() ?? palette().text,
              }),
              fontWeight: uiFontWeight(props.selected ? "600" : "500"),
              flexShrink: 1,
              minWidth: 0,
              numberOfLines: 1,
              textOverflow: "ellipsis-middle",
            }}
          >
            {props.treeLabel ?? splitDisplayPath(props.displayPath).fileName}
          </Text>
          <If when={props.treeLabel === undefined && splitDisplayPath(props.displayPath).dirName}>
            {dir => (
              <Text
                style={{
                  flex: 1,
                  minWidth: 0,
                  ...textStyle("caption", { color: ink() ?? palette().textMuted }),
                  numberOfLines: 1,
                  textOverflow: "ellipsis-start",
                }}
              >
                {dir()}
              </Text>
            )}
          </If>
        </View>
        <LineCounts additions={props.additions} deletions={props.deletions} ink={ink()} />
      </ActionItem>
    </RowAppearance>
  );
}

/** A directory of the tree: folds its rows, and stages, unstages or checks all of its files. */
function DirectoryRow(props: { kind: ChangeGroupKind; row: ChangeRow }) {
  const staged = () => props.kind === "staged";
  const name = () => displayRepoFilePath(props.row.path);
  return <RowAppearance><ActionItem
    layout="row"
    touch={compactLayout()}
    style={{ borderRadius: radii.md, minHeight: compactLayout() ? WORKBENCH_TOUCH_MIN : layout.navItemHeight,
      paddingLeft: treeIndent(props.row.depth), paddingVertical: space.hair }}
    tooltip={<TooltipBubble text={name()} />}
    label={`git-directory-${props.kind}-${name()}`}
    onPress={() => toggleChangeDirectory(props.kind, props.row.path)}
    accessory={<RowCheckbox paths={props.row.files} label={`${props.kind}-${name()}`} />}
    actions={<IconButton
      icon={staged() ? "arrow-left" : "plus"}
      size={compactLayout() ? "md" : "xs"}
      iconSize={compactLayout() ? undefined : 12}
      accessibilityLabel={`${staged() ? "git-unstage" : "git-stage"}-directory-${name()}`}
      tooltip={tr(staged() ? "git.unstageDirectory" : "git.stageDirectory")}
      disabled={gitActionBusy()}
      onPress={() => void (staged() ? unstageGitFiles(props.row.files) : stageGitFiles(props.row.files))}
    />}
  >
    <View style={{ minWidth: space.lg, alignItems: "center", ...rotatingChevronStyle(!props.row.collapsed) }}>
      <Icon name="chevron-right" size={12} color={palette().textMuted} />
    </View>
    <Text style={{ flex: 1, minWidth: 0, ...textStyle("label", { color: palette().textSecondary }),
      numberOfLines: 1, textOverflow: "ellipsis-middle" }}>
      {props.row.label}
    </Text>
    <LineCounts additions={props.row.additions} deletions={props.row.deletions} />
  </ActionItem></RowAppearance>;
}

const GROUPS = {
  conflicts: { title: "git.mergeConflicts", tone: "danger", file: "conflict" },
  staged: { title: "git.stagedChanges", tone: "success", file: "staged" },
  unstaged: { title: "git.unstagedChanges", tone: "warning", file: "unstaged" },
  untracked: { title: "git.untracked", tone: "muted", file: "untracked" },
} as const;

/** One group of the working copy, as a directory tree or a flat list. */
export function ChangeGroup(props: {
  kind: ChangeGroupKind;
  expanded: boolean;
  /** Another view fills the detail pane, so no row is the open one. */
  unselected: boolean;
  onToggle: () => void;
  onSelect: (file: SelectedGitFile) => void;
}) {
  const group = () => GROUPS[props.kind];
  const staged = () => props.kind === "staged";
  const count = () => changedFiles(props.kind).length;
  return <If when={count() > 0}>
    <View style={{ gap: space.hair }}>
      <GroupHeader label={tr(group().title)} count={count()} totals={changeTotals(props.kind)}
        expanded={props.expanded} touch={compactLayout()} onToggle={props.onToggle} />
      <If when={props.expanded}>
        <GitGroupRows items={changeRows(props.kind)} testID={`git-rows-${props.kind}`}
          keyOf={row => `${props.kind}:${row.directory ? "directory" : "file"}:${row.path}`}>
          {row => <If when={!row().directory} else={<DirectoryRow kind={props.kind} row={row()} />}>
            <GitFileRow
              displayPath={displayRepoFilePath(row().path)}
              treeLabel={row().label}
              depth={row().depth}
              additions={row().additions}
              deletions={row().deletions}
              letter={row().letter}
              tone={group().tone}
              selected={!props.unselected && selectedGitFile()?.path === row().path && selectedGitFile()?.kind === group().file}
              rowLabel={`git-${group().file}-${displayRepoFilePath(row().path)}`}
              checkPath={row().path}
              primaryIcon={staged() ? "arrow-left" : "plus"}
              primaryLabel={`${staged() ? "git-unstage" : "git-stage"}-${displayRepoFilePath(row().path)}`}
              primaryTooltip={tr(staged() ? "git.unstage" : props.kind === "conflicts" ? "git.markResolved" : "git.stageFile")}
              discardIcon={props.kind === "untracked" ? "trash" : "undo"}
              discardLabel={`git-discard-${displayRepoFilePath(row().path)}`}
              discardTooltip={tr(props.kind === "untracked" ? "git.deleteUntracked" : "common.discardChanges")}
              disabled={gitActionBusy()}
              touch={compactLayout()}
              onSelect={() => props.onSelect({ path: row().path, staged: staged(), kind: group().file })}
              onPrimaryAction={() => void (staged() ? unstageGitFiles([row().path]) : stageGitFiles([row().path]))}
              onDiscard={() => requestDiscardGitFile({ path: row().path, kind: group().file })}
            />
          </If>}
        </GitGroupRows>
      </If>
    </View>
  </If>;
}

function StashFile(props: { file: StashFileRow; onOpen: () => void }) {
  const selected = () => {
    const open = selectedStashFile();
    return open?.stashId === props.file.stashId && open.path === props.file.path && open.diffTarget === props.file.diffTarget;
  };
  const path = () => splitDisplayPath(displayRepoFilePath(props.file.path));
  return <RowAppearance selected={selected()}><ActionItem layout="row" touch={compactLayout()} selected={selected()}
    label={`git-stash-file-${displayRepoFilePath(props.file.path)}`}
    tooltip={<TooltipBubble text={displayRepoFilePath(props.file.path)} />}
    style={{ paddingLeft: treeIndent(2), borderRadius: radii.md, ...toolRowStyle(selected()) }}
    onPress={() => {
      void selectStashFile(props.file);
      props.onOpen();
    }}>
    <Text style={{ flexShrink: 1, minWidth: 0, ...textStyle("label", { color: paneSelectionText(selected()) ?? palette().text }),
      numberOfLines: 1, textOverflow: "ellipsis-middle" }}>
      {path().fileName}
    </Text>
    <Text style={{ flex: 1, minWidth: 0, ...textStyle("caption", { color: paneSelectionText(selected()) ?? palette().textMuted }),
      numberOfLines: 1, textOverflow: "ellipsis-start" }}>
      {path().dirName}
    </Text>
    <LineCounts additions={props.file.additions} deletions={props.file.deletions} ink={paneSelectionText(selected())} />
  </ActionItem></RowAppearance>;
}

function StashRow(props: { stash: GitStashEntry; onOpenFile: () => void }) {
  const open = () => expandedStash() === props.stash.id;
  const size = () => compactLayout() ? "md" as const : "xs" as const;
  const iconSize = () => compactLayout() ? undefined : 12;
  return <View style={{ gap: space.hair }}>
    <RowAppearance><ActionItem layout="row" touch={compactLayout()}
      label={`git-stash-${props.stash.name}`}
      tooltip={<TooltipBubble text={[props.stash.name, props.stash.branch, props.stash.message].filter(Boolean).join(" · ")} />}
      style={{ borderRadius: radii.md, paddingVertical: space.hair,
        minHeight: compactLayout() ? WORKBENCH_TOUCH_MIN : layout.navItemHeight }}
      onPress={() => void toggleStash(props.stash.id)}
      actions={<>
        <IconButton icon="download" size={size()} iconSize={iconSize()} disabled={gitActionBusy()}
          accessibilityLabel={`git-stash-apply-${props.stash.name}`} tooltip={tr("git.stash.apply")}
          onPress={() => void applyStash(props.stash.id, false)} />
        <IconButton icon="check" size={size()} iconSize={iconSize()} disabled={gitActionBusy()}
          accessibilityLabel={`git-stash-pop-${props.stash.name}`} tooltip={tr("git.stash.pop")}
          onPress={() => void applyStash(props.stash.id, true)} />
        <IconButton icon="trash" size={size()} iconSize={iconSize()} tone="danger" disabled={gitActionBusy()}
          accessibilityLabel={`git-stash-drop-${props.stash.name}`} tooltip={tr("git.stash.drop")}
          onPress={() => confirmingStashDrop.set(props.stash.id)} />
      </>}>
      <View style={rotatingChevronStyle(open())}>
        <Icon name="chevron-right" size={12} color={palette().textMuted} />
      </View>
      <Text style={{ flex: 1, minWidth: 0, ...textStyle("label", { color: palette().text }),
        numberOfLines: 1, textOverflow: "ellipsis" }}>
        {props.stash.message || props.stash.name}
      </Text>
      <Text style={{ flexShrink: 0, ...textStyle("caption", { color: palette().textMuted, tabular: true }) }}>
        {formatRelativeTime(props.stash.createdAt * 1000)}
      </Text>
    </ActionItem></RowAppearance>
    <If when={confirmingStashDrop() === props.stash.id}>
      <InlineConfirmBar danger
        message={tr("git.stash.dropConfirm", { name: props.stash.message || props.stash.name })}
        confirmLabel={tr("git.stash.drop")} cancelLabel={tr("common.cancel")}
        onConfirm={() => void dropStash(props.stash.id)} onCancel={() => confirmingStashDrop.set(null)} />
    </If>
    <If when={open()}>
      <If when={stashFilesLoading()}>
        <View style={{ paddingLeft: treeIndent(2), paddingVertical: space.xs }}><Spinner size={12} /></View>
      </If>
      <GitGroupRows items={stashFileRows()} keyOf={file => `${file.diffTarget}:${file.path}`} testID="git-rows-stash-files">
        {file => <StashFile file={file()} onOpen={props.onOpenFile} />}
      </GitGroupRows>
    </If>
  </View>;
}

/** Changes set aside, and the form that sets the current ones aside. */
export function StashGroup(props: { onOpenFile: () => void }) {
  const expanded = signal(true);
  const showAll = signal(false);
  const shown = () => showAll() ? gitStashes() : gitStashes().slice(0, STASH_PREVIEW);
  const hidden = () => gitStashes().length - shown().length;
  return <If when={gitStashNote() || gitStashes().length > 0 || totalWorkingChanges() > 0}>
    <View accessibilityLabel="git-stashes" style={{ gap: space.hair, width: "100%" }}>
      <GroupHeader label={tr("git.stash.title")} count={gitStashes().length} expanded={expanded()} touch={compactLayout()}
        onToggle={() => expanded.set(!expanded())}
        actions={<IconButton icon="archive" size={compactLayout() ? "md" : "xs"} iconSize={compactLayout() ? undefined : 12}
          active={stashFormOpen()} disabled={gitActionBusy() || totalWorkingChanges() === 0 || Boolean(gitStashNote())}
          accessibilityLabel="git-stash-new" tooltip={gitStashNote() || tr("git.stash.create")}
          onPress={() => {
            expanded.set(true);
            stashFormOpen.set(!stashFormOpen());
          }} />} />
      <If when={expanded()}>
        <If when={gitStashNote()}>
          {note => <Text accessibilityLabel="git-stash-note"
            style={{ ...textStyle("caption", { color: palette().textMuted }), paddingHorizontal: space.sm }}>{note()}</Text>}
        </If>
        <If when={stashFormOpen() && totalWorkingChanges() > 0}>
          <View style={{ gap: space.xs, padding: space.sm }}>
            <InputBox size="sm" value={stashMessage()} placeholder={tr("git.stash.message")}
              accessibilityLabel="git-stash-message" onChange={value => stashMessage.set(value)} />
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
              <View style={{ flexGrow: 1 }}>
                <ToggleSwitch value={stashIncludeUntracked()} label={tr("git.stash.includeUntracked")}
                  accessibilityLabel="git-stash-untracked" onChange={value => stashIncludeUntracked.set(value)} />
              </View>
              <Button label={tr("git.stash.create")} size="xs" variant="secondary" loading={gitActionBusy()}
                disabled={gitActionBusy()} accessibilityLabel="git-stash-submit" onPress={() => void stashChanges()} />
            </View>
          </View>
        </If>
        <Each of={shown()} key={stash => stash.id}>
          {stash => <StashRow stash={stash()} onOpenFile={props.onOpenFile} />}
        </Each>
        <If when={hidden() > 0}>
          <Button label={tr("git.stash.more", { count: formatCount(hidden()) })} size="xs" variant="ghost"
            accessibilityLabel="git-stash-more" onPress={() => showAll.set(true)} />
        </If>
      </If>
    </View>
  </If>;
}
