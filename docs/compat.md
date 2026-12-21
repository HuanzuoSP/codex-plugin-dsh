# M5 上游变更与离线兼容矩阵

在独立 CLI 分支合入待测更新并提交，先用 `xmake build-codex-msvc --candidate` 构建。核对构建清单中的提交及可执行文件 SHA-256。使用可信的仓库、旧版本提交和二进制文件。脚本会执行旧提交的测试代码。建议固定同一批输入，在合并前保存 JSON 及对应构建清单。

以下示例从插件根目录运行，适用于本机方案 B 的历史基线。其他机器替换路径。需要 Windows Node 24.22.3、Git、已安装的插件依赖及相邻的 `../bash-ucrt64`。

```bash
export PATH="/c/Users/localhost/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin:$PATH"
node --test tests/compat.mjs
node scripts/compat.mjs \
  D:/codex/codex-cli 4006820137 \
  D:/codex/codex-cli/codex-rs/target/dsh-recovery/x86_64-pc-windows-msvc/release/codex.exe \
  99ce7abec6fdc70c1c91a9079b0fe8ffc6aa9d67849a3f6446043830dd349bf8 \
  D:/codex/dsh-releases/b4-0b2d59458a85 \
  D:/codex/codex.exe \
  2aea8ab15da6f4a106410a15668022d8350e075860b1839cab14ea598e05d53e 0aa30a0
```

位置参数依次为 CLI 仓库、比较起点提交、候选 CLI、候选 SHA-256、上一发布目录、旧 CLI、旧 SHA-256、上一插件的契约提交。第九个参数指定上一发布的 CLI SHA-256，省略时沿用候选值。CLI 起点须为当前提交的祖先。拒绝主分支、游离 HEAD、未提交的 codex-rs 变更，忽略生成的 .xmake 缓存。脚本不联网拉取或合并上游。人工复核 JSON 中六组路径以及未命中分类的改动，尤其是移动或改名的文件。

脚本自动构建独立插件到 `.candidates`，在临时 CODEX_HOME 中运行指定的 RPC 和回环模型测试。每行校验 CLI 前后哈希。任一测试失败、跳过、数量不足或指纹漂移均返回非零。只有退出码为零且顶层 `passed` 为真才通过。第一处失败即停止，未出现的行未执行。

| 行 | 输入与验收条件 |
|---|---|
| current | 新插件与候选 CLI，直接调用、拒写、空目录。M1 要求回执不确定时停止 |
| nested | 同一组合，使用仓库 models.json 的 Astra 嵌套调用 |
| previous | 上一发布的插件与 CLI，使用该版本的两份契约，验证当时的回填行为及策略持久化 |
| legacy-rejection | 新插件与旧 CLI，必须出现工具策略错误，模型请求和标记写入均为零 |
| standalone | 原始 RPC 直接新建与恢复普通线程，同时验证隔离及持久策略约束 |

版本取自 CLI、插件、DSH agent 包和 Bash 预设包。额外校验合成 shell 行的 UCRT64 预设，记录预设源码和插件 lib 摘要。脚本不启动桌面或执行真实 Bash。前一发布可能链接开发依赖，测试进程使用当前项目的 Vitest 与 DSH 测试环境。此结果不能证明独立发布、M1 安全回退或 M4 真实模型长测通过。真实模型验收另行触发。

## 2026-12-21 离线记录

上述命令在 Windows Node 24.22.3 下通过，单元测试 2 项，矩阵按表格顺序分别通过 3、3、5、1、2 项，无跳过。CLI 分支 `dsh/context-window-model-list` 从 `4006820137` 到 `885b88e637` 共 62 个 codex-rs 路径变更，六组分别命中 2、5、3、19、9、0 个，分类可重叠。

| 组合 | CLI | 插件 | DSH agent | Bash 预设 | lib SHA-256 |
|---|---|---|---|---|---|
| 当前隔离构建 | 0.180.0-alpha.2 | 0.1.0 | 0.2.3-alpha.4 | 0.2.0 | `5aa885e9b7151025b9d143bb5db4aa00ef824eb57821afeccaf97af0a190693d` |
| B4 | 0.180.0-alpha.2 | 0.1.0 | 0.2.3-alpha.4 | 0.2.0 | `8246af8373581689a7aa3301df97217fd3aa4fa198cc5b9911b637cad4011afd` |

当前和 B4 使用相同 CLI 指纹，旧 CLI 自报 0.0.0。另以新契约交叉检查 B4，5 项中 4 项通过，恢复用例失败。B4 在收据未确认时继续响应，无法满足 M1 的停止要求。表中 B4 的通过结论仅适用于 `0aa30a0` 的历史契约。
