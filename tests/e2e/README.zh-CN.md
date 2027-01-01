[English](README.md) | **中文**

# OpenBitFun 桌面测试

在仓库根目录运行命令，按改动涉及的行为选择套件。

| 套件 | 前置条件和入口 | 验证内容 |
|---|---|---|
| 无头 UI | 安装工作区依赖，将项目指定版本的 `nsh` CLI 加入 `PATH`，运行 `pnpm run e2e:ui`。 | 在模拟宿主中运行共享 TSX 应用，检查交互、渲染状态和命令参数。 |
| 原生冒烟 | 需要 Node 22+、桌面会话和同一版本的运行器、后端库与 UI 包。先运行 `pnpm run desktop-nsh:build`，再运行 `pnpm run e2e:smoke:debug`。 | 启动真实桌面运行器，本机 OBP owner 客户端通过回环连接检查后端响应和 NSH shell 调用。 |
| 打包冒烟 | 需要 Node 22+、Git、桌面会话和当前平台的应用包。运行 `pnpm run e2e:smoke:packaged`。 | 使用打包资源执行本机冒烟测试，并验证包内搜索服务。 |

无头 UI 覆盖 `src/nsh-ui/App.test.tsx` 和 `src/nsh-ui/test` 下的套件。
`simulated-host-contracts.test.tsx` 使用模拟后端数据和 Web 播放器的 `host.js`，
`native-host.test.tsx` 在模拟协议通道上驱动原生连接层与 shell。
CI 也会用 `nsh test tests/e2e/native/copy-focus` 单独检查复制后的鼠标选区和键盘输入模式。
它模拟 macOS、Windows 和 Linux 输入，仅断言选区状态与输入模式。
原生焦点环的实际绘制效果和系统剪贴板内容需在真机上确认。

## 原生冒烟命令

`native/smoke.mjs` 只使用 Node 内置模块。按构建配置运行时，运行器与后端库应位于
`target/<profile>`，UI 包应位于 `target/desktop-nsh/nsh` 或 `nsh-release`。
测试打包构建时，按平台运行 `pnpm run desktop-nsh:package:mac`、`:windows` 或 `:linux`。

```bash
pnpm run e2e:smoke                    # 默认使用 release-fast
pnpm run e2e:smoke:debug              # debug
pnpm run e2e:smoke:packaged           # target/desktop-nsh 下当前平台的应用包
node tests/e2e/native/smoke.mjs --app /path/to/OpenBitFun.app --keep-profile
node tests/e2e/native/smoke.mjs --help
```

`--app` 接受已打包的可执行文件或 macOS 应用包。按构建配置启动时，
用 `--profile debug|desktop-dev|release-fast|release` 选择配置，可用 `--nsh-app-dir` 指定 UI 包。
`--timeout` 设置启动超时，单位为毫秒。

## 冒烟测试检查的内容

1. 应用在隔离的临时配置下启动。owner token 和后端数据目录的真实路径都必须在临时目录内。
   OBP `hello` 握手检查协议 1、owner 权限、后端版本、实例 ID 和能力数组。
2. 后端返回应用版本、平台和架构。远程桌面探测在没有启动采集会话的情况下检查能力和设备策略。
   关闭不存在的查看器必须返回 `closed: false`。`--packaged` 要求 RustDesk 辅助进程可用。
   使用 `--app` 或按构建配置运行时，允许探测结果说明不支持的原因。
3. 新配置默认显示输入框的权限模式开关。分别写入 `false` 和 `true` 后，
   配置和权限页数据必须一致。
4. 临时工作区按预期路径打开并出现在已打开列表中，最近工作区路径均位于临时目录内。
   新建会话在删除后从列表消失。可用终端列表非空，终端集成脚本位于临时目录内。
5. 打包运行（`--packaged` 或 `--app`）还会创建含一个提交的 Git 工作树并开启工作区搜索。
   首次搜索必须返回元数据和命中结果，允许已有索引。调用 `search_build_index` 后，
   必须取得带 `indexed*` 后端标识的命中结果。
6. 托盘初始化等待 NSH shell 就绪，后端将未读数设为 2 后清零。
   `quit_app` 必须使进程以退出码 0 结束并删除 owner token。

默认情况下，失败时测试会结束应用，输出 `app.log` 和运行器日志的末尾内容。
可用 `--keep-profile` 保留临时文件供排查。

## 覆盖边界

默认回环冒烟检查本机命令，不点击 UI、不检查像素、不启动远程桌面会话，也不访问模型服务。
模拟手机或对端无法证明真实设备可以连通。验证远程工作区、浏览器、手机或 IM 控制、
多设备路由和 Detached Dispatch 时，应通过目标连接方式运行对应客户端和宿主，
并单独记录设备、版本及观察结果。

扩展冒烟测试见[测试指南](E2E-TESTING-GUIDE.zh-CN.md)。
