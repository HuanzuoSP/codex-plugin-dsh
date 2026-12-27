# [Windows][codex-plugin-dsh] 后台批量转换与进度消息重叠时出现 open agent message，整轮中止

## 现象
2026-12-26 22:42:35.738（UTC+8），Desktop 显示“本轮运行失败”。第 1 轮第 73 步，错误码 UNKNOWN。

```text
codex-plugin-dsh: App Server requested a dynamic tool with an open agent message
```

批次只完成了一部分。下一轮等待原后台单元返回 exec cell 10 not found，需要核对已经完成的任务才能继续。观察到一次，未独立复现。

## 环境
- Windows 11 build 26100，Desktop profile
- @deepseek-ai/dsh-desktop-runtime 0.3.0-rc.2（Runtime.getVersion 和安装包 package.json 一致）
- codex-plugin-dsh 0.1.0，本地链接安装，main HEAD bd4035c9334e8a566beeab0cf95e49bbf4dba139，未验证工作树与 HEAD 完全一致
- Codex rollout 元数据 cli_version 0.180.0-alpha.2

## 建议复现步骤
1. 准备约 101 份可正常转换的无敏感数据的 XLS 文件。
2. 在 functions.exec 中用三个异步 worker 循环取下一文件调用 document_convert 转 XLSX。设 yield_time_ms 为 1，批次在后台继续。
3. 同时执行其他只读步骤，短暂 functions.wait 确认后台单元仍在运行。让代理发一条 commentary 进度消息，同时继续派发转换。
4. 记录下一次动态请求与消息的开始、完成事件顺序。可用批次结束后再发消息作为对照。

## 时间线（北京时间，附件为 UTC）
- 22:42:28.949，wait 返回，后台单元仍在运行。
- 22:42:31.930–34.077，Codex rollout 第 149 行记录 AgentMessage。第 148、151、152 行的三个 document_convert 执行区间均与它重叠。
- 22:42:34.704，DSH seq 386 记录第 72 步 document_convert，seq 387 在 35.688 记录结果。
- 22:42:35.701，第 73 步开始。seq 390 在 35.706 记录 block-start（reasoning），35.738 直接 finish/error，中间未见 block-end。该步未落盘 tool/call。
- 22:42:35.740，seq 392 为 turn/end error。22:43:30.986，Codex 记录下一轮 task_started。

## 排查线索
安装插件 src/adapter.ts:687–688（lib/adapter.js:534–535）在 dynamic-tool 分支设置 active.awaiting 后，若 active.blocks.size > 0 则抛出上述错误。src/adapter.ts:714–776 处理 agentMessage 的开始、增量和完成，维护 active.blocks。

建议检查后台动态请求与消息通知进入适配器队列的顺序，以及跨 step 消费时块的生命周期。两侧日志层级不同，缺少原始 RPC 顺序和关联 ID，不能断定是同一消息、完成通知丢失或哪个工具触发异常。

## 期望与回归测试
消息和工具重叠时可有序完成，避免整轮中止、消息截断、重复执行或遗留未响应请求。覆盖消息开始与完成之间插入动态请求、多个后台工具并行完成、取消和超时。检查每个请求仅响应一次，后台结果仍可取回。

## 附件
dsh-events.json 为 session.v4.jsonl.zstd 的 seq 379–392 事件摘要，codex-events.json 为同次 rollout 关键行。省略消息正文、工具参数、结果内容、身份标识和本地路径。未附业务文件或完整日志。
