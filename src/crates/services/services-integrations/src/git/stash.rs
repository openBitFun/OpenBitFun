//! Lists, creates, applies and drops stashes.
//!
//! A stash is named by its commit id, never by `stash@{n}`: the number shifts
//! whenever another stash is made or dropped, from this client or any other,
//! and dropping the wrong one loses work. The number is looked up right before
//! the command that needs it.
//!
//! The operations and the way untracked files are read from the third parent
//! follow Winc v0.1.970, Copyright 2026 Chenyme and DEEIX AI, licensed under
//! Apache-2.0. See `THIRD_PARTY_NOTICES.md`.

use std::time::Instant;

use serde::{Deserialize, Serialize};

use super::change_overview::{parse_numstat_z, tree_rows, GitTreeFile, GitTreeRow};
use super::compound::{
    args, clean_paths, failure_text, literal_pathspec, result, run_ok, GitCommandRunner,
};
use super::error::GitError;
use super::name_status::parse_name_status_output;
use super::types::{GitChangedFileStatus, GitOperationResult};

/// The stash the caller names was dropped or applied elsewhere.
pub const STASH_GONE_MESSAGE: &str = "GIT_STASH_GONE: this stash no longer exists";
/// `git stash push` found nothing to put away.
pub const NOTHING_TO_STASH_MESSAGE: &str = "GIT_NOTHING_TO_STASH: there are no changes to stash";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStashEntry {
    /// The commit id: what every other stash command takes.
    pub id: String,
    /// `stash@{0}` when listed; for display only.
    pub name: String,
    /// The message without the `On <branch>:` prefix Git writes.
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// Seconds since the Unix epoch.
    pub created_at: i64,
}

/// One side-by-side comparison inside a stash, for `git_get_diff`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStashFileSet {
    /// Files that were untracked when they were stashed.
    pub untracked: bool,
    /// `source` and `target` of the diff of each of these files.
    pub diff_source: String,
    pub diff_target: String,
    pub rows: Vec<GitTreeRow>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStashFiles {
    pub id: String,
    pub sets: Vec<GitStashFileSet>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStashPushParams {
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub include_untracked: bool,
    /// Only these paths; empty stashes everything.
    #[serde(default)]
    pub files: Vec<String>,
}

/// Splits Git's reflog subject into the branch and the message.
fn split_subject(subject: &str) -> (Option<String>, String) {
    let rest = subject
        .strip_prefix("WIP on ")
        .or_else(|| subject.strip_prefix("On "));
    let Some((branch, message)) = rest.and_then(|rest| rest.split_once(": ")) else {
        return (None, subject.to_string());
    };
    let branch = (branch != "(no branch)").then(|| branch.to_string());
    (branch, message.to_string())
}

fn parse_stashes(output: &str) -> Vec<GitStashEntry> {
    output
        .split('\0')
        .filter_map(|record| {
            let mut fields = record.trim_start_matches('\n').splitn(3, '\x1f');
            let id = fields.next().filter(|id| !id.is_empty())?.to_string();
            let created_at = fields.next()?.trim().parse().ok()?;
            let (branch, message) = split_subject(fields.next()?);
            Some((id, created_at, branch, message))
        })
        .enumerate()
        .map(|(index, (id, created_at, branch, message))| GitStashEntry {
            id,
            // `%gd` follows `log.date` and may print a date instead.
            name: format!("stash@{{{index}}}"),
            message,
            branch,
            created_at,
        })
        .collect()
}

pub async fn list_stashes(runner: &dyn GitCommandRunner) -> Result<Vec<GitStashEntry>, GitError> {
    let output = run_ok(
        runner,
        args(["stash", "list", "-z", "--format=%H%x1f%ct%x1f%gs"]),
    )
    .await?;
    Ok(parse_stashes(&output))
}

/// The current entry of the stash with commit id `id`.
async fn find(runner: &dyn GitCommandRunner, id: &str) -> Result<GitStashEntry, GitError> {
    list_stashes(runner)
        .await?
        .into_iter()
        .find(|stash| stash.id == id)
        .ok_or_else(|| GitError::CommandFailed(STASH_GONE_MESSAGE.to_string()))
}

fn status_letter(status: &GitChangedFileStatus) -> &'static str {
    match status {
        GitChangedFileStatus::Added => "A",
        GitChangedFileStatus::Deleted => "D",
        GitChangedFileStatus::Renamed => "R",
        GitChangedFileStatus::Copied => "C",
        GitChangedFileStatus::Modified | GitChangedFileStatus::Unknown => "M",
    }
}

async fn file_set(
    runner: &dyn GitCommandRunner,
    source: String,
    target: String,
    untracked: bool,
) -> Result<GitStashFileSet, GitError> {
    let compare = |format: &str| {
        args([
            "-c",
            "diff.relative=false",
            "diff",
            format,
            "-z",
            "--no-renames",
            "--no-ext-diff",
            &source,
            &target,
            "--",
        ])
    };
    let changed = parse_name_status_output(&run_ok(runner, compare("--name-status")).await?);
    let counts = parse_numstat_z(&run_ok(runner, compare("--numstat")).await?);
    let files: Vec<GitTreeFile> = changed
        .into_iter()
        .map(|file| GitTreeFile {
            counts: counts.get(&file.path).copied(),
            status: if untracked {
                "?".to_string()
            } else {
                status_letter(&file.status).to_string()
            },
            path: file.path,
            whole_only: false,
        })
        .collect();
    Ok(GitStashFileSet {
        untracked,
        diff_source: source,
        diff_target: target,
        rows: tree_rows(&files),
    })
}

/// The files of a stash. Tracked files compare the commit it was made on with
/// the stash; untracked ones are in its third parent and compare with nothing.
pub async fn stash_files(
    runner: &dyn GitCommandRunner,
    id: &str,
) -> Result<GitStashFiles, GitError> {
    let stash = find(runner, id).await?;
    let parents = run_ok(
        runner,
        args(["rev-list", "--parents", "-n", "1", &stash.id]),
    )
    .await?;
    let parents: Vec<&str> = parents.split_whitespace().skip(1).collect();
    let base = parents
        .first()
        .ok_or_else(|| GitError::ParseError("The stash has no parent commit".to_string()))?;
    let mut sets = vec![file_set(runner, base.to_string(), stash.id.clone(), false).await?];
    if let Some(untracked) = parents.get(2) {
        // The id of the empty tree depends on the repository's hash algorithm.
        let empty = runner
            .run_with_input(&args(["hash-object", "-t", "tree", "-w", "--stdin"]), b"")
            .await?;
        if empty.exit_code != 0 {
            return Err(GitError::CommandFailed(failure_text(&empty)));
        }
        let empty = empty.stdout.trim().to_string();
        sets.push(file_set(runner, empty, untracked.to_string(), true).await?);
    }
    sets.retain(|set| !set.rows.is_empty());
    Ok(GitStashFiles { id: stash.id, sets })
}

async fn stash_tip(runner: &dyn GitCommandRunner) -> Result<Option<String>, GitError> {
    let output = runner
        .run(&args(["rev-parse", "-q", "--verify", "refs/stash"]))
        .await?;
    Ok((output.exit_code == 0).then(|| output.stdout.trim().to_string()))
}

/// Puts changes away in a new stash.
pub async fn stash_push(
    runner: &dyn GitCommandRunner,
    params: GitStashPushParams,
) -> Result<GitOperationResult, GitError> {
    let started = Instant::now();
    let mut command = args(["stash", "push"]);
    if params.include_untracked {
        command.push("--include-untracked".to_string());
    }
    let message = params.message.as_deref().map(str::trim).unwrap_or_default();
    if !message.is_empty() {
        command.extend(["-m".to_string(), message.to_string()]);
    }
    let files = clean_paths(&params.files);
    if !params.files.is_empty() && files.is_empty() {
        return Err(GitError::CommandFailed(
            "No files selected to stash".to_string(),
        ));
    }
    if !files.is_empty() {
        command.push("--".to_string());
        command.extend(files.iter().map(|path| literal_pathspec(path)));
    }
    let before = stash_tip(runner).await?;
    let output = run_ok(runner, command).await?;
    // Nothing to stash exits 0 without making one.
    let after = stash_tip(runner).await?;
    match after {
        Some(id) if before.as_deref() != Some(id.as_str()) => {
            Ok(result(serde_json::json!({ "id": id }), output, started))
        }
        _ => Err(GitError::CommandFailed(
            NOTHING_TO_STASH_MESSAGE.to_string(),
        )),
    }
}

/// Applies a stash, and drops it afterwards when `pop` is set.
///
/// A conflict leaves the merged files in the working tree and keeps the stash;
/// it is reported as `success: false` with `data.conflicts`.
pub async fn stash_apply(
    runner: &dyn GitCommandRunner,
    id: &str,
    pop: bool,
) -> Result<GitOperationResult, GitError> {
    let started = Instant::now();
    let stash = find(runner, id).await?;
    let verb = if pop { "pop" } else { "apply" };
    let output = runner.run(&args(["stash", verb, &stash.name])).await?;
    if output.exit_code == 0 {
        return Ok(result(
            serde_json::json!({ "id": stash.id, "dropped": pop, "conflicts": false }),
            output.stdout,
            started,
        ));
    }
    let conflicts = output.stdout.contains("CONFLICT (") || output.stderr.contains("CONFLICT (");
    Ok(GitOperationResult {
        success: false,
        data: Some(serde_json::json!({
            "id": stash.id,
            "dropped": false,
            "conflicts": conflicts,
        })),
        error: Some(failure_text(&output)),
        output: Some(output.stdout),
        duration: Some(started.elapsed().as_millis() as u64),
    })
}

/// Deletes a stash. Its changes are lost, so callers confirm first.
pub async fn stash_drop(
    runner: &dyn GitCommandRunner,
    id: &str,
) -> Result<GitOperationResult, GitError> {
    let started = Instant::now();
    let stash = find(runner, id).await?;
    let output = run_ok(runner, args(["stash", "drop", &stash.name])).await?;
    Ok(result(
        serde_json::json!({ "id": stash.id }),
        output,
        started,
    ))
}

#[cfg(test)]
mod tests {
    use super::super::compound::tests::{git, init_repository};
    use super::*;

    #[test]
    fn subjects_split_into_branch_and_message() {
        let split = |subject: &str| split_subject(subject);
        assert_eq!(split("On main: try"), (Some("main".into()), "try".into()));
        assert_eq!(
            split("WIP on feature/a: 1a2b3c4 login"),
            (Some("feature/a".into()), "1a2b3c4 login".into())
        );
        assert_eq!(split("WIP on (no branch): 1a2b x"), (None, "1a2b x".into()));
        assert_eq!(split("autostash"), (None, "autostash".into()));
    }

    fn params(message: &str) -> GitStashPushParams {
        GitStashPushParams {
            message: Some(message.into()),
            include_untracked: true,
            files: Vec::new(),
        }
    }

    #[tokio::test]
    async fn selected_paths_never_expand_to_other_files() {
        let (dir, runner) = init_repository().await;
        git(&runner, &["commit", "--allow-empty", "-q", "-m", "init"]).await;
        for path in [" a.txt", "a.txt"] {
            std::fs::write(dir.path().join(path), path).unwrap();
        }
        let only = |path: &str| GitStashPushParams {
            files: vec![path.into()],
            ..params("selected")
        };
        assert!(stash_push(&runner, only("")).await.is_err());
        assert!(list_stashes(&runner).await.unwrap().is_empty());
        stash_push(&runner, only(" a.txt")).await.unwrap();
        assert!(!dir.path().join(" a.txt").exists());
        assert!(dir.path().join("a.txt").exists());
    }

    #[tokio::test]
    async fn push_list_files_apply_and_drop() {
        let (dir, runner) = init_repository().await;
        let root = dir.path();
        std::fs::write(root.join("a.txt"), "a\n").unwrap();
        git(&runner, &["add", "."]).await;
        git(&runner, &["commit", "-q", "-m", "init"]).await;
        // A date format must not leak into the names.
        git(&runner, &["config", "log.date", "iso"]).await;

        let error = stash_push(&runner, params("none")).await.unwrap_err();
        assert!(error.to_string().contains("GIT_NOTHING_TO_STASH"));

        std::fs::write(root.join("a.txt"), "a\nb\n").unwrap();
        std::fs::write(root.join("u.txt"), "u\n").unwrap();
        stash_push(&runner, params("first: try")).await.unwrap();
        assert!(!root.join("u.txt").exists());
        std::fs::write(root.join("a.txt"), "second\n").unwrap();
        stash_push(&runner, params("second")).await.unwrap();

        let stashes = list_stashes(&runner).await.unwrap();
        let shown: Vec<_> = stashes
            .iter()
            .map(|s| (s.name.as_str(), s.message.as_str(), s.branch.as_deref()))
            .collect();
        assert_eq!(
            shown,
            [
                ("stash@{0}", "second", Some("main")),
                ("stash@{1}", "first: try", Some("main")),
            ]
        );
        let first = stashes[1].id.clone();

        let files = stash_files(&runner, &first).await.unwrap();
        assert_eq!(files.sets.len(), 2);
        assert_eq!(files.sets[0].rows[0].path, "a.txt");
        assert_eq!(files.sets[0].rows[0].additions, Some(1));
        assert!(files.sets[1].untracked);
        assert_eq!(files.sets[1].rows[0].path, "u.txt");
        // What a client passes to `git_get_diff`.
        let range = format!(
            "{}..{}",
            files.sets[1].diff_source, files.sets[1].diff_target
        );
        let diff = git(&runner, &["diff", &range, "--", "u.txt"]).await;
        assert!(diff.contains("+u"), "{diff}");

        // The number of `first` shifts when the newer stash goes away.
        stash_drop(&runner, &stashes[0].id).await.unwrap();
        let applied = stash_apply(&runner, &first, true).await.unwrap();
        assert!(applied.success, "{applied:?}");
        assert_eq!(
            std::fs::read_to_string(root.join("a.txt")).unwrap(),
            "a\nb\n"
        );
        assert!(root.join("u.txt").exists());
        assert!(list_stashes(&runner).await.unwrap().is_empty());
        let error = stash_drop(&runner, &first).await.unwrap_err();
        assert!(error.to_string().contains("GIT_STASH_GONE"));
    }

    #[tokio::test]
    async fn a_conflicting_pop_keeps_the_stash() {
        let (dir, runner) = init_repository().await;
        let root = dir.path();
        std::fs::write(root.join("a.txt"), "base\n").unwrap();
        git(&runner, &["add", "."]).await;
        git(&runner, &["commit", "-q", "-m", "init"]).await;
        std::fs::write(root.join("a.txt"), "stashed\n").unwrap();
        stash_push(&runner, params("x")).await.unwrap();
        std::fs::write(root.join("a.txt"), "committed\n").unwrap();
        git(&runner, &["commit", "-q", "-am", "other"]).await;

        let id = list_stashes(&runner).await.unwrap()[0].id.clone();
        let outcome = stash_apply(&runner, &id, true).await.unwrap();
        assert!(!outcome.success);
        let data = outcome.data.unwrap();
        assert_eq!(data["conflicts"], true);
        assert_eq!(data["dropped"], false);
        assert_eq!(list_stashes(&runner).await.unwrap().len(), 1);
    }
}
