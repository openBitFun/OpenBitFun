// The detail pane's diff: one file, every changed file, or a stashed file.
// Working-copy diffs can stage or unstage a single change or selected lines.
import { computed, effect, signal, Text, View } from "nsh";
import { DiffView, type DiffHunk, type DiffLineRange, type DiffStats, type DiffViewRef } from "nsh/base";
import { formatCount } from "../format";
import {
  allChanges,
  allChangesError,
  allChangesLoading,
  allChangesPaths,
  allChangesSide,
  changedFiles,
  isWholeOnlyChange,
  loadMoreAllChanges,
  openAllChanges,
  selectedStashFile,
  stagePickedLines,
  stashFileDiff,
  stashFileDiffLoading,
  type AllChangesSide,
} from "../gitChanges";
import { parsePatch, pickChange, pickLines, type PatchPick } from "../gitPatch";
import { displayRepoFilePath, gitActionBusy } from "../gitWorkbenchStore";
import { tr } from "../i18n";
import { fontMono, palette, space, textLineHeight, textSize, textStyle } from "../theme";
import { createDiffViewStyles } from "../ui/markdown";
import { Spinner } from "../ui/motion";
import { Button, EmptyStateCard, InlineBanner } from "../ui/primitives";
import { TabGroup } from "../ui/TabGroup";

export type GitDiffLayout = "unified" | "split";

/** A patch whose changes and lines can be staged, or unstaged when it is the staged side. */
export function GitPatchView(props: {
  patch: string;
  layout: GitDiffLayout;
  staged: boolean;
  /** The repository path to act on for a file of the patch, null when it has to be staged whole. */
  pathOf: (patchPath: string) => string | null;
  onStats?: (stats: DiffStats) => void;
}) {
  let view: DiffViewRef | undefined;
  const range = signal<DiffLineRange | null>(null);
  const files = computed(() => parsePatch(props.patch));
  effect(() => {
    void props.patch;
    range.set(null);
  });
  const actionable = (pick: PatchPick | null): PatchPick | null => {
    const path = pick && props.pathOf(pick.path);
    return pick && path ? { ...pick, path } : null;
  };
  const selected = computed(() => pickLines(files(), range()).map(actionable).filter(pick => pick !== null));
  const selectedCount = () => selected().reduce((sum, pick) => sum + pick.count, 0);
  const clear = () => {
    range.set(null);
    view?.setSelectedLines(null);
  };
  const run = async (picks: PatchPick[]) => {
    if (await stagePickedLines(picks, props.staged)) clear();
  };
  const changeAction = (hunk: DiffHunk) => {
    const pick = computed(() => actionable(pickChange(files(), hunk)));
    return <If when={pick()}>
      {target => <Button label={tr(props.staged ? "git.partial.unstageHunk" : "git.partial.stageHunk")}
        size="xs" variant="secondary" disabled={gitActionBusy()}
        accessibilityLabel={`git-${props.staged ? "unstage" : "stage"}-hunk-${hunk.index}`}
        onPress={() => void run([target()])} />}
    </If>;
  };
  return <View style={{ flex: 1, minWidth: 0, minHeight: 0, overflow: "hidden" }}>
    <If when={selectedCount() > 0}>
      <View accessibilityLabel="git-line-selection" style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center",
        gap: space.xs, paddingHorizontal: space.md, paddingVertical: space.xs, borderBottomWidth: 1,
        borderColor: palette().borderSubtle, backgroundColor: palette().accentSoft }}>
        <Text style={{ flex: 1, minWidth: 72, ...textStyle("caption", { color: palette().text, tabular: true }) }}>
          {tr("git.partial.selected", { count: formatCount(selectedCount()) })}
        </Text>
        <Button label={tr(props.staged ? "git.partial.unstageLines" : "git.partial.stageLines")} size="xs" variant="secondary"
          disabled={gitActionBusy()} accessibilityLabel={props.staged ? "git-unstage-lines" : "git-stage-lines"}
          onPress={() => void run(selected())} />
        <Button label={tr("git.clearSelection")} size="xs" variant="ghost" accessibilityLabel="git-clear-lines" onPress={clear} />
      </View>
    </If>
    <DiffView
      ref={node => { view = node; }}
      patch={props.patch}
      onStatsChange={({ stats }) => props.onStats?.(stats)}
      onLineSelectionChange={event => range.set(event.range)}
      renderHunkActions={changeAction}
      language="text"
      layout={props.layout}
      indicators="bars"
      inline="wordAlt"
      lineNumbers={true}
      fontFamily={fontMono()}
      fontSize={textSize(12)}
      lineHeight={textLineHeight(12, 1.55)}
      contentInset={{ top: space.xs, bottom: space.xs }}
      styles={createDiffViewStyles()}
      style={{ flex: 1, minWidth: 0, minHeight: 0, overflow: "hidden" }}
    />
  </View>;
}

function Loading() {
  return <View style={{ flex: 1, minHeight: 0, padding: space.xl, flexDirection: "row", alignItems: "center",
    justifyContent: "center", gap: space.sm }}>
    <Spinner size={14} />
    <Text style={textStyle("caption", { color: palette().textMuted })}>{tr("git.loadingPatch")}</Text>
  </View>;
}

const barStyle = () => ({
  minHeight: 40, flexDirection: "row" as const, flexWrap: "wrap" as const, alignItems: "center" as const, gap: space.sm,
  paddingHorizontal: space.md, paddingVertical: space.xs, borderBottomWidth: 1,
  borderColor: palette().borderSubtle, backgroundColor: palette().canvas,
});

/** The diff of every file of one side, file after file. */
export function AllChangesPane(props: { side: AllChangesSide; layout: GitDiffLayout }) {
  const known = computed(() => allChangesPaths(props.side));
  // Git names files from the repository root; the list does so from the workspace.
  const pathOf = (patchPath: string) => {
    const path = known().find(item => item === patchPath)
      ?? known().find(item => patchPath.endsWith(`/${item}`) || item.endsWith(`/${patchPath}`));
    return path && !isWholeOnlyChange(props.side, path) ? path : null;
  };
  const conflicts = () => changedFiles("conflicts").length;
  return <View accessibilityLabel="git-all-changes" style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
    <View style={barStyle()}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <TabGroup<AllChangesSide> size="sm" value={props.side} onChange={openAllChanges} items={[
          { value: "unstaged", label: tr("git.unstagedChanges"), badge: allChangesPaths("unstaged").length, accessibilityLabel: "git-all-unstaged" },
          { value: "staged", label: tr("git.stagedChanges"), badge: allChangesPaths("staged").length, accessibilityLabel: "git-all-staged" },
        ]} />
      </View>
      <If when={allChangesLoading() && allChanges().patch}><Spinner size={12} /></If>
    </View>
    <If when={allChangesError()}>
      {message => <InlineBanner tone="danger" message={message()} style={{ margin: space.sm }} />}
    </If>
    <If when={props.side === "unstaged" && conflicts() > 0}>
      <Text style={{ ...textStyle("caption", { color: palette().textMuted }), paddingHorizontal: space.md, paddingVertical: space.xs }}>
        {tr("git.all.conflicts", { count: formatCount(conflicts()) })}
      </Text>
    </If>
    <If when={allChanges().patch} else={
      <If when={allChangesLoading()} else={
        <View style={{ flex: 1, minHeight: 0, padding: space.lg, alignItems: "center", justifyContent: "center" }}>
          <EmptyStateCard icon="git" title={tr(props.side === "staged" ? "git.all.noneStaged" : "git.all.noneUnstaged")} />
        </View>
      }><Loading /></If>
    }>
      {patch => <GitPatchView patch={patch()} layout={props.layout} staged={props.side === "staged"} pathOf={pathOf} />}
    </If>
    <If when={allChanges().remaining > 0}>
      <View style={{ alignItems: "center", padding: space.xs, borderTopWidth: 1, borderColor: palette().borderSubtle }}>
        <Button label={tr("git.all.more", { count: formatCount(allChanges().remaining) })} size="xs" variant="ghost"
          loading={allChangesLoading()} disabled={allChangesLoading()} accessibilityLabel="git-all-more"
          onPress={loadMoreAllChanges} />
      </View>
    </If>
  </View>;
}

/** One file of a stash, read-only. */
export function StashFilePane(props: { layout: GitDiffLayout }) {
  return <View accessibilityLabel="git-stash-diff" style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
    <View style={barStyle()}>
      <Text style={{ flex: 1, minWidth: 0, ...textStyle("caption", { color: palette().text }), numberOfLines: 1,
        textOverflow: "ellipsis-middle" }}>
        {displayRepoFilePath(selectedStashFile()?.path ?? "")}
      </Text>
      <Text style={textStyle("caption", { color: palette().textSecondary })}>{tr("git.stash.title")}</Text>
    </View>
    <If when={!stashFileDiffLoading()} else={<Loading />}>
      <If when={stashFileDiff().trim() ? stashFileDiff() : ""} else={
        <View style={{ flex: 1, padding: space.lg, alignItems: "center", justifyContent: "center" }}>
          <EmptyStateCard icon="git" title={tr("files.noDiffOutput")} />
        </View>
      }>
        {patch => <GitPatchView patch={patch()} layout={props.layout} staged={false} pathOf={() => null} />}
      </If>
    </If>
  </View>;
}
