# 对话可视化与历史 GenUI

## FlowChat 的原生可视化

桌面和 NSH 手机控制端共用同一套会话视图。visualize 把 OpenUI 程序写入 v2 会话产物，Write 和 Edit 在发布前校验格式。扩展名沿用 .html，正文可以是直接 JSON 或包含 JSON 的 figure。FlowChat 按来源设备、会话、轮次及 URI 读取封存的修订，通过 NSH 控件、Canvas 和 TextView 展示图表、公式、表格和可交互布局。见[编写示例](../../src/crates/assembly/core/builtin_skills/visualize/references/components.md)。

历史 v1 引用和旧声明式图表仍可回放。旧 HTML、HtmlView 和无法准确绘制的图表使用原生视图显示可恢复的文字与数据。读者可以点「重新生成原生图」，在图表所属会话的草稿中追加请求，确认后发送。机器人和旧移动中继通道继续使用工作区文件下载。

## NativeUI 卡片（试验）

`NativeUI` 工具接收一个 TSX 模块，由 `openbitfun-native-ui` 在执行端编译为 NSH 卡片工厂并写入工具结果，阅读端在独立的加固沙箱引擎中运行（只开放 `genui.*` 宿主函数，无网络、文件、剪贴板）。卡片组件库为 `openbitfun/genui`（`src/nsh-ui/genui-kit/kit.tsx`）。NSH 0.7.1 在同一进程中的第二个嵌入引擎绘制位置错误，因此桌面端默认关闭卡片（`OPENBITFUN_NATIVE_UI_CARDS=1` 可开启用于验证），工具不在默认工具集中；无法运行时卡片显示标题、说明和源码。

## 早期 visualize 会话产物

启用内置 `visualize` 技能的会话可以通过普通 Write 生成 HTML。模型在回复里用单独一段 Markdown 链接引用 `openbitfun://current-session/artifacts/visualizations/<slug>.html`，链接文字提供纯文本摘要。组件输入及示例见[技能契约](../../src/crates/assembly/core/builtin_skills/visualize/references/components.md)。

FlowChat 按会话、轮次和子 Agent 身份查找该段文字之前最后一次成功的对应 Write。历史呈现使用工具调用中已记录的 HTML，并对照 Write 结果的 UTF-8 长度；同名文件的后续修改不会改变此前回复。已有 Write 记录可用 bytes_written 校验，新结果另外包含 content_bytes，支持重复写入相同内容时的校验。记录缺失、传输截断或格式未知时保留文字摘要并说明交互不可用。读取记录不需要沿链接打开文件或访问控制端的工作区。无图形渲染的入口可以呈现原有 Markdown。

版本 1 使用惰性 HTML 模板解析声明式 figure，用产品自带的图表运行时呈现已校验的数据，普通 HTML 使用禁用脚本的隔离文档。筛选和所选行属于当前阅读设备的视图偏好，按来源设备、会话、回复和写入记录保存。追问由阅读者加入输入框，阅读者可以修改和发送。旧的 GenerativeUI 工具已退出注册表、智能体默认工具、能力搜索及组件库设置。历史记录保留原有 schema 和组件库版本，直接调用和 CallDeferredTool 的旧消息均按只读方式回放。当前运行时使用通用工具参数事件；旧主机发送或日志中保存的 GenUIStream 仍可解码。打开历史消息不会向模型提交修复请求。

## 旧版 OpenUI 只读回放

旧会话中的 `GenerativeUI` 与 `CallDeferredTool` 记录仍使用原来的工具标识、源码、组件库版本和已保存的状态。FlowChat 遇到这类消息才加载 OpenUI 阅读器；未知版本保留原始内容。历史 HTML、SVG 和嵌入的 HtmlView 提取可恢复的文字。已保存的 YouTube 视频以链接回放，打开消息时不启动第三方播放器。旧展厅、宿主图搜、地名查询、路线查询和 MCP 提供器均已退役。旧控制端向新版 Peer 请求该提供器时收到明确的退役原因。

NSH 使用项目内的 OpenUI Lang 阅读器解析旧记录，包括状态、组件位置参数和动作。组件签名由 scripts/generate-genui-contract.mjs 生成。已保存的卡片操作使用对应会话的输入通道。
