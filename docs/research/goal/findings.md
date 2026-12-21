# Goal 等待与回执研究记录 · 2026-12-21

[计划](README.md) · [实验矩阵](experiments.md) · [可执行参考代码](probe.mjs) · [筛选后的调试日志](verification-2026-12-21.txt)

**首轮结论与后续修订**　首轮仅验证宿主与插件各自的行为。随后 [G04 跨层实验](g04.md)使用真实 `update_goal(wait)` 和 App Server 验证了受控断线、任务完成、重启及显式恢复。三组断线均保留核验错误，未发现重复续轮或任务重复执行。当前[架构判断](architecture.md)保留宿主单一调度器与插件原线程核验。

## 复测范围

| 对象 | 固定版本与输入 | 观察 |
| --- | --- | --- |
| DSH seam | `e38998f21aa0712456f8bdf90286dd6ec76e6dc6`，Windows Node 24.22.3，Vitest 4.1.11 | 事件目录及已知事件类型检查通过。6 文件 176 项通过，两次运行分别为 9.72 秒和 9.18 秒，日志取后一次。包含真实 Xmake 子进程 |
| 插件 | `78684e78b5ed56a6bb41e841daf030eb70377663`，Vitest 4.1.10 | 3 文件 36 项通过，29.63 秒。真实 App Server、回环模型与临时 CODEX_HOME。含 18 项中断恢复、3 项协议测试和 15 项历史测试 |
| 候选 CLI | `codex-cli 0.180.0-alpha.2`，SHA-256 `99ce7abec6fdc70c1c91a9079b0fe8ffc6aa9d67849a3f6446043830dd349bf8` | 使用 M4 候选目录中的 MSVC 二进制。未调用在线模型 |
| 直接源码探针 | 真实等待投影和回执核验函数，合成事件与线程记录 | 匹配样本通过，9 种错配均拒绝。无后台调度器和网络请求 |

日志只保留相关测试名、汇总和合成样本输出。宿主测试与插件测试分别运行，不能按时间戳拼接成一条端到端调用链。

## 问题、原因与处置

### G01　登记等待后为什么还出现第二次请求？

宿主 `packages/goal/goal-round-driver/src/index.ts` 在 `tool/result` 记录 waitId、turn 和下一步 step，`agent/pre-step` 仅允许匹配的 Codex 回执步骤通过一次。对应测试 `tests/goal-round-driver.spec.ts:1385–1406` 刻意让模型重复登记等待。mock 适配器收到 1 次请求，标为 codex-app-server 的模拟适配器收到 2 次，两者均只启动 1 个 Goal 回合。

**处理建议**　分别记录模型端请求、适配器调用、目标准入轮数和回执交接次数。把纯等待起点放在当前回合结束且 Agent 空闲之后。直接禁止第二步可能截断工具回执。此处数字仅代表测试适配器，不能推断网络计费请求数。

### G02　任务先结束、重复通知或过期唤醒会怎样？

宿主 `src/wait.ts` 的 `waitProjection.apply` 按 owner 和 jobId 记录首个终态。`checkWait` 优先查投影，再查当前任务表。测试模拟 30 分钟等待，适配器请求与已启动轮次均为 0；任务结束后再追加 10 次相同通知，只产生 1 条 goal/wake 和 1 次适配器请求。

[探针](probe.mjs)还原了一个边界。任务 a 先失败，另一个会话的同名任务 b 已完成，本会话没有 b 的记录。any 立即满足，all 报缺失 b。随后补入本会话的取消记录，两项均为终态。旧 w1 的唤醒不能清掉 w2。

**处理建议**　保留终态与成功状态的区别。对缺失记录报告明确原因，避免忙轮询。按会话和等待标识排查重复事件，单独核查实际副作用。

### G03　工具已写入，但对端没有可验证回执

[适配器](../../../src/adapter.ts)在工具分派前输出 pendingCallId，收到匹配结果后调用 pending.response.resolve。后者只说明本地交出响应。[恢复函数](../../../src/history.ts)还要求原线程、回合、唯一调用、命名空间、工具名、参数、状态和结果匹配。

[中断测试](../../../tests/recovery-interrupt.spec.ts)使用 append_probe 和文件标记。写入前中断时没有文件。写入后无回执、仅有本地结果时均拒绝自动重放，文件内容仍为单个 x。服务端有匹配记录时可继续。压缩失败路径先验证两次窗口错误，再调整测试配置并恢复，文件仍只有单个 x。只读用例使用 Node 权限限制，不能替代 Windows ACL 沙箱验收。

**处理建议**　证据不足时沿用 pending verification，先核对实际副作用。无需对正常回合同步增加一次线程读取。若发生同类报错，先区分本地交接、服务端持久记录、回合关闭三处事实。旧会话的 600 秒超时仍属[历史推测](../../stability-roadmap.md)，本次未复现当时的终止原因。

### G04　宿主已消费唤醒，但插件拒绝恢复

后续[隔离实测](g04.md)复现了该顺序，三组断线均保留错误且未自动重试。以下为首轮风险分析。宿主在 `src/index.ts` 的 drive 中先写 goal/wake，再安排后续消息。插件可能在收到下一轮请求后才发现回执无法确认。单看 goal/wake 无法证明下一轮成功。

**原定故障注入方案**　固定原线程并让真实模型协议发起等待，在本地交接响应后、服务端结果可验证前断开，随后完成依赖。分别记录 waitId、callId 的脱敏关联、goal/wake、准入轮数、核验结果及后续请求数。若核验失败后仍循环续跑，优先在宿主的失败处理路径停止自动调度并保留诊断。若已有保护生效，只增加回归用例。不得从相邻时间戳猜测调用归属。

## 复现

在已安装依赖的插件仓库根目录使用 Windows Node 24 和 MSYS2 Bash。将 SEAM 指向可信的宿主源码检出目录，WIRE_CODEX_EXE 指向上述候选 CLI 的 Windows 绝对路径。脚本会直接加载本机检出的 TypeScript 源码。

```bash
set -e
: "${SEAM:?set SEAM}" "${WIRE_CODEX_EXE:?set WIRE_CODEX_EXE}"
(
  cd "$SEAM"
  node node_modules/tsx/dist/cli.mjs scripts/gen-persistence-catalog.ts --check
  DSH_TEST_XMAKE=1 node node_modules/vitest/vitest.mjs run packages/goal --reporter=verbose
)
unset WIRE_EXPECT_LEGACY WIRE_MODEL_CATALOG WIRE_MODEL
export WIRE_CODEX_EXE
RUN_CODEX_WIRE=1 node node_modules/vitest/vitest.mjs run tests/recovery-interrupt.spec.ts tests/wire-recovery.spec.ts tests/history.spec.ts --reporter=verbose
node docs/research/goal/probe.mjs "$SEAM"
```

检查汇总中没有 skipped，并确认实际执行了 Xmake、isolated recovery 和 isolated App Server 用例。日志中的耗时仅供复核当次运行。

## 验收边界

E01–E03 有宿主级证据，E04–E07 有分层证据。E08 仅完成诊断问题归类。E09、E10 未执行。本次没有切换桌面、增加持久化事件或更改自动恢复授权。
