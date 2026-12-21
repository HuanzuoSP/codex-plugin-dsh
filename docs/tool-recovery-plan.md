# 方案 B｜Codex 持久线程与 DSH 工具独占

**方案 B 已通过隔离验收并切换桌面端，用户重启后已复核。** Codex 负责认证、模型推理、线程存储与上下文压缩。DSH 负责会话记录、授权、工具执行和回执。

后续工作见[下一阶段路线计划](stability-roadmap.md)，先处理回合关闭、回执对账和等待期间的无效续轮。

## 执行边界

- 仅 DSH 发起的独占线程应用新策略。独立 Codex CLI 和普通 App Server 客户端保持原有行为。
- 模型发起命令 → 插件转交 DSH → DSH 检查权限 → 当前预设的 `bash-ucrt64` 执行。Shell 由 DSH 预设选择，禁止 Codex 自行调用 PowerShell 或回退到原生 Shell。
- 文件、目标、子代理、MCP、搜索、图片等操作只允许通过当轮获授权的 DSH 工具执行。移除插件中原生图片生成的例外指令。DSH 未提供的能力明确报告不可用。
- 保留现有 `isolatedDynamicTools` 对临时线程、独立函数和环境的约束。现有 `tools.apply_patch` 等逐项开关只作为过渡保护，不能作为独占验收依据。

## 最新候选版验收记录

2026-12-21 使用 Xmake 独立构建，增量任务 bash-b2c00b55a10641ea 成功，耗时 83 分 51 秒。CLI 为 0.180.0-alpha.2，codex.exe 的 SHA-256 为 `99ce7abec6fdc70c1c91a9079b0fe8ffc6aa9d67849a3f6446043830dd349bf8`。插件为 `.candidates/plugin-GAeMkI`。以下结果优先于后文的早期预检记录。

- `node scripts/accept-candidate.mjs` 任务 bash-3bce816afa6d4326 退出码 0。三轮各通过直接模式 5 项、嵌套模式 3 项，覆盖恢复、拒绝原生调用和空目录。CLI、辅助程序及插件主要模块联合指纹保持为 `0b2d59458a85184bcc7ba16e0ff42f7e7047a23628b43e0c5aa1de9027e06bbb`。
- 三组独立 Desktop Host 重启前后线程分别保持为 `01a29752-de2d-71d3-b88f-811506bd377d`、`01a29753-3212-79e0-a43e-fd37d9f5365c`、`01a29753-8582-7662-9f53-8c9f1b227949`。均命中 UCRT64、指定 Bash 和测试工作目录。每组首次写入一次，重启后只读拒写，最终文件仅有一个 x。此项使用回环模型。
- 完整 Electron 桌面测试 bash-3e3f2a6884f3462c 退出码 0。每组用 stage-desktop.mjs 创建独立目录，运行 `node scripts/check-desktop-gui.mjs "<base>"`，经桌面 dsh-app 协议访问隔离探针。三组共六次启动，组内线程分别保持为 `01a29753-c78d-7051-9d33-9252ffdf108b`、`01a29754-01e5-7ed2-9608-9a374b279d35`、`01a29754-3ca0-7c13-a6db-658d6652425b`。均保留前次回执，UCRT64 和只读拒写通过。使用回环模型，未重启用户桌面。
- 真实模型短测通过三次。使用 vitest.candidate.mjs、RUN_CODEX_RECOVERY_LIVE=1 和 RECOVERY_MODEL=gpt-6.3-astra。每次都收到压缩完成事件，重建适配器后沿用线程并成功调用 echo，切换模型后使用新线程且目录签名一致。60 轮长测单独记录。
- 真实工具撤销测试 bash-6b8c6fde85af4b14（RUN_CODEX_TOOL_LIVE=1）三次通过。原线程保留 echo，切换到 changed_echo 后新线程仅执行新调用。
- 桌面关联验收 bash-4d4c85efbad744fe 三组通过。隔离探针订阅 codex-plugin-dsh.tool-turn，各组重启前后线程相同、轮次不同，resumed 从 false 变为 true。每轮模型实际收到 33 个工具，名称集合稳定，插件目录签名 ac87d18140a16cb61b75b31b16c791d48b5c7ec2d64afff8a7af65dbb6832f14，每轮调用和回执各 1，失败 0。desktop-model.spec.mjs 四项通过，包括同数量换名拒绝。
- scripts/desktop-profile.mjs 已在内存中预演正式配置，核对 package.json、pnpm-lock.yaml、cordis.patch.yml、两个链接及新旧 CLI。保留自定义 YAML 标签和混合换行。
- 真实模型长测 `bash-831225d1a5134197` 退出码 0。启用 RUN_CODEX_RECOVERY_LIVE=1、RUN_CODEX_RECOVERY_LONG=1 和 RECOVERY_MODEL=gpt-6.3-astra。用 `node scripts/verify-long-run.mjs /tmp/b4-long.log` 对照持久化记录，线程 `01a29754-4287-77e0-8dee-4b068d5e8fbc` 第 30 轮后发生一次真实压缩，压缩前后各 30 轮 echo 调用与回执配对。第 61 轮切至 gpt-6.2-astra，新线程 `01a2975c-68b5-7690-9c77-e2e100e61a8b`。目录签名保持 `142bb82f6f1de7e1d16246df226e6c45c80824b7713fcd5b028806e85d984232`。
- 2026-12-21 正式切换后，用户重启 DSH。现场进程 PID 11724 的可执行文件来自下述固定发布目录，独立 Codex 进程仍使用原路径。当前 DSH 命令返回 `MSYSTEM=UCRT64`，Bash 为 `D:/codex/msys2-dsh-fresh/usr/bin/bash.exe`。两个插件入口可导入，selectedDefault 为 bash-ucrt64，providerManagedCompaction 为 true。复核发布文件 36/36、state.json 中现用和备份各 6/6 项一致。无需再次 activate。
- 本次回退须先按下文停止请求并退出桌面，在插件目录执行 `node scripts/switch-desktop.mjs rollback "D:/codex/dsh-codex-agent/tmp/seam/dsh-home/.b4-switch-aPWZHd"`。保留会话、检查点和回执。

## 本机固定发布目录

发布目录为 `D:/codex/dsh-releases/b4-0b2d59458a85`。将 DSH_RELEASE_ROOT 指向此目录，DSH_PLUGIN_CANDIDATE 指向其 codex-plugin-dsh，RECOVERY_CODEX_EXE 指向其 dsh-recovery/x86_64-pc-windows-msvc/release/codex.exe。发布目录不受 Xmake 后续构建覆盖。两个插件通过各自的 node_modules 目录链接使用工作区 packages/codex-plugin-dsh 和 packages/bash-ucrt64 中已安装的依赖，移动工作区或变更依赖后需重新验收。

- 发布目录内 36 个文件逐一校验通过，files.json 的 SHA-256 为 `4532cb68bb302adae16c7bc9d3088201f225036519426d0212e2eaab758bc533`。联合指纹与通过长测所用的候选产物一致。
- 任务 bash-0a1b4cde70a9484f 重新执行三组直接、嵌套、Desktop Host 测试，任务 bash-1c9879c8da0c4b32 重新启动三组完整 Electron 桌面，均退出 0。固定路径的 history、desktop-model、tools、instructions、switch-desktop、shutdown 六个测试文件共 94 项通过。
- 预备目录 `D:/codex/dsh-codex-agent/tmp/seam/dsh-home/.b4-switch-aPWZHd`。已解析待切换 YAML，确认两个默认预设字段为 bash-ucrt64，启用 providerManagedCompaction，两个插件链接与清单及两份锁文件一致。此目录含本机私有配置，不上传或提交。

## 桌面切换与回退演练

`tests/switch-desktop.spec.mjs` 在临时 Windows 目录完成三项验证。切换后再回退，两个目录链接恢复原目标，四份文件逐字节还原，测试回执保持不变。准备后修改配置会阻止切换。桌面已有锁时不会改动配置或占用其锁。该测试使用模拟配置和回执，不涉及正式会话。

验收完成后，在插件目录设置 RECOVERY_CODEX_EXE 和 DSH_PLUGIN_CANDIDATE 指向已核验的产物。先固定发布路径，避免后续构建覆盖运行中的 CLI。设置 PROFILE 为正式 desktop 目录。命令中的 STAGE 必须保留为本次 prepare 输出的完整路径。

```bash
STAGE="$(node scripts/switch-desktop.mjs prepare "$PROFILE")" || exit 1
printf '%s\n' "$STAGE"
```

核对路径和产物后执行 `node scripts/switch-desktop.mjs activate "$STAGE"`。脚本沿用桌面 profile 锁，在同一磁盘保留原链接和原文件，依次切换两个插件链接、package.json、pnpm-lock.yaml、node_modules/.pnpm/lock.yaml 和 cordis.patch.yml。失败时按相反顺序撤销已完成的重命名。脚本不会重启桌面进程。保留 STAGE 在本机，目录内的配置可能包含私密信息。

需要回退时先停止新请求，核对待回填结果，退出使用该配置的桌面进程，执行 `node scripts/switch-desktop.mjs rollback "$STAGE"`。若现场文件已经变化，先审查差异，脚本会拒绝覆盖。回退后只新建普通线程，禁止旧客户端打开独占线程。断电等导致交换中途退出时，先保留现场，按 state.json 和 old、next 目录核对逐项归属，勿强制重试或清理会话。

## 实施顺序

### B1　确定协议和失败行为

- [x] 在 `codex-rs/app-server-protocol/src/protocol/v2/thread.rs` 设计新建、恢复和响应字段。插件请求和响应使用 `toolSourcePolicy: { mode: "dynamicOnly", version: 1, catalogSignature: "<SHA-256>" }`，新建时同时传 `ephemeral: false`。CLI 仅在实际应用策略后确认，须将签名与有效目录绑定并持久化，恢复时比对，禁止原样回显请求冒充确认。已通过候选版 RPC 验证。
- [x] 插件先写失败测试。旧 CLI 忽略字段、响应未确认策略、目录签名不符或恢复意外降级时，插件必须在 `turn/start` 前停止并报告原因。合法空目录保持为空。
- [x] 记录策略版本、线程 ID 和目录签名。独占线程恢复时不得放宽策略。旧线程缺少策略证明时，保留原历史，按 B3 的迁移规则处理。

B1 插件验证记录：新增 5 项失败测试，修复前全部失败。修复后 99 项常规测试通过。使用桌面配置的旧 codex.exe 另测 `RUN_CODEX_WIRE=1 WIRE_EXPECT_LEGACY=1`，确认插件拒绝未确认策略的响应，模拟服务收到零次模型请求且无写入。旧普通检查点重建，无法证明策略版本的待回填结果拒绝重放。仅修改源码与测试，未发布到 lib。候选 CLI 正向验收必须取消 WIRE_EXPECT_LEGACY。

### B2　Codex CLI 统一限制工具来源

2026-12-21 在 codex-rs 执行 `xmake test-dsh-policy` 通过 36 项筛选测试（App Server 15、Core 14、History 3、Protocol 3、Rollout 1），任务 bash-098a38072f254b24 退出码为 0。首次调试测试在 Windows 发生 STATUS_STACK_OVERFLOW，已仅对测试任务设置 RUST_MIN_STACK=16777216。验证了运行中拒绝策略替换、嵌套目录签名、固定目录拒绝动态更新和历史声明注入、压缩与继承目录读取及旧隔离规则。发布版进程结果见最新记录。

候选源码已接入启动、冷恢复、已加载线程校验和 rollout 元数据。直接模式合并同名 DSH 命名空间，CodeModeOnly 从限定目录生成包装器。DSH 持久线程在初始化和刷新时均禁用命令钩子。新增 `persistent_tool_policy_requires_matching_history_and_catalog`、`loaded_resume_rejects_policy_change` 等回归用例，筛选测试结果见上。

- [x] 修改 `app-server/src/request_processors/thread_processor.rs`、`core/src/thread_manager.rs` 和 `core/src/session/session.rs`。让工具来源独立于临时隔离模式，在首次建表和恢复建表前应用相同限制，支持 DSH 命名空间。禁止直接删除现有隔离检查。
- [x] 在 `core/src/tools/spec_plan.rs` 限制注册与分派。检查直接工具、嵌套执行、延迟发现、宿主工具及扩展入口。若模型需要执行包装器，只允许访问授权的 DSH 工具。禁止原生执行器作为备用路径。
- [x] 在 `core/src/session/inject.rs` 和目录更新路径保护策略。普通消息和历史回执可恢复，历史工具声明、搜索结果及压缩后的旧目录不得增加权限。用伪造的原生调用验证分派拒绝且无副作用。

### B3　插件恢复和中断对账

插件将 `pendingCallId` 仅写入工具步骤检查点。恢复时核对该步骤与紧随的 DSH 回执，拒绝借用上一条普通回复的检查点。分派前检查当前轮和可见历史中的重复调用 ID。旧检查点没有调用归属证明时，禁止自动回填。Node 24.22.3 下类型检查通过，含旧版 CLI 拒绝测试共 105 项通过，4 项实时测试跳过。新增模拟场景覆盖调用 ID 错配、无回执、无检查点和重复分派。候选版已通过进程中断回填测试，重复 ID 检查无法识别换用新 ID 的语义相同操作。

- [x] 在 `src/adapter.ts`、`src/app-server.ts` 检查协议能力与实际生效策略。新建传入 DSH 动态目录，恢复核对目录和授权。保留 Codex 原生压缩，不额外开启第二套自动压缩。
- [x] 在 `src/tools.ts`、`src/history.ts` 校验工具别名、会话归属、策略版本、模型、系统指令和目录签名。兼容时复用线程，普通不兼容时最多重建一次。无法无损导入的内容显式报告，禁止静默丢弃。
- [x] 若存在待回填结果，先按会话、线程、调用 ID 对账。已完成只回填，不重复执行。执行结果未知时停止自动重试，保留现场。不得把旧调用交给新线程重放。
- [x] 按线程和轮次关联插件目录、CLI 最终声明及 DSH 回执。只记数量、签名、通道和错误类型，不记录命令、正文或凭据。保留续轮诊断。

### B4　独立构建、验收和切换

加强回环模型校验后，缺失 CLI 用例在三套临时配置中分别执行新建和恢复，六次均为 missing=true、observations=[]、count=0，标记文件不存在。探针区分无请求、目录不符与回执数量错误，检查恢复后的当前调用 ID。候选插件 Vitest 共 108 项通过（包括三项探针测试和旧版 CLI 拒绝测试），4 项实时测试跳过。这些结果不代表候选 CLI 正向验收。

缺失 CLI 实测通过。使用 `node scripts/stage-desktop.mjs --missing-cli` 生成不存在的候选路径，然后运行 `node --experimental-transform-types scripts/check-desktop-host.mjs <base> --missing-cli`。真实 DSH Agent 首次创建和宿主重启后恢复均报告指定 codex.exe 不可执行，本地模型请求与工具回执均为零，工作区无标记文件。正向测试需重新生成独立目录，去掉创建参数，检查命令改用 `--session`，要求恢复后原线程 ID、历史回执、UCRT64、工作目录和只读拒写全部符合预期。每次使用新目录以免覆盖已有模型配置。

隔离宿主重启预检通过。更新后的 stage-desktop.mjs 生成了带只读探针的 `%TEMP%\dsh-b4-FScjdY`。设好 DSH_SEAM_ROOT 后用 Node 24.22.3 执行 `node --experimental-transform-types scripts/check-desktop-host.mjs <base>` 三次。通过桌面自带 Electron 的 Node 模式启动打包的 Desktop Host，三组共六次启动均验证认证首页 HTTP 200、默认 bash-ucrt64 无加载错误、codex-app-server 已注册、正常关闭获确认。首次预检中 Host 打印了临时登录 URL，进程已退出，后两组已屏蔽子进程标准输出。未启动图形主窗口，未验证真实会话跨重启续用，不能据此认定桌面验收完成。

桌面隔离准备采用 `scripts/stage-desktop.mjs`，读取 DSH_PLUGIN_CANDIDATE、RECOVERY_CODEX_EXE、DSH_SEAM_ROOT、DSH_MSYS_ROOT。首次目录为 `%TEMP%\dsh-b4-ce38cT`，DSH_HOME 指向其 home，Electron 启动参数使用独立的 `--user-data-dir=<base>\browser`，CODEX_HOME 指向其 codex。未复制用户凭据。候选 CLI 尚未产出时仅允许准备配置。已针对 seam 的 standard.patch.yml 核对 bash-ucrt64 组合，排除 PowerShell 和 DSH 压缩。Bash 单元测试 29 项通过。

原桌面 selectedDefault 为 codex，原 Bash 链接指向工作区根下 dsh-bash-ucrt64。候选链接指向 packages/bash-ucrt64 并显式设置 providerManagedCompaction，默认关闭。切换和回退均需成套处理两个链接、原预设选择、CLI 路径与配置，不能仅替换一个 lib。隔离测试尚需启动并重启桌面，确认真实执行和会话恢复。

以下为早期构建记录，最终部署状态见文首。

隔离构建使用 `xmake build-codex-msvc --candidate`，目标目录为 `codex-rs/target/dsh-recovery`。首次编译任务为 `bash-121aed6fa7ad4df7`。构建期间源码仍有更新，首次完成后需再增量构建并核对最终产物。桌面配置未切换。

Node 24.22.3 下 `tsc --noEmit` 通过，启用旧版拒绝测试后 Vitest 101 项通过、4 项实时测试跳过。另一次运行遇到 Windows Job runner 提前退出，未进入策略校验。压缩探针已改为携带目录签名并校验恢复返回的线程和策略，尚待候选版实测。

- [x] 使用 Xmake 将候选 CLI 构建到独立目录，直接核对候选文件路径、版本及协议响应。先在隔离 DSH 配置验证，再切换桌面端。不得覆盖正在使用的 CLI。
- [x] 隔离验收通过后已部署。旧版 CLI、插件和配置成套保留。回退时保留会话、检查点和工具回执，禁止用普通策略继续独占线程。

## 方案 B 验收条件

| 场景 | 通过标准 |
|---|---|
| 工具独占 | 对比实际声明与当轮授权目录。直接和嵌套模式都不能调用原生工具。新增模拟原生工具也不能自动混入 |
| Bash 与权限 | DSH 回执确认 `MSYSTEM=UCRT64`、`pwd` 和预设 Bash 路径。只读拒写，可写目录中断恢复仅写一次 |
| 持久性 | 同配置下压缩、App Server 重启、DSH 桌面重启后原线程 ID 保持，真实工具调用成功 |
| 策略变更 | 模型切换、撤销工具、旧线程迁移、空目录及旧 CLI 均按 B1/B3 处理，无权限扩大 |
| 长任务 | 每个恢复场景重复三次。在同一受控流程完成至少 60 轮并触发真实压缩。区分无工具、未调用、执行失败 |
| 兼容性 | 普通 Codex 客户端行为不变，现有临时隔离测试仍通过。记录实测版本、命令、结果和未验收项 |

## 测试入口

离线组合验收使用 `node scripts/accept-candidate.mjs`。预先设置 DSH_PLUGIN_CANDIDATE、RECOVERY_CODEX_EXE、DSH_SEAM_ROOT、DSH_MSYS_ROOT 和 WIRE_MODEL_CATALOG。脚本核验候选路径，并在每组完成后复核 CLI、三个辅助程序和插件主要模块的联合指纹。三组均覆盖原始 App Server RPC、直接及 Astra 嵌套工具、隔离桌面宿主会话恢复。另行执行真实模型压缩测试。已验证脚本拒绝普通安装路径，旧版 CLI 在 tests/policy-rpc.spec.mjs 中通过普通持久线程及显式隔离兼容性基线。候选版组合结果见最新记录。

插件隔离构建与验收使用以下命令。每次生成新的目录，后续 Vitest 命令均可附加 `--config vitest.candidate.mjs` 直接测编译后的 JS。请在同一 Bash 会话保留变量。

```bash
DSH_PLUGIN_CANDIDATE="$(node scripts/build.mjs --candidate)" || exit 1
export DSH_PLUGIN_CANDIDATE
node node_modules/vitest/vitest.mjs run --config vitest.candidate.mjs
```

首个候选 `.candidates/plugin-GAeMkI` 入口导入成功，`lib/adapter.js` SHA-256 为 `3cb2783ccd4f982377185980a108f458fe382e745b2a58bddf7ebaf127f86d7b`。桌面 lib 文件校验值未变。候选插件搭配旧 CLI 拒绝用例共 105 项通过，4 项实时测试跳过。误选桌面 lib 时测试配置拒绝启动。该目录依赖插件项目的 node_modules，仅用于本机隔离验收。

Windows 权限实测可在插件目录运行以下命令。脚本只给新建的临时工作区配置写权限，退出时清理。使用 DSH 的 Windows ACL 后端及 bash-ucrt64 插件的环境和命名空间提供器。

```bash
DSH_SEAM_ROOT=D:/codex/dsh-codex-agent/vendor/deepseek-harness-seam \
DSH_MSYS_ROOT=D:/codex/msys2-dsh-fresh node scripts/check-ucrt64.mjs
```

三次独立运行均通过。每次实测只读拒写、工作区允许写、恢复只读拒写，外部文件始终不存在，内部标记最终恰好为一个 x。子进程返回 UCRT64，私有命名空间标志为 1，工作目录与临时目录匹配，Bash 路径为 `D:\codex\msys2-dsh-fresh\usr\bin\bash.exe`。bash-ucrt64 的 28 项单元测试通过。该记录只覆盖权限后端与 Bash，尚未覆盖候选 CLI 到桌面 DSH 的完整调用。

在插件目录使用 Windows 原生 Node，确保目标 codex.exe 在 PATH 中。实机测试仅使用独立测试配置。

```bash
node node_modules/typescript/bin/tsc --noEmit
node node_modules/vitest/vitest.mjs run
RUN_CODEX_WIRE=1 node node_modules/vitest/vitest.mjs run tests/wire-recovery.spec.ts
RUN_CODEX_TOOL_LIVE=1 node node_modules/vitest/vitest.mjs run tests/live.spec.ts
RUN_CODEX_RECOVERY_LIVE=1 node node_modules/vitest/vitest.mjs run tests/live.spec.ts
RUN_CODEX_RECOVERY_LIVE=1 RUN_CODEX_RECOVERY_LONG=1 node node_modules/vitest/vitest.mjs run tests/live.spec.ts
```

协议测试用 `WIRE_CODEX_EXE` 指向候选文件。嵌套模式另设 `WIRE_MODEL=gpt-6.3-astra` 和 `WIRE_MODEL_CATALOG` 为本机模型目录文件绝对路径。候选版需取消 `WIRE_EXPECT_LEGACY`，分别运行回执恢复、原生调用拒绝和空目录测试。拒绝用例同时检查模型收到的反馈及临时目录中无意外写入。

实机测试设置 `RECOVERY_CODEX_EXE` 为候选文件绝对路径，可用 `RECOVERY_MODEL` 指定首个模型。长测每轮重建适配器，第 30 轮等待真实压缩完成，第 60 轮前后核对同一线程，第 61 轮切换模型后要求新线程。该测试使用 echo 回执，桌面重启和 UCRT64 实际执行需单独验收。测试入口已通过类型检查，候选版结果待记录。

## 迁移前基线与证据

以下记录来自原恢复方案，不计为方案 B 验收通过。原独立构建任务已停止，桌面 CLI 未替换。

2026-12-21 的 04:17 线程创建记录有 35 个 DSH 工具，随后 40 次执行使用内置通道。最后一次调用后有 53 次任务启动，其中 45 次是目标续轮。创建记录不能证明每轮模型实际收到了哪些工具。

基线为 DSH fab71627dc、插件 b012be9、CLI 0d2e2b7a3e，工作区另有未提交改动。桌面配置链接到本插件的 lib，CLI 为 0.180.0-alpha.2。

1. [x] 复现请求差异。tests/shutdown.spec.ts 覆盖普通恢复与待回填工具结果。修复前 1 项失败，50 项通过。
2. [x] 在 src/adapter.ts 统一新建与恢复的模型、目录、权限、指令和隔离配置。仅新建时发送 dynamicTools 和 ephemeral。已同步 lib/adapter.js。类型检查通过，常规测试 91 项通过，3 项实机测试默认跳过。

- Windows 运行器已定位测试进程失败。Windows Node 22.13.1 的 `import.meta.main` 为 undefined，依赖的 runner.js 第 430 行跳过 IPC 入口，无选择器时以 0 退出。Node 24.22.3 能进入入口，无选择器时按设计以 127 退出。保持清理检查不变。测试夹具补齐 agents.get。新 Node 进程可导入 lib/adapter.js，仍需核对桌面端实际加载版本。
- 检查点恢复已验证部分路径。Codex CLI 0.180.0-alpha.2 真实 echo 测试连续三次通过。同目录恢复的线程 ID 相同，切换到 changed_echo 后线程 ID 变化且新工具返回正确结果。没有据此判断所有模型都能看到工具。
- 续轮诊断已加入驱动源码。配置 diagnoseMissingTools 默认为开启，设为 false 可关闭。连续三次无工具调用且重复报告缺工具时，仅记录一次请求头工具数。该数量不能证明 CLI 最终发送的工具数。驱动测试 65 项通过，包含三组各 60 轮的脚本响应。测试保留轮次上限。尚未部署至桌面包。
- 真实恢复测试连续三次通过。每次用新测试线程执行 echo，调用 thread/compact/start 并核实完成事件，销毁并重建适配器。原线程 ID 保持且 echo 成功，模型由 gpt-6.3-astra 切换到 gpt-6.2-astra 后新线程也成功。三份原线程记录均有 compacted 事件。
- 当前 DSH 的 pwd、读取本计划、查询目标各成功三次。独立 Node 进程通过桌面配置的包链接加载了 lib/index.mjs。尚未重启用户桌面进程。
- 新增 Node diagnostics_channel 通道 `codex-plugin-dsh.tool-turn`。仅在订阅时为成功结束的回合发送线程 ID、轮次 ID、恢复标志、目录签名、工具数、本轮动态调用数与失败数。empty-catalog、no-call、tool-error 三项故障注入测试通过。常规测试共 94 项通过，4 项实机用例默认跳过。该通道未覆盖 CLI 内置调用或中断回合。

- `tests/wire-recovery.spec.ts` 使用独立临时 CODEX_HOME、真实 App Server 和回环模拟模型服务。首次调用后写入一次标记并销毁适配器，第二进程回填同一结果。直接模式首次和恢复均仅暴露 dsh.append_probe。CLI 还会补一条取消结果，测试分别核对文件内容和持久化 saved 回执次数。
- 普通工具模式与常规测试共 95 项通过。DSH 文件沙箱只读相关 6 项通过。显式隔离对持久线程返回 requires a fresh ephemeral thread，故保留原恢复路径。
- Astra 模型目录下解析 additional_tools 中的嵌套声明。旧 CLI 在两轮均额外暴露 apply_patch，exec_command 仅出现在说明示例中。已在 CLI 源码增加 tools.apply_patch 配置，默认保持原行为，插件显式关闭。
