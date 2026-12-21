# Windows 部署说明：`codex` 不在 PATH 时如何启动 Codex App Server

## 现象

DSH 模型选择处出现：

```
Codex App Server (local) failed to load: subprocess-local: command "codex" was not found on PATH
```

## 原因

插件的 `executable` 默认值是裸名字 `codex`（`src/index.ts` 的 `Config`），运行时通过
`ctx.subprocess.resolveExecutable()`（`src/adapter.ts` 的 `openConnection`）解析：

- 绝对路径 → 直接校验文件可执行后使用。
- 裸名字 → 按 `childEnv(PATH)` 逐个候选查找（`@deepseek-ai/dsh-subprocess-local`），
  找不到就抛 `subprocess-local: command "codex" was not found on PATH`。
  `scrubbedParentEnv()` 只清理 `KEY|PASSWORD|SECRET|TOKEN` 与 `DSH_*` 变量，
  **PATH 会保留**，所以这不是凭据清理导致的。

部分 Codex 桌面版将 CLI 放在带版本号或哈希的目录中。例如 `C:\Users\<user>\AppData\Local\OpenAI\Codex\bin\<hash>\codex.exe`。可用 PowerShell 列出候选路径，再确认要使用的版本。

```powershell
Get-Command codex -All -ErrorAction SilentlyContinue
Get-ChildItem "$env:LOCALAPPDATA\OpenAI\Codex\bin" -Filter codex.exe -Recurse -File -ErrorAction SilentlyContinue |
  Select-Object FullName, LastWriteTime
```

## 方案 A：指定已验证的绝对路径

在当前 DSH 配置的插件设置中修改 `executable`。以下示例中的路径需要替换为实际路径。

```yaml
- id: codex-app-server-provider
  name: codex-plugin-dsh
  config:
    executable: 'C:\Tools\Codex\codex.exe'
```

要点：

- 单引号包裹，避免 YAML 把 `\` 当转义。
- 改完重启 DSH（或点错误条上的 Retry）重新拉起 App Server。
- **哈希目录会随 Codex 桌面版更新而变化**，更新后重新确认实际路径。

## 方案 B（长期稳定，推荐）

让 `codex` 真正出现在 PATH 上，插件保持默认配置即可：

```powershell
npm i -g @openai/codex
where.exe codex          # 期望 %APPDATA%\npm\codex.cmd
```

- 插件已处理 `.cmd` / `.bat`：Windows 上会用
  `cmd.exe /d /v:off /s /c "%DSH_CODEX_APP_SERVER_EXECUTABLE%" app-server`
  包裹执行，并通过环境变量传路径，避免配置文本进入命令行尾部。
- PATH 变更后必须**重启 DSH 桌面进程**；在终端里能跑不代表已启动的桌面进程能拿到新 PATH。
- Codex 需要已登录（复用 `~/.codex` 的凭据），否则插件会以 `AUTH` 错误提示 `codex login`。

## 排查清单

1. `where.exe codex` —— 在**启动 DSH 的那个环境**里执行，而不是另开的终端。
2. 指定绝对路径时，用 PowerShell 执行 `& 'C:\Tools\Codex\codex.exe' --version`，将示例路径换成配置中的路径。
3. 报 `is not an executable file` → 路径写错或文件被 Codex 升级删除，回到第 2 步。
4. 报 `AUTH` → 先在本机跑 `codex login`。
5. 报 App Server 退出码 → 用同一路径手工执行 `<codex.exe> app-server` 看 stderr。

## 停止工具时 Host 退出

若日志同时出现 `ERR_STREAM_WRITE_AFTER_END` 和 `JsonRpcLineTransport.writeError`，先核对同一回合的工具结果和 `turn/end` 原因。若用户刚刚中止工具，检查当前 DSH profile 的插件链接是否指向刚构建的目录。另一个本地克隆的提交不会改变已加载的插件。

在实际加载的插件源码目录运行以下 PowerShell 命令。首次使用新克隆时先执行 `pnpm install --frozen-lockfile`。

```powershell
pnpm run typecheck
pnpm exec vitest run tests/shutdown.spec.ts
pnpm run build
```

重启对应的 DSH Host 后，启动一个无副作用的长时间任务，点击停止，再发送新消息。确认原回合已中止、新回合能正常响应，并检查是否生成了新的 Host 崩溃日志。

`node test-rpc-crash.mjs` 直接测试本地 SDK，绕过插件的写入保护。旧版 SDK 可能使该独立 Node 进程以退出码 1 结束。可传入另一份协议包的 `lib/index.js` 路径做对照。判断插件是否正确处理关闭时，请以插件回归测试和实际 Host 行为为准。

## 版本兼容性

本仓库的 `engines.dsh` 和 DSH peer 依赖声明为 `>=0.2.3-alpha.4 <0.3.0`。该范围未声明支持 `0.3.0-rc.x`。若插件在启动 CLI 前就被拒绝加载，先核对 Host 版本和插件管理器提示。修改 PATH 无法解决版本不匹配。
