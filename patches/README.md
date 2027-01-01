# Dependency patches

## xterm 6.1.0-beta.141: respect hidden rendering

`@xterm__xterm@6.1.0-beta.141.patch` backports the render-pause routing from
[xterm PR #6283](https://github.com/xtermjs/xterm.js/pull/6283), reviewed at
`c279844f2a8cfcff9dd3466805d354b634c56223`.

The pinned release's DOM renderer redraws rows directly for selection, blur and
focus changes. This bypasses RenderService's visibility and synchronized-output
gates after an inactive OpenBitFun terminal releases its WebGL renderer. The
patch routes those row redraws through the existing renderer event, checks
visibility again when a queued frame runs, and clears the selection replay flag
before replaying it. Parsing, buffer retention, selection state and overlays,
focus classes, cursor behavior and PTY lifetime retain their existing owners.
Visible DOM row redraws are scheduled through RenderService, as WebGL redraws
already are; this changes scheduling and requires native interaction coverage.

This is not an xterm version upgrade. It does not include the newer upstream
selection-range algorithm from `5c2b19f2c89eef1fb9743746f093bf93264762a2`.
The beta release requires a named `_onRequestRedraw` emitter for the backport;
its prior anonymous emitter already exposed the same public event.

Reproduction uses the npm release's source commit
`8f9045ed882aa663a63935e216501f43d757188d`:

1. Check out that commit in a separate upstream directory and run
   `npm ci --ignore-scripts` with its package lock, including esbuild 0.25.12.
2. Use `src/common/Version.ts` from the published beta package. This is the
   only source difference between that checkout and the published sources.
3. Run `npm run package` before applying changes. Both `lib/xterm.js` and
   `lib/xterm.mjs`, plus both source maps, must match the unpatched npm package
   byte for byte. This control was verified when creating this patch.
4. Apply the two TypeScript source diffs from this patch and run
   `npm run package` again. Remove the trailing `sourceMappingURL` comment from
   the generated UMD bundle (`lib/xterm.js`). Its updated map would exceed the
   repository's 5 MiB limit for the patch, and the original map has stale offsets.
   Keep the generated ESM bundle and its updated map together.
5. Use `pnpm patch @xterm/xterm@6.1.0-beta.141 --edit-dir <staging-directory>`.
   Copy the two changed sources, both bundles, and the ESM map to staging,
   then use `pnpm patch-commit <staging-directory>`. Preserve the workspace's
   existing patch entries. Never modify the shared pnpm store directly.

Both package entry points carry the same source change. The Web UI consumes the
ESM entry point, which retains source-map support.

Run `node --test tests/e2e/scripts/xterm-render-pause.test.mjs` against the
installed package. It checks the actual RenderService source with controlled
frames and observers, including selection replay and synchronized output. It
does not establish actual DOM rendering, OS input or performance. Native
selection and heavy-output verification are documented in
[`tests/e2e/AGENTS.md`](../tests/e2e/AGENTS.md); results and outstanding work are
tracked in the [workload report](../docs/performance/06-workload-residency-baseline-2026-11-05.md).

## NSH `v0.12.0` minimal patches

OpenBitFun pins the official `longbridge/nsh` `v0.12.0` release (GitHub Release
CLI + `crates.io` `=0.12.0` crates) and keeps only product-essential patches
under `patches/nsh-0.12.0/`.

Review of the [0.12.0 release](https://github.com/longbridge/nsh/releases/tag/v0.12.0)
and the published sources led to the following removals in `v0.12.0`:

- **Desktop `third_party/quickjs-jit-stdlib` vendored override retired**:
  NSH `0.12.0` upgrades `quickjs-jit` to `0.15.5`
  ([#9072](https://github.com/longbridge/nsh/pull/9072)), which depends
  directly on stable `rsa ^0.10.0`. The `[patch.crates-io]` override and
  `third_party/quickjs-jit-stdlib/` directory are no longer needed.
- **Entire `web.patch` retired**:
  - Idle vector icon canvas snapshots shipped verbatim upstream
    ([#7995](https://github.com/longbridge/nsh/pull/7995)).
  - Built-in scrollbar placement under ancestor motion, transforms, moves, and
    resizes shipped upstream
    ([#8666](https://github.com/longbridge/nsh/pull/8666),
    [#8735](https://github.com/longbridge/nsh/pull/8735),
    [#8787](https://github.com/longbridge/nsh/pull/8787)) using frame/transform
    arithmetic with zero layout reads, removing the need to defer sleeping
    screens. `node --test scripts/nsh-motion-runtime.test.mjs` still verifies
    both behaviors against the stock `0.12.0` web runtime.
- **macOS scrollbar placement hunk retired from `macos.patch`**:
  Upstream keeps built-in scrollbars on the visible edge across moves, clips,
  transforms, and bound motions on macOS and Linux
  ([#8957](https://github.com/longbridge/nsh/pull/8957)). The upstream AppKit
  test still verifies this with `NSH_SCROLLBAR_PINNING_CHECK_ONLY=1 cargo test
  --locked --test native -- --ignored`.

The following fixes shipped upstream and were retired in `v0.11.1`:

- macOS keeps a never-shown host window hidden during Dock reopen and handles
  minimized windows ([#7582](https://github.com/longbridge/nsh/pull/7582),
  [#7709](https://github.com/longbridge/nsh/pull/7709)). The upstream AppKit
  test still verifies this with `NSH_DOCK_REOPEN_CHECK_ONLY=1 cargo test
  --locked --test native -- --ignored`.
- The Web encoder omits zero depth rotations for flat motion and retains
  the axes needed by keyframes ([#7996](https://github.com/longbridge/nsh/pull/7996)).
  The player no longer rewrites CSS transforms.
- RichEditor passes unused shortcuts to app bindings
  ([#7917](https://github.com/longbridge/nsh/pull/7917),
  [#7990](https://github.com/longbridge/nsh/pull/7990)).
- The desktop browser uses `WebViewRef.evaluate` for script results.
- The pinned HarmonyOS adapter handles keyboard shortcut focus
  ([#90](https://github.com/huacnlee/nsh-platform-harmonyos/pull/90)).

The following fixes shipped upstream and were retired in `v0.11.0`:

- Web input text guard ([longbridge/nsh#5973](https://github.com/longbridge/nsh/pull/5973)).
- Desktop `TextView` link-scheme menus, the whole of `base.patch`
  ([longbridge/nsh#6495](https://github.com/longbridge/nsh/pull/6495)).
- macOS `ShaderEffect` / `Shader` / `GpuView` leaf-boxing fix
  ([longbridge/nsh#6480](https://github.com/longbridge/nsh/pull/6480)).
- Windows DirectWrite UTS #51 emoji presentation segmentation
  ([longbridge/nsh#6825](https://github.com/longbridge/nsh/pull/6825)).

The desktop and web build scripts use `scripts/nsh-motion-runtime.mjs` to stage
patched Rust platform crates under `target/nsh-runtime` (verified against the
pinned crates.io release checksums) and to resolve or extract the stock
verified `nsh-web.tar.gz` runtime archive when the `web` component is not
installed locally. HarmonyOS uses the commit in `src/apps/mobile-nsh/nsh.lock`.
Update these patches together with the NSH pin in `scripts/ci/install-nsh.mjs`.

### Desktop `dev:server` restart exit code (`macos.patch`, `windows.patch`, `linux.patch`)

When running under `pnpm run desktop:dev` (`OPENBITFUN_NSH_DEV_SERVER` set), an
in-app restart request exits with status code `75` so
`scripts/desktop-nsh-dev.mjs` relaunches the runner against the existing dev
server instead of quitting.

### Embedded browser WebView compatibility (`macos.patch`, `windows.patch`, `linux.patch`)

Upstream NSH `0.12.0` treats `<WebView>` as a single-page embedded surface:
new-window requests (`target="_blank"`, `window.open`) are dropped on all three
desktop platforms, bare `WKWebView` (macOS) and WebKitGTK (Linux) omit the
standard `Version/<x> Safari/605.1.15` User-Agent suffix (causing browser
version gates such as Bilibili to reject the page as outdated), and macOS
`WKUIDelegate` omits `alert()` / `confirm()` / `prompt()` handlers.

- **Default Safari User-Agent suffix (`macos.patch`, `linux.patch`)**: macOS
  sets `WKWebViewConfiguration.applicationNameForUserAgent` to
  `Version/<SafariVersion> Safari/605.1.15` (read from Safari's bundle plist,
  falling back to `18.4`) so bare `WKWebView` reports a genuine Safari UA while
  explicit `userAgent` props still take precedence (upstreamed in
  [longbridge/nsh#9256](https://github.com/longbridge/nsh/pull/9256); spare
  web view fullscreen config also fixed upstream post-0.12.0 in
  [longbridge/nsh#9119](https://github.com/longbridge/nsh/pull/9119)). Linux
  appends `Version/18.4 Safari/605.1.15` only when WebKitGTK's default UA has
  no browser token. Windows WebView2 already ships a modern Chromium/Edge UA.
- **In-place new-window navigation (`macos.patch`, `windows.patch`, `linux.patch`)**:
  For regular non-incognito URI pages (`!incognito && WebSource::Uri`), HTTP(S)
  `target="_blank"` and `window.open` navigations that pass the view's existing
  `webview` capability, `AppPage`, and `allowNavigation` checks navigate the
  view in place. Isolated/incognito views (MiniApps, PDF/Markdown/figure/HTML
  previews) remain untouched. Kept as a product patch because upstream
  intentionally drops new-window requests by default
  ([longbridge/nsh#2423](https://github.com/longbridge/nsh/pull/2423),
  [#2785](https://github.com/longbridge/nsh/issues/2785)).
- **JavaScript dialogs on macOS (`macos.patch`)**: Implements `WKUIDelegate`
  `alert` / `confirm` / `prompt` as non-blocking window sheets for visible
  non-incognito URI pages (matching Windows WebView2 and Linux WebKitGTK),
  settling hidden/offscreen/incognito calls immediately without blocking or
  leaking WebKit completion handlers (retire once
  [longbridge/nsh#9118](https://github.com/longbridge/nsh/pull/9118) ships).

Verify on macOS on an unlocked Mac with a display:

```sh
runtime=$(node --input-type=module -e 'import { platformSource } from "./scripts/nsh-motion-runtime.mjs"; console.log(platformSource("macos"))')
work=$(mktemp -d)
cp -R "$runtime" "$work/macos"
(cd "$work/macos" && NSH_WEB_BROWSER_COMPAT_CHECK_ONLY=1 cargo test --locked --test native -- --ignored)
```

### Windows DirectWrite 125% hinting threshold (`windows.patch`)

Upstream `nsh-platform-windows` `0.12.0` switches smoothed text from
`DWRITE_RENDERING_MODE_DEFAULT` to `DWRITE_RENDERING_MODE_NATURAL_SYMMETRIC` at
`scale > 1.01` (125% DPI). Keeping `DWRITE_RENDERING_MODE_DEFAULT` through 125%
(`scale < 1.49`) lets DirectWrite follow TrueType-hinted UI fonts' `gasp` tables
and CJK hinting bytecode (such as `Microsoft YaHei UI` / `Microsoft JhengHei UI`)
at both 100% (96 DPI) and 125% (120 DPI), switching to symmetric antialiasing at
150%+ (144 DPI and above).

### Android loopback policy (`android-manifest.rs`)

The stock Android runtime needs no patch. NSH `0.12.0`'s packaged AppActivity
still lacks a custom loopback network security config
([longbridge/nsh#8416](https://github.com/longbridge/nsh/pull/8416)). During
resource linking, `scripts/package-mobile-nsh.mjs` attaches the app's
`openbitfun_loopback.xml` for the local Remote Desktop tunnel. Remove the
wrapper when NSH supports that policy for packaged apps without enabling
app-wide cleartext traffic.

### HarmonyOS mobile adapter (`harmonyos.patch`)

`harmonyos.patch` applies to the separately locked
[`huacnlee/nsh-platform-harmonyos`](https://github.com/huacnlee/nsh-platform-harmonyos)
adapter at [`f80bbdac`](https://github.com/huacnlee/nsh-platform-harmonyos/commit/f80bbdac925997f037681f1d1b6962f85d3b2d33)
(NSH `0.11.0`, including `nsh-extra` `ShareBackend`, `cap-primitives` seccomp,
and DevEco Studio 26 signing support). It has two parts:

- OpenBitFun's launcher icon (`$media:layered_icon` + `PreserveLauncherLayers`),
  device types (`["phone", "tablet"]`), keyboard resize, fullscreen video
  gesture / navigation bar contrast, and base64 `data:` URI video fixes.
- A port of the adapter from NSH `0.11.0` to `0.12.0`, its version included,
  since the adapter retargets an app's `nsh-*` requirements to its own version.
  It handles `GradientSize::Radii`, `ViewProps::context_menu`,
  `ViewProps::tab_after` (`TabAfter`), `EventPayload::FileDropAt.modifiers`,
  `AccessibilityRole::Splitter`, `MountItem::{FrameFrom, Directions}`, and the
  `#8484` `WheelLatch` observer behavior. Drop this part when the adapter
  supports NSH `0.12`.

The adapter's library compiles for `aarch64-unknown-linux-ohos` only. Its host
and unit tests cover the packager and core input/rendering logic; run them in a
checkout of the locked revision with the patch applied:

```sh
cargo test --locked --workspace
```
