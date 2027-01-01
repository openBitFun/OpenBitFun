**English** | [中文](README.zh-CN.md)

# OpenBitFun desktop tests

Run commands from the repository root. Choose the suite that exercises the boundary you changed.

| Suite | Prerequisites and entry point | Evidence |
|---|---|---|
| Headless UI | Install workspace dependencies and put the pinned `nsh` CLI on `PATH`. Run `pnpm run e2e:ui`. | Runs the shared TSX app against simulated hosts. Checks interactions, rendered state and command shapes. |
| Native smoke | Node 22+, a desktop session and a matching runner, backend library and UI bundle. Run `pnpm run e2e:smoke:debug` after `pnpm run desktop-nsh:build`. | Launches the actual desktop runner. A local OBP owner client checks backend responses and NSH shell calls over loopback. |
| Packaged smoke | Node 22+, Git, a desktop session and the platform package. Run `pnpm run e2e:smoke:packaged`. | Runs the local smoke checks with the packaged resources and exercises bundled search. |

The UI suite includes `src/nsh-ui/App.test.tsx` and the suites in `src/nsh-ui/test`.
`simulated-host-contracts.test.tsx` uses backend fixtures and the web player's `host.js`.
`native-host.test.tsx` drives the native connection and shell against a simulated wire.
CI also runs `nsh test tests/e2e/native/copy-focus` separately for mouse selection and keyboard
modality after copying. It simulates macOS, Windows and Linux input. The assertions
inspect selection state and input modality only, leaving native focus ring rendering
and the system clipboard to device checks.

## Native smoke commands

`native/smoke.mjs` uses built-in Node modules. Profile builds need the runner and library
in `target/<profile>` and a UI bundle in `target/desktop-nsh/nsh` or `nsh-release`.
For a packaged build, run `pnpm run desktop-nsh:package:mac`, `:windows` or `:linux`
for the target platform.

```bash
pnpm run e2e:smoke                    # release-fast by default
pnpm run e2e:smoke:debug              # debug
pnpm run e2e:smoke:packaged           # platform package under target/desktop-nsh
node tests/e2e/native/smoke.mjs --app /path/to/OpenBitFun.app --keep-profile
node tests/e2e/native/smoke.mjs --help
```

`--app` accepts a packaged executable or a macOS app bundle. For a profile build,
use `--profile debug|desktop-dev|release-fast|release` and optionally `--nsh-app-dir`.
`--timeout` sets the startup deadline in milliseconds.

## What the smoke test checks

1. The app starts in an isolated temporary profile. The owner token and backend data directory
   must resolve inside it. The OBP `hello` handshake checks protocol 1, owner scope, backend
   version, instance ID and the capabilities array.
2. The backend reports its app version, platform and architecture. The remote desktop probe
   checks capabilities and device policy without starting a capture session. Closing an
   unknown viewer must report `closed: false`. `--packaged` requires a working RustDesk
   sidecar. With `--app` or a profile build, the probe may report a reason for missing support.
3. The composer permission control starts visible. After saving both `false` and `true`,
   the configuration and permissions view must agree.
4. The temporary workspace opens at the expected path and appears in the open list.
   Recent paths stay inside the profile. A newly created session disappears from the
   session list after deletion. Shell discovery returns entries and the terminal
   integration script resolves inside the profile.
5. Packaged runs (`--packaged` or `--app`) also create a one-commit Git worktree and
   enable workspace search. The first search must return metadata and a hit. Its index
   state is unrestricted. After `search_build_index` the test requires a hit with an
   `indexed*` backend.
6. Tray initialization waits for the NSH shell. The backend sets the unread count to
   two and clears it. `quit_app` must end the process with exit code 0 and remove the token.

By default, failures stop the app and print the tails of `app.log` and the runner output.
Use `--keep-profile` to inspect the temporary files.

## Coverage limits

The default loopback smoke test exercises local commands. It does not click the UI, verify pixels, start a
remote desktop session or contact a model provider. A simulated phone or peer cannot establish
real device connectivity. To verify remote workspaces, browser, phone or IM control, fleet
routing or Detached Dispatch, run the relevant clients and hosts with the target transport
and record the devices, versions and observed result separately.

See the [testing guide](E2E-TESTING-GUIDE.md) to extend the smoke test.
