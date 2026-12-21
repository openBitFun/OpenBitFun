# AI 圆桌（原 AI Guild Hub）v0.7.0

轻量、零侵入的多 AI 共享任务与本地 Git 验收中心：
- **100% 保留各自原生 Harness**
- **统一任务编号 + 本地目录/Git 分支绑定 + 验收 Gate**
- **四皮肤场景 + 毕方 3D + Token 大屏**
- **一键接入** Cursor / Codex / OpenCode / Claude Code（共享同一 `data`）
- **飞书 / Slack Webhook 战报桥接**

---

## 1. Antigravity
插件目录 `~/.gemini/config/plugins/ai-guild-hub/`，左侧导航 / 侧边栏显示 **「AI 圆桌」**。

## 2. 独立窗口
```bash
bash /Users/cindy/.gemini/config/plugins/ai-guild-hub/bin/open-window.sh
```

## 3. 一键接入其他 AI（推荐）
在圆桌界面点顶部 **「接入」**：
- 查看谁已接入 / 未接入
- 对 Cursor、Codex、OpenCode、Claude Code 点 **一键接入**
- 或 **全部一键接入**
- 写入后请**重启对应应用**

也可用 MCP 工具：
```text
connect_status
connect_client({ "client": "all" })
get_connect_snippet
```

## 4. 手动粘贴（备用）
所有客户端必须指向**同一** `--data_dir`：

```json
{
  "mcpServers": {
    "ai-roundtable": {
      "command": "node",
      "args": [
        "/Users/cindy/.gemini/config/plugins/ai-guild-hub/bin/server.mjs",
        "--data_dir=/Users/cindy/.gemini/config/plugins/ai-guild-hub/data"
      ]
    }
  }
}
```
