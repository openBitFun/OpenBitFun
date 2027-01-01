//! pi-acp launches one Pi RPC child per session. It accepts mcpServers but
//! does not forward them. Use its supported executable override to attach an
//! extension to this child only, without touching user settings or the project.
use super::endpoint::Endpoint;
use super::*;
use crate::workspace_stdio::{KEY, PORT};

pub(super) const UNAVAILABLE: &str = "fleet_acp_workspace_unsupported: Pi did not register the session workspace tools. Update Pi and OpenBitFun on the agent device.";

const EXTENSION: &str = include_str!("pi/workspace.mjs");
const OVERRIDE: &str = "PI_ACP_PI_COMMAND";
const PROGRAM: &str = "OPENBITFUN_PI_PROGRAM";
const SCRIPT: &str = "OPENBITFUN_PI_EXTENSION";

// Use argument forwarding, never interpolate a program, session path or key
// into generated source. --no-extensions still honors an explicitly named file.
#[cfg(unix)]
const LAUNCHER: &str = r#"#!/bin/sh
exec "$OPENBITFUN_PI_PROGRAM" --no-extensions --no-builtin-tools --no-approve --no-context-files --no-skills --no-prompt-templates --extension "$OPENBITFUN_PI_EXTENSION" "$@"
"#;
#[cfg(windows)]
const LAUNCHER: &str = concat!(
    "@echo off\r\n",
    "setlocal DisableDelayedExpansion\r\n",
    "\"%OPENBITFUN_PI_PROGRAM%\" --no-extensions --no-builtin-tools --no-approve --no-context-files --no-skills --no-prompt-templates --extension \"%OPENBITFUN_PI_EXTENSION%\" %*\r\n",
);

pub(super) struct LauncherDir(PathBuf);

impl Drop for LauncherDir {
    fn drop(&mut self) {
        // Delete only the two files created here, even if the agent wrote
        // something else underneath its process directory.
        let _ = std::fs::remove_file(self.0.join(launcher_name()));
        let _ = std::fs::remove_file(self.0.join("workspace.mjs"));
        let _ = std::fs::remove_dir(&self.0);
    }
}

fn install(root: &Path) -> std::io::Result<LauncherDir> {
    let path = root.join(format!("pi-bridge-{}", uuid::Uuid::new_v4()));
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(&path)?;
    let dir = LauncherDir(path);
    std::fs::write(dir.0.join("workspace.mjs"), EXTENSION)?;
    let shim = dir.0.join(launcher_name());
    std::fs::write(&shim, LAUNCHER)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&shim, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(dir)
}

fn launcher_name() -> &'static str {
    if cfg!(windows) {
        "launch.cmd"
    } else {
        "launch"
    }
}

pub(super) async fn configure(
    root: &Path,
    endpoint: &Endpoint,
    config: &mut AcpClientConfig,
) -> Result<LauncherDir, String> {
    let (port, key) = endpoint.extension_credentials().await?;
    let program = config
        .env
        .get(OVERRIDE)
        .cloned()
        .or_else(|| std::env::var(OVERRIDE).ok())
        .unwrap_or_else(|| if cfg!(windows) { "pi.cmd" } else { "pi" }.into());
    let program = resolve_configured_command(&program, &config.env);
    let path = |p: &Path| {
        p.to_str()
            .filter(|s| !s.is_empty() && !s.contains(['"', '\r', '\n']))
            .map(str::to_owned)
            .ok_or(UNAVAILABLE)
    };
    let program = path(&program)?;
    let root = root.to_path_buf();
    let dir = tokio::task::spawn_blocking(move || install(&root))
        .await
        .map_err(|_| UNAVAILABLE)?
        .map_err(|error| format!("Could not prepare the Pi workspace extension: {error}"))?;
    let env = &mut config.env;
    env.insert(PROGRAM.into(), program);
    env.insert(SCRIPT.into(), path(&dir.0.join("workspace.mjs"))?);
    env.insert(OVERRIDE.into(), path(&dir.0.join(launcher_name()))?);
    env.insert(PORT.into(), port.to_string());
    env.insert(KEY.into(), key.to_owned());
    Ok(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn launcher_is_per_process_and_preserves_pi_args_without_writing_credentials() {
        let root = tempfile::tempdir().unwrap();
        let mut config = default_config_for_builtin_client("pi").unwrap();
        let endpoint =
            Endpoint::with_integration(integration::Integration::for_client("pi", &config));
        #[cfg(unix)]
        config.env.insert(OVERRIDE.into(), "/bin/echo".into());
        let dir = configure(root.path(), &endpoint, &mut config)
            .await
            .unwrap();
        let env = &config.env;
        let path = dir.0.clone();
        assert!(path.is_absolute());
        assert_ne!(Path::new(&env[OVERRIDE]), Path::new(&env[SCRIPT]));
        let (port, key) = endpoint.extension_credentials().await.unwrap();
        assert_eq!(env[PORT], port.to_string());
        assert!(env[KEY] == key);
        for file in [OVERRIDE, SCRIPT] {
            assert!(Path::new(&env[file]).starts_with(&path));
            assert!(!std::fs::read_to_string(&env[file]).unwrap().contains(key));
        }
        #[cfg(unix)]
        {
            let output =
                openbitfun_core::util::process_manager::create_tokio_command(&env[OVERRIDE])
                    .envs(env)
                    .args([
                        "--mode",
                        "rpc",
                        "--no-themes",
                        "--session",
                        "test space; literal",
                    ])
                    .output()
                    .await
                    .unwrap();
            assert!(output.status.success());
            let args = String::from_utf8(output.stdout).unwrap();
            assert!(args.contains("--no-extensions --no-builtin-tools"));
            assert!(args.contains(&env[SCRIPT]));
            assert!(args
                .trim()
                .ends_with("--mode rpc --no-themes --session test space; literal"));
            assert!(!args.contains(key));
        }
        drop(dir);
        assert!(!path.exists());
    }
}
