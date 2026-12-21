# codex-plugin-dsh

中文 | [English](https://github.com/wingoo/codex-plugin-dsh/blob/main/README.en.md)

![Codex App Server 与 DeepSeek Harness 的本地 provider 架构](docs/assets/codex-dsh-hero.png)

在 DeepSeek Harness 里直接使用你本机已经登录的 Codex，无需在 DSH 中配置 OpenAI API Key。安装并重启后，现有模型选择器中会出现 **Codex App Server (local)**，选择模型即可开始对话。

会话和工具调用仍由 DSH 管理，现有 DSH 插件与工具可以照常使用；模型请求通过本地 Codex App Server 连接当前 Codex 账户。插件也支持图片输入，并能把 Codex 原生图片生成结果直接回写到 DSH 对话。

## 快速安装：直接让 DSH 完成

如果当前 DSH 会话具有完整的宿主机权限，把下面这段话直接发给它：

```text
请将 github:wingoo/codex-plugin-dsh 安装到当前 DSH 的 web profile，不要修改 DeepSeek Harness 源码。

1. 检查本机是否已经安装符合插件要求的 Codex CLI；如果尚未安装或版本过旧，请先按照 OpenAI 官方方式安装或升级。
2. 运行 codex login status 检查登录状态。如果尚未登录，请让我在运行 DSH 的主机终端执行 codex login；等我完成浏览器登录并回复“已登录”后再继续。
3. 确认 codex app-server --help 可以正常运行。
4. 安装插件，并通过 dsh --profile web --dump-config 确认 codex-app-server-provider 已加载。
5. 沿用当前 DSH Web 服务原来的启动方式完成重启，不要在同一端口启动第二个实例。重启前提醒我连接会暂时中断。
6. 服务恢复后提醒我刷新页面，并在现有模型选择器中选择 Codex App Server (local)。

如果无法可靠判断原来的启动方式，不要猜测或结束无关进程，直接告诉我应该执行的重启命令。
```

这会修改 DSH profile 并在宿主机上运行插件代码，请先确认仓库来源。重启期间当前连接会暂时中断，服务恢复后刷新页面即可。

## 通过命令行安装

```sh
dsh plugin --profile web add github:wingoo/codex-plugin-dsh
```

如果从 DeepSeek Harness 源码仓库运行：

```sh
pnpm dsh plugin --profile web add github:wingoo/codex-plugin-dsh
```

正式版本发布前，可以锁定已验证的 commit，让安装结果保持一致：

```sh
dsh plugin --profile web add github:wingoo/codex-plugin-dsh#<commit-sha>
```

## 安装本地 checkout

```sh
dsh plugin --profile web add /absolute/path/to/codex-plugin-dsh
```

从 DeepSeek Harness 源码仓库运行时：

```sh
pnpm dsh plugin --profile web add /absolute/path/to/codex-plugin-dsh
```

## 安装后使用

沿用原来的启动方式重启 DSH Web 服务，不要在同一端口启动第二个实例。服务恢复后刷新浏览器，在输入框下方打开现有模型选择器，然后从 **Codex App Server (local)** 分组中选择模型。

空白工作区会话最初使用当前默认模型；发送第一条消息前也可以先切换到 Codex。

输入 `/codex-usage` 可直接查看 Codex 账户的限额、重置时间和 credits。窗口时长以服务端返回值为准，缺失时显示主窗口或次窗口。仅在服务端明确返回时显示套餐内用量是否可用。该命令通过 Codex App Server 的 `account/rateLimits/read` 读取账户数据，不会发起模型推理，也不会读取或保存认证凭据。结果以会话中的命令响应显示。

## 更新已安装插件：直接让 DSH 完成

已经安装过插件时不需要先卸载。把下面这段话发给具有完整宿主机权限的 DSH 会话：

```text
请把当前 DSH web profile 中已经安装的 codex-plugin-dsh 更新到 GitHub main 的最新版本，不要修改 DeepSeek Harness 源码，也不要先卸载插件。

1. 先运行 command -v dsh，确认当前环境能否直接调用 dsh。
2. 如果可以，运行 dsh plugin --profile web update codex-plugin-dsh；如果没有全局 dsh 命令且当前服务通过 npx 启动，改用 npx --yes @deepseek-ai/dsh plugin --profile web update codex-plugin-dsh。
3. 检查 ~/.dsh/profiles/web/pnpm-lock.yaml，确认 codex-plugin-dsh 的 GitHub tarball commit 已更新；同时运行 dsh --profile web --dump-config（npx 启动时使用对应的 npx 命令）确认 codex-app-server-provider 仍然存在。
4. 更新成功后，沿用当前 Web 服务原来的启动方式重启，不要在同一端口启动第二个实例。重启前提醒我连接会暂时中断。
5. 服务恢复后提醒我刷新页面，并新建一个会话测试 Codex 模型。

如果更新命令被 sandbox 拒绝，请只为这个更新操作请求所需权限；如果无法可靠判断原来的启动方式，不要猜测或结束无关进程，直接告诉我应该执行的重启命令。
```

更新会刷新 GitHub 依赖所解析的 commit，同时保留 web profile 中已有的插件 bundle 配置。

### 通过终端更新

已经安装全局 `dsh` 命令：

```sh
dsh plugin --profile web update codex-plugin-dsh
```

通过 `npx` 运行 DSH：

```sh
npx --yes @deepseek-ai/dsh plugin --profile web update codex-plugin-dsh
```

从 DeepSeek Harness 源码仓库运行：

```sh
pnpm dsh plugin --profile web update codex-plugin-dsh
```

更新完成后必须重启原有 DSH Web 服务，正在运行的进程不会自动加载磁盘上的新插件代码。

## 环境要求

- Node.js `^22.19.0` 或 `>=24`
- DeepSeek Harness `>=0.2.3-alpha.4 <0.3.0`
- 本地 Codex CLI `>=0.147.0`
- 已通过 `codex login` 登录的 Codex 账户

### 准备 Codex CLI

本插件使用宿主机上的 Codex CLI，不会代为下载、升级或登录。按照 [OpenAI Codex CLI](https://github.com/openai/codex) 的安装方式准备本机运行时：

```sh
npm install -g @openai/codex
codex login
```

确认运行 DSH 的环境能够找到 Codex，并且 App Server 可用：

```sh
codex --version
codex app-server --help
```

Codex CLI 自己管理账户认证和产品设置；插件不读取或保存 API Key，也不要求把 OpenAI API Key 填入 DSH。

## 当前状态

插件已适配 DeepSeek Harness `0.2.3-alpha.4` 的消息、工具调用和 replay-state API。此版本已通过类型检查、生产构建和入口模块加载验证；Windows 上的真实 App Server 对话仍需在目标 DSH 主机上复核。

Codex App Server 通过 DSH subprocess 启动。Windows 批处理 shim 及真实 Codex 回合需要在目标 Windows 主机上验证；安装本地 checkout 时，先在插件目录运行 `pnpm install`，确保运行时依赖（包括 `@deepseek-ai/schemastery`）已安装。

Windows 下找不到 `codex` 时，请查看 [Windows 部署与排查](docs/deployment-windows.md)。

## 配置

安装后会使用安全默认值自动启用。profile 可以在自己的 `cordis.patch.yml` 中覆盖已插入的插件行：

```yaml
- id: codex-app-server-provider
  config:
    executable: codex
    env: {}
    modelCacheMs: 30000
    catalogTimeoutMs: 60000
    # 启动后计时，每次接收匹配的工具结果后重新计时。单次等待超时仍会中断。
    turnTimeoutMs: 600000
    disposeGraceMs: 3000
    stderrMaxBytes: 16384
    modelPageSize: 100
```

`executable` 由 DSH 在 subprocess provider 的执行环境中解析，因此如果未来使用远程或沙箱 subprocess provider，Codex 也必须安装在同一个执行环境中。`env` 是显式子进程环境覆盖，不要把凭证写进已提交的 profile。

## 模型目录与用量

DSH 选择器使用预设 ID。插件准备请求时会同时记下 Codex 的实际模型名和能力，途中刷新目录不会改变这次请求。多个会话可共享一次目录查询，取消其中一个不会中断其他查询。

- **图片输入**：旧目录省略 `inputModalities` 时按 Codex 默认值支持文字和图片。若明确列出仅文字，则不启用图片。
- **上下文容量**：插件读取 `model/list` 返回的正整数 `contextWindow`。字段缺失或为 `null` 时容量未知。该值不会启用 DSH 压缩。
- **Token 统计**：输入、缓存读取和缓存写入分别统计，推理已包含在输出中。插件报告最近一次模型调用。Codex 可能在工具完成后才发送用量，因此多步回合可能漏计中间调用。查看账户限额请用 `/codex-usage`。

## 运行行为

首次使用 Codex 时，插件会创建 thread 并导入可表示的 DSH 历史。后续普通请求先检查历史，找到可用检查点后，新进程通过 `thread/resume` 加载原 thread，再调用 `turn/start`。如果检查点属于其他会话、系统配置或模型签名不匹配、工具目录签名缺失或变化，或检查点后还有待导入的历史，插件会用当前工具目录重建 thread。重建无法保留 Codex 私有推理和内部压缩状态，遇到无法导入的助手图片会报错。中断答复未保存回放状态时，下一条用户输入会触发重建，详见下方“停止工具调用与重试”。

- DSH Agent Loop 不会固定调用某个 HTTP API。它使用当前会话选中的 provider／model 调用 DSH LLM service；选择 Codex 后，请求路由到本插件，再通过 stdio 交给本地 Codex App Server。DSH 默认模型只影响尚未显式选择模型的新会话，不是 Codex 路由的第二个上游。
- DSH 会照常完成系统提示和工具组装。插件只接收本次请求的 `options.tools`，不会再次枚举全局工具，因此 preset、scope、allow／deny 和 code mode 的结果不会被绕过或重复。
- 对于 Codex 保留名（如 `mcp` 和 `mcp__*`）、超过 128 个字符或含 ASCII 字母、数字、下划线和连字符以外字符的工具名，插件生成别名。DSH 仍按原名执行和记录。工具参数必须是 JSON 对象，否则插件在执行前报告 `INVALID_TOOL_ARGUMENTS`。
- App Server 请求 `dsh` namespace 中的动态工具时，插件先返回普通 DSH `tool-call`。DSH Agent Loop 负责权限、调度、执行和 `tool/call`／`tool/result` 日志；下一步 Provider 调用再把结果送回仍在运行的同一个 App Server turn。插件不会自己再执行一遍工具。
- DSH 工具产生的图片结果会作为动态工具图片输出返回给 Codex；`additionalContexts` 会通过 `turn/steer` 进入同一个 turn，而不是被错误拼进工具结果。
- App Server 持久历史保留动态工具目录；新进程通过 `thread/resume` 恢复 thread 和目录，不重复发送定义。恢复待提交的工具结果时，若会话、系统配置、模型或已记录的工具目录不匹配，插件会停止恢复。旧检查点未记录工具目录时可恢复结果，下次普通请求会重建线程。
- DSH 会话的工作区会成为 App Server thread 的工作目录，App Server 使用只读 sandbox 和 `on-request` approval。Codex 自带 shell、文件修改、Web、MCP、Apps、Plugins、view-image 和 multi-agent 能力仍会被关闭或拒绝；若 App Server 发出 MCP 工具审批请求，插件会将其交给当前 DSH Agent 的审批服务，DSH 策略为 `never` 时会直接拒绝且不弹窗。
- Codex 原生 imagegen 是有意保留的例外，它由 App Server 直接完成，不进入 DSH 工具循环。
- DSH 图片附件会先由 attachment service 校验，再以内联 data URL 传给 App Server；不依赖双方共享本地文件路径。
- App Server 完成的图片生成结果会保存为 DSH 图片附件，并作为 assistant 图片显示在原有对话中。能否调用图片生成工具取决于当前 Codex 账户、模型和 App Server 能力，不要求在 DSH 中另配 OpenAI API Key。
- 成功回合会把 App Server thread、turn 和工具目录签名写入 DSH 模型 replay state；相同系统配置和工具目录下的后续回合直接复用该 thread。
- 若 App Server 进程在 DSH 工具已完成、Codex 回合尚未完成时退出，插件会从 `Session.deriveMessages()` 的持久化对话中按工具调用 ID 找到已完成结果，先用 `thread/resume` 加载持久 thread，再用同一 thread 的 `turn/start.toolOutput` 恢复；不会重跑 DSH 工具，也不会要求用户重新输入原请求。插件在每次工具调用时保存线程检查点，首轮尚无最终回答时也可恢复。恢复要求原线程仍可加载，且同一 DSH 会话末尾的工具结果紧跟单次 Codex 工具调用，结果和来源的调用 ID 均须匹配。
- 会话从其他 DSH provider 切换到 Codex 时，已完成的文本、用户图片和工具历史会通过 App Server `thread/inject_items` 方法导入。
- App Server 进程由 DSH subprocess service 管理；一个进程可以跨越同一 DSH turn 的多个工具 step，回合、会话或插件生命周期结束时会按进程树终止。

## 会话历史与上下文压缩

DSH Session transcript 和 Codex App Server thread 是两份不同的状态。插件将 Codex thread/turn checkpoint 写入 DSH 模型 replay state，以便后续恢复同一个 Codex thread；但 DSH 对话记录并不等于 Codex 实际发送给模型的完整上下文，也不会显示 Codex 内部压缩后的内容。

在采用此整合包提供的 `codex` Agent preset 时，DSH `compaction-basic` 和 `command-compact` 未加载。因此 DSH 不会为该 preset 执行自动摘要/压缩，也不会提供 `/compact` 命令。输入 `/compact` 显示命令不存在是预期行为。Codex thread 的上下文管理和内部压缩由 Codex CLI/App Server 负责。

排查时按状态归属查看：

- **Codex 实际上下文或内部压缩**：检查对应 Codex thread/App Server 状态；DSH 的压缩事件不能证明 Codex thread 已压缩。
- **DSH 是否运行了摘要压缩**：查看该 DSH Session 的事件记录。`compaction/start` 表示尝试开始，`compaction/summary` 表示生成了摘要，`compaction/end` 表示尝试结束；结束事件上的 `error` 表示失败。Codex preset 正常情况下不应产生这些事件。
- **当前使用的 preset**：确认新 Session 创建时选择的是 `codex`。模型选择和 Agent preset 是独立选项，切换到 Codex 模型不会自动改变 preset。

Session 事件日志可能以压缩的 JSONL 文件保存，普通文本搜索工具无法直接检索；可使用 DSH 的会话事件查看能力，或先解压对应日志再搜索上述事件类型。

## 停止工具调用与重试

在工具执行或等待审批时点击停止，插件会关闭当前 App Server 连接，取消待处理的审批，并丢弃迟到的 RPC 响应。已执行的工具操作不会自动回滚。再次发起请求前，请先检查工具结果，避免重复执行。

插件将识别出的内容拒绝标记为 `CONTENT_REFUSED`。DSH 默认不会重试这类错误。若出现 `the current Codex turn has no user input`，请先查看同一回合中首次失败的原因；若 DSH 规范历史中已有匹配的 Codex 动态工具调用和工具结果，插件会自动恢复该回合。

### 中断答复后提示缺少检查点

> codex-plugin-dsh: a prior Codex response has no compatible App Server checkpoint; start a new session

**恢复工作**。加载修复版插件后，在原 DSH 会话发送下一条请求即可。如果中断答复没有 `source.replayState`，插件会新建 Codex thread，导入可表示的历史（含已显示的文字和工具结果），再发送新输入。导入不会重新执行工具。已完成的操作不会回滚，请核对结果后再决定是否重做。

**仍然报错时**，检查 `assistant/message` 事件。文字输出期间停止可能留下 `data.interrupted: true`，回放状态位于 `data.message.source.replayState`。若非工具答复带有格式不兼容的状态，或缺少状态且没有新用户输入，插件仍会停止恢复。可在同一工作目录新建 DSH 会话，说明已完成的操作和剩余任务。

## 已知限制

- 恢复工具结果时，如果旧进程退出前已经接收结果，插件无法保证结果只提交一次。重试前请检查 DSH 工具日志，尤其是写入文件或调用外部服务的操作。

- 插件拒绝普通表单和标记为 `codex_requires_user_input` 的 MCP 请求，即使表单字段为空；`item/tool/requestUserInput` 仅桥接 Codex MCP 工具审批问题，其他交互问题会明确失败。审批是否弹窗由当前 DSH Agent 的审批策略与授权 UI 决定。
- 其他 provider 产生的 reasoning block 属于 provider 私有状态，切换或重建 Codex thread 时会跳过，不会当作用户可见回答导入；普通回答和工具历史仍会保留。assistant 图片目前无法导入 App Server，因此遇到这类历史时仍会明确失败。
- App Server 无法兑现的配置字段（`temperature`、`maxTokens`、`stop`）会被拒绝，不会被静默忽略。

所有权和协议细节见 [docs/architecture.md](docs/architecture.md)。

## 开发

```sh
pnpm install
pnpm run typecheck
pnpm test
pnpm run build
RUN_CODEX_LIVE=1 pnpm run test:live
RUN_CODEX_TOOL_LIVE=1 pnpm run test:live
RUN_CODEX_IMAGE_LIVE=1 pnpm run test:live
```

三条 live 测试分别验证真实图片输入、DSH 动态工具的暂停／续跑／steer／目录继承与更新，以及图片生成和 PNG 回写。它们都会使用宿主机现有的 Codex 登录；图片生成测试只应在确实需要验证该能力时执行。

## License

MIT
