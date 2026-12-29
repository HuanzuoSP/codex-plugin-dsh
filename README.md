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
- 当 `job_output` 指定 `wait: true` 时，插件为查询保留请求等待时长（缺省 30 秒，最多按 600 秒计算）加 15 秒的回执处理时间。仅在剩余时间不足时延长，收到匹配回执后恢复常规期限。

## 工具、图片与上下文

插件只向 Codex 提供当前 DSH 会话获准使用的工具。工具执行仍受所选预设和审批策略约束。支持图片输入的模型可接收 DSH 图片附件。需要生成图片时，请使用已授权的 DSH 工具，插件会拒绝 Codex 原生图片生成。

DSH 保存会话记录，Codex 管理自己的线程和内部压缩。模型、系统指令或工具目录变化时，普通请求可能重建线程并导入可表示的历史。技能调用完成后新增工具时，插件会使用更新后的工具目录重建线程，并在继续前导入已完成的调用/结果对。重建无法保留 Codex 私有推理和内部压缩状态，也无法导入助手图片。`/compact` 是否可用取决于 DSH 预设。

## 常见问题

| 现象 | 处理方式 |
| --- | --- |
| 找不到模型或出现工具策略错误 | 检查 DSH 实际启动的 CLI、登录状态和[兼容性要求](docs/compat.md)。能列出模型仍需验证实际对话和工具调用。 |
| `TIMEOUT` | 查看工具是否仍在执行或等待审批。停止回合不会撤销已完成的操作，重试前先核对结果。 |
| `missing-call` | 收到新的用户消息后，插件会检查 DSH 已保存的调用和结果。中断的操作可能已部分生效，恢复轮禁用工具。请核实已完成的步骤，再发送新指令。Bash 中断时请按提示单独发送「跳过中断命令」。 |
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

## 内网 TCP 连接（可选）

默认使用本机 Codex。远程模式通过 TLS 1.3 双向认证转发 App Server 的 JSONL，每条连接启动一个独立进程。两端需要 Node.js，DSH 子进程的 PATH 要能找到 node。远端使用已登录并支持 dynamicOnly 的 Codex 原生可执行文件。

仅向完全信任的机器发放证书。持有客户端证书的一方可以直接调用远端 App Server，权限可能超出 DSH 工具范围。请使用专用低权限账户、专用 CA 和防火墙来源白名单。聊天、工具内容和线程记录会发往远端，远端也能向 DSH 请求调用工具。

1. 请用专用 CA 分别签发服务端证书（serverAuth，SAN 包含服务器 IP）和客户端证书（clientAuth）。两端各自目录放入 PEM 格式的 ca.pem、cert.pem、key.pem。仅本端账户可读本端私钥，CA 私钥离线保存。
2. 在远端插件目录启动服务，按实际情况替换 IP、证书目录和可执行文件路径。只支持 RFC 1918 或回环 IPv4 地址。此端口使用插件自带的 TCP 桥协议。

```powershell
node lib/tcp.js serve 192.168.1.20 7443 D:\certs\server D:\tools\codex.exe
```

3. 在本机 DSH 的 cordis.patch.yml 已有插件条目下合并以下配置。tcpCwd 是远端已存在的工作目录，留空时沿用本机工作区路径。工具仍由本机 DSH 执行，文件不会自动同步。远程模式忽略本地 executable 和 env。

```yaml
- id: codex-app-server-provider
  name: codex-plugin-dsh
  config:
    tcpHost: 192.168.1.20
    tcpPort: 7443
    tcpCertDir: 'D:\certs\client'
    tcpCwd: 'D:\work\codex'
```

4. 重启 DSH 后先用新聊天测试。切换主机前等待工具调用结束。删除 tcpHost 并重启即可恢复本机模式。远程连接失败时不会自动切换到本机。

在插件源码目录执行 `node --test tests/tcp.mjs` 可用临时证书测试回环连接。需要 OpenSSL 和 Codex，可通过 CODEX_BIN 指定可执行文件。

## 普通 TCP 转发（无认证、无加密）

适用于受信任的局域网或 WireGuard 隧道。插件接受私有 IPv4 和回环地址，不检查网卡类型。绑定局域网 IP 后，路由可达且防火墙允许的设备都能连接。请用防火墙仅放行可信设备。任何能连接的客户端都能访问该账户的 App Server 接口，进程之间没有文件或会话隔离。需要加密时使用上面的双向 TLS 或加密隧道。

在已登录 Codex 的设备上，从插件目录运行以下命令，替换为实际监听 IP 和 Codex 可执行文件路径。

```powershell
node lib/tcp.js serve-tcp 192.168.1.20 4500 D:\tools\codex.exe
```

客户端在已有插件条目中配置以下字段，重启 DSH。不要同时配置 tcpHost 或 tcpCertDir。可用 tcpCwd 指定服务端工作目录。客户端需要 Node.js，无需安装 Codex。

```yaml
config:
  tcpRemote: '192.168.1.20:4500'
```

移除 tcpRemote 恢复本机模式。服务端用 Ctrl+C 停止监听。

旧版配置 wireguardRemote 和命令 serve-wg、client-wg 仍可使用。

### Bash 启动脚本

在插件源码仓库根目录运行。默认仅监听 `127.0.0.1:4500`，可通过第三个参数或 `CODEX_BIN` 指定 Codex 可执行文件。

```bash
bash scripts/serve-tcp.sh 192.168.1.20 4500
```

若需监听所有 IPv4 网卡，可用 `bash scripts/serve-tcp.sh 0.0.0.0 4500`。请先用防火墙限制来源。客户端从启动输出中选择可达的实际内网 IP，不能将 `0.0.0.0` 填入 `tcpRemote`。
