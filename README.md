# codex-plugin-dsh

中文 | [English](README.en.md)

在 DeepSeek Harness（DSH）中使用本机已登录的 Codex。插件通过本地 App Server 发送模型请求，DSH 负责工具权限、审批、执行和记录。无需在 DSH 中另填 OpenAI API Key。

**安装前请确认 CLI 兼容性。** 本分支要求 Codex App Server 在创建和恢复线程时确认 `toolSourcePolicy` 的 `dynamicOnly` v1 策略及工具目录签名。仅凭 CLI 版本号或能启动 App Server 无法确认兼容。缺少该能力时，插件会停止请求。详见[兼容性验证](docs/compat.md)。

![DSH 与本地 Codex App Server 的连接方式](docs/assets/codex-dsh-hero.png)

## 快速开始

已使用配套桌面整合包的用户可直接跳到第 3 步。单独安装插件不会安装配套 CLI。

### 1. 检查运行环境

- Node.js `^22.19.0 || >=24.0.0`
- DeepSeek Harness `>=0.2.3-alpha.4 <0.3.0`
- 支持上述工具策略的 Codex CLI。请在运行 DSH 的账户和环境中执行以下命令。

```sh
codex --version
codex login status
codex app-server --help
```

如果尚未登录，执行 `codex login`。配置了自定义 `executable` 时，请用同一个可执行文件完成检查和登录。

### 2. 安装到正在使用的配置

以下命令以 Web 版的 `web` 配置为例。使用其他配置时，请替换配置名。

```sh
dsh plugin --profile web add github:HuanzuoSP/codex-plugin-dsh
```

也可以安装本地仓库。先在插件目录运行 `pnpm install --frozen-lockfile`，再执行 `dsh plugin --profile web add /absolute/path/to/codex-plugin-dsh`。

安装后按原方式重启对应的 DSH 实例。Web 用户刷新页面即可。后续更新 GitHub 安装的插件可执行 `dsh plugin --profile web update codex-plugin-dsh`。使用本地链接或整合包时，请按原部署方式更新，并保持插件与 CLI 版本匹配。

### 3. 验证连接

新建会话，在模型选择器的 **Codex App Server (local)** 分组中选择模型。发送一条简短消息，再让模型用已授权的只读工具列出工作区文件。检查 DSH 中的调用和结果是否配对。

| 命令 | 用途 |
| --- | --- |
| `/codex-status` | 查看本会话最近一次 Codex 回合的状态、工具调用与回复数量、上下文窗口及压缩次数。 |
| `/codex-usage` | 查询 Codex 账户限额、重置时间及可用额度，具体字段取决于服务端返回值。 |

两条命令都不会发起模型推理。状态快照随会话对象释放，账户限额查询需要连接 App Server。

## 配置

默认通过 DSH 子进程环境中的 `PATH` 查找 `codex`。如需指定其他 CLI，请修改当前配置的 `cordis.patch.yml` 中已有的插件条目。以下为默认值。

```yaml
- id: codex-app-server-provider
  name: codex-plugin-dsh
  config:
    executable: codex
    env: {}
    modelCacheMs: 30000
    catalogTimeoutMs: 60000
    turnTimeoutMs: 600000
    disposeGraceMs: 3000
    stderrMaxBytes: 16384
    modelPageSize: 100
```

- `executable` 可填绝对路径。Windows 桌面进程可能使用与终端不同的 `PATH`，详见 [Windows 部署与排查](docs/deployment-windows.md)。
- `env` 用于覆盖子进程环境变量。不要把凭据写入提交到仓库的配置文件。
- `turnTimeoutMs` 从回合启动时计时，每次收到匹配的工具结果后重新计时。默认单次等待上限为 10 分钟。

## 工具、图片与上下文

插件只向 Codex 提供当前 DSH 会话获准使用的工具。工具执行仍受所选预设和审批策略约束。支持图片输入的模型可接收 DSH 图片附件。需要生成图片时，请使用已授权的 DSH 工具，插件会拒绝 Codex 原生图片生成。

DSH 保存会话记录，Codex 管理自己的线程和内部压缩。模型、系统指令或工具目录变化时，普通请求可能重建线程并导入可表示的历史。重建无法保留 Codex 私有推理和内部压缩状态，也无法导入助手图片。`/compact` 是否可用取决于 DSH 预设。

## 常见问题

| 现象 | 处理方式 |
| --- | --- |
| 找不到模型或出现工具策略错误 | 检查 DSH 实际启动的 CLI、登录状态和[兼容性要求](docs/compat.md)。能列出模型仍需验证实际对话和工具调用。 |
| `TIMEOUT` | 查看工具是否仍在执行或等待审批。停止回合不会撤销已完成的操作，重试前先核对结果。 |
| `verification-required` 或 `pending verification` | 插件无法确认工具回执，已停止自动恢复。核对 DSH 工具记录和实际文件或外部服务状态，避免重复提交。 |
| `CONTEXT_WINDOW_EXCEEDED` | 若压缩连续失败，在同一工作区新建会话，带上已完成的操作和剩余任务。增大超时时间不会扩大模型窗口。 |

`/codex-status` 中的 `repliesToAdapter` 表示插件收到的回复数量。恢复时，插件会核对原线程中的调用 ID、工具名、参数和结果。`recoveredReceiptVerified` 表示恢复时已通过这项核验。

### 中断答复后提示缺少检查点

如果只中断了文字答复且未保存回放状态，可在原会话发送新消息，让插件从可导入的历史重建线程。如果缺失的是工具调用检查点，或已有状态不兼容，请先核实工具是否执行成功，再决定如何继续。

## 开发

```sh
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm test
node --test tests/stress.spec.mjs
node scripts/build.mjs --candidate
```

`--candidate` 将构建写入独立目录。默认的 `pnpm run build` 会重建 `lib/`，使用本地链接的实例可能受影响。真实模型测试会使用当前 Codex 登录并消耗额度，运行前请查看[测试入口](docs/tool-recovery-plan.md)和[验收记录](docs/stability-roadmap.md)。

[架构与协议](docs/architecture.md) · [并发测试](docs/concurrent.md) · [MIT 许可证](LICENSE)
