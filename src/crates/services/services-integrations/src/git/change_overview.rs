//! The working-copy change list as ready-to-render directory trees.
//!
//! `git status` says which files changed; this projection adds how many lines
//! each one gained and lost, orders them, and folds them into directories, so
//! every client draws the same list and only decides which directories are
//! collapsed. Line counts cost a constant number of Git invocations, whatever
//! the number of files, because each one is a round trip on an SSH host.

use std::collections::HashMap;

use openbitfun_services_core::path_tree::{build_path_tree, PathTreeNode};
use serde::Serialize;

use super::compound::{args, failure_text, literal_pathspec, run_ok, GitCommandRunner};
use super::error::GitError;
use super::types::GitStatus;

/// Untracked paths passed to one `git grep`, below every host's argument limit.
const UNTRACKED_COUNT_BATCH: usize = 200;
/// Untracked paths whose lines are counted; the rest list without a count.
const UNTRACKED_COUNT_LIMIT: usize = 2000;

/// Lines a file (or everything under a directory) gained and lost.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
pub struct GitLineCounts {
    pub additions: u64,
    pub deletions: u64,
}

impl std::ops::AddAssign for GitLineCounts {
    fn add_assign(&mut self, other: Self) {
        self.additions += other.additions;
        self.deletions += other.deletions;
    }
}

/// A file to place in a tree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitTreeFile {
    pub path: String,
    pub status: String,
    /// `None` when unknown: a binary file, or one that was not counted.
    pub counts: Option<GitLineCounts>,
    /// Only the whole entry can be staged: a conflict or a directory.
    pub whole_only: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum GitTreeRowKind {
    Directory,
    File,
}

/// One row of a change tree, in display order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitTreeRow {
    pub kind: GitTreeRowKind,
    /// The path as `git status` reports it (a directory row has no trailing `/`).
    pub path: String,
    pub label: String,
    pub depth: usize,
    /// Files under a directory row; 1 for a file.
    pub file_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub additions: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deletions: Option<u64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub whole_only: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum GitChangeGroupKind {
    Conflicts,
    Staged,
    Unstaged,
    Untracked,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitChangeGroup {
    pub kind: GitChangeGroupKind,
    pub file_count: usize,
    #[serde(flatten)]
    pub counts: GitLineCounts,
    pub rows: Vec<GitTreeRow>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitChangeOverview {
    /// The fingerprint of the status these rows were built from.
    pub fingerprint: String,
    /// Groups with at least one file, in display order.
    pub groups: Vec<GitChangeGroup>,
}

/// The rows of `files` as a directory tree, with totals on each directory.
pub fn tree_rows(files: &[GitTreeFile]) -> Vec<GitTreeRow> {
    let paths: Vec<&str> = files.iter().map(|file| file.path.as_str()).collect();
    let mut rows: Vec<GitTreeRow> = Vec::with_capacity(files.len());
    // Indices into `rows` of the directories the current row is inside.
    let mut open: Vec<usize> = Vec::new();
    for row in build_path_tree(&paths) {
        while open
            .last()
            .is_some_and(|&index| rows[index].depth >= row.depth)
        {
            open.pop();
        }
        match row.node {
            PathTreeNode::Directory => {
                open.push(rows.len());
                rows.push(GitTreeRow {
                    kind: GitTreeRowKind::Directory,
                    path: row.path,
                    label: row.label,
                    depth: row.depth,
                    file_count: 0,
                    status: None,
                    additions: None,
                    deletions: None,
                    whole_only: false,
                });
            }
            PathTreeNode::Leaf(index) => {
                let file = &files[index];
                for &directory in &open {
                    let directory = &mut rows[directory];
                    directory.file_count += 1;
                    if let Some(counts) = file.counts {
                        *directory.additions.get_or_insert(0) += counts.additions;
                        *directory.deletions.get_or_insert(0) += counts.deletions;
                    }
                }
                rows.push(GitTreeRow {
                    kind: GitTreeRowKind::File,
                    path: file.path.clone(),
                    label: row.label,
                    depth: row.depth,
                    file_count: 1,
                    status: Some(file.status.clone()),
                    additions: file.counts.map(|counts| counts.additions),
                    deletions: file.counts.map(|counts| counts.deletions),
                    whole_only: file.whole_only,
                });
            }
        }
    }
    rows
}

/// Parses `--numstat -z` of a diff without renames. Binary files (`-`) are absent.
pub fn parse_numstat_z(output: &str) -> HashMap<String, GitLineCounts> {
    output
        .split('\0')
        .filter_map(|record| {
            let mut fields = record.splitn(3, '\t');
            let additions = fields.next()?.trim_start().parse().ok()?;
            let deletions = fields.next()?.parse().ok()?;
            let path = fields.next().filter(|path| !path.is_empty())?;
            Some((
                path.to_string(),
                GitLineCounts {
                    additions,
                    deletions,
                },
            ))
        })
        .collect()
}

/// Parses `git grep --count -z`: `path\0count\n` for each file.
fn parse_grep_counts(output: &str) -> HashMap<String, u64> {
    let mut counts = HashMap::new();
    let mut rest = output;
    while let Some((path, after)) = rest.split_once('\0') {
        let (count, next) = after.split_once('\n').unwrap_or((after, ""));
        if let Ok(count) = count.trim().parse() {
            counts.insert(path.to_string(), count);
        }
        rest = next;
    }
    counts
}

async fn numstat(
    runner: &dyn GitCommandRunner,
    staged: bool,
) -> Result<HashMap<String, GitLineCounts>, GitError> {
    // The status lists a rename as the diff of each path shows it, one file
    // removed and one added, so the counts must not pair them either.
    let mut command = args([
        "--no-optional-locks",
        // Older Git ignores this setting; `--no-relative` would fail there.
        "-c",
        "diff.relative=false",
        "diff",
        "--numstat",
        "-z",
        "--no-renames",
        "--no-ext-diff",
    ]);
    if staged {
        command.push("--cached".to_string());
    }
    Ok(parse_numstat_z(&run_ok(runner, command).await?))
}

/// The number of lines of each untracked text file.
///
/// One `git grep` counts a whole batch; reading each file would be a round
/// trip per file on an SSH host.
async fn untracked_line_counts(
    runner: &dyn GitCommandRunner,
    paths: &[String],
) -> Result<HashMap<String, u64>, GitError> {
    let mut counts = HashMap::new();
    let counted = &paths[..paths.len().min(UNTRACKED_COUNT_LIMIT)];
    for batch in counted.chunks(UNTRACKED_COUNT_BATCH) {
        let mut command = args([
            "grep",
            "--untracked",
            "--full-name",
            "--no-color",
            "-I",
            "-z",
            "--count",
            "-e",
            "",
            "--",
        ]);
        command.extend(batch.iter().map(|path| literal_pathspec(path)));
        let output = runner.run(&command).await?;
        // Exit 1 is "nothing matched": only empty or binary files.
        if output.exit_code > 1 || output.exit_code < 0 {
            return Err(GitError::CommandFailed(failure_text(&output)));
        }
        counts.extend(parse_grep_counts(&output.stdout));
    }
    Ok(counts)
}

/// Lines under an untracked entry; a trailing `/` means a whole directory.
fn untracked_counts(path: &str, lines: &HashMap<String, u64>) -> Option<GitLineCounts> {
    let additions = if path.ends_with('/') {
        let mut counted = lines
            .iter()
            .filter(|(file, _)| file.starts_with(path))
            .map(|(_, count)| *count)
            .peekable();
        counted.peek()?;
        counted.sum()
    } else {
        *lines.get(path)?
    };
    Some(GitLineCounts {
        additions,
        deletions: 0,
    })
}

fn group(kind: GitChangeGroupKind, files: Vec<GitTreeFile>) -> Option<GitChangeGroup> {
    if files.is_empty() {
        return None;
    }
    let mut counts = GitLineCounts::default();
    for file in files.iter().filter_map(|file| file.counts) {
        counts += file;
    }
    Some(GitChangeGroup {
        kind,
        file_count: files.len(),
        counts,
        rows: tree_rows(&files),
    })
}

/// Builds the change list of `status`. Conflicted files appear only in the
/// conflicts group: they can be neither staged nor unstaged by part.
pub async fn change_overview(
    runner: &dyn GitCommandRunner,
    status: &GitStatus,
) -> Result<GitChangeOverview, GitError> {
    let conflicted = |path: &str| status.conflicts.iter().any(|conflict| conflict == path);
    let staged_counts = if status.staged.is_empty() {
        HashMap::new()
    } else {
        numstat(runner, true).await?
    };
    let unstaged_counts = if status.unstaged.is_empty() {
        HashMap::new()
    } else {
        numstat(runner, false).await?
    };
    let untracked_lines = if status.untracked.is_empty() {
        HashMap::new()
    } else {
        untracked_line_counts(runner, &status.untracked).await?
    };

    let conflicts = status
        .conflicts
        .iter()
        .map(|path| GitTreeFile {
            path: path.clone(),
            status: "U".to_string(),
            counts: None,
            whole_only: true,
        })
        .collect();
    let tracked = |files: &[super::types::GitFileStatus],
                   counts: &HashMap<String, GitLineCounts>,
                   staged: bool| {
        files
            .iter()
            .filter(|file| !conflicted(&file.path))
            .map(|file| {
                let side = if staged {
                    &file.index_status
                } else {
                    &file.workdir_status
                };
                GitTreeFile {
                    path: file.path.clone(),
                    status: side.clone().unwrap_or_else(|| file.status.clone()),
                    counts: counts.get(&file.path).copied(),
                    whole_only: false,
                }
            })
            .collect()
    };
    let untracked = status
        .untracked
        .iter()
        .map(|path| GitTreeFile {
            path: path.clone(),
            status: "?".to_string(),
            counts: untracked_counts(path, &untracked_lines),
            whole_only: path.ends_with('/'),
        })
        .collect();

    Ok(GitChangeOverview {
        fingerprint: status.fingerprint(),
        groups: [
            group(GitChangeGroupKind::Conflicts, conflicts),
            group(
                GitChangeGroupKind::Staged,
                tracked(&status.staged, &staged_counts, true),
            ),
            group(
                GitChangeGroupKind::Unstaged,
                tracked(&status.unstaged, &unstaged_counts, false),
            ),
            group(GitChangeGroupKind::Untracked, untracked),
        ]
        .into_iter()
        .flatten()
        .collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::super::compound::tests::{git, init_repository};
    use super::super::service::GitService;
    use super::*;

    fn file(path: &str, additions: u64, deletions: u64) -> GitTreeFile {
        GitTreeFile {
            path: path.into(),
            status: "M".into(),
            counts: Some(GitLineCounts {
                additions,
                deletions,
            }),
            whole_only: false,
        }
    }

    #[test]
    fn directories_carry_the_totals_of_their_files() {
        let mut binary = file("src/app/logo.png", 0, 0);
        binary.counts = None;
        let rows = tree_rows(&[
            file("src/app/a.rs", 3, 1),
            file("src/app/deep/b.rs", 2, 0),
            binary,
            file("top.rs", 9, 9),
        ]);
        let shown: Vec<_> = rows
            .iter()
            .map(|row| (row.label.as_str(), row.file_count, row.additions))
            .collect();
        assert_eq!(
            shown,
            [
                ("src/app", 3, Some(5)),
                ("deep", 1, Some(2)),
                ("b.rs", 1, Some(2)),
                ("a.rs", 1, Some(3)),
                ("logo.png", 1, None),
                ("top.rs", 1, Some(9)),
            ]
        );
    }

    #[test]
    fn numstat_skips_binaries_and_keeps_odd_names() {
        let counts = parse_numstat_z("3\t1\ta b.rs\x00-\t-\tlogo.png\x002\t0\ttab\there\0");
        assert_eq!(counts.len(), 2);
        assert_eq!(counts["a b.rs"].additions, 3);
        assert_eq!(counts["tab\there"].additions, 2);
    }

    #[test]
    fn grep_counts_survive_colons_in_names() {
        let counts = parse_grep_counts("a:1.txt\x004\ndir/b\x0012\n");
        assert_eq!(counts["a:1.txt"], 4);
        assert_eq!(counts["dir/b"], 12);
    }

    #[tokio::test]
    async fn overview_of_a_real_repository() {
        let (dir, runner) = init_repository().await;
        let root = dir.path();
        std::fs::create_dir_all(root.join("src/app")).unwrap();
        std::fs::write(root.join("src/app/a.txt"), "1\n2\n3\n").unwrap();
        git(&runner, &["add", "."]).await;
        git(&runner, &["commit", "-q", "-m", "init"]).await;

        std::fs::write(root.join("src/app/a.txt"), "1\ntwo\n3\n").unwrap();
        git(&runner, &["add", "."]).await;
        std::fs::write(root.join("src/app/a.txt"), "1\ntwo\n3\n4\n").unwrap();
        std::fs::write(root.join("src/[n].txt"), "x\ny").unwrap();
        std::fs::write(root.join("blob.bin"), [0u8, 1, 2]).unwrap();

        let status = GitService::get_status(root).await.unwrap();
        let overview = change_overview(&runner, &status).await.unwrap();
        assert_eq!(overview.fingerprint, status.fingerprint());
        let totals: Vec<_> = overview
            .groups
            .iter()
            .map(|g| (g.kind, g.file_count, g.counts.additions, g.counts.deletions))
            .collect();
        assert_eq!(
            totals,
            [
                (GitChangeGroupKind::Staged, 1, 1, 1),
                (GitChangeGroupKind::Unstaged, 1, 1, 0),
                (GitChangeGroupKind::Untracked, 2, 2, 0),
            ]
        );
        let blob = overview.groups[2]
            .rows
            .iter()
            .find(|row| row.path == "blob.bin")
            .unwrap();
        assert_eq!(blob.additions, None);
    }

    #[tokio::test]
    async fn conflicts_are_listed_once_and_whole() {
        let (dir, runner) = init_repository().await;
        let root = dir.path();
        std::fs::write(root.join("a.txt"), "base\n").unwrap();
        git(&runner, &["add", "."]).await;
        git(&runner, &["commit", "-q", "-m", "init"]).await;
        git(&runner, &["checkout", "-q", "-b", "other"]).await;
        std::fs::write(root.join("a.txt"), "other\n").unwrap();
        git(&runner, &["commit", "-q", "-am", "other"]).await;
        git(&runner, &["checkout", "-q", "main"]).await;
        std::fs::write(root.join("a.txt"), "main\n").unwrap();
        git(&runner, &["commit", "-q", "-am", "main"]).await;
        let merge = runner.run(&args(["merge", "other"])).await.unwrap();
        assert_ne!(merge.exit_code, 0);

        let status = GitService::get_status(root).await.unwrap();
        let overview = change_overview(&runner, &status).await.unwrap();
        assert_eq!(overview.groups.len(), 1);
        assert_eq!(overview.groups[0].kind, GitChangeGroupKind::Conflicts);
        assert!(overview.groups[0].rows[0].whole_only);
    }
}
