# 目标尚在等待时，子代理消息启动新轮次

2026-12-22 · 第 165 轮 · [Goal 研究归档](README.md) · [离线条件测试](wait-relay-turn165.test.mjs)

第 165 轮的 Bash 在 DSH 中成功返回。9 毫秒后宿主以 `blocked` 结束本轮，插件失去了通过下一次流请求交付结果的机会。随后三次恢复均在第一步报错。

```text
codex-plugin-dsh: tool receipt pending verification, refusing automatic replay
```

与 [G05 故障注入](g05-g06.md)相比，本例新增了一个触发路径。等待跨轮保留，允许交付工具结果的临时状态却在新轮开始时清空。无需主动断开连接，等待驱动就能在工具返回后拒绝下一步。离线验证覆盖这个判断，尚未复现完整的 App Server 生命周期。

## 脱敏时间线

时间为北京时间，序号来自 DSH。两份原始日志与现场包清单的 SHA-256 相符。省略会话标识、调用标识、消息正文、参数及工具输出。

| 事件序号 | 观测 |
| --- | --- |
| 17212–17219 | 第 164 轮登记等待工作流完成。第 19 步进入，本轮正常结束。 |
| 17220–17226 | 首条子代理 relay 启动第 165 轮。第二条 relay 在第一步期间排入下一步。 |
| 17230–17237 | 工作流已完成。第一步返回 job_output，第二条 relay 随第二步进入并被消费。 |
| 17239–17244 | 04:16:40.923 记录 Bash 成功结果，04:16:40.932 记录 blocked。两者之间没有第三步。 |
| 17245–17254 | 04:16:40.980 写入 goal/wake，距 blocked 48 毫秒。第 166 轮核验失败。 |
| 17255–17272 | 显式恢复和用户新消息分别启动第 167、168 轮，仍报同一错误。 |

同一 Codex 线程中，紧邻故障前的七次工具调用各能检索到一次内层 ID。故障调用的内层 ID 未检出，外层 exec 的调用 ID 只出现一次，未见配对输出。该快照中仅第 165 轮以 blocked 结束。磁盘记录不能替代当时的 `thread/resume` 返回对象，无法确定核验函数最先失败的条件。

## 为什么第二步能进入，第三步被拒绝

1. 安装包 `goal-round-driver/lib/index.js` 第 74–83、464–466 行显示，直接用户输入或匹配的唤醒可解除等待。relay 不解除等待。新轮开始会清空 registeredWait、waitReceipt 和 receiptSpent。
2. 第 497–502、538–554 行要求本轮登记的等待与当前等待匹配，才为工具结果生成下一步许可。第二步有排队消息，可以进入。第三步没有新消息，也没有匹配许可，此时工作流虽已完成，goal/wake 尚未写入。
3. 本地 deepseek-harness-seam `e38998f2` 的 `packages/core/agent-loop/src/agent.ts` 第 337 行将 pre-step 拒绝记为 blocked。插件 `0.1.0 / m4-51477b0dd921` 在 adapter.js 第 433–448 行通过下一次流调用交付结果。index.mjs 第 67–71 行监听 turn/end，adapter.js 第 856–865、822–833 行关闭连接并清除活动轮次。
4. adapter.js 第 734–741 行在新 turn/start 前调用 history.js 的 assertRecordedToolResult。宿主已有成功记录，恢复端无法确认匹配时，继续阻止自动重放可以避免重复副作用。

## 验证与后续验收

现场离线测试提取安装包中的清理、许可生成及 pre-step 条件，按日志顺序执行，假定目标可驱动且版本匹配。驱动文件 SHA-256 为 `24f595414721449b66f089ac90a032743d71db423054a100548f20711d1fba01`。归档附带独立的简化模型，从插件根目录运行以下命令即可复核判断，不需要原始会话。

```sh
node --test docs/research/goal/wait-relay-turn165.test.mjs
```

| 条件 | 164/19 | 165/2 | 165/3 | 额外预测 |
| --- | --- | --- | --- | --- |
| 现场顺序 | 放行 | 放行 | 拒绝 | — |
| 假设工作流完成时立即解除等待 | 放行 | 放行 | 放行 | — |
| 仅补发一次第三步许可 | 放行 | 放行 | 放行 | 若继续调用工具且没有新消息，第四步仍被拒绝 |

后两行是对照假设。判定待处理消息时须扣除已消费的 relay，否则会错误地预测第三步放行。

建议先用隔离 Host 和真实 App Server 固化该顺序，覆盖连续工具、直接用户打断、重启和重复副作用。评估等待期间延后消费 relay 是否会阻塞依赖任务。若保留即时投递，应验证每次已提交结果在关闭前都能交付，Codex 端恰有一条匹配完成记录，恢复后未重复执行。保留原线程核验。初次补证时未改变运行时或启动 G07–G09。

## 宿主修复与验证

2026-12-22 解冻后，在 deepseek-harness-seam 的 packages/goal/goal-round-driver 中修改 src/index.ts 和 tests/goal-round-driver.spec.ts。保留 relay 即时投递。若当前轮继承等待，每次提交工具结果都能为紧接着的一步生成许可。只有 Codex 且等待 ID、轮次和步号均匹配才可在没有新输入时消费。当前轮主动登记等待时仍受单次许可限制，防止反复 wait。原线程核验逻辑未变。

真实 AgentLoop 配合脚本模型、两个 relay、本地任务和 get_goal 工具。旧版首轮为 blocked，修复后 Codex 分支两轮均 completed，三个工具结果逐个进入后继请求，goal/wake 在首轮结束后仅出现一次。mock 对照仍在第二个工具后停止。上面的离线模型保留故障基线，不用于断言新版已修复。

在宿主仓库根目录运行 `DSH_TEST_XMAKE=1 vitest run packages/goal/goal-round-driver/tests/goal-round-driver.spec.ts`，80 项通过，含真实 Xmake 任务。包级 TypeScript 编译和 tsdown 构建通过。源码阶段的验证范围止于宿主测试。此次修改不会补写历史缺失回执。

## 候选包验证与部署状态

2026-12-22 使用 Windows Node 24.22.3、独立 DesktopHostProcess、真实 Codex App Server 和本地 Responses 模型。候选包只变更 goal-round-driver 的活动入口，驱动 SHA-256 为 `b97751b450777423bd52ff074dafe781e5bd22fce41cac91c116f62443cb7926`。候选 ASAR SHA-256 为 `bac4916f36d4c2101c643f6c5af2530f5727d719176b54dfab3d1464b9380b9e`。

普通 Codex 等待、独立宿主两次启动恢复分别通过。双 relay 首次测试的第二条消息在第三个工具返回后才入队，观察期内未见唤醒。改为观察到第二轮第一步已启动后投递并完成工作流，三轮均 completed。宿主 seq 33 工作完成，36、43、48 工具返回，56 回合正常结束，57 唤醒一次。Codex 磁盘线程内 wait-1 和 relay-3 至 relay-5 各有一条成功的 DynamicToolCall 完成记录和一条 function_call_output。测试使用直接动态工具调用，未覆盖历史外层 exec 封装及旧会话修复。

2026-12-22 北京时间 04:33:37，deploy.log 记录换包成功。当前桌面进程于 04:33:53 启动。正式路径 app.asar 的 SHA-256 与上述候选包一致，活动驱动条目通过完整性校验，与修复版构建产物逐字节一致。重启后以正式包路径启动隔离宿主，复测双 relay 场景，三轮均在同一线程完成，四条回执均成功，目标唤醒一次，未出现孤立回执。原包备份位于 dsh-codex-agent/tmp/relay165/app.asar.before-relay165。未改动独立 m4 发布目录。
