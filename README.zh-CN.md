<sub><b>中文</b> · <a href="./README.md">English</a> · <a href="./README.ja.md">日本語</a></sub>

<p align="center">
  <a href="https://2026.openbitfun.com/?lang=zh" title="拆开小方的信，领取致谢卡，看看社区大合照"><img src="./png/readme/year-end-zh-CN.svg" alt="小方寄来了 2026 年末来信，点此拆开" /></a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./png/readme/wordmark-dark.webp" />
    <img src="./png/readme/wordmark.webp" width="312" alt="OpenBitFun" />
  </picture>
</p>

<p align="center">
  <b>开源分布式 AI 工作台</b><br />
  叫上你喜欢的 Agent，一起开工。
</p>

<p align="center">
  <a href="https://github.com/openBitFun/OpenBitFun/releases"><img src="https://img.shields.io/github/v/release/openBitFun/OpenBitFun?include_prereleases&amp;label=Release&amp;logo=github&amp;logoColor=white&amp;color=F5F5F4&amp;style=flat&amp;labelColor=24272E" height="20" alt="GitHub 最新版本（含预览版）" /></a>
  <a href="https://openbitfun.com/zh"><img src="./png/readme/website.svg" height="20" alt="OpenBitFun 官网 openbitfun.com" /></a>
  <a href="./docs/architecture/nsh-frontend.md"><img src="https://img.shields.io/badge/Rust-NSH%20Native-F5F5F4?logo=rust&amp;logoColor=white&amp;style=flat&amp;labelColor=674537" height="20" alt="Rust 引擎与 NSH 原生界面" /></a>
  <a href="./LICENSE"><img src="./png/readme/license.svg" height="20" alt="MIT 许可证" /></a>
</p>

<p align="center">
  <a href="https://trendshift.io/repositories/44672"><img src="https://trendshift.io/api/badge/repositories/44672" width="250" height="55" alt="OpenBitFun 登上 GitHub 趋势日榜第 4 名（Trendshift）" /></a>
</p>

<div align="center">
  <video src="https://github.com/user-attachments/assets/6c22d4b6-f949-4b44-b35b-fe5f2144997b" controls playsinline preload="metadata" width="100%" aria-label="OpenBitFun 2.0 Preview 中文演示"></video>
</div>

## 功能概览

OpenBitFun 把你的 Agent、项目和设备连在一起。任务在你选定的电脑或服务器上运行，桌面端、命令行、手机和浏览器都能接入。

### 特色功能

- **多 Agent 协作**　为[不同角色](./docs/interactive-capabilities/capabilities/feature.agents.md)分配模型、工具和权限，让它们分头实现功能、编写测试和审查代码。也可以通过 [ACP](./docs/interactive-capabilities/capabilities/setting.tools.acp.md) 接入 Claude Code、Codex 或 OpenCode。
- **跨设备接续**　通过 [OpenBitFun Link](./docs/interactive-capabilities/capabilities/feature.fleet.md) 在多台电脑之间切换。出门后，用手机或浏览器继续同一会话，查看文件、操作终端和处理审批。
- **远程任务派发**　把长任务[交给另一台电脑或 SSH 主机](./docs/interactive-capabilities/capabilities/feature.detached-dispatch.md)。目标主机确认接收后，本机就能离线。回来再查看结果、同步改动。
- **个人助理**　为不同的长期事务创建[专属助理](./docs/interactive-capabilities/capabilities/feature.personal-assistants.md)。每个助理都有独立的工作区、记忆和定时任务，可以跨项目整理资料、跟进计划。
- **Mini App 小应用**　用自然语言[创建或修改小应用](./docs/interactive-capabilities/capabilities/feature.miniapps.md)。每个应用都有独立的界面和本地存储，支持草稿预览、版本回滚和跨设备使用。
- **Pages 网页发布**　[发布交互报告、网页原型或作品集](./docs/interactive-capabilities/capabilities/feature.pages.md)，用链接分享给他人。你可以控制访问范围、回退版本或随时下线。

### 基础功能

| 日常操作 | 支持的功能 |
| --- | --- |
| [管理项目](./docs/interactive-capabilities/capabilities/feature.projects.md) | 打开本地目录或 [SSH、Docker、WSL 工作区](./docs/interactive-capabilities/capabilities/feature.remote-workspaces.md)，用[全局搜索](./docs/interactive-capabilities/capabilities/feature.home-search.md)查找文件、会话和设置。 |
| [组织对话](./docs/interactive-capabilities/capabilities/feature.ai-assistant.md) | 用 `@` 引用文件和历史会话，分叉对话、排队追加消息，或用 `/goal` 持续跟进目标。 |
| [撰写报告](./docs/interactive-capabilities/capabilities/feature.ai-assistant.md) | 搜索资料、核对来源、撰写报告，生成或编辑 Word 文档、Excel 表格和演示文稿。 |
| [制作图表](./docs/interactive-capabilities/capabilities/feature.generative-ui.md) | 把 Mermaid 图导入白板继续编辑，在对话中生成交互图表、日历和性能分析视图。 |
| [编辑文件](./docs/interactive-capabilities/capabilities/feature.files-editor.md) | 在会话旁编辑代码、预览 Markdown 和 LaTeX、批注 PDF，逐轮查看改动或回滚快照。 |
| [运行命令](./docs/interactive-capabilities/capabilities/feature.terminal.md) | 开启多个终端，分别查看自己和 Agent 的命令输出，或直接使用 [CLI / TUI](./docs/interactive-capabilities/capabilities/feature.cli-tui.md)。 |
| [管理版本](./docs/interactive-capabilities/capabilities/feature.git.md) | 管理多个 Git 仓库，暂存、提交、切换分支，用 Worktree 隔离并行任务。 |
| [审查代码](./docs/interactive-capabilities/capabilities/feature.code-review.md) | 对本地改动、指定提交或远程 PR 做深度审查，结合关联的 Issue 和 CI 日志定位问题。 |
| [预览网页](./docs/interactive-capabilities/capabilities/feature.browser.md) | 在内置浏览器打开本地服务或网页，选中页面元素，直接把它交给 Agent 修改。 |
| [操作电脑](./docs/interactive-capabilities/capabilities/feature.computer-use.md) | 授权 Agent 在浏览器或指定窗口中点击、输入、滚动，随时查看操作过程并叫停。 |
| [扩展工具](./docs/interactive-capabilities/capabilities/feature.skills.md) | 用 MCP 连接外部服务，把常用流程写成 Skills，通过 Hooks 在指定事件发生时执行脚本。 |
| [安排任务](./docs/interactive-capabilities/capabilities/feature.tasks-automation.md) | 设置单次、固定间隔或 Cron 任务，在日历中查看执行计划。 |
| [回顾工作](./docs/interactive-capabilities/capabilities/feature.insights.md) | 查看项目投入、活跃时段和模型用量，用 Insights 从近期会话生成工作复盘。 |

<details>
<summary>自定义工作台与管理数据</summary>

- **模型与权限**　接入[模型供应商](./docs/interactive-capabilities/capabilities/setting.ai.models.md)，设置默认模型、[长期记忆](./docs/interactive-capabilities/capabilities/setting.ai.memory.md)、工具权限与自动审批。
- **工具与自动化**　配置 [MCP 服务器](./docs/interactive-capabilities/capabilities/setting.tools.mcp.md)、搜索服务、浏览器控制和快捷动作。
- **开发环境**　调整编辑器、终端和 [Git Worktree](./docs/interactive-capabilities/capabilities/setting.workspace.worktrees.md) 设置，配置默认 Shell 与工作区搜索。
- **界面与输入**　切换主题、语言和[桌面伙伴](./docs/interactive-capabilities/capabilities/feature.desktop-pet.md)，自定义快捷键、消息发送方式与系统通知。
- **数据与维护**　查看[模型用量](./docs/interactive-capabilities/capabilities/setting.data.usage.md)和存储占用，恢复已归档的会话，导出诊断日志或备份配置。

[浏览完整的功能与设置手册](https://docs.openbitfun.com/zh/reference/)

</details>

## 开发示例 · 给笔记应用加上全文搜索

一款笔记应用只能按标题搜索。用 OpenBitFun 打开它的代码仓库，把这条需求发给 Agent。

> 我记得在某篇笔记里写过「帐篷」，但想不起标题了。让搜索框也能搜正文，在结果里显示命中的那句话，标出关键词。回收站里的笔记不要显示。

**前后端并行开发**

先约定搜索接口返回标题、正文片段和关键词位置。切到极致模式，让一个 Agent 实现查询，另一个做列表和高亮。在内置浏览器里选中一条过长的结果，告诉 Agent「这里最多显示两行，保留关键词前后的文字」。

**在服务器上跑回归测试**

提交改动，把回归测试[派发到服务器](./docs/architecture/detached-task-dispatch.md)。等服务器确认接收，就可以合上笔记本，用手机或[浏览器](https://super.openbitfun.com/)查看结果。重点检查正文命中时能否搜到、标题和正文都命中时是否只显示一次、已删除的笔记会不会出现。

**合并前检查搜索结果是否会被覆盖**

对 PR 发起[深度审查](./docs/interactive-capabilities/capabilities/feature.code-review.md)。用户先搜「帐篷」，马上又补了一个「灯」字。如果第一次请求更晚返回，旧结果会不会覆盖新结果？让 Agent 补一条测试，模拟两次请求逆序返回，确认列表仍然显示「帐篷灯」的搜索结果。

## 快速开始

<p>
  <a href="https://github.com/openBitFun/OpenBitFun/releases"><img src="./png/readme/desktop.svg" height="22" alt="桌面端支持 Windows、macOS、Linux 和 HarmonyOS PC" /></a>
  <a href="./src/apps/mobile-nsh/README.md"><img src="./png/readme/mobile.svg" height="22" alt="手机端支持 iOS、Android 和 HarmonyOS" /></a>
</p>

[下载 2.0 预览版](https://github.com/openBitFun/OpenBitFun/releases) · [使用文档](https://docs.openbitfun.com/zh/) · [下载校验](./docs/verify-downloads.zh-CN.md)

在本机工作或连接 SSH、Docker 工作区，无需登录 OpenBitFun 账号。

1. 在桌面端打开 **设置 → 设备 → 模型**，添加供应商，测试连接并设好主模型。
2. 点击侧边栏的 **+** 打开工作文件夹，在项目名旁点击 **新建会话**。
3. 选择 **标准** 模式，试着问「请概括这个文件夹的内容，推荐我先读哪三份文件，并说明理由。」

[四种工作模式](./docs/interactive-capabilities/capabilities/feature.ai-assistant.md)随时可切换。极简模式让模型自主规划，标准模式按步骤执行并检查结果，极致模式让多个 Agent 并行工作，创造模式用于制作 Mini App。

默认的 **完全访问** 允许 Agent 修改文件和运行命令。切换到 [询问](https://docs.openbitfun.com/zh/reference/setting.ai.permissions/) 后，需要审批的操作会等你确认。常规工作区编辑仍然允许。

<details>
<summary>接入已有模型、会话与配置</summary>

- **模型**　使用[自己的模型或 API 端点](https://docs.openbitfun.com/zh/reference/setting.ai.models/)，支持 OpenAI、Anthropic 和 Gemini 的接口格式。
- **已有工具**　沿用 Claude Code、Codex、OpenCode、Cursor 等工具的 [Skills](./docs/interactive-capabilities/capabilities/feature.skills.md)，导入 [MCP](./docs/interactive-capabilities/capabilities/setting.tools.mcp.md) 和 [Hooks](./docs/features/agent-hooks.zh-CN.md)，或在独立分支上继续历史会话。[兼容性说明](https://docs.openbitfun.com/zh/reference/feature.ecosystem-compatibility/)
- **数据与隐私**　文件保存在工作区，会话记录保存在执行任务的主机上。设备间的控制消息采用端到端加密。模型请求和聊天机器人消息会发往各自的服务。[连接与隐私说明](./src/apps/relay-server/FAQ.zh-CN.md)

</details>

<details>
<summary>使用命令行</summary>

解压发布页中的 `OpenBitFun-CLI`，保留可执行文件旁的 `resources` 目录，把可执行文件所在目录加入 `PATH`。在项目目录运行 `openbitfun`。

输入 `/connect` 添加模型，`/models` 切换模型，`/diff` 检查改动，`/sessions` 继续之前的会话。[命令行指南](https://docs.openbitfun.com/zh/cli/)

</details>

<details>
<summary>用手机或浏览器连接电脑</summary>

1. 在电脑上登录，进入 **设置 → 账号 → 设备与聊天应用**，确认已开启 **允许其他设备控制本机**。
2. 在手机端或[浏览器](https://super.openbitfun.com/)用相同方式登录同一账号，选择电脑并打开会话。

请让执行任务的电脑保持唤醒、联网，并运行桌面端或 CLI 守护进程。使用 OpenBitFun Link 无需自建服务器。绑定微信、飞书或 Telegram 后，还可以在聊天应用中接收通知、回复审批请求。需要操作整台电脑时，在被控端单独[开启远程桌面](https://playbook.openbitfun.com/capabilities/feature.remote-connect/)并完成系统授权。

[跨设备指南](https://docs.openbitfun.com/zh/remote/) · [自托管说明](./src/apps/relay-server/README.md#for-community-developers-and-forks)

</details>

<details>
<summary>从 1.x 升级</summary>

2.0 可以读取已有的会话、工作区和设置。远程控制需要两端都升级到 2.0，并用同一账号登录。旧版离线听写和语音通话悬浮窗的变化见[语音兼容性说明](./docs/interactive-capabilities/capabilities/feature.voice-input.md)。[升级常见问题](https://docs.openbitfun.com/zh/faq/)

</details>

## 从源码运行

OpenBitFun 2.0 使用 Rust 引擎，桌面端、手机端和浏览器共用一套 [NSH 界面](./docs/architecture/nsh-frontend.md)。桌面端绘制首屏时，后端同步启动。切回长会话时，先显示最近几轮对话，再按需加载历史消息。

开发桌面端需要 Node.js 22.12+、pnpm 12.26.0 和 Rust 1.97+。Linux 还需要 GTK4、libadwaita 和 WebKitGTK 6.0 开发包。

```sh
git clone https://github.com/openBitFun/OpenBitFun.git
cd OpenBitFun
pnpm install
pnpm run desktop:dev
```

`pnpm install` 会安装项目锁定的 NSH CLI。使用 `pnpm run desktop:dev -- --isolated-data` 可以隔离开发数据，运行 `pnpm run check:build-prereqs` 可以检查构建环境。

[构建 CLI](./src/apps/cli/README.md#install) · [构建移动端](./src/apps/mobile-nsh/README.md) · [产品架构](./docs/architecture/product-architecture.md) · [统一客户端](./docs/architecture/unified-client-architecture.md)

在已有 Rust 项目中运行 `cargo add obf-agent-runtime`，即可用 [OpenBitFun SDK](./sdk/rust/README.md) 嵌入 Agent 运行时，注册工具、处理审批并恢复会话。

## 参与社区

- **反馈问题**　先[搜索已有 Issue](https://github.com/openBitFun/OpenBitFun/issues)。提交[错误报告](https://github.com/openBitFun/OpenBitFun/issues/new?template=bug_report.yml)时，请附上版本、系统和复现步骤。安全问题请按[安全策略](./SECURITY_CN.md)私下报告。
- **交流用法**　在 [Discussions](https://github.com/openBitFun/OpenBitFun/discussions) 分享你的 Agent 配置、工作流或 Mini App。有具体的改进方案可以[提交功能建议](https://github.com/openBitFun/OpenBitFun/issues/new?template=feature_request.yml)。
- **提交贡献**　文档修订、翻译、测试和代码都欢迎。较大的改动建议先开 Issue 讨论，再按[贡献指南](./CONTRIBUTING_CN.md)向 `main` 提交 PR。

<details>
<summary>微信扫码加入社区群</summary>

<img src="./png/openbitfun-community-wechat.png" width="150" alt="OpenBitFun 社区微信二维码" />

</details>

核心代码采用 [MIT 许可证](./LICENSE)。第三方组件遵循[各自的许可](./THIRD_PARTY_NOTICES.md)。
