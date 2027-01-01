# OpenBitFun 统一 Agent 委派设计

**用户选谁做主 Agent，谁就负责拆任务和汇总结果。** 内置 Agent 可以把工作交给 ACP Agent。用户直接选用的 ACP Agent 也可以派活。受托的 ACP Agent 在获准时还能继续向下委派。每次委派创建一个独立子任务，结果只交给直接父级。

例如用户直接在 Claude Code 会话里说「修复分页兼容问题，让 Codex 补回归测试」。Claude Code 可以自己改接口，同时请 Codex 写测试。若有符合条件的第三个客户端，Codex 可以将旧客户端行为调查交给它。用户仍在最初的 Claude Code 会话里收到结论。

```text
Claude Code（用户直接选择的 ACP 主 Agent）
├── 修改接口，运行集成测试，向用户汇报
└── Codex（ACP 子 Agent）                  ← Claude Code 领取测试结果
    └── Reviewer（另一个 ACP 子 Agent）   ← Codex 领取调查结果
```

主线的 ACP 会话交接（handoff）用于更换当前对话的主 Agent。委派期间主 Agent 保持不变。两个都支持派活和接活的 ACP Agent 可以在不同任务中互换父子角色。若已有一个 Codex 正在工作，另一次派给 Codex 的任务会得到新会话，不会向原会话插话。独立会话隔离对话上下文，文件仍在同一工作区，父级应明确分配写入范围。

## 本地如何使用

如果 Claude Code 和 Codex 在本机已经能用，在 OpenBitFun 的「ACP 客户端」里启用这两个预设，保持允许作为子 Agent，打开本地工作区并新建会话即可。预设使用各自的 ACP 适配器，沿用客户端已有的登录和模型配置。委派仅能选择目标智能体通过 ACP 公布的模型，沿用目标设备上的登录和密钥。

默认自动发现其他已启用且允许接任务的 ACP 客户端。只有需要限制派活范围时才编辑派活方的配置。

| 派活方的配置 | 可委派目标 |
|---|---|
| 省略 `subagent.delegateTo` | 默认发现全部符合权限要求的其他客户端。关闭自身 `subagent.enabled` 后不参与自动互派。 |
| `"delegateTo": ["codex"]` | 只允许 Codex，仍需通过权限检查。可以单独为只做主 Agent 的客户端指定名单。 |
| `"delegateTo": []` | 禁止向外派活。能否接任务仍由 `enabled` 和 `subagent.enabled` 决定。 |

例如，选择 Claude Code，发送「帮我去问问 Codex，让它简单自我介绍下」。有可委派目标时，宿主会在普通请求中提示模型先查目录，通过 OpenBitFun 派活并等待结果，避免改用 shell 启动其他客户端。斜杠命令保持原文。外部 Agent 自行选择工具，只有实际出现 `AgentSpawn` 和 `AgentWait` 并领取结果，才算验证了委派。双方可以在不同会话中互换角色，同一调用链不允许回派祖先。

**运行中的会话**。在 ACP 主会话里输入追问时，停止按钮仍然可用。点「实时引导」或在输入框提交纯文本，会向当前主 Agent 请求 Steer。停止沿用 `session/cancel`，不会冻结进程或提供原地恢复。Steer 不向正在执行的子 Agent 插话。

- [协议实现](../../src/crates/interfaces/acp/src/client/manager/steering.rs) 只在初始化响应声明 `_meta.steering.supported` 时向当前运行中的会话发送 `_session/steering`。通过 `idleBehavior: promptRequired` 避免迟到的追问在提供方另开轮次。仅在收到 `injected` 后发布引导事件，重复提交同一消息 ID 不会重复注入。
- 暂不支持 ACP 排队、附件、切换主 Agent 或斜杠命令的实时引导。拒绝时保留输入草稿。原生 Agent 的排队设置不变。

## 委派时选择模型

在「设置 → ACP 外部智能体」中按智能体设置默认委派模型。默认值保存在提供方的 `subagent.defaultModelId`，不会修改主会话的模型。选择「使用智能体默认模型」可清除配置，即使原模型已经下线也可以清除。

在会话中输入 `@` 并打开 ACP，选择智能体或按回车沿用默认值。点「选模型」或按右方向键可为这次任务选择其他模型。在模型行点「思考强度」或再按一次右方向键，选择该模型提供的档位。直接选模型则沿用其默认强度。左方向键逐级返回。选择菜单显示设备名，输入框和会话列表用短名称。引用保留完整目标、模型 ID 和本次选择的强度。

- 内置主 Agent 调用 `acp__list_models` 列出允许委派的目标、工具名和默认模型，指定 `client` 后只向这一个目标查询模型。用户用文字指定模型或强度时，按目录中的 `device_name` 和智能体名确认目标，再传 `client` 和 `model_id` 查询该模型的 `thought_level.options`。`acp__<client>__prompt` 和 `acp__fleet_prompt` 都接受可选的 `model_id`，指定强度时将档位原值 `value` 作为 `thought_level` 一并传入。
- ACP 主 Agent 先用 `ListAvailableAgents` 发现授权目标，再传 `agent_type` 查询该目标的模型。追加 `model_id` 可查询该模型的思考强度。向 `AgentSpawn` 传入 `model_id` 和可选的 `thought_level` 即可单次指定。模型查询与派发沿用相同的授权和祖先链检查。
- 查询使用独立的临时会话，不发送用户任务。执行时按本次选择、提供方默认值、智能体自身配置的顺序确定模型。宿主在同一个协议锁内检查实时目录、切换模型并发出任务。模型切换后重新核对强度选项。模型或强度不存在、切换未确认时不发送任务。指定模型或设置委派默认值后，任务使用独立会话，审批仍回到发起会话。即使智能体切换后无法选回自定义模型，原会话也不会受到影响。

## 委派入口和权限

- **直接选用 ACP 主 Agent**。需要有效工作区、宿主已接纳的轮次及可用的 MCP 传输。[客户端桥接](../../src/crates/interfaces/acp/src/client/manager/delegation.rs) 为本机进程提供带凭据的回环 HTTP 服务，为 SSH 进程提供 stdio MCP 服务。只有当前轮次可以使用它生成的 `turn_ref`，轮次结束时取消未完成的子任务。
- **内置主 Agent 选用工作区的 ACP**。使用已注册的 `acp__<client>__prompt`。当该客户端有可委派目标时，顶层工具调用使用独立的子会话，等待文本返回。子级可以继续派活一次。[协调器](../../src/crates/assembly/core/src/agentic/coordination/coordinator/external_delegation.rs) 复用已有子任务执行、并发许可和结果存储。根为第 0 层，最多两层子任务。嵌套执行拿不到并发名额会直接失败。
- **内置主 Agent 选用其他设备的 ACP**。在 `@ → ACP` 里选择同账号在线设备上允许委派的智能体。`acp__fleet_prompt` 按引用中的完整标识派发，目标设备在启动前复核权限。文件操作、命令和审批归属发起会话的工作区和轮次。
- **并行执行**。同一批次中的独立 ACP 调用遵循「子智能体批量调度」，与其他子任务共用「子智能体最大并发数」。同一 ACP 协议会话依次处理请求。取消单个调用只撤销该调用的审批和执行。
- **授权**。目标须启用并允许作为子 Agent。只读调用者不能派活，自动批准的目标不可选。`reject_once` 调用方只可使用同为 `reject_once` 的目标。授权针对 ACP 协议请求，外部进程仍须由用户信任。子会话隔离对话，共享工作区。
- **范围**。MCP 目录只列出 ACP 目标。内置 `AgentSpawn` 的统一目录、ACP 调内置、断线重领尚未接入。未引入对子任务的中途插话、同级消息或额外调度器。

## 子任务生命周期

1. 宿主在打开、加载或恢复本地 ACP 会话时检查 HTTP MCP 能力。符合条件的会话共享一个仅监听本机回环地址的服务，每个绑定使用独立的请求头凭据。会话绑定释放时撤销凭据。SSH 工作区通过独立的工作区通道转发 stdio MCP 消息，使用相同的轮次授权和工具实现。
2. 宿主接纳轮次后绑定父会话、轮次和工作区。MCP 回调无需获取父会话执行 prompt 时持有的锁。`ListAvailableAgents` 返回当前可用的 `acp:<client_id>` 以及这一轮的 `turn_ref`。
3. `AgentSpawn` 接受 `turn_ref`、`agent_id`、`agent_type`、`prompt` 和可选的 `model_id`、`thought_level`。宿主在派发和实际启动时检查权限和祖先链。协调器创建独立的后台任务，返回 `bg_task_id`。调用方不能指定父会话、工作区或已有的子会话。
4. `AgentWait` 校验轮次引用和整组任务 ID 的归属后，才从协调器领取结果。单次等待默认 30 秒，范围为 1 到 60 秒。等待超时可以使用相同任务 ID 再次查询。父轮次结束时撤销委派权限并取消未完成的任务。
5. [NSH 子任务卡片](../../src/nsh-ui/src/ui/SubagentCard.tsx) 从子任务类型、已关联会话或历史记录识别 ACP 身份。Codex、Claude Code、OpenCode 和 Antigravity 使用品牌图标。其他 ACP 客户端使用终端图标和所属设备提供的名称，目录中缺失时显示客户端 ID。内置 Agent 保留原有角色形象。

## 运行边界

SSH 工作区复用会话所属设备的配置，在目标环境探测命令。主会话和委派使用相同的 SSH 连接与 POSIX 项目路径。外部进程要继续派活，须支持 ACP 的 stdio MCP 服务，目标环境须提供 Bash、mkfifo 和可写的 /tmp。[SSH 通道](../../src/crates/interfaces/acp/src/client/manager/delegation/ssh.rs) 在私有临时目录内创建管道，无需开放入站端口。子任务目录限于同一目标环境中获准的智能体。内置 DSH、Pi 可以作为主智能体或接收任务，当前适配器无法使用通用 MCP 再委派。

借用其他设备上的智能体时，进程仍在提供方启动。OpenBitFun 项目工具通过会话所属设备读取 SSH 文件、执行命令并处理审批。智能体自带的工具可能直接在提供方执行。远程控制与 Fleet 仍通过会话所属节点的现有命令与事件访问会话。此功能没有新增跨设备委派协议，也不提供 Detached Dispatch 的断线后结果重领保证。

## 验证

[SSH 集成测试](../../src/crates/interfaces/acp/src/client/manager/fleet/tests/project/ssh.rs) 需要仅用于测试的回环 SSH/SFTP 服务、Bash、mkfifo 和 Python 3。设置 `OPENBITFUN_TEST_ACP_SSH_PORT`、`OPENBITFUN_TEST_ACP_SSH_USER`、`OPENBITFUN_TEST_ACP_SSH_PASSWORD` 和 `OPENBITFUN_TEST_ACP_SSH_ROOT`。根目录须为可写的绝对路径。测试自动同意临时项目的工具请求，用测试进程模拟智能体和同账号设备。

```sh
cargo test -p openbitfun-acp --no-default-features --features client,openbitfun-core/git --lib ssh_delegation_roundtrip -- --ignored
```

[委派模型测试](../../src/crates/interfaces/acp/src/client/manager/fleet/tests/models.rs) 可在隔离的测试账号和配置目录中按预设运行。它通过本机和同进程模拟的设备对查询模型。如果智能体提供多个选项，测试会在新的委派会话里切换模型，随后重新打开会话检查默认值，不发送推理任务。

```bash
OBF_TEST_ACP_PRESET=codex \
cargo test --locked -p openbitfun-acp --no-default-features \
  --features client,openbitfun-core/git --lib live_delegation_models -- --ignored --nocapture
```

[真实提供方测试](../../src/crates/interfaces/acp/src/client/manager/delegation/tests.rs) 使用空临时工作区，启动用户指定的 ACP 进程。它会使用已配置的模型并产生调用费用，默认跳过。测试要求最下层工作者生成一个上层事先不知道的单词，逐层核对领取的任务 ID、完成状态和最终回答。

```bash
OBF_TEST_ACP_PARENT=claude-code \
OBF_TEST_ACP_CHILD=codex \
cargo test --locked -p openbitfun-acp --no-default-features \
  --features client,openbitfun-core/git --lib live_acp_delegation -- --ignored --nocapture
```

测试接受内置预设 ID 或适配器的绝对路径，不配置派活名单。交换两个预设可验证反向委派。再设置 `OBF_TEST_ACP_LEAF` 为第三个客户端可验证两层子任务。单独设置 `OBF_TEST_ACP_NATIVE_TOOL=1` 可从内置工具的执行上下文开始，省去顶层模型调用。每个需要派活的 ACP 客户端都须支持 HTTP MCP。

通过 `OBF_TEST_ACP_NATURAL` 可指定自然语言委派请求。加上 `OBF_TEST_ACP_STEER=1` 时，测试会在派发期间向主 Agent 发送一次实时引导，并在同一轮最终回复里检查校验码。
