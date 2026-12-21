# Goal 架构与协议边界

[研究计划](README.md) · [实验矩阵](experiments.md)

**研究已于 2026-12-21 冻结。** [冻结范围与重启条件](README.md)适用于下列提案。

## 当前实现

DSH 的 `packages/goal/goal-round-driver` 负责登记条件、检查事件、处理用户输入和安排下一轮。[插件适配器](../../../src/adapter.ts)设置 `features.goals: false`，将 Goal 工具作为普通动态工具转发。[历史恢复逻辑](../../../src/history.ts)在有待核验结果时检查原线程。Codex App Server 保存模型线程并执行压缩。

需要分别观察三个事实。

1. DSH 记录了 `goal/wait`，说明等待条件已登记。
2. 插件调用 `pending.response.resolve()`，说明本地已交出工具响应。此时无法仅凭本地计数证明服务端已保存结果。
3. 中断恢复时，`assertRecordedToolResult()` 核验原线程的调用与结果。只有匹配的持久记录才能支持这条恢复路径。

正常回合无需为每次工具调用增加一次线程读取。研究重点是第 1 项与第 3 项之间发生异常时的处理。

## G04 后的技术判断

最初设想在插件内增加协议协调层，担心宿主消费唤醒后，回执核验失败会引发自动重试或丢失诊断。[G04 实验](g04.md)复现了这一事件顺序。三组断线实验中，宿主都只消费一次唤醒，插件拒绝恢复后没有新增模型请求，第三次启动仍能读取错误。此时还有 3 轮预算，目标处于 `active + disarmed`。

**保留现有分工，暂缓独立协调层。** 下图实线表示现有执行关系，虚线表示拟议的只读诊断数据流。诊断组件不写等待状态，也不发起续轮。

```mermaid
flowchart LR
    subgraph Host["DSH 宿主"]
        D["Goal Round Driver"] --> A["Agent"]
        D <--> S[("会话事件投影")]
    end
    subgraph Plugin["codex-plugin-dsh"]
        P["Adapter"] --> H["History 原线程核验"]
        O["G06 只读诊断（离线原型）"]
    end
    A <--> P
    P <--> C["Codex App Server"]
    S -.-> O
    P -.-> O
    H -.-> O
```

| 最初提案 | 当前决定 | 理由与约束 |
| --- | --- | --- |
| Goal Context Mapper | 缩小为 G06 只读关联 | 先验证宿主与插件能否通过稳定的调用标识关联。缺失时显示未知，不按时间猜测 |
| Receipt Fence | 保留既有保护 | 允许一次回执交接步骤。中断后沿用原线程核验，避免每次正常调用都额外读线程 |
| Wait Lifecycle | 复用 DSH 调度器 | 宿主拥有等待投影、依赖检查与续轮资格。插件不消费任务通知 |
| Recovery Coordinator | 暂缓独立实现 | 当前断线样本均安全停止。若新用例稳定复现跨层缺陷且单层修复不足，再评估协调接口 |
| Goal Diagnostics | 离线验证完成，界面未开发 | 分开展示等待状态、自动执行资格、最近回合结果与回执核验状态。单看 `goal/wake` 不能判断恢复成功 |

G04 覆盖受控断线与显式恢复。[G05 与 G06](g05-g06.md)补充验证了三个 App Server 强杀时点和工具目录撤销。已消费等待与自动执行授权应独立展示。宿主强杀、再次授权和 GUI 展示仍需单独验证。

## 中断恢复的目标行为

```mermaid
sequenceDiagram
    participant D as DSH
    participant P as 插件
    participant C as App Server
    C->>P: item/tool/call
    P->>D: 调用与 pendingCallId
    D->>D: 登记 goal/wait
    D-->>P: tool/result
    P-->>C: 返回工具响应
    Note over D,C: 注入断线或重启
    D->>D: 重放事件，等待显式恢复
    D->>D: 检查依赖与续轮资格
    D->>P: 获准继续后的请求
    opt 存在待核验的工具结果
        P->>C: thread/resume 读取原线程
        C-->>P: 已记录的调用与结果
        P->>P: 核对线程、调用 ID、名称、参数和结果
    end
    alt 可以继续
        P->>C: turn/start
    else 证据不足或不匹配
        P-->>D: 停止恢复并报告原因
    end
```

图中返回工具响应包含本地交接和传输两个环节。G04 在本地交接后立即关闭连接，验证了宿主写入 `goal/wake` 后插件拒绝恢复的分支。依赖未满足时宿主保持等待。真实用户插话应单独统计。

## 变更归属

- 等待投影、版本判断、通知去重、重启授权和回合准入问题归 DSH seam。
- 工具响应交接、线程绑定、超时分类与核验错误归插件。
- 仅在证明 App Server 缺失必要协议证据时评估 CLI 修改，并先定义旧版本行为。
- 若需要新增持久化字段或事件，先验证旧读取器兼容性及回退隔离方案。默认复用现有事件，不复制第二份等待状态。
