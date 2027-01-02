<sub><b>English</b> · <a href="./README.zh-CN.md">中文</a> · <a href="./README.ja.md">日本語</a></sub>

<p align="center">
  <a href="https://2026.openbitfun.com/?lang=en" title="Read Fang’s letter and get your thank-you card and the community photo"><img src="./png/readme/year-end-en.svg" alt="Open your 2026 year-end letter from Fang" /></a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./png/readme/wordmark-dark.webp" />
    <img src="./png/readme/wordmark.webp" width="312" alt="OpenBitFun" />
  </picture>
</p>

<p align="center">
  <b>An open-source, distributed AI workspace</b><br />
  Team up with your favorite agents.
</p>

<p align="center">
  <a href="https://github.com/openBitFun/OpenBitFun/releases"><img src="https://img.shields.io/github/v/release/openBitFun/OpenBitFun?include_prereleases&amp;label=Release&amp;logo=github&amp;logoColor=white&amp;color=F5F5F4&amp;style=flat&amp;labelColor=24272E" height="20" alt="Latest GitHub release, including prereleases" /></a>
  <a href="https://openbitfun.com/"><img src="./png/readme/website.svg" height="20" alt="OpenBitFun website (openbitfun.com)" /></a>
  <a href="./docs/architecture/nsh-frontend.md"><img src="https://img.shields.io/badge/Rust-NSH%20Native-F5F5F4?logo=rust&amp;logoColor=white&amp;style=flat&amp;labelColor=674537" height="20" alt="Rust engine and native NSH interface" /></a>
  <a href="./LICENSE"><img src="./png/readme/license.svg" height="20" alt="MIT license" /></a>
</p>

<p align="center">
  <a href="https://trendshift.io/repositories/44672"><img src="https://trendshift.io/api/badge/repositories/44672" width="250" height="55" alt="OpenBitFun ranked fourth on GitHub’s daily Trending list (Trendshift)" /></a>
</p>

<div align="center">
  <video src="https://github.com/user-attachments/assets/dcfc3536-f670-4d2a-b9b6-de12ab7a4679" controls playsinline preload="metadata" width="100%" aria-label="OpenBitFun 2.0 Preview demo in English"></video>
</div>

## Overview

OpenBitFun brings your agents, projects, and devices together. Tasks run on the computer or server you choose. You can work from the desktop app, the command line, your phone, or a browser.

### Highlights

- **Multiple agents** — Give [each agent](./docs/interactive-capabilities/capabilities/feature.agents.md) its own model, tools, and permissions. Split implementation, testing, and code review across agents, or connect Claude Code, Codex, and OpenCode through [ACP](./docs/interactive-capabilities/capabilities/setting.tools.acp.md).
- **One session across devices** — Switch between computers with [OpenBitFun Link](./docs/interactive-capabilities/capabilities/feature.fleet.md). From your phone or browser, pick up the same session, browse files, use the terminal, and handle approvals.
- **Remote tasks** — [Send a long-running task to another computer or SSH host](./docs/interactive-capabilities/capabilities/feature.detached-dispatch.md). Once the host accepts it, you can disconnect and come back later to review the results and sync changes.
- **Personal assistants** — Give each [assistant](./docs/interactive-capabilities/capabilities/feature.personal-assistants.md) a workspace, memory, and schedule of its own. It can organize notes and follow up on plans across projects.
- **Mini Apps** — [Build or modify an app](./docs/interactive-capabilities/capabilities/feature.miniapps.md) by describing what you want. Each app has its own interface and local storage. Preview drafts, roll back changes, and use the app across devices.
- **Pages** — [Publish interactive reports, web prototypes, or portfolios](./docs/interactive-capabilities/capabilities/feature.pages.md) and share a link. Choose who can view them, restore an earlier version, or take them offline.

### Everyday tools

| Task | What you can do |
| --- | --- |
| [Manage projects](./docs/interactive-capabilities/capabilities/feature.projects.md) | Open a local folder or an [SSH, Docker, or WSL workspace](./docs/interactive-capabilities/capabilities/feature.remote-workspaces.md). Use [global search](./docs/interactive-capabilities/capabilities/feature.home-search.md) to find files, sessions, and settings. |
| [Organize conversations](./docs/interactive-capabilities/capabilities/feature.ai-assistant.md) | Use `@` to reference files and past sessions, fork a conversation, queue follow-ups, or set a goal with `/goal`. |
| [Write reports](./docs/interactive-capabilities/capabilities/feature.ai-assistant.md) | Find and check sources, draft reports, and create or edit Word documents, Excel spreadsheets, and slide decks. |
| [Create charts](./docs/interactive-capabilities/capabilities/feature.generative-ui.md) | Edit Mermaid diagrams on the whiteboard. Generate interactive charts, calendars, and performance traces in chat. |
| [Edit files](./docs/interactive-capabilities/capabilities/feature.files-editor.md) | Edit code alongside the conversation, preview Markdown and LaTeX, annotate PDFs, review changes by turn, and restore snapshots. |
| [Run commands](./docs/interactive-capabilities/capabilities/feature.terminal.md) | Open multiple terminals, keep your output separate from the agent’s, or work directly in the [CLI or TUI](./docs/interactive-capabilities/capabilities/feature.cli-tui.md). |
| [Manage versions](./docs/interactive-capabilities/capabilities/feature.git.md) | Stage and commit changes across repositories, switch branches, and use Git worktrees to isolate parallel tasks. |
| [Review code](./docs/interactive-capabilities/capabilities/feature.code-review.md) | Run Deep Review on local changes, a commit, or a remote PR. Trace problems using linked issues and CI logs. |
| [Preview websites](./docs/interactive-capabilities/capabilities/feature.browser.md) | Open a local server or website in the built-in browser and select an element to show the agent what to change. |
| [Control apps](./docs/interactive-capabilities/capabilities/feature.computer-use.md) | Allow an agent to click, type, and scroll in a browser or selected window. Watch it work and stop it at any time. |
| [Extend your tools](./docs/interactive-capabilities/capabilities/feature.skills.md) | Connect services with MCP, turn repeatable workflows into Skills, and use Hooks to run scripts on specific events. |
| [Schedule tasks](./docs/interactive-capabilities/capabilities/feature.tasks-automation.md) | Run a task once, at a fixed interval, or on a cron schedule. Check upcoming runs on the calendar. |
| [Review your work](./docs/interactive-capabilities/capabilities/feature.insights.md) | See when you’re most active, track time across projects, check model usage, and use Insights to summarize recent sessions. |

<details>
<summary>Customize your workspace and manage your data</summary>

- **Models and permissions** — Connect [model providers](./docs/interactive-capabilities/capabilities/setting.ai.models.md) and configure default models, [long-term memory](./docs/interactive-capabilities/capabilities/setting.ai.memory.md), tool permissions, and automatic approvals.
- **Tools and automation** — Configure [MCP servers](./docs/interactive-capabilities/capabilities/setting.tools.mcp.md), web search, browser control, and quick actions.
- **Development environment** — Adjust the editor, terminal, and [Git worktree settings](./docs/interactive-capabilities/capabilities/setting.workspace.worktrees.md). Choose your default shell and workspace search preferences.
- **Appearance and input** — Switch themes, languages, and [desktop companions](./docs/interactive-capabilities/capabilities/feature.desktop-pet.md). Customize shortcuts, message delivery, and notifications.
- **Data and maintenance** — Check [model usage](./docs/interactive-capabilities/capabilities/setting.data.usage.md) and storage, restore archived sessions, export diagnostic logs, or back up settings.

[Browse all features and settings](https://docs.openbitfun.com/reference/)

</details>

## Development example · Full-text search for a notes app

Your notes app only searches titles. Open its repository in OpenBitFun and give the agent this request.

> I remember writing “tent” in a note, but I can’t remember the title. Search the body too. Show the sentence that matched, highlight the search term, and leave out notes in the trash.

**Build the API and UI in parallel**

Agree on what the search API should return, including the title, a text snippet, and the positions of the matches. Switch to Ultimate mode. Have one agent implement the query while another builds the list and highlights the matches. Select a long result in the built-in browser and ask, “Limit this to two lines. Keep the words around the match.”

**Run regression tests on a server**

Commit your changes and [send the test run to a server](./docs/architecture/detached-task-dispatch.md). Once it accepts the task, close your laptop and check the results on your phone or in a [browser](https://super.openbitfun.com/). Check that a match in the body alone finds the note, a match in both fields returns it only once, and deleted notes stay out of the results.

**Check for stale results before merging**

Run [Deep Review](./docs/interactive-capabilities/capabilities/feature.code-review.md) on the PR. Suppose someone quickly changes the search from “tent” to “tent light.” If the first request finishes last, could it replace the newer results? Ask the agent to add a test that returns the responses in reverse order and verifies that the list still shows results for “tent light.”

## Quick start

<p>
  <a href="https://github.com/openBitFun/OpenBitFun/releases"><img src="./png/readme/desktop.svg" height="22" alt="Desktop app for Windows, macOS, Linux, and HarmonyOS PC" /></a>
  <a href="./src/apps/mobile-nsh/README.md"><img src="./png/readme/mobile.svg" height="22" alt="Mobile app for iOS, Android, and HarmonyOS" /></a>
</p>

[Download the 2.0 preview](https://github.com/openBitFun/OpenBitFun/releases) · [User guide](https://docs.openbitfun.com/) · [Verify your download](./docs/verify-downloads.md)

You can work locally or connect to an SSH or Docker workspace without signing in to OpenBitFun.

1. In the desktop app, open **Settings → Device → Models**. Add a provider, select **Test** to check the connection, and set your **Primary** model.
2. Select **+** in the sidebar to open a project folder, then select **New session** next to the project name.
3. Choose **Standard** mode and try asking, “What’s in this folder? Which three files should I read first, and why?”

Switch between [four modes](./docs/interactive-capabilities/capabilities/feature.ai-assistant.md) at any time. In **Minimal**, the model decides how to approach the task. **Standard** works through the task step by step and checks the results. **Ultimate** runs multiple agents in parallel. Use **Creative** to build Mini Apps.

The default **Full access** setting lets agents edit files and run commands. In [Ask](https://docs.openbitfun.com/reference/setting.ai.permissions/) mode, actions that require approval wait for your confirmation. Agents can still make routine edits in the workspace.

<details>
<summary>Bring your models, sessions, and settings</summary>

- **Models** — Connect [your own model or API endpoint](https://docs.openbitfun.com/reference/setting.ai.models/) using the OpenAI, Anthropic, or Gemini API format.
- **Existing tools** — Reuse [Skills](./docs/interactive-capabilities/capabilities/feature.skills.md) from Claude Code, Codex, OpenCode, Cursor, and other tools. Import [MCP](./docs/interactive-capabilities/capabilities/setting.tools.mcp.md) and [Hooks](./docs/features/agent-hooks.md) configurations, or branch off from a previous session. [Compatibility guide](https://docs.openbitfun.com/reference/feature.ecosystem-compatibility/)
- **Data and privacy** — Files stay in your workspace. The computer running the task stores the session history. Control messages between devices are end-to-end encrypted. Model requests and chatbot messages go to their respective services. [Connections and privacy](./src/apps/relay-server/FAQ.md)

</details>

<details>
<summary>Use the command line</summary>

Extract `OpenBitFun-CLI` from the releases page. Keep the `resources` directory next to the executable and add the directory containing the executable to your `PATH`. Run `openbitfun` in your project directory.

Use `/connect` to add a model, `/models` to switch models, `/diff` to review changes, and `/sessions` to resume a session. [CLI guide](https://docs.openbitfun.com/cli/)

</details>

<details>
<summary>Connect to your computer from a phone or browser</summary>

1. Sign in on your computer. Open **Settings → Account → Devices and chat apps** and make sure **Allow other devices to control this device** is on.
2. On your phone or in a [browser](https://super.openbitfun.com/), sign in to the same account using the same sign-in method. Select your computer and open a session.

Keep the computer running the task awake and online with the desktop app or CLI daemon running. OpenBitFun Link works without a self-hosted server. Connect WeChat, Feishu, or Telegram to receive notifications and respond to approval requests in chat. To control the entire desktop, [enable remote desktop](https://playbook.openbitfun.com/capabilities/feature.remote-connect/) separately on the host and grant the required system permissions.

[Cross-device guide](https://docs.openbitfun.com/remote/) · [Self-hosting](./src/apps/relay-server/README.md#for-community-developers-and-forks)

</details>

<details>
<summary>Upgrade from 1.x</summary>

OpenBitFun 2.0 can read your existing sessions, workspaces, and settings. For remote control, upgrade both devices to 2.0 and sign in to the same account. See [voice compatibility](./docs/interactive-capabilities/capabilities/feature.voice-input.md) for changes to offline dictation and the floating voice call window. [Upgrade FAQ](https://docs.openbitfun.com/faq/)

</details>

## Run from source

OpenBitFun 2.0 uses a Rust engine and shares one [NSH interface](./docs/architecture/nsh-frontend.md) across desktop, mobile, and browser clients. The desktop app draws its first screen while the backend starts. When you return to a long session, the most recent turns appear first and older messages load on demand.

Desktop development requires Node.js 22.12+, pnpm 12.26.0, and Rust 1.97+. On Linux, install the development packages for GTK4, libadwaita, and WebKitGTK 6.0 as well.

```sh
git clone https://github.com/openBitFun/OpenBitFun.git
cd OpenBitFun
pnpm install
pnpm run desktop:dev
```

`pnpm install` installs the version of the NSH CLI pinned by the project. Use `pnpm run desktop:dev -- --isolated-data` to keep development data separate. Run `pnpm run check:build-prereqs` to check your build environment.

[Build the CLI](./src/apps/cli/README.md#install) · [Build the mobile app](./src/apps/mobile-nsh/README.md) · [Product architecture](./docs/architecture/product-architecture.md) · [Unified client](./docs/architecture/unified-client-architecture.md)

Run `cargo add obf-agent-runtime` in an existing Rust project to use the [OpenBitFun SDK](./sdk/rust/README.md). Embed the agent runtime, register tools, handle approvals, and resume sessions.

## Join the community

- **Report a problem** — [Search existing issues](https://github.com/openBitFun/OpenBitFun/issues) first. Include your version, operating system, and steps to reproduce in your [bug report](https://github.com/openBitFun/OpenBitFun/issues/new?template=bug_report.yml). Report security issues privately under the [security policy](./SECURITY.md).
- **Share your work** — Show your agent setup, workflow, or Mini App in [Discussions](https://github.com/openBitFun/OpenBitFun/discussions). If you have a specific improvement in mind, [request a feature](https://github.com/openBitFun/OpenBitFun/issues/new?template=feature_request.yml).
- **Contribute** — We welcome documentation fixes, translations, tests, and code. For larger changes, open an issue for discussion first, then follow the [contributing guide](./CONTRIBUTING.md) to open a PR against `main`.

<details>
<summary>Scan to join the community on WeChat</summary>

<img src="./png/openbitfun-community-wechat.png" width="150" alt="Scan this QR code in WeChat to join the OpenBitFun community" />

</details>

The core code is available under the [MIT License](./LICENSE). Third-party components are covered by [their respective licenses](./THIRD_PARTY_NOTICES.md).
