//! Projects a flat list of `/`-separated paths into the rows of a directory tree.
//!
//! Every surface that lists files as a tree (changed files, stash contents,
//! search results) shows the same order and the same folding of directory
//! chains, so the projection lives here instead of in each client. The rows
//! come in display order; a client that collapses a directory skips the rows
//! after it that are deeper than it.
//!
//! The ordering (directories first, natural order) and the compaction of
//! single-child directories are adapted from Winc v0.1.970, Copyright 2026
//! Chenyme and DEEIX AI, licensed under Apache-2.0. See
//! `THIRD_PARTY_NOTICES.md`.

use std::cmp::Ordering;
use std::iter::Peekable;
use std::str::Chars;

use serde::{Deserialize, Serialize};

/// What a row of the tree stands for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PathTreeNode {
    Directory,
    /// The index of the path in the list the tree was built from.
    Leaf(usize),
}

/// One row of the tree, in display order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PathTreeRow {
    pub node: PathTreeNode,
    /// The full path; a compacted chain has the path of its last directory.
    pub path: String,
    /// The text of the row: a name, or `a/b/c` for a compacted chain.
    pub label: String,
    /// 0 for a top-level row.
    pub depth: usize,
}

/// Compares two names in natural order: runs of digits by value, everything
/// else without case, so `file2` comes before `file10`.
///
/// This is a total order that returns `Equal` only for identical names: ties
/// are broken by the first number written with fewer digits, then by bytes.
pub fn natural_cmp(a: &str, b: &str) -> Ordering {
    let (whole_a, whole_b) = (a, b);
    let (mut a, mut b) = (a.chars().peekable(), b.chars().peekable());
    let mut digits = Ordering::Equal;
    loop {
        match (a.peek().copied(), b.peek().copied()) {
            (None, None) => return digits.then_with(|| whole_a.cmp(whole_b)),
            (None, _) => return Ordering::Less,
            (_, None) => return Ordering::Greater,
            (Some(x), Some(y)) if x.is_ascii_digit() && y.is_ascii_digit() => {
                let ((x, x_len), (y, y_len)) = (take_number(&mut a), take_number(&mut b));
                match x.cmp(&y) {
                    Ordering::Equal => digits = digits.then(x_len.cmp(&y_len)),
                    other => return other,
                }
            }
            (Some(x), Some(y)) => {
                match x.to_lowercase().cmp(y.to_lowercase()) {
                    Ordering::Equal => {}
                    other => return other,
                }
                a.next();
                b.next();
            }
        }
    }
}

/// Reads the digits at the front: their value (saturating) and their count.
fn take_number(chars: &mut Peekable<Chars<'_>>) -> (u128, usize) {
    let (mut value, mut len): (u128, usize) = (0, 0);
    while let Some(digit) = chars.peek().and_then(|c| c.to_digit(10)) {
        value = value.saturating_mul(10).saturating_add(u128::from(digit));
        len += 1;
        chars.next();
    }
    (value, len)
}

struct Leaf<'a> {
    index: usize,
    parts: Vec<&'a str>,
}

/// Directories before files at every level, each in natural order.
fn compare_leaves(a: &Leaf<'_>, b: &Leaf<'_>) -> Ordering {
    for level in 0..a.parts.len().min(b.parts.len()) {
        let is_directory = |leaf: &Leaf<'_>| leaf.parts.len() > level + 1;
        let order = is_directory(b)
            .cmp(&is_directory(a))
            .then_with(|| natural_cmp(a.parts[level], b.parts[level]));
        if order != Ordering::Equal {
            return order;
        }
    }
    a.parts
        .len()
        .cmp(&b.parts.len())
        .then(a.index.cmp(&b.index))
}

/// The rows of the tree of `paths`.
///
/// A directory whose only child is another directory shares a row with it
/// (`src/app/git`). Empty components are ignored, so `dir/` is the leaf `dir`;
/// a path without any component has no row.
pub fn build_path_tree<S: AsRef<str>>(paths: &[S]) -> Vec<PathTreeRow> {
    let mut leaves: Vec<Leaf<'_>> = paths
        .iter()
        .enumerate()
        .map(|(index, path)| Leaf {
            index,
            parts: path
                .as_ref()
                .split('/')
                .filter(|part| !part.is_empty())
                .collect(),
        })
        .filter(|leaf| !leaf.parts.is_empty())
        .collect();
    leaves.sort_by(compare_leaves);
    let mut rows = Vec::with_capacity(leaves.len());
    push_level(&leaves, 0, 0, &mut rows);
    rows
}

/// Pushes the rows of `leaves`, which share their first `from` components.
fn push_level(leaves: &[Leaf<'_>], from: usize, depth: usize, rows: &mut Vec<PathTreeRow>) {
    let mut at = 0;
    while at < leaves.len() {
        let first = &leaves[at];
        if first.parts.len() == from + 1 {
            rows.push(PathTreeRow {
                node: PathTreeNode::Leaf(first.index),
                path: first.parts.join("/"),
                label: first.parts[from].to_string(),
                depth,
            });
            at += 1;
            continue;
        }
        let count = leaves[at..]
            .iter()
            .take_while(|leaf| leaf.parts.len() > from + 1 && leaf.parts[from] == first.parts[from])
            .count();
        let group = &leaves[at..at + count];
        let last = &group[count - 1];
        // The group is sorted, directories first: it has a single child
        // directory exactly when its two ends are in the same one.
        let mut end = from + 1;
        while first.parts.len() > end + 1
            && last.parts.len() > end + 1
            && first.parts[end] == last.parts[end]
        {
            end += 1;
        }
        rows.push(PathTreeRow {
            node: PathTreeNode::Directory,
            path: first.parts[..end].join("/"),
            label: first.parts[from..end].join("/"),
            depth,
        });
        push_level(group, end, depth + 1, rows);
        at += count;
    }
}

/// A file with search results.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchTreeFile {
    pub path: String,
    #[serde(default)]
    pub matches: usize,
}

/// One row of the tree of search results, in display order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchTreeRow {
    /// The path as the search reported it; for a directory, one below the root.
    pub path: String,
    pub label: String,
    pub depth: usize,
    /// The index of the file in the request; absent for a directory.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<usize>,
    /// The matches in the file, or in all files below the directory.
    pub matches: usize,
}

/// Projects the files of a search below `root` into a directory tree.
///
/// Paths outside `root` keep all of their components. Backslashes separate
/// only when the root is a Windows path: on a POSIX host they are part of a name.
pub fn build_search_tree(root: &str, files: &[SearchTreeFile]) -> Vec<SearchTreeRow> {
    let windows = root.contains(":\\") || root.starts_with("\\\\");
    let normalize = |path: &str| {
        if windows {
            path.replace('\\', "/")
        } else {
            path.to_string()
        }
    };
    let base = normalize(root).trim_end_matches('/').to_string();
    let relative: Vec<String> = files
        .iter()
        .map(|file| {
            let path = normalize(&file.path);
            match path.strip_prefix(&base) {
                Some(rest) if rest.starts_with('/') => rest.to_string(),
                _ => path,
            }
        })
        .collect();
    let rows = build_path_tree(&relative);
    rows.iter()
        .enumerate()
        .map(|(index, row)| match row.node {
            PathTreeNode::Leaf(file) => SearchTreeRow {
                path: files[file].path.clone(),
                label: row.label.clone(),
                depth: row.depth,
                file: Some(file),
                matches: files[file].matches,
            },
            PathTreeNode::Directory => SearchTreeRow {
                path: {
                    let path = format!("{base}/{}", row.path);
                    if windows {
                        path.replace('/', "\\")
                    } else {
                        path
                    }
                },
                label: row.label.clone(),
                depth: row.depth,
                file: None,
                matches: descendants(&rows, index)
                    .iter()
                    .filter_map(|below| match below.node {
                        PathTreeNode::Leaf(file) => Some(files[file].matches),
                        PathTreeNode::Directory => None,
                    })
                    .sum(),
            },
        })
        .collect()
}

/// The rows below the directory at `index`: those after it that are deeper.
pub fn descendants(rows: &[PathTreeRow], index: usize) -> &[PathTreeRow] {
    let Some(row) = rows.get(index) else {
        return &[];
    };
    let below = &rows[index + 1..];
    let count = below.iter().take_while(|r| r.depth > row.depth).count();
    &below[..count]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn drawn(paths: &[&str]) -> Vec<String> {
        build_path_tree(paths)
            .into_iter()
            .map(|row| {
                let mark = match row.node {
                    PathTreeNode::Directory => "/".to_string(),
                    PathTreeNode::Leaf(index) => format!("#{index}"),
                };
                format!("{}{}{mark}", "  ".repeat(row.depth), row.label)
            })
            .collect()
    }

    #[test]
    fn natural_order_is_total() {
        let mut names = ["file10", "File2", "file1", "file01", "a", "B"];
        names.sort_by(|a, b| natural_cmp(a, b));
        assert_eq!(names, ["a", "B", "file1", "file01", "File2", "file10"]);
        assert_eq!(natural_cmp("a.rs", "a.rs"), Ordering::Equal);
        assert_ne!(natural_cmp("A.rs", "a.rs"), Ordering::Equal);
    }

    #[test]
    fn directories_come_first_and_single_child_chains_share_a_row() {
        assert_eq!(
            drawn(&[
                "README.md",
                "src/app/git/b10.rs",
                "src/app/git/b2.rs",
                "docs/a/b/one.md",
                "docs/a/two.md",
            ]),
            [
                "docs/a/",
                "  b/",
                "    one.md#3",
                "  two.md#4",
                "src/app/git/",
                "  b2.rs#2",
                "  b10.rs#1",
                "README.md#0",
            ]
        );
    }

    #[test]
    fn a_directory_with_a_file_beside_its_child_is_not_compacted() {
        assert_eq!(
            drawn(&["a/b/x", "a/b/y", "a/z"]),
            ["a/", "  b/", "    x#0", "    y#1", "  z#2"]
        );
    }

    #[test]
    fn a_file_and_a_directory_of_the_same_name_keep_their_own_rows() {
        // A file replaced by a directory lists both in one change set.
        assert_eq!(
            drawn(&["a", "a/x", "a.txt"]),
            ["a/", "  x#1", "a#0", "a.txt#2"]
        );
    }

    #[test]
    fn trailing_slashes_and_empty_paths() {
        assert_eq!(drawn(&["new/", "", "x//y"]), ["x/", "  y#2", "new#0"]);
        assert!(build_path_tree::<&str>(&[]).is_empty());
    }

    #[test]
    fn descendants_stop_at_the_next_sibling() {
        let rows = build_path_tree(&["a/b/x", "a/z", "c/y"]);
        assert_eq!(descendants(&rows, 0).len(), 3);
        assert_eq!(descendants(&rows, 1).len(), 1);
        assert!(descendants(&rows, 99).is_empty());
    }

    fn search(root: &str, files: &[(&str, usize)]) -> Vec<(String, String, usize, usize)> {
        let files: Vec<_> = files
            .iter()
            .map(|(path, matches)| SearchTreeFile {
                path: (*path).to_string(),
                matches: *matches,
            })
            .collect();
        build_search_tree(root, &files)
            .into_iter()
            .map(|row| (row.path, row.label, row.depth, row.matches))
            .collect()
    }

    fn row(
        path: &str,
        label: &str,
        depth: usize,
        matches: usize,
    ) -> (String, String, usize, usize) {
        (path.to_string(), label.to_string(), depth, matches)
    }

    #[test]
    fn search_directories_carry_the_matches_below_them() {
        assert_eq!(
            search(
                "/work/app/",
                &[
                    ("/work/app/src/ui/b.ts", 2),
                    ("/work/app/readme.md", 1),
                    ("/work/app/src/ui/a.ts", 3),
                ]
            ),
            [
                row("/work/app/src/ui", "src/ui", 0, 5),
                row("/work/app/src/ui/a.ts", "a.ts", 1, 3),
                row("/work/app/src/ui/b.ts", "b.ts", 1, 2),
                row("/work/app/readme.md", "readme.md", 0, 1),
            ]
        );
    }

    #[test]
    fn search_paths_keep_the_separator_of_their_host() {
        assert_eq!(
            search("C:\\app", &[("C:\\app\\src\\a.ts", 1)]),
            [
                row("C:\\app\\src", "src", 0, 1),
                row("C:\\app\\src\\a.ts", "a.ts", 1, 1),
            ]
        );
        // A backslash in a POSIX name is part of the name, and `/work/app2` is
        // not below `/work/app`.
        assert_eq!(
            search(
                "/work/app",
                &[("/work/app/a\\b.ts", 1), ("/work/app2/c", 1)]
            ),
            [
                row("/work/app/work/app2", "work/app2", 0, 1),
                row("/work/app2/c", "c", 1, 1),
                row("/work/app/a\\b.ts", "a\\b.ts", 0, 1),
            ]
        );
    }
}
