# AI 战队大厅（AI Guild Hub）项目交接文档

- **归档日期**：2026-12-01
- **归档目录**：`/Users/cindy/Desktop/ai-guild-hub/`
- **Antigravity 插件安装路径**：`/Users/cindy/.gemini/config/plugins/ai-guild-hub/`
- **当前版本**：`v0.6.0`（零外部 npm 依赖，Node.js v24+ 原生 ESM；含自动 Token 采集 / 飞书·Slack 桥接 / 四皮肤）

---

## 一、项目定位与设计原则

本项目解决**多 AI 工具并行协作时上下文割裂、任务分散、模型与 Token 消耗不透明**的问题。核心设计边界非常明确：

1. **零侵入，保留各自原生 Harness**：不做套壳调度器，不强行接管或替代各 AI 工具的原有界面、Skill、审批流与插件生态；每个工具通过同一个极简本地 MCP 读写共享状态。
2. **统一任务管理 + 本地实体强绑定**：所有 AI 的任务统一编号（`T-001` 起），强制绑定本地项目目录、Git 分支与产出文件，面板实时读取本地 Git 状态并通过统一 **验收 Gate** 关单。
3. **实心填充游戏化讨论场景**：使用 **毕方（BitFun）3D 立体形象**替代传统冷冰冰的表格后台，所有关键信息融入真实讨论环境，支持 **「🏢 讨论室 / 🌲 林间野餐 / ☕ 极客咖啡馆 / 🔥 露营篝火」** 四皮肤一键切换，兼容浅色 / 深色双主题。
4. **双形态运行**：既可作为 **Antigravity 原生 MCP App 插件**（左侧全局栏 / 右侧边栏），也可作为 **本地独立桌面窗口**单独运行，两者共享同一份本地持久化数据。

---

## 二、纳入协作的 7 位 AI 成员

| ID | 名称 | 角色定位 | 毕方配色 (`bfPalette`) | 默认展示模型 | 一键切窗目标 (`open -a`) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `antigravity` | Antigravity | 总控指挥官 | `blue` | Gemini 4 Neon | Antigravity |
| `codex` | Codex | 重装工程师 | `black`（终端黑） | GPT-5.4 Codex | Terminal |
| `opencode` | OpenCode | 全栈游侠 | `orange` | Claude Sonnet 4.6 | OpenCode |
| `grok-bot` | Grok Bot | 自动化特工 | `purple` | Grok 4.1 | Grok Bot |
| `openbitfun` | OpenBitFun | 设计工匠 | `bifang`（青质赤文特别版） | Claude Opus 4.6 | OpenBitFun |
| `today` | Today | 日程规划师 | `cyan` | Claude Sonnet 4.6 | Today |
| `muse` | Muse | 创意灵感官 | `pink` | Gemini 3.1 Pro | Muse |

> 注：支持自定义图片形象覆盖——在 `assets/avatars/<agentId>.(png|webp|jpg|svg)` 放入图片即可自动替换对应角色的形象。

---

## 三、目录结构与产物说明

```text
/Users/cindy/Desktop/ai-guild-hub/
├── HANDOFF.md              # 本交接文档
├── README.md               # 快速启动与多工具 MCP 配置摘要
├── plugin.json             # Antigravity 插件清单（name / displayName / version）
├── mcp_config.json         # Antigravity MCP Server 启动配置
├── bin/
│   ├── server.mjs          # 核心服务端（纯 Node ESM，零依赖）：
│   │                       #   - stdio 模式：标准 MCP JSON-RPC 2.0 + MCP Apps (SEP-1865)
│   │                       #   - --http=4826 模式：本地独立窗口 HTTP 服务
│   │                       #   - 内置本地 Git 只读扫描、macOS 原生 App 唤起、原子 JSON 持久化
│   ├── collectors.mjs      # 本机 Token 账单采集（Codex / OpenCode / Claude / Antigravity）
│   ├── bridge.mjs          # 飞书 / Slack Webhook 战报桥接
│   └── open-window.sh      # 一键启动独立桌面窗口脚本（优先 Chrome --app 无地址栏模式）
└── ui/
    ├── app.html            # 单文件自包含前端界面（全实心填充、四皮肤、深浅主题自适应）
    └── bitfun-states.js    # 毕方 3D 多状态形象渲染内核（源自 Desktop/Bitfun/mascot-states）
```

---

## 四、已实现的核心能力清单

### 1. 界面与交互（`ui/app.html`）
- **四皮肤实时切换**：顶部控制条一键切换 `🏢 讨论室` / `🌲 林间野餐` / `☕ 极客咖啡馆` / `🔥 露营篝火`，偏好保存在 `localStorage`。
- **四周边缘信息锚定 + 中心讨论舞台**：
  - **顶部居中**：皮肤切换 + 进行中 / 待验收 / 总 Token 统计徽章 + 刷新本地 Git + 发布任务；
  - **左侧贴边**：任务便签墙（待办黄 / 进行中蓝 / 待过 Gate 橙 / 已完成绿），点击直达对应成员详情；
  - **右侧贴边**：模型 & Token 消耗数据大屏，展示总消耗与全员排行条，点击展开输入/输出拆解；
  - **底部居中**：宽幅自由讨论面板（最新消息流 + 一键 👍 点赞 + 快捷 `@成员` 胶囊 + 大号回车输入框）；
  - **角色脚下铭牌**：高对比度显示 `模型名 · xxx.xk tok`，悬停显示气泡，待验收/求助状态常驻置顶气泡。
- **右侧滑出详情纸页**：点击任意毕方、便签或 Token 大屏展开——支持在线修改当前模型、查看输入/输出 Token、查看本地 Git 分支/未提交文件/最新 Commit、点击文件直接打开、通过验收 Gate（发 XP）、一键切原生窗口 / Terminal / 带入 Antigravity 对话。

### 2. MCP 工具协议（`bin/server.mjs`）
- **对外共用工具**（Antigravity / Codex / OpenCode / Grok Bot / OpenBitFun / Today / Muse 均可调用）：
  - `open_guild_hub`：打开界面（注册了 `aux_pane` 与 `global` 两个 Antigravity 入口）；
  - `publish_task`：发布统一任务单（绑定 `localPath`、`gitBranch`、`xpReward`）；
  - `claim_task`：认领任务、更新状态（`in_progress` / `blocked`）与进度播报；
  - `submit_result`：提交成果摘要与本地文件路径，进入 `review_gate`；
  - `pass_gate`：通过验收 Gate 关单，发放 XP 并自动升级；
  - `post_chat`：向讨论记录发消息（支持 `@成员`）；
  - `list_tasks`：按成员/状态/频道查询任务与本地 Git 快照；
  - `report_usage`：上报或更新指定 AI 的当前模型名与输入/输出 Token 消耗。
  - `sync_usage`：扫描本机会话账单日志并写回成员 Token。
  - `configure_bridge` / `test_bridge`：配置并测试飞书 / Slack Webhook。
- **面板专用工具（`visibility: ["app"]`）**：`app_get_state`、`app_react_message`、`app_open_local`、`app_clear_demo`、`app_delete_task`。

---

## 五、启动与部署方式

### 方式 1：作为独立桌面窗口运行（开箱即用）
```bash
bash /Users/cindy/Desktop/ai-guild-hub/bin/open-window.sh
```
默认监听 `http://127.0.0.1:4826`，优先以 Chrome App 独立窗口打开，每 5 秒自动同步数据。

### 方式 2：作为 Antigravity 原生插件安装
将本目录内容同步到 `~/.gemini/config/plugins/ai-guild-hub/`，Antigravity 自动发现并在左侧导航栏与侧边栏 `+` 菜单中显示 **「AI 战队大厅」**。

### 方式 3：其他 AI 工具接入同一份数据
将以下配置粘贴到 Codex / OpenCode / Grok Bot / OpenBitFun / Cursor / Claude Code 的 MCP 配置中（把 `--data_dir` 指向你希望共享的同一份 `data` 目录即可）：

```json
{
  "mcpServers": {
    "ai-guild-hub": {
      "command": "node",
      "args": [
        "/Users/cindy/Desktop/ai-guild-hub/bin/server.mjs",
        "--data_dir=/Users/cindy/.gemini/config/plugins/ai-guild-hub/data"
      ]
    }
  }
}
```

---

## 六、已知边界与后续可迭代方向

1. **当前已验证项**：
   - MCP stdio 协议（`initialize` / `tools/list` / `resources/read` / `tools/call`）、毕方内核内联注入、双皮肤渲染、独立窗口 HTTP 服务均已通过本地脚本校验。
2. **已知边界**：
   - Token 与模型信息目前支持两种方式更新：① 各 AI 工具调用 `report_usage` 自动上报；② 在角色详情纸页手动修改。尚未做自动解析各家私密日志目录的后台采集器。
   - 点击「↗ 打开工具」依赖本机 `/Applications/` 已安装对应桌面应用（`OpenCode` / `Grok Bot` / `OpenBitFun` / `Today` / `Muse`）。
3. **v0.6.0 已落地**：自动 Token 采集、飞书 / Slack 桥接、咖啡馆 / 篝火皮肤。
4. **后续可继续迭代**：
   - 更细的按日 / 按项目 Token 账单视图；
   - 手机端点审批 Gate 的回调入口（Webhook 入站）；
   - OpenBitFun / Today / Muse / Grok 专属账单解析器（当前主要靠 `report_usage` 或 Claude 映射）。
