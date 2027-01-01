//! The side panel's commands against a real SSH host: command, core, SSH.
//!
//! Everything happens in one directory made by `mktemp -d` on the host, which
//! is removed whether or not the test passes. No saved profile is read.
//!
//! ```bash
//! OPENBITFUN_TEST_SSH_HOST=… OPENBITFUN_TEST_SSH_USER=… OPENBITFUN_TEST_SSH_KEY=… \
//!   cargo test -p openbitfun-cli --bin openbitfun ssh_workspace_live -- --ignored
//! ```
use super::{filesystem, git, terminal};
use futures_util::FutureExt;
use openbitfun_core::service::filesystem::FileSystemServiceFactory;
use openbitfun_core::service::remote_ssh::workspace_state::remote_workspace_stable_id_for_connection;
use openbitfun_core::service::remote_ssh::{
    init_remote_workspace_manager, RemoteFileService, RemoteTerminalManager, SSHConnectionManager,
};
use openbitfun_core::service::workspace::{
    WorkspaceCreateOptions, WorkspaceKind, WorkspaceService,
};
use serde_json::{json, Value};
use std::panic::AssertUnwindSafe;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::RwLock;

const CONNECTION: &str = "live-test";
const NAMED_DIR: &str = "目录 one";
const NAMED_FILE: &str = "目录 one/it's $HOME 说明.txt";

struct Host {
    ssh: SSHConnectionManager,
    workspaces: WorkspaceService,
    workspace_id: String,
    /// The temporary directory on the host.
    root: String,
}

impl Host {
    /// Runs a script in the temporary directory, outside the code under test.
    async fn sh(&self, script: &str) -> String {
        run(&self.ssh, &format!("cd '{}' && {script}", self.root)).await
    }

    async fn git(&self, command: &str, extra: Value) -> Result<Value, String> {
        let mut request = json!({"workspaceId": self.workspace_id});
        for (key, value) in extra.as_object().unwrap() {
            request[key] = value.clone();
        }
        git::dispatch(command, &json!({"request": request}), &self.workspaces).await
    }

    async fn ok(&self, command: &str, extra: Value) -> Value {
        self.git(command, extra)
            .await
            .unwrap_or_else(|error| panic!("{command}: {error}"))
    }

    async fn diff(&self, file: &str, staged: bool) -> String {
        let params = json!({"params": {"files": [file], "staged": staged}});
        let diff = self.ok("git_get_diff", params).await;
        diff.as_str().unwrap().to_owned()
    }

    async fn overview(&self) -> Value {
        self.ok("git_get_change_overview", json!({})).await
    }
}

async fn run(ssh: &SSHConnectionManager, script: &str) -> String {
    let (stdout, stderr, status) = ssh.execute_command(CONNECTION, script).await.unwrap();
    assert_eq!(status, 0, "{script}\n{stdout}\n{stderr}");
    stdout
}

/// The hunks of a one-file patch, each with its header.
fn hunks(patch: &str) -> Vec<String> {
    let mut found: Vec<String> = Vec::new();
    for line in patch.split_inclusive('\n') {
        if line.starts_with("@@ ") {
            found.push(String::new());
        }
        if let Some(hunk) = found.last_mut() {
            hunk.push_str(line);
        }
    }
    found
}

/// The paths of the file rows of one group; empty when the group is absent.
fn group(overview: &Value, kind: &str) -> Vec<String> {
    let groups = overview["groups"].as_array().unwrap();
    groups
        .iter()
        .filter(|group| group["kind"] == kind)
        .flat_map(|group| file_rows(&group["rows"]))
        .collect()
}

fn file_rows(rows: &Value) -> Vec<String> {
    let rows = rows.as_array().unwrap().iter();
    rows.filter(|row| row["kind"] == "file")
        .map(|row| row["path"].as_str().unwrap().to_owned())
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires a real SSH host named by OPENBITFUN_TEST_SSH_*"]
async fn ssh_workspace_live() {
    let env = |name: &str| std::env::var(format!("OPENBITFUN_TEST_SSH_{name}"));
    let host = env("HOST").expect("OPENBITFUN_TEST_SSH_HOST");
    let port: u16 = env("PORT").map_or(22, |port| port.parse().unwrap());
    let local = tempfile::tempdir().unwrap();

    // Fill the process-wide registry first, so no command loads the profiles
    // saved on this computer.
    let ssh = SSHConnectionManager::new(local.path().join("ssh"));
    let registry = init_remote_workspace_manager();
    registry.set_ssh_manager(ssh.clone()).await;
    registry
        .set_file_service(RemoteFileService::new(Arc::new(RwLock::new(Some(
            ssh.clone(),
        )))))
        .await;
    registry
        .set_terminal_manager(RemoteTerminalManager::new(ssh.clone()))
        .await;
    let config = serde_json::from_value(json!({
        "id": CONNECTION, "name": "Live test", "host": host, "port": port,
        "username": env("USER").expect("OPENBITFUN_TEST_SSH_USER"),
        "auth": {"type": "PrivateKey", "keyPath": env("KEY").expect("OPENBITFUN_TEST_SSH_KEY")},
    }))
    .unwrap();
    ssh.save_connection(&config).await.unwrap();
    ssh.connect(config).await.unwrap();

    let root = run(&ssh, "mktemp -d /tmp/openbitfun-live.XXXXXXXX").await;
    let root = root.trim().to_owned();
    assert!(root.starts_with("/tmp/openbitfun-live."), "{root}");

    let result = AssertUnwindSafe(async {
        let workspaces = WorkspaceService::new_isolated_for_tests(local.path().join("user")).await;
        let workspace = workspaces
            .open_workspace_with_options(
                format!("{root}/repo").into(),
                WorkspaceCreateOptions {
                    workspace_kind: WorkspaceKind::Remote,
                    remote_connection_id: Some(CONNECTION.into()),
                    remote_ssh_host: Some(host.clone()),
                    stable_workspace_id: Some(remote_workspace_stable_id_for_connection(
                        &host,
                        Some(CONNECTION),
                        &format!("{root}/repo"),
                    )),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let host = Host {
            ssh: ssh.clone(),
            workspaces,
            workspace_id: workspace.id,
            root: root.clone(),
        };
        prepare(&host).await;
        directory_chains(&host).await;
        partial_staging(&host).await;
        stashes(&host).await;
        commit_and_push(&host).await;
        terminals(&host).await;
    })
    .catch_unwind()
    .await;

    run(&ssh, &format!("rm -rf -- '{root}'")).await;
    ssh.disconnect(CONNECTION).await.unwrap();
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}

async fn prepare(host: &Host) {
    println!("{}", host.sh("git --version").await.trim());
    host.sh(
        "git init -q --bare push.git && git init -q -b main repo && cd repo \
         && git config user.name Live && git config user.email live@example.invalid \
         && git config commit.gpgsign false \
         && mkdir -p src/deep/nested/only many empty '目录 one' \
         && echo kept > '目录 one/kept.txt' \
         && echo a > src/deep/nested/only/a.txt && echo b > many/b.txt && echo c > many/c.txt \
         && seq 1 40 | sed 's/^/line /' > notes.txt \
         && printf 'one\\r\\ntwo\\r\\nthree' > crlf.txt \
         && git add -A && git commit -q -m base \
         && git remote add origin ../push.git",
    )
    .await;
    let path = format!("{}/repo/{NAMED_FILE}", host.root);
    let files = init_remote_workspace_manager().get_file_service().await;
    let files = files.unwrap();
    files
        .write_file(CONNECTION, &path, b"named\n")
        .await
        .unwrap();
}

async fn directory_chains(host: &Host) {
    let repo = format!("{}/repo", host.root);
    let paths = json!([
        format!("{repo}/src"),
        format!("{repo}/many"),
        format!("{repo}/empty"),
        format!("{repo}/{NAMED_DIR}"),
        format!("{repo}/missing"),
    ]);
    let chains = filesystem::get_directory_chains(
        &FileSystemServiceFactory::create_default(),
        &host.workspaces,
        &json!({"request": {"workspaceId": host.workspace_id, "paths": paths}}),
    )
    .await
    .unwrap();
    let chain = |name: &str| {
        let path = format!("{repo}/{name}");
        let chains = chains.as_array().unwrap();
        let found = chains.iter().find(|chain| chain["path"] == json!(path));
        found.map(|chain| chain["directories"].clone())
    };
    let src = ["deep", "deep/nested", "deep/nested/only"].map(|tail| format!("{repo}/src/{tail}"));
    assert_eq!(chain("src"), Some(json!(src)), "{chains}");
    for name in ["many", "empty", NAMED_DIR] {
        assert_eq!(chain(name), Some(json!([])), "{name}: {chains}");
    }
}

async fn partial_staging(host: &Host) {
    host.sh("cd repo && sed -i -e 's/^line 3$/line three/' -e 's/^line 35$/line thirty-five/' notes.txt && printf 'one\\r\\nTWO\\r\\nthree' > crlf.txt")
        .await;
    let overview = host.overview().await;
    assert_eq!(group(&overview, "unstaged"), ["crlf.txt", "notes.txt"]);
    assert_eq!(group(&overview, "untracked"), [NAMED_FILE], "{overview}");
    assert_eq!(overview["groups"][0]["additions"], 3, "{overview}");

    // A directory with nothing tracked in it is one row, taken as a whole.
    host.sh("mkdir repo/fresh && echo x > repo/fresh/x.txt")
        .await;
    let overview = host.overview().await;
    let untracked = group(&overview, "untracked");
    assert_eq!(untracked.len(), 2, "{overview}");
    assert!(untracked.contains(&"fresh/".to_owned()), "{overview}");
    host.sh("rm -r repo/fresh").await;

    // Second hunk only.
    let patch = host.diff("notes.txt", false).await;
    let shown = hunks(&patch);
    assert_eq!(shown.len(), 2, "{patch}");
    let stage = |path: &str, hunk: &str, lines: Value, unstage: bool| json!({"path": path, "unstage": unstage, "selections": [{"hunk": hunk, "lines": lines}]});
    let request = stage("notes.txt", &shown[1], Value::Null, false);
    host.ok("git_stage_lines", request).await;
    let staged = host.diff("notes.txt", true).await;
    assert!(staged.contains("+line thirty-five") && !staged.contains("line three\n"));
    let overview = host.overview().await;
    assert_eq!(group(&overview, "staged"), ["notes.txt"]);
    assert_eq!(group(&overview, "unstaged"), ["crlf.txt", "notes.txt"]);

    // One added line of the staged hunk goes back out of the index.
    let hunk = hunks(&staged).remove(0);
    let added = hunk.lines().skip(1).position(|line| line.starts_with('+'));
    let request = stage("notes.txt", &hunk, json!([added.unwrap()]), true);
    host.ok("git_stage_lines", request).await;
    let staged = host.diff("notes.txt", true).await;
    assert!(staged.contains("-line 35") && !staged.contains("thirty-five"));

    // CRLF content and a last line without a newline survive the SSH stdin.
    let hunk = hunks(&host.diff("crlf.txt", false).await).remove(0);
    let request = stage("crlf.txt", &hunk, Value::Null, false);
    host.ok("git_stage_lines", request).await;
    assert_eq!(host.sh("cd repo && git diff -- crlf.txt").await, "");

    // A new file with an awkward name.
    let hunk = hunks(&host.diff(NAMED_FILE, false).await).remove(0);
    let request = stage(NAMED_FILE, &hunk, Value::Null, false);
    host.ok("git_stage_lines", request).await;
    let overview = host.overview().await;
    assert!(group(&overview, "staged").contains(&NAMED_FILE.to_owned()));

    // The file changed after its diff was shown: refused, index untouched.
    let before = host.sh("cd repo && git ls-files -s").await;
    host.sh("cd repo && sed -i 's/^line three$/line 3 again/' notes.txt")
        .await;
    let request = stage("notes.txt", &shown[0], Value::Null, false);
    let error = host.git("git_stage_lines", request).await.unwrap_err();
    assert!(error.contains("GIT_DIFF_STALE"), "{error}");
    assert_eq!(host.sh("cd repo && git ls-files -s").await, before);
}

async fn stashes(host: &Host) {
    host.sh("cd repo && git reset -q && echo changed > many/b.txt")
        .await;
    let status = host.sh("cd repo && git status --porcelain").await;
    let push = json!({"message": "wip: 暂存 it's", "includeUntracked": true});
    host.ok("git_stash_push", push).await;
    assert_eq!(host.sh("cd repo && git status --porcelain").await, "");
    let list = host.ok("git_list_stashes", json!({})).await;
    assert_eq!(list.as_array().unwrap().len(), 1, "{list}");
    assert_eq!(list[0]["message"], "wip: 暂存 it's");
    assert_eq!(list[0]["branch"], "main");
    let id = list[0]["id"].clone();

    let files = host.ok("git_get_stash_files", json!({"stashId": id})).await;
    let sets = files["sets"].as_array().unwrap();
    assert_eq!(sets.len(), 2, "{files}");
    for set in sets {
        let untracked = set["untracked"] == true;
        let expected = if untracked { NAMED_FILE } else { "many/b.txt" };
        assert!(file_rows(&set["rows"]).contains(&expected.to_owned()));
        let params =
            json!({"source": set["diffSource"], "target": set["diffTarget"], "files": [expected]});
        let diff = host.ok("git_get_diff", json!({"params": params})).await;
        let line = if untracked { "+named" } else { "+changed" };
        assert!(diff.as_str().unwrap().contains(line), "{diff}");
    }

    let applied = host.ok("git_stash_apply", json!({"stashId": id})).await;
    assert_eq!(applied["success"], true, "{applied}");
    assert_eq!(host.sh("cd repo && git status --porcelain").await, status);
    host.ok("git_stash_drop", json!({"stashId": id})).await;
    assert_eq!(host.ok("git_list_stashes", json!({})).await, json!([]));

    // Only the named file is stashed, then popped.
    let push = json!({"files": ["many/b.txt"]});
    host.ok("git_stash_push", push).await;
    assert_eq!(host.sh("cat repo/many/b.txt").await, "b\n");
    assert!(!host.sh("cd repo && git diff --stat").await.is_empty());
    let list = host.ok("git_list_stashes", json!({})).await;
    let pop = json!({"stashId": list[0]["id"], "pop": true});
    host.ok("git_stash_apply", pop).await;
    assert_eq!(host.sh("cat repo/many/b.txt").await, "changed\n");
    assert_eq!(host.ok("git_list_stashes", json!({})).await, json!([]));
}

async fn commit_and_push(host: &Host) {
    host.sh("cd repo && git add -A").await;
    let message = json!({"message": "feat: 提交 it's \"quoted\" $HOME"});
    let pushed = host.ok("git_commit_and_push", message).await;
    assert_eq!(pushed["success"], true, "{pushed}");
    let commit = pushed["data"]["commit"].as_str().unwrap();
    let log = host
        .sh("git -C push.git log -1 --format='%H %s' main")
        .await;
    assert_eq!(
        log.trim(),
        format!("{commit} feat: 提交 it's \"quoted\" $HOME")
    );

    // The commit lands, the push does not.
    host.sh(
        "cd repo && git remote set-url origin ../gone.git && echo d > many/d.txt && git add -A",
    )
    .await;
    let failed = host
        .ok("git_commit_and_push", json!({"message": "local only"}))
        .await;
    assert_eq!(failed["success"], false, "{failed}");
    assert_eq!(failed["data"]["committed"], true, "{failed}");
    assert_eq!(failed["data"]["pushed"], false, "{failed}");
    let subject = host.sh("cd repo && git log -1 --format=%s").await;
    assert_eq!(subject.trim(), "local only");
}

async fn terminals(host: &Host) {
    let open = |id: &'static str, cwd: String| async move {
        let request = json!({
            "sessionId": id, "connectionId": CONNECTION, "workingDirectory": cwd,
            "cols": 100, "rows": 30,
        });
        terminal::create(&json!({"request": request}))
            .await
            .unwrap()
    };
    let first = open("live-a", format!("{}/repo/{NAMED_DIR}", host.root)).await;
    // A split starts where the pane beside it says it was opened.
    let cwd = terminal::get(&json!({"request": {"sessionId": "live-a"}}))
        .await
        .unwrap();
    assert_eq!(first["cwd"], cwd["cwd"]);
    open("live-b", cwd["cwd"].as_str().unwrap().to_owned()).await;

    let expected = format!("{}/repo/{NAMED_DIR}", host.root);
    for id in ["live-a", "live-b"] {
        // The echoed command line does not contain the joined marker.
        let data = format!("printf '<%s|%s>\\n' {id} \"$PWD\"\n");
        terminal::write(&json!({"request": {"sessionId": id, "data": data}}))
            .await
            .unwrap();
        wait_for(id, &format!("<{id}|{expected}>")).await;
    }
    terminal::resize(&json!({"request": {"sessionId": "live-b", "cols": 61, "rows": 17}}))
        .await
        .unwrap();
    let size = json!({"request": {"sessionId": "live-b", "data": "stty size\n"}});
    terminal::write(&size).await.unwrap();
    wait_for("live-b", "17 61").await;

    terminal::close(&json!({"request": {"sessionId": "live-a"}}))
        .await
        .unwrap();
    let data = json!({"request": {"sessionId": "live-b", "data": "echo still-$((40+2))\n"}});
    terminal::write(&data).await.unwrap();
    wait_for("live-b", "still-42").await;
    terminal::close(&json!({"request": {"sessionId": "live-b"}}))
        .await
        .unwrap();
}

async fn wait_for(id: &str, text: &str) {
    let mut seen = String::new();
    for _ in 0..100 {
        let page = terminal::history(&json!({"request": {"sessionId": id}}))
            .await
            .unwrap();
        seen = page["data"].as_str().unwrap().to_owned();
        if seen.contains(text) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("{id} never printed {text:?}:\n{seen}");
}
