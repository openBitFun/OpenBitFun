<p align="center">
  <b>English</b> &nbsp;·&nbsp; <a href="./README.zh-CN.md">中文</a> &nbsp;·&nbsp; <a href="./README.ja.md">日本語</a>
</p>

<p align="center">
  <a href="https://2026.openbitfun.com/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./png/readme/letter-en-dark.png" />
      <img src="./png/readme/letter-en.png" width="272" alt="Open your 2026 year-end letter ↗" />
    </picture>
  </a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./png/readme/wordmark-dark.webp" />
    <img src="./png/readme/wordmark.webp" width="410" alt="OpenBitFun" />
  </picture>
</p>

<h3 align="center">Team up with your favorite agents.</h3>

<p align="center">
  OpenBitFun is an open-source, distributed AI workspace for software development.<br />
  Ask agents to edit code and run tests in the desktop app or CLI. Review the changes on your phone or in a browser.
</p>

<p align="center">
  <a href="https://github.com/openBitFun/OpenBitFun/releases"><img src="https://img.shields.io/github/v/release/openBitFun/OpenBitFun?include_prereleases&amp;label=Release&amp;logo=github&amp;logoColor=white&amp;color=F5F5F4&amp;style=flat&amp;labelColor=24272E" height="24" alt="Latest GitHub release, including prereleases" /></a>&nbsp;
  <a href="https://openbitfun.com/"><img src="./png/readme/website.svg" alt="OpenBitFun website (openbitfun.com)" /></a>&nbsp;
  <a href="./docs/architecture/nsh-frontend.md"><img src="https://img.shields.io/badge/Rust-NSH%20Native-F5F5F4?logo=rust&amp;logoColor=white&amp;style=flat&amp;labelColor=674537" height="24" alt="Rust engine and native NSH interface" /></a>&nbsp;
  <a href="./LICENSE"><img src="./png/readme/license.svg" alt="MIT license" /></a>
  <br />
  <a href="https://github.com/openBitFun/OpenBitFun/releases"><img src="./png/readme/desktop.svg" alt="Desktop app for Windows, macOS, Linux, and HarmonyOS PC" /></a>&nbsp;
  <a href="./src/apps/mobile-nsh/README.md"><img src="./png/readme/mobile.svg" alt="Mobile app for iOS, Android, and HarmonyOS" /></a>
</p>

<p align="center">
  <a href="https://trendshift.io/repositories/44672"><img src="https://trendshift.io/api/badge/repositories/44672" width="250" height="55" alt="OpenBitFun ranked fourth on GitHub’s daily Trending list (Trendshift)" /></a>
</p>

<p align="center">
  <a href="https://github.com/openBitFun/OpenBitFun/releases">Get 2.0 Preview</a> &nbsp;·&nbsp;
  <a href="https://super.openbitfun.com/">Connect in browser</a> &nbsp;·&nbsp;
  <a href="https://docs.openbitfun.com/">Docs</a> &nbsp;·&nbsp;
  <a href="#join-the-community">Community</a>
</p>

<div align="center">
  <video src="https://github.com/user-attachments/assets/dcfc3536-f670-4d2a-b9b6-de12ab7a4679" controls playsinline preload="metadata" width="100%" aria-label="OpenBitFun 2.0 Preview demo in English"></video>
</div>

## 2.0 Preview

The 2.0 preview keeps the core features of 1.x and pairs a **Rust engine** with a **native NSH interface**.

<table>
  <tr>
    <td width="33%" valign="top">
      <h4>Fast startup</h4>
      The UI and backend start together. Reopen a long session and the most recent turns appear first.
    </td>
    <td width="33%" valign="top">
      <h4>One interface</h4>
      The desktop, phone, and browser share the same interface. Task progress updates in real time.
    </td>
    <td width="33%" valign="top">
      <h4>Remote desktop</h4>
      Grant access on the host computer, then view and control its desktop from a phone or another computer.
    </td>
  </tr>
</table>

Upgrading from 1.x preserves your sessions, workspaces, and settings. Remote control requires 2.0 on both devices.

## Take your work with you

Sign in to the same account on your computers, phone, and servers. **OpenBitFun Link** connects them so you can pick a machine and open its files, terminals, and sessions.

Before you head out, ask an agent to add dark mode to your app. On the way, check progress on your phone or in a [browser](https://super.openbitfun.com/) and follow up with “Run the regression tests.” You can also respond to approval requests in WeChat, Feishu, or Telegram.

The task keeps running on the host when your phone disconnects. Keep the host online with the desktop app or CLI daemon running. If an action needs approval, the agent waits for you.

<details>
<summary>Connections, remote development, and privacy</summary>

<div align="center">
  <img src="./png/openbitfun-multi-device.png" alt="Switch between computers and control a session from your phone" width="100%" />
</div>

- **Connect your devices.** OpenBitFun Link connects devices on the same network directly and handles connections across networks. You can use it without running your own server. See the [connection FAQ](./src/apps/relay-server/FAQ.md) and [self-hosting guide](./src/apps/relay-server/README.md#for-community-developers-and-forks).
- **Work remotely.** Open an [SSH, Docker, or WSL workspace](./docs/features/remote-workspaces.md), [dispatch a long task to an always-on machine](./docs/architecture/detached-task-dispatch.md), or share models across devices. For full desktop access, enable Link remote desktop and authorize it on the host.
- **Keep control of your data.** Remote control traffic is end-to-end encrypted. Sessions and files stay on your machines, and settings sync excludes secret keys. See [what the services can see](./src/apps/relay-server/FAQ.md#what-can-the-services-see) and the [client architecture](./docs/architecture/unified-client-architecture.md).

</details>

## Split the work between agents

Switch to **Ultimate** to work on dark mode in parallel. One agent updates the theme, another finds hard-coded colors in components, and a third adds tests.

Use the built-in agent or connect external agents such as Claude Code, Codex, and OpenCode through [ACP](./docs/interactive-capabilities/capabilities/setting.tools.acp.md).

| Mode | When to use it |
| --- | --- |
| **Minimal** | Get straight to a small fix or a wording change. |
| **Standard** | Build a feature with a plan, implementation, and verification. |
| **Ultimate** | Divide a change that spans several modules among multiple agents. |
| **Creative** | Make a Mini App with an agent or customize the workspace itself. |

<sub>Specialized modes include Deep Review, Deep Research, Computer Use, and Personal Assistant. Use <code>/goal</code> to keep working toward a goal, or branch a session to try another approach.</sub>

## Build a Mini App with an agent

> Make a Git dashboard that groups commits by day. Let me click a commit to see the diff.

Send that prompt in Creative mode. Once you have a first version, follow up with “Add a filter by author.”

Open your Mini App on a computer, phone, or browser, or share it on the [Mini App Marketplace](https://market.openbitfun.com/miniapp/).

## Build OpenBitFun with OpenBitFun

- **Customize agents.** Choose a model, role, and tools for each task.
- **Automate routine work.** Connect tools with MCP, turn common workflows into Skills, and use hooks and scheduled tasks for recurring work.
- **Bring your existing setup.** OpenBitFun works with Claude Code, Codex, OpenCode, Cursor, DeepSeek Harness, Pi, and Zcode. Use discovered Skills directly or import MCP configurations, hooks, and session history.
- **Improve the workspace.** Open this repository in OpenBitFun and ask an agent to change or extend OpenBitFun itself.

<details>
<summary>More features and future plans</summary>

![More OpenBitFun features](./png/openbitfun-feature-wall.jpg)

- **Overnight work.** Set the direction during the day and review the results in the morning.
- **More devices.** Pick up a task on whichever device is at hand.
- **Custom apps.** Grow a personal tool into a workspace for your field.

</details>

## Installation and development

<p>
  <a href="https://openbitfun.com/download"><img src="https://img.shields.io/github/downloads/openBitFun/OpenBitFun/total?label=Downloads&amp;color=EEEDE8&amp;logo=data:image%2Fsvg%2Bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxNiAxNiI%2BPHBhdGggZmlsbD0id2hpdGUiIGQ9Ik03IDFoMnY2aDRsLTUgNS01LTVoNHpNMSAxMGgydjNoMTB2LTNoMnY1SDF6Ii8%2BPC9zdmc%2B&amp;style=flat&amp;labelColor=161617" alt="Total downloads from GitHub Releases" /></a>&nbsp;
  <a href="./src/apps/cli/README.md#install"><img src="./png/readme/cli.svg" alt="Install the CLI and TUI and run openbitfun" /></a>&nbsp;
  <a href="https://github.com/openBitFun/OpenBitFun/actions/workflows/ci.yml?query=branch%3Amain"><img src="https://img.shields.io/github/actions/workflow/status/openBitFun/OpenBitFun/ci.yml?branch=main&amp;label=CI&amp;logo=githubactions&amp;logoColor=white&amp;style=flat&amp;labelColor=161617" alt="CI status for the main branch" /></a>
</p>

<details>
<summary><b>Download or build the desktop app, CLI, and mobile apps</b></summary>

- **2.0 Preview.** Find preview builds on [GitHub Releases](https://github.com/openBitFun/OpenBitFun/releases). [User guide](https://playbook.openbitfun.com) · [Verify downloads](./docs/verify-downloads.md)
- **Desktop from source.** Use Node.js 22.12+, pnpm 12.26.0, and Rust 1.97+. Linux also requires development packages for GTK4, libadwaita, and WebKitGTK 6.0. The install step fetches the pinned NSH CLI (`v0.12.0`). Run `pnpm run check:build-prereqs` to check your toolchain. Use `--isolated-data` to keep development data separate from your regular installation.

  ```bash
  pnpm install
  pnpm run desktop:dev
  # For an isolated data directory, use this instead of the previous command.
  pnpm run desktop:dev -- --isolated-data
  ```

- **CLI, TUI, and browser.** Run `pnpm run cli:install` from the repository root. See the [CLI guide](./src/apps/cli/README.md). Run `openbitfun web` for local or LAN access, or use [super.openbitfun.com](https://super.openbitfun.com/) for end-to-end encrypted remote control.
- **Native mobile apps for 2.0 Preview.** iOS, Android, and HarmonyOS share the desktop NSH interface. See the [mobile build guide](./src/apps/mobile-nsh/README.md). The 1.x apps live in [OpenBitFun-Mobile](https://github.com/openBitFun/OpenBitFun-Mobile).

</details>

<details>
<summary><b>Architecture and developer guides</b></summary>

- **Working in this repository.** [Repository guide](./AGENTS.md) ([中文](./AGENTS-CN.md)) · [Contributing](./CONTRIBUTING.md)
- **Add an agent to your Rust project.** Run `cargo add obf-agent-runtime` in your project. Use the [Rust SDK](./sdk/rust/README.md) to register tools, set approval rules, and resume sessions.
- **Architecture.** [Product overview](./docs/architecture/product-architecture.md) · [Unified client and OpenBitFun Link](./docs/architecture/unified-client-architecture.md) · [Native NSH frontend](./docs/architecture/nsh-frontend.md) · [Rust dependency boundaries](./docs/architecture/rust-build-dependency-boundaries.md)
- **Features.** [Agent management](./docs/interactive-capabilities/capabilities/feature.agents.md) · [Deep Review](./docs/architecture/deep-review.md) · [Computer Use](./docs/architecture/computer-use-control.md) · [Remote workspaces](./docs/features/remote-workspaces.md) · [Detached tasks](./docs/architecture/detached-task-dispatch.md) · [Agent hooks](./docs/features/agent-hooks.md) · [External AI tools](./docs/architecture/extensions/external-ai-work-sources-design.md)

</details>

## Join the community

**Let’s build something together.**

[Report a bug](https://github.com/openBitFun/OpenBitFun/issues), bring an idea to [Discussions](https://github.com/openBitFun/OpenBitFun/discussions), or start with the [contribution guide](./CONTRIBUTING.md).

If OpenBitFun helps you, [star the repository](https://github.com/openBitFun/OpenBitFun) to help other developers find it.

<details>
<summary>Join the WeChat group</summary>

<img src="./png/openbitfun-community-wechat.png" width="150" alt="Scan this QR code in WeChat to join the OpenBitFun community" />

</details>

<details>
<summary>Star history</summary>

<a href="https://www.star-history.com/?repos=openBitFun%2FOpenBitFun&amp;type=date&amp;legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=openBitFun/OpenBitFun&amp;type=date&amp;legend=top-left&amp;theme=dark" />
    <img alt="OpenBitFun star history" src="https://api.star-history.com/chart?repos=openBitFun/OpenBitFun&amp;type=date&amp;legend=top-left" />
  </picture>
</a>

[View OpenBitFun on Trendshift](https://trendshift.io/repositories/44672)

</details>

---

<p align="center">
  <sub>Core code under the <a href="./LICENSE">MIT License</a> &nbsp;·&nbsp; <a href="./SECURITY.md">Security policy</a></sub><br />
  <sub><b>English</b> &nbsp;·&nbsp; <a href="./README.zh-CN.md">中文</a> &nbsp;·&nbsp; <a href="./README.ja.md">日本語</a></sub>
</p>
