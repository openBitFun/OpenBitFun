//! Stages or unstages part of a file: whole hunks, or chosen lines of them.
//!
//! The caller sends back the hunks it was shown. They are looked up in a fresh
//! diff, so a file that changed in between is refused instead of staging lines
//! nobody saw. The selection then becomes a smaller patch for
//! `git apply --cached`: line-ending conversion, clean filters and file modes
//! stay with Git, and the working tree is never written.
//!
//! The selection rules (which side a line that was left out falls back to, and
//! that kept old lines come before added ones) are adapted from Winc v0.1.970,
//! Copyright 2026 Chenyme and DEEIX AI, licensed under Apache-2.0. See
//! `THIRD_PARTY_NOTICES.md`.

use std::collections::BTreeSet;
use std::time::Instant;

use serde::Deserialize;

use super::compound::{
    args, failure_text, literal_pathspec, result, run_ok, untracked_file_patches, GitCommandRunner,
};
use super::error::GitError;
use super::types::GitOperationResult;

/// The diff the caller acted on is not the diff of the file any more.
pub const STALE_DIFF_MESSAGE: &str = "GIT_DIFF_STALE: the file changed since this diff was read";
/// The content cannot be represented as a text patch.
pub const NOT_TEXT_MESSAGE: &str =
    "GIT_PARTIAL_STAGE_UNSUPPORTED: only whole-file staging is available for this file";

/// Lines of one displayed hunk.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHunkSelection {
    /// The hunk as displayed: its `@@` header and its lines, exactly.
    pub hunk: String,
    /// The chosen lines, counted from 0 after the header. Absent: every line.
    #[serde(default)]
    pub lines: Option<Vec<usize>>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStageLinesParams {
    /// Repository-relative path, as `git status` reports it.
    pub path: String,
    /// The hunks are of the staged diff: take the lines out of the index.
    #[serde(default)]
    pub unstage: bool,
    pub selections: Vec<GitHunkSelection>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LineKind {
    Context,
    Removed,
    Added,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PatchLine {
    kind: LineKind,
    text: String,
    /// The line ends the file without a line break.
    no_newline: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Hunk {
    old_start: usize,
    new_start: usize,
    header: String,
    lines: Vec<PatchLine>,
    /// Displayed line index to `lines` index; `None` for the
    /// `\ No newline at end of file` marker.
    shown: Vec<Option<usize>>,
    body: String,
}

/// The patch of one file.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct FilePatch {
    created: bool,
    deleted: bool,
    mode: Option<String>,
    binary: bool,
    hunks: Vec<Hunk>,
}

/// `start,count` or `start` of a hunk range.
fn range(text: &str) -> Option<(usize, usize)> {
    match text.split_once(',') {
        Some((start, count)) => Some((start.parse().ok()?, count.parse().ok()?)),
        None => Some((text.parse().ok()?, 1)),
    }
}

/// The old and new ranges of an `@@ -a,b +c,d @@` header.
fn hunk_ranges(header: &str) -> Option<((usize, usize), (usize, usize))> {
    let rest = header.strip_prefix("@@ -")?;
    let (old, rest) = rest.split_once(" +")?;
    let (new, _) = rest.split_once(" @@")?;
    Some((range(old)?, range(new)?))
}

/// Splits after each `\n`, keeping `\r`: it is part of the line's content.
fn split_lines(text: &str) -> impl Iterator<Item = &str> {
    text.split_inclusive('\n')
        .map(|line| line.strip_suffix('\n').unwrap_or(line))
}

/// Parses the hunk of `header` from the lines after it.
fn parse_hunk(header: &str, lines: &[&str]) -> Option<Hunk> {
    let ((old_start, mut old_left), (new_start, mut new_left)) = hunk_ranges(header)?;
    let mut hunk = Hunk {
        old_start,
        new_start,
        header: header.to_string(),
        lines: Vec::new(),
        shown: Vec::new(),
        body: String::new(),
    };
    let mut lines = lines.iter().peekable();
    // The counts say where the hunk ends: a removed line may read `-- a/x`.
    while old_left > 0 || new_left > 0 || lines.peek().is_some_and(|line| line.starts_with('\\')) {
        let line = lines.next()?;
        hunk.body.push_str(line);
        hunk.body.push('\n');
        if line.starts_with('\\') {
            hunk.lines.last_mut()?.no_newline = true;
            hunk.shown.push(None);
            continue;
        }
        let kind = match line.as_bytes().first() {
            Some(b'-') => LineKind::Removed,
            Some(b'+') => LineKind::Added,
            Some(b' ') | None => LineKind::Context,
            _ => return None,
        };
        if kind != LineKind::Added {
            old_left = old_left.checked_sub(1)?;
        }
        if kind != LineKind::Removed {
            new_left = new_left.checked_sub(1)?;
        }
        hunk.shown.push(Some(hunk.lines.len()));
        hunk.lines.push(PatchLine {
            kind,
            text: line.get(1..).unwrap_or_default().to_string(),
            no_newline: false,
        });
    }
    Some(hunk)
}

/// Parses the patch of a single file.
fn parse_file_patch(patch: &str) -> Option<FilePatch> {
    let mut file = FilePatch::default();
    let all: Vec<&str> = split_lines(patch).collect();
    let mut at = 0;
    while at < all.len() {
        let line = all[at];
        at += 1;
        if line.starts_with("@@ -") {
            let hunk = parse_hunk(line, &all[at..])?;
            at += hunk.shown.len();
            file.hunks.push(hunk);
        } else if let Some(mode) = line.strip_prefix("new file mode ") {
            file.created = true;
            file.mode = Some(mode.trim().to_string());
        } else if let Some(mode) = line.strip_prefix("deleted file mode ") {
            file.deleted = true;
            file.mode = Some(mode.trim().to_string());
        } else if line.starts_with("Binary files ") || line == "GIT binary patch" {
            file.binary = true;
        }
    }
    Some(file)
}

/// The line indices (into `hunk.lines`) a selection names.
fn selected_lines(hunk: &Hunk, lines: Option<&[usize]>) -> Result<BTreeSet<usize>, GitError> {
    let Some(lines) = lines else {
        return Ok((0..hunk.lines.len()).collect());
    };
    let mut selected = BTreeSet::new();
    for &line in lines {
        let shown = hunk
            .shown
            .get(line)
            .ok_or_else(|| GitError::CommandFailed(STALE_DIFF_MESSAGE.to_string()))?;
        selected.extend(*shown);
    }
    Ok(selected)
}

/// Git groups removals before additions. In an equal-length replacement the
/// caller can select matching pairs by position. Keep each unselected pair
/// between its neighbours, even when applying the patch in reverse.
fn append_change(
    lines: &mut Vec<PatchLine>,
    change: &[PatchLine],
    selected: impl Fn(usize) -> bool,
    start_side: LineKind,
) {
    let (old, new) = change.split_at(change.len() / 2);
    let paired = old.len() == new.len()
        && old.iter().all(|line| line.kind == LineKind::Removed)
        && new.iter().all(|line| line.kind == LineKind::Added)
        && (0..old.len()).all(|i| selected(i) == selected(old.len() + i));
    if paired {
        let source = if start_side == LineKind::Removed {
            old
        } else {
            new
        };
        let mut first = 0;
        for (i, line) in source.iter().enumerate() {
            if !selected(i) {
                lines.extend_from_slice(&old[first..i]);
                lines.extend_from_slice(&new[first..i]);
                lines.push(PatchLine {
                    kind: LineKind::Context,
                    ..line.clone()
                });
                first = i + 1;
            }
        }
        lines.extend_from_slice(&old[first..]);
        lines.extend_from_slice(&new[first..]);
        return;
    }

    // Unequal replacements and one-sided picks select individual diff lines.
    for (i, line) in change.iter().enumerate() {
        if selected(i) {
            lines.push(line.clone());
        } else if line.kind == start_side {
            lines.push(PatchLine {
                kind: LineKind::Context,
                ..line.clone()
            });
        }
    }
}

/// Reduces `hunk` to the chosen changes. `None` when none is left.
///
/// Staging starts from the old side, unstaging from the new one: a change left
/// out keeps the line of the side it starts from, and drops the other's.
fn reduce(hunk: &Hunk, chosen: &BTreeSet<usize>, unstage: bool) -> Option<Vec<PatchLine>> {
    let (start_side, end_side) = if unstage {
        (LineKind::Added, LineKind::Removed)
    } else {
        (LineKind::Removed, LineKind::Added)
    };
    let mut lines: Vec<PatchLine> = Vec::with_capacity(hunk.lines.len());
    let mut offset = 0;
    for run in hunk
        .lines
        .chunk_by(|a, b| (a.kind == LineKind::Context) == (b.kind == LineKind::Context))
    {
        if run[0].kind == LineKind::Context {
            lines.extend_from_slice(run);
        } else {
            append_change(
                &mut lines,
                run,
                |i| chosen.contains(&(offset + i)),
                start_side,
            );
        }
        offset += run.len();
    }
    if lines.iter().all(|line| line.kind == LineKind::Context) {
        return None;
    }

    // A line that ended the file may now be followed by others on the side the
    // patch produces: it gains a line break there, or the two would be joined.
    let mut out: Vec<PatchLine> = Vec::with_capacity(lines.len() + 1);
    let last_produced = lines.iter().rposition(|line| line.kind != start_side);
    for (index, line) in lines.into_iter().enumerate() {
        if !line.no_newline || line.kind == start_side || Some(index) == last_produced {
            out.push(line);
            continue;
        }
        let ended = PatchLine {
            kind: end_side,
            text: line.text.clone(),
            no_newline: false,
        };
        if line.kind == LineKind::Context {
            let started = PatchLine {
                kind: start_side,
                ..line
            };
            // Removed lines come before added ones within a change.
            if unstage {
                out.extend([ended, started]);
            } else {
                out.extend([started, ended]);
            }
        } else {
            out.push(ended);
        }
    }
    Some(out)
}

/// A path in a patch header, quoted as Git does when it holds special characters.
fn header_path(prefix: &str, path: &str) -> String {
    let special = |c: char| c == '"' || c == '\\' || c.is_control();
    if !path.contains(special) {
        // A tab ends a name with spaces in the `---` and `+++` lines.
        return format!("{prefix}{path}");
    }
    let mut quoted = format!("\"{prefix}");
    for c in path.chars() {
        match c {
            '"' => quoted.push_str("\\\""),
            '\\' => quoted.push_str("\\\\"),
            '\n' => quoted.push_str("\\n"),
            '\t' => quoted.push_str("\\t"),
            '\r' => quoted.push_str("\\r"),
            c if c.is_control() => quoted.push_str(&format!("\\{:03o}", c as u32)),
            c => quoted.push(c),
        }
    }
    quoted.push('"');
    quoted
}

/// Where a side starts in a hunk header: one before it when it has no line.
fn header_start(first: usize, count: usize) -> usize {
    if count == 0 {
        first.saturating_sub(1)
    } else {
        first
    }
}

/// Builds the patch of the chosen changes; `None` when it has none.
fn build_patch(
    path: &str,
    file: &FilePatch,
    chosen: &[(usize, BTreeSet<usize>)],
    unstage: bool,
) -> Option<String> {
    let mut hunks = String::new();
    // How far the produced side has shifted against the side it starts from.
    let mut shift = 0isize;
    let mut produced_empty = true;
    for (index, lines) in chosen {
        let hunk = &file.hunks[*index];
        let Some(lines) = reduce(hunk, lines, unstage) else {
            continue;
        };
        let count = |side: LineKind| {
            lines
                .iter()
                .filter(|line| line.kind == LineKind::Context || line.kind == side)
                .count()
        };
        let (old_count, new_count) = (count(LineKind::Removed), count(LineKind::Added));
        let original = |side: LineKind| {
            hunk.lines
                .iter()
                .filter(|line| line.kind == LineKind::Context || line.kind == side)
                .count()
        };
        let first = |start: usize, count: usize| if count == 0 { start + 1 } else { start };
        let (old_first, new_first) = if unstage {
            let new_first = first(hunk.new_start, original(LineKind::Added));
            (new_first.saturating_add_signed(shift), new_first)
        } else {
            let old_first = first(hunk.old_start, original(LineKind::Removed));
            (old_first, old_first.saturating_add_signed(shift))
        };
        shift += if unstage {
            old_count as isize - new_count as isize
        } else {
            new_count as isize - old_count as isize
        };
        produced_empty &= if unstage {
            old_count == 0
        } else {
            new_count == 0
        };
        hunks.push_str(&format!(
            "@@ -{},{old_count} +{},{new_count} @@\n",
            header_start(old_first, old_count),
            header_start(new_first, new_count),
        ));
        for line in &lines {
            hunks.push(match line.kind {
                LineKind::Context => ' ',
                LineKind::Removed => '-',
                LineKind::Added => '+',
            });
            hunks.push_str(&line.text);
            hunks.push('\n');
            if line.no_newline {
                hunks.push_str("\\ No newline at end of file\n");
            }
        }
    }
    if hunks.is_empty() {
        return None;
    }

    // A file is created or removed only when the produced side says so: part
    // of a deletion leaves a modified file, and so does taking part of a new
    // file back out of the index.
    let created = file.created && (!unstage || produced_empty);
    let deleted = file.deleted && (unstage || produced_empty);
    let (old_name, new_name) = (header_path("a/", path), header_path("b/", path));
    let mode = file.mode.as_deref().unwrap_or("100644");
    let mut patch = format!("diff --git {old_name} {new_name}\n");
    if created {
        patch.push_str(&format!("new file mode {mode}\n"));
    } else if deleted {
        patch.push_str(&format!("deleted file mode {mode}\n"));
    }
    let tab = if path.contains(' ') { "\t" } else { "" };
    let (old_line, new_line) = match (created, deleted) {
        (true, _) => ("/dev/null".to_string(), format!("{new_name}{tab}")),
        (_, true) => (format!("{old_name}{tab}"), "/dev/null".to_string()),
        _ => (format!("{old_name}{tab}"), format!("{new_name}{tab}")),
    };
    patch.push_str(&format!("--- {old_line}\n+++ {new_line}\n"));
    patch.push_str(&hunks);
    Some(patch)
}

/// Finds each displayed hunk in the current diff.
///
/// An identical header and body match first. A body that moved because
/// something above it changed still matches when it is the only one.
fn locate(
    file: &FilePatch,
    selections: &[GitHunkSelection],
) -> Result<Vec<(usize, BTreeSet<usize>)>, GitError> {
    let stale = || GitError::CommandFailed(STALE_DIFF_MESSAGE.to_string());
    let mut chosen: std::collections::BTreeMap<usize, BTreeSet<usize>> = Default::default();
    for selection in selections {
        let (header, body) = selection
            .hunk
            .split_once('\n')
            .unwrap_or((selection.hunk.as_str(), ""));
        let same_body = |hunk: &Hunk| {
            hunk.body.strip_suffix('\n').unwrap_or(&hunk.body)
                == body.strip_suffix('\n').unwrap_or(body)
        };
        let exact = file
            .hunks
            .iter()
            .position(|hunk| hunk.header == header && same_body(hunk));
        let index = match exact {
            Some(index) => index,
            None => {
                let mut moved = (0..file.hunks.len()).filter(|&i| same_body(&file.hunks[i]));
                match (moved.next(), moved.next()) {
                    (Some(index), None) => index,
                    _ => return Err(stale()),
                }
            }
        };
        let lines = selected_lines(&file.hunks[index], selection.lines.as_deref())?;
        chosen.entry(index).or_default().extend(lines);
    }
    Ok(chosen.into_iter().collect())
}

fn repository_relative(path: &str) -> Result<&str, GitError> {
    let path = path.trim_start_matches("./");
    let escapes = path.split('/').any(|part| part == "..");
    let absolute = path.starts_with('/') || path.as_bytes().get(1) == Some(&b':');
    if path.is_empty() || escapes || absolute {
        return Err(GitError::InvalidPath(path.to_string()));
    }
    Ok(path)
}

/// Stages (or, with `unstage`, unstages) the selected hunks and lines.
pub async fn stage_lines(
    runner: &dyn GitCommandRunner,
    params: GitStageLinesParams,
) -> Result<GitOperationResult, GitError> {
    let started = Instant::now();
    let path = repository_relative(&params.path)?;
    if params.selections.is_empty() {
        return Err(GitError::CommandFailed("No lines selected".to_string()));
    }

    // A textconv driver produces display-only text. Never write it to the index.
    let mut command = args(["diff", "--no-color", "--no-ext-diff", "--no-textconv"]);
    if params.unstage {
        command.push("--cached".to_string());
    }
    command.push("--".to_string());
    command.push(literal_pathspec(path));
    let mut patch = run_ok(runner, command).await?;
    if patch.is_empty() && !params.unstage {
        patch = untracked_file_patches(runner, &[path.to_string()]).await?;
    }
    let file = parse_file_patch(&patch)
        .ok_or_else(|| GitError::ParseError("Unreadable diff of the file".to_string()))?;
    if file.binary {
        return Err(GitError::CommandFailed(NOT_TEXT_MESSAGE.to_string()));
    }
    let chosen = locate(&file, &params.selections)?;
    // Output that is not UTF-8 was decoded with replacement characters, so the
    // patch would no longer hold the bytes of the file.
    let lossy = chosen
        .iter()
        .any(|(index, _)| file.hunks[*index].body.contains('\u{FFFD}'));
    if lossy {
        return Err(GitError::CommandFailed(NOT_TEXT_MESSAGE.to_string()));
    }
    let Some(partial) = build_patch(path, &file, &chosen, params.unstage) else {
        return Err(GitError::CommandFailed("No lines selected".to_string()));
    };

    // From a subdirectory, `git apply` silently skips files outside it.
    let top = run_ok(runner, args(["rev-parse", "--show-toplevel"])).await?;
    let mut command = args([
        "-C",
        top.trim_end_matches(['\n', '\r']),
        "apply",
        "--cached",
        "--whitespace=nowarn",
        // A diff with `diff.context=0` has no context to match; positions come
        // from the diff just read, so they are exact.
        "--unidiff-zero",
    ]);
    if params.unstage {
        command.push("--reverse".to_string());
    }
    command.push("-".to_string());
    let output = runner.run_with_input(&command, partial.as_bytes()).await?;
    if output.exit_code != 0 {
        return Err(GitError::CommandFailed(failure_text(&output)));
    }
    Ok(result(
        serde_json::json!({ "path": path, "unstage": params.unstage }),
        output.stdout,
        started,
    ))
}

#[cfg(test)]
mod tests {
    use super::super::compound::tests::{git, init_repository};
    use super::super::compound::LocalGitRunner;
    use super::*;
    use std::path::Path;

    /// The hunks a client would show, as it cuts them out of the patch.
    fn shown_hunks(patch: &str) -> Vec<String> {
        let mut hunks: Vec<String> = Vec::new();
        for line in patch.split_inclusive('\n') {
            if line.starts_with("@@ -") {
                hunks.push(String::new());
            }
            if let Some(hunk) = hunks.last_mut() {
                hunk.push_str(line);
            }
        }
        hunks
    }

    struct Fixture {
        dir: tempfile::TempDir,
        runner: LocalGitRunner,
    }

    impl Fixture {
        /// `a b.txt` committed with `head` and changed to `work`.
        async fn new(head: &str, work: &str) -> Self {
            let (dir, runner) = init_repository().await;
            std::fs::write(dir.path().join("a b.txt"), head).unwrap();
            git(&runner, &["add", "."]).await;
            git(&runner, &["commit", "-q", "-m", "init"]).await;
            std::fs::write(dir.path().join("a b.txt"), work).unwrap();
            Self { dir, runner }
        }

        fn root(&self) -> &Path {
            self.dir.path()
        }

        async fn hunks(&self, staged: bool) -> Vec<String> {
            let mut command = vec!["diff"];
            if staged {
                command.push("--cached");
            }
            shown_hunks(&git(&self.runner, &command).await)
        }

        async fn stage(
            &self,
            unstage: bool,
            picks: &[(usize, Option<&[usize]>)],
        ) -> Result<GitOperationResult, GitError> {
            let hunks = self.hunks(unstage).await;
            let selections = picks
                .iter()
                .map(|(hunk, lines)| GitHunkSelection {
                    hunk: hunks[*hunk].clone(),
                    lines: lines.map(<[usize]>::to_vec),
                })
                .collect();
            stage_lines(
                &self.runner,
                GitStageLinesParams {
                    path: "a b.txt".into(),
                    unstage,
                    selections,
                },
            )
            .await
        }

        async fn index(&self) -> String {
            git(&self.runner, &["show", ":a b.txt"]).await
        }

        fn work(&self) -> String {
            std::fs::read_to_string(self.root().join("a b.txt")).unwrap()
        }
    }

    fn numbered(changes: &[(usize, &str)]) -> String {
        (1..=30)
            .map(|line| {
                changes
                    .iter()
                    .find(|(at, _)| *at == line)
                    .map_or_else(|| format!("{line}\n"), |(_, text)| text.to_string())
            })
            .collect()
    }

    #[tokio::test]
    async fn stages_and_unstages_one_hunk() {
        let work = numbered(&[(2, "two\nmore\n"), (25, "")]);
        let repo = Fixture::new(&numbered(&[]), &work).await;
        repo.stage(false, &[(1, None)]).await.unwrap();
        assert_eq!(repo.index().await, numbered(&[(25, "")]));
        repo.stage(false, &[(0, None)]).await.unwrap();
        assert_eq!(repo.index().await, work);
        repo.stage(true, &[(1, None)]).await.unwrap();
        assert_eq!(repo.index().await, numbered(&[(2, "two\nmore\n")]));
        assert_eq!(repo.work(), work, "the working tree is never written");
    }

    #[tokio::test]
    async fn both_hunks_at_once_keep_their_positions() {
        let work = numbered(&[(2, "two\nmore\n"), (25, "")]);
        let repo = Fixture::new(&numbered(&[]), &work).await;
        repo.stage(false, &[(0, None), (1, None)]).await.unwrap();
        assert_eq!(repo.index().await, work);
        repo.stage(true, &[(0, None), (1, None)]).await.unwrap();
        assert_eq!(repo.index().await, numbered(&[]));
    }

    #[tokio::test]
    async fn stages_chosen_lines_only() {
        let repo = Fixture::new("a\nb\nc\n", "a\nB\nnew\nc\n").await;
        // Shown: 0 " a", 1 "-b", 2 "+B", 3 "+new", 4 " c".
        repo.stage(false, &[(0, Some(&[3]))]).await.unwrap();
        assert_eq!(repo.index().await, "a\nb\nnew\nc\n");
        repo.stage(true, &[(0, Some(&[2]))]).await.unwrap();
        assert_eq!(repo.index().await, "a\nb\nc\n");
    }

    #[tokio::test]
    async fn unstages_chosen_lines_only() {
        let repo = Fixture::new("a\nb\nc\n", "a\nB\nc\nd\n").await;
        git(&repo.runner, &["add", "."]).await;
        // Shown: 0 " a", 1 "-b", 2 "+B", 3 " c", 4 "+d".
        repo.stage(true, &[(0, Some(&[1, 2]))]).await.unwrap();
        assert_eq!(repo.index().await, "a\nb\nc\nd\n");
    }

    #[tokio::test]
    async fn adjacent_replacements_keep_their_positions_in_both_directions() {
        let work = "head\na\nb\ntail\n";
        // Shown: 0 " head", 1 "-A", 2 "-B", 3 "+a", 4 "+b", 5 " tail".
        for (pair, staged, unstaged) in [
            ([1, 3], "head\na\nB\ntail\n", "head\nA\nb\ntail\n"),
            ([2, 4], "head\nA\nb\ntail\n", "head\na\nB\ntail\n"),
        ] {
            let repo = Fixture::new("head\nA\nB\ntail\n", work).await;
            repo.stage(false, &[(0, Some(&pair))]).await.unwrap();
            assert_eq!(repo.index().await, staged);
            assert_eq!(repo.work(), work);
            git(&repo.runner, &["add", "."]).await;
            repo.stage(true, &[(0, Some(&pair))]).await.unwrap();
            assert_eq!(repo.index().await, unstaged);
            assert_eq!(repo.work(), work);
        }
    }

    #[tokio::test]
    async fn disjoint_replacement_pairs_preserve_an_unterminated_last_line() {
        let work = "keep\na\nb\nc\nd";
        let repo = Fixture::new("keep\nA\nB\nC\nD", work).await;
        // Keep the third pair unchanged. The marker after -D occupies index 5.
        let picks = &[(0, Some(&[1, 2, 4, 6, 7, 9][..]))];
        repo.stage(false, picks).await.unwrap();
        assert_eq!(repo.index().await, "keep\na\nb\nC\nd");
        git(&repo.runner, &["add", "."]).await;
        repo.stage(true, picks).await.unwrap();
        assert_eq!(repo.index().await, "keep\nA\nB\nc\nD");
        assert_eq!(repo.work(), work);
    }

    #[tokio::test]
    async fn one_sided_selections_do_not_replace_the_opposite_line() {
        for work in ["a\nb\n", "a\nb\nc\n"] {
            let repo = Fixture::new("A\nB\n", work).await;
            // Select just +a, then remove just +a from the fully staged file.
            repo.stage(false, &[(0, Some(&[2]))]).await.unwrap();
            assert_eq!(repo.index().await, "A\nB\na\n");
            git(&repo.runner, &["add", "."]).await;
            repo.stage(true, &[(0, Some(&[2]))]).await.unwrap();
            assert_eq!(repo.index().await, &work[2..]);
            assert_eq!(repo.work(), work);
        }
    }

    #[tokio::test]
    async fn a_line_after_an_unterminated_one_is_not_joined_to_it() {
        // Shown: 0 "-a", 1 marker, 2 "+a", 3 "+b".
        let repo = Fixture::new("a", "a\nb\n").await;
        repo.stage(false, &[(0, Some(&[3]))]).await.unwrap();
        assert_eq!(repo.index().await, "a\nb\n");

        // The other direction: bring back only the removed second line.
        // Shown: 0 "-a", 1 "-b", 2 "+a", 3 marker.
        let repo = Fixture::new("a\nb\n", "a").await;
        git(&repo.runner, &["add", "."]).await;
        repo.stage(true, &[(0, Some(&[1]))]).await.unwrap();
        let index = repo.index().await;
        assert!(index == "a\nb\n" || index == "b\na", "{index:?}");
    }

    #[tokio::test]
    async fn keeps_crlf_line_endings() {
        let repo = Fixture::new("a\r\nb\r\nc\r\n", "a\r\nB\r\nc\r\nd\r\n").await;
        repo.stage(false, &[(0, Some(&[4]))]).await.unwrap();
        assert_eq!(repo.index().await, "a\r\nb\r\nc\r\nd\r\n");
    }

    #[tokio::test]
    async fn works_without_context_lines() {
        let repo = Fixture::new("a\nb\nc\nd\n", "a\nB\nc\nD\n").await;
        git(&repo.runner, &["config", "diff.context", "0"]).await;
        repo.stage(false, &[(1, None)]).await.unwrap();
        assert_eq!(repo.index().await, "a\nb\nc\nD\n");
    }

    #[tokio::test]
    async fn part_of_a_deleted_file_stays_a_file() {
        let repo = Fixture::new("a\nb\n", "").await;
        std::fs::remove_file(repo.root().join("a b.txt")).unwrap();
        repo.stage(false, &[(0, Some(&[0]))]).await.unwrap();
        assert_eq!(repo.index().await, "b\n");
        repo.stage(false, &[(0, None)]).await.unwrap();
        assert_eq!(git(&repo.runner, &["ls-files"]).await, "");
        // Unstaging part of the deletion brings back just those lines.
        repo.stage(true, &[(0, Some(&[1]))]).await.unwrap();
        assert_eq!(repo.index().await, "b\n");
    }

    #[tokio::test]
    async fn part_of_an_untracked_file_in_a_subdirectory_workspace() {
        let (dir, runner) = init_repository().await;
        std::fs::create_dir(dir.path().join("sub")).unwrap();
        std::fs::write(dir.path().join("new.txt"), "1\n2\n3\n").unwrap();
        // The workspace is `sub`; the file is outside it.
        let sub = LocalGitRunner::new(dir.path().join("sub").to_string_lossy());
        let selection = |lines: Option<Vec<usize>>, hunk: &str| GitStageLinesParams {
            path: "new.txt".into(),
            unstage: lines.is_none(),
            selections: vec![GitHunkSelection {
                hunk: hunk.into(),
                lines: lines.or(Some(vec![0])),
            }],
        };
        // `untracked_file_patches` reads paths from the runner's directory, so
        // the root runner lists the file and the subdirectory one stages it.
        let hunk = "@@ -0,0 +1,3 @@\n+1\n+2\n+3\n";
        stage_lines(&runner, selection(Some(vec![0, 2]), hunk))
            .await
            .unwrap();
        assert_eq!(git(&runner, &["show", ":new.txt"]).await, "1\n3\n");
        // Taking one line of a new file back out leaves the file staged.
        stage_lines(&sub, selection(None, "@@ -0,0 +1,2 @@\n+1\n+3\n"))
            .await
            .unwrap();
        assert_eq!(git(&runner, &["show", ":new.txt"]).await, "3\n");
    }

    #[tokio::test]
    async fn untracked_paths_retain_leading_spaces() {
        let (dir, runner) = init_repository().await;
        std::fs::write(dir.path().join(" a.txt"), "wanted\nsecond\n").unwrap();
        std::fs::write(dir.path().join("a.txt"), "other\n").unwrap();
        let path = " a.txt".to_string();
        let patch = untracked_file_patches(&runner, std::slice::from_ref(&path))
            .await
            .unwrap();
        stage_lines(
            &runner,
            GitStageLinesParams {
                path,
                selections: vec![GitHunkSelection {
                    hunk: shown_hunks(&patch).remove(0),
                    lines: Some(vec![0]),
                }],
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(git(&runner, &["show", ": a.txt"]).await, "wanted\n");
        assert!(git(&runner, &["ls-files", "--", "a.txt"]).await.is_empty());
    }

    #[tokio::test]
    async fn refuses_a_display_only_textconv_diff() {
        let repo = Fixture::new("old\n", "new\n").await;
        std::fs::write(repo.root().join(".gitattributes"), "*.txt diff=display\n").unwrap();
        git(
            &repo.runner,
            &["config", "diff.display.textconv", "git hash-object"],
        )
        .await;
        let error = repo.stage(false, &[(0, None)]).await.unwrap_err();
        assert!(error.to_string().contains("GIT_DIFF_STALE"), "{error}");
        assert_eq!(repo.index().await, "old\n");
    }

    #[tokio::test]
    async fn a_changed_file_is_refused() {
        let repo = Fixture::new("a\nb\n", "a\nB\n").await;
        let hunk = repo.hunks(false).await.remove(0);
        std::fs::write(repo.root().join("a b.txt"), "a\nother\n").unwrap();
        let error = stage_lines(
            &repo.runner,
            GitStageLinesParams {
                path: "a b.txt".into(),
                selections: vec![GitHunkSelection { hunk, lines: None }],
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
        assert!(error.to_string().contains("GIT_DIFF_STALE"), "{error}");
        assert_eq!(repo.index().await, "a\nb\n");
    }

    #[tokio::test]
    async fn a_hunk_that_only_moved_is_still_found() {
        let repo = Fixture::new(&numbered(&[]), &numbered(&[(25, "x\n")])).await;
        let hunk = repo.hunks(false).await.remove(0);
        let moved = numbered(&[(2, "two\nmore\n"), (25, "x\n")]);
        std::fs::write(repo.root().join("a b.txt"), moved).unwrap();
        stage_lines(
            &repo.runner,
            GitStageLinesParams {
                path: "a b.txt".into(),
                selections: vec![GitHunkSelection { hunk, lines: None }],
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(repo.index().await, numbered(&[(25, "x\n")]));
    }

    #[tokio::test]
    async fn text_that_is_not_utf8_is_refused() {
        let repo = Fixture::new("a\n", "a\n").await;
        std::fs::write(repo.root().join("a b.txt"), b"a\n\xff\xfe\n").unwrap();
        let error = repo.stage(false, &[(0, None)]).await.unwrap_err();
        assert!(
            error.to_string().contains("GIT_PARTIAL_STAGE_UNSUPPORTED"),
            "{error}"
        );
    }

    #[test]
    fn paths_outside_the_repository_are_refused() {
        for path in ["", "/etc/passwd", "../x", "a/../../x", "C:\\x"] {
            assert!(repository_relative(path).is_err(), "{path}");
        }
        assert_eq!(repository_relative("./a/b").unwrap(), "a/b");
    }

    #[test]
    fn a_removed_line_that_looks_like_a_header_stays_in_its_hunk() {
        let patch = "--- a/x\n+++ b/x\n@@ -1,2 +1 @@\n--- a/y\n keep\n@@ -9 +8 @@\n-q\n+r\n";
        let file = parse_file_patch(patch).unwrap();
        assert_eq!(file.hunks.len(), 2);
        assert_eq!(file.hunks[0].lines[0].text, "-- a/y");
    }

    #[test]
    fn names_with_special_characters_are_quoted() {
        assert_eq!(header_path("a/", "x y"), "a/x y");
        assert_eq!(header_path("a/", "x\"y\t"), "\"a/x\\\"y\\t\"");
    }
}
