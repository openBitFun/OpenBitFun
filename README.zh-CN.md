<p align="center">
  <b>中文</b> &nbsp;·&nbsp; <a href="./README.md">English</a> &nbsp;·&nbsp; <a href="./README.ja.md">日本語</a>
</p>

<p align="center">
  <a href="https://2026.openbitfun.com/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./png/readme/letter-zh-CN-dark.png" />
      <img src="./png/readme/letter-zh-CN.png" width="216" alt="查收你的 2026 年末来信 ↗" />
    </picture>
  </a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./png/readme/wordmark-dark.webp" />
    <img src="./png/readme/wordmark.webp" width="410" alt="OpenBitFun" />
  </picture>
</p>

<h3 align="center">叫上你喜欢的 Agent，一起开工。</h3>

<p align="center">
  OpenBitFun 是一款面向软件开发的开源分布式 AI 工作台。<br />
  在桌面端或命令行让 Agent 改代码、跑测试。离开电脑后，用手机或浏览器接着审查变更。
</p>

<p align="center">
  <a href="https://github.com/openBitFun/OpenBitFun/releases"><img src="https://img.shields.io/github/v/release/openBitFun/OpenBitFun?include_prereleases&amp;label=Release&amp;logo=github&amp;logoColor=white&amp;color=F5F5F4&amp;style=flat&amp;labelColor=24272E" height="24" alt="GitHub 最新版本（含预览版）" /></a>&nbsp;
  <a href="https://openbitfun.com/zh"><img src="./png/readme/website.svg" alt="OpenBitFun 官网 openbitfun.com" /></a>&nbsp;
  <a href="./docs/architecture/nsh-frontend.md"><img src="https://img.shields.io/badge/Rust-NSH%20Native-F5F5F4?logo=rust&amp;logoColor=white&amp;style=flat&amp;labelColor=674537" height="24" alt="Rust 引擎与 NSH 原生界面" /></a>&nbsp;
  <a href="./LICENSE"><img src="./png/readme/license.svg" alt="MIT 许可证" /></a>
  <br />
  <a href="https://github.com/openBitFun/OpenBitFun/releases"><img src="./png/readme/desktop.svg" alt="桌面端支持 Windows、macOS、Linux 和 HarmonyOS PC" /></a>&nbsp;
  <a href="./src/apps/mobile-nsh/README.md"><img src="./png/readme/mobile.svg" alt="手机端支持 iOS、Android 和 HarmonyOS" /></a>
</p>

<p align="center">
  <a href="https://trendshift.io/repositories/44672"><img src="https://trendshift.io/api/badge/repositories/44672" width="250" height="55" alt="OpenBitFun 登上 GitHub 趋势日榜第 4 名（Trendshift）" /></a>
</p>

<p align="center">
  <a href="https://github.com/openBitFun/OpenBitFun/releases">查看 2.0 Preview</a> &nbsp;·&nbsp;
  <a href="https://super.openbitfun.com/">浏览器连接</a> &nbsp;·&nbsp;
  <a href="https://docs.openbitfun.com/zh/">使用文档</a> &nbsp;·&nbsp;
  <a href="#加入社区">加入社区</a>
</p>

<div align="center">
  <video src="https://github.com/user-attachments/assets/6c22d4b6-f949-4b44-b35b-fe5f2144997b" controls playsinline preload="metadata" width="100%" aria-label="OpenBitFun 2.0 Preview 中文演示"></video>
</div>

## 2.0 Preview

2.0 预览版保留了 1.x 的核心能力，采用 **Rust 引擎** 和 **NSH 原生界面**。

<table>
  <tr>
    <td width="33%" valign="top">
      <h4>轻快响应</h4>
      启动时，界面和后端同时加载。切回长会话时，先显示最近几轮对话。
    </td>
    <td width="33%" valign="top">
      <h4>多端一致</h4>
      电脑、手机和浏览器共用一套界面，任务进度实时同步。
    </td>
    <td width="33%" valign="top">
      <h4>远程桌面</h4>
      在电脑上授权后，就能用手机或另一台电脑查看和操作它的桌面。
    </td>
  </tr>
</table>

从 1.x 升级可保留现有会话、工作区与设置。远程控制需要两端都使用 2.0。

## 设备连成网，工作随你走

在电脑、手机和服务器上登录同一账号，**OpenBitFun Link** 就能把它们连起来。选中一台电脑，就能打开那台电脑上的文件、终端和会话。

出门前，让 Agent 给应用加个深色模式。路上用手机或[浏览器](https://super.openbitfun.com/)查看进度，再补一句「跑一轮回归测试」。需要授权时，也可以在微信、飞书或 Telegram 里确认。

手机断开后，任务仍在原来的电脑上运行。请让这台电脑保持在线，并持续运行桌面端或 CLI 守护进程。遇到需要审批的操作，Agent 会等你回复。

<details>
<summary>了解连接方式、远程开发环境与隐私安全</summary>

<div align="center">
  <img src="./png/openbitfun-multi-device.png" alt="多设备切换与手机远程控制" width="100%" />
</div>

- **开箱即用**　各端登录同一账号即可自动互联（内置 OpenBitFun Link，同网自动直连、跨网自动穿透），无需自建服务器。详见[连接常见问题](./src/apps/relay-server/FAQ.zh-CN.md)与[自托管指南](./src/apps/relay-server/README.md#for-community-developers-and-forks)。
- **远程开发、离线派发与远程桌面**　支持直连 [SSH、Docker 或 WSL 工作区](./docs/features/remote-workspaces.md)，把耗时任务[派发给常开设备](./docs/architecture/detached-task-dispatch.md)，也可以跨设备共享模型。需要操控整机画面时，可在目标电脑上开启 Link 远程桌面并完成系统授权。
- **端到端加密**　控制链路端到端加密，会话与文件始终保存在你自己的设备上，配置同步不外传密钥。详见[隐私边界](./src/apps/relay-server/FAQ.zh-CN.md#服务能看到什么)与[架构说明](./docs/architecture/unified-client-architecture.md)。

</details>

## 让 Agent 分头协作

切到**极致模式**，就能让几个 Agent 同时处理这项改动。一个调整主题色，一个排查组件里写死的颜色，另一个补上测试。

除了内置 Agent，你还可以通过 [ACP](./docs/interactive-capabilities/capabilities/setting.tools.acp.md) 接入 Claude Code、Codex、OpenCode 等外部 Agent。

| 工作模式 | 适合的任务 |
| --- | --- |
| **极简 · Minimal** | 改一行文案、修一个小问题，让 Agent 直接动手。 |
| **标准 · Standard** | 实现一项功能，先规划，再执行，最后检查结果。 |
| **极致 · Ultimate** | 处理跨模块的改动，让多个 Agent 分头协作。 |
| **创造 · Creative** | 和 Agent 一起做个 Mini App，或改造工作台本身。 |

<sub>另内置深度审查（Deep Review）、深度研究、桌面操作与个人助理等专项模式，支持 <code>/goal</code> 持续推进与随时分叉会话。</sub>

## 和 Agent 一起做个 Mini App

> 做一个 Git 看板，按天列出提交，点开就能看代码改动。

切到创造模式，把这句话发给 Agent。拿到第一版后，可以接着说「再加个按作者筛选的选项」。

做好的 Mini App 可以在电脑、手机和浏览器上打开，也可以分享到 [Mini App 市场](https://market.openbitfun.com/miniapp/)。

## 用 OpenBitFun，创造 OpenBitFun

- **定制专属 Agent**　为不同任务选择模型、设定角色、分配工具。
- **工具与自动化**　用 MCP 接入工具，把常用流程写成 Skills，用 Hooks 和定时任务处理重复工作。
- **沿用已有配置**　支持 Claude Code、Codex、OpenCode、Cursor、DeepSeek Harness、Pi 和 Zcode。可以直接使用已发现的 Skills，也可以导入 MCP、Hooks 和历史会话。
- **改进工作台**　用 OpenBitFun 打开这个仓库，就能让它修改和扩展自己的功能。

<details>
<summary>更多可能与未来计划</summary>

![OpenBitFun 功能墙](./png/openbitfun-feature-wall.jpg)

- **黑灯工厂**　白天定方向，夜里持续跑，明早看成果。
- **无限半径**　从电脑、手机到更多设备，工作随时接续。
- **应用进化**　从个人小工具到行业工作台，人人可塑软件。

</details>

## 安装与开发

<p>
  <a href="https://openbitfun.com/zh/download"><img src="https://img.shields.io/github/downloads/openBitFun/OpenBitFun/total?label=Downloads&amp;color=EEEDE8&amp;logo=data:image%2Fsvg%2Bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxNiAxNiI%2BPHBhdGggZmlsbD0id2hpdGUiIGQ9Ik03IDFoMnY2aDRsLTUgNS01LTVoNHpNMSAxMGgydjNoMTB2LTNoMnY1SDF6Ii8%2BPC9zdmc%2B&amp;style=flat&amp;labelColor=161617" alt="GitHub Releases 累计下载次数" /></a>&nbsp;
  <a href="./src/apps/cli/README.md#install"><img src="./png/readme/cli.svg" alt="安装命令行与终端界面，运行 openbitfun" /></a>&nbsp;
  <a href="https://github.com/openBitFun/OpenBitFun/actions/workflows/ci.yml?query=branch%3Amain"><img src="https://img.shields.io/github/actions/workflow/status/openBitFun/OpenBitFun/ci.yml?branch=main&amp;label=CI&amp;logo=githubactions&amp;logoColor=white&amp;style=flat&amp;labelColor=161617" alt="主分支持续集成状态" /></a>
</p>

<details>
<summary><b>下载安装与源码运行（Desktop · CLI · Mobile）</b></summary>

- **2.0 Preview**　在 [GitHub Releases](https://github.com/openBitFun/OpenBitFun/releases) 查看预览版及安装包。[使用手册](https://playbook.openbitfun.com) · [下载校验](./docs/verify-downloads.zh-CN.md)
- **源码运行桌面端**　需 Node.js 22.12+、pnpm 12.26.0、Rust 1.97+（Linux 另需 GTK4 / libadwaita / WebKitGTK 6.0 开发包），`pnpm install` 会自动安装锁定版 NSH CLI（`v0.12.0`）。可运行 `pnpm run check:build-prereqs` 自检环境，加 `-- --isolated-data` 可隔离本地开发数据与日常安装数据。

  ```bash
  pnpm install
  pnpm run desktop:dev
  # 使用隔离数据目录时，改用下面的命令
  pnpm run desktop:dev -- --isolated-data
  ```

- **CLI / TUI 与浏览器访问**　运行 `pnpm run cli:install`（详见 [CLI 说明](./src/apps/cli/README.md)）。运行 `openbitfun web` 开启本机/局域网浏览器访问，或通过 [super.openbitfun.com](https://super.openbitfun.com/) 端到端加密远控。
- **2.0 Preview 原生移动端（iOS / Android / 鸿蒙）**　与桌面共用同一套 NSH 界面，构建方式见 [移动端说明](./src/apps/mobile-nsh/README.md)（1.x 旧版移动端仍在 [OpenBitFun-Mobile](https://github.com/openBitFun/OpenBitFun-Mobile)）。

</details>

<details>
<summary><b>架构与开发者文档导航</b></summary>

- **仓库规则与协作**　[`AGENTS-CN.md`](./AGENTS-CN.md)（[English](./AGENTS.md)） · [`CONTRIBUTING_CN.md`](./CONTRIBUTING_CN.md)
- **把 Agent 装进你的 Rust 项目**　在项目目录运行 `cargo add obf-agent-runtime`，使用 [Rust SDK](./sdk/rust/README.md) 注册工具、设置调用审批规则、恢复会话。
- **核心架构**　[产品总架构](./docs/architecture/product-architecture.md) · [统一客户端与 OpenBitFun Link](./docs/architecture/unified-client-architecture.md) · [NSH 原生前端](./docs/architecture/nsh-frontend.md) · [Rust 构建与依赖边界](./docs/architecture/rust-build-dependency-boundaries.md)
- **核心能力**　[Agent 管理](./docs/interactive-capabilities/capabilities/feature.agents.md) · [Deep Review](./docs/architecture/deep-review.md) · [桌面操控（Computer Use）](./docs/architecture/computer-use-control.md) · [远程工作区](./docs/features/remote-workspaces.md) · [离线任务派发](./docs/architecture/detached-task-dispatch.md) · [Agent Hooks](./docs/features/agent-hooks.zh-CN.md) · [外部 AI 生态集成](./docs/architecture/extensions/external-ai-work-sources-design.md)

</details>

## 加入社区

**一起写点什么。**

发现问题，欢迎提 [Issue](https://github.com/openBitFun/OpenBitFun/issues)。有新想法，可以来 [Discussions](https://github.com/openBitFun/OpenBitFun/discussions) 聊聊。想动手改一改，就从[贡献指南](./CONTRIBUTING_CN.md)开始。

如果 OpenBitFun 对你有帮助，欢迎[给项目点一颗 Star](https://github.com/openBitFun/OpenBitFun)，让更多开发者发现它。

<details>
<summary>微信扫码加入社区群</summary>

<img src="./png/openbitfun-community-wechat.png" width="150" alt="OpenBitFun 社区微信二维码" />

</details>

<details>
<summary>Star 历史</summary>

<a href="https://www.star-history.com/?repos=openBitFun%2FOpenBitFun&amp;type=date&amp;legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=openBitFun/OpenBitFun&amp;type=date&amp;legend=top-left&amp;theme=dark" />
    <img alt="OpenBitFun Star 历史图" src="https://api.star-history.com/chart?repos=openBitFun/OpenBitFun&amp;type=date&amp;legend=top-left" />
  </picture>
</a>

[在 Trendshift 上查看项目](https://trendshift.io/repositories/44672)

</details>

---

<p align="center">
  <sub>核心代码基于 <a href="./LICENSE">MIT License</a> 开源 &nbsp;·&nbsp; <a href="./SECURITY_CN.md">安全策略</a></sub><br />
  <sub><b>中文</b> &nbsp;·&nbsp; <a href="./README.md">English</a> &nbsp;·&nbsp; <a href="./README.ja.md">日本語</a></sub>
</p>
