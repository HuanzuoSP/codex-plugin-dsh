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

而 Codex **桌面版（MSIX）** 的 CLI 位于带哈希的版本目录里，不加入 PATH：

- `C:\Users\localhost\AppData\Local\OpenAI\Codex\bin\<hash>\codex.exe`
- 该路径记录在 `~/.codex/config.toml` 的 `CODEX_CLI_PATH`
- `WindowsApps` 里只有 `codex-core-command-runner.exe`、`codex-chrome-native-host.exe` 之类别名，
  没有 `codex.exe`

## 方案 A（当前采用，立刻可用）

在 profile patch 中给插件写死绝对路径。profile patch 位于
`%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml`：

```yaml
- id: codex-app-server-provider
  name: codex-plugin-dsh
  config:
    executable: 'C:\Users\localhost\AppData\Local\OpenAI\Codex\bin\79f2a96ec42073e9\codex.exe'
```

要点：

- 单引号包裹，避免 YAML 把 `\` 当转义。
- 改完重启 DSH（或点错误条上的 Retry）重新拉起 App Server。
- **哈希目录会随 Codex 桌面版更新而变化**，更新后重新读取
  `~/.codex/config.toml` 的 `CODEX_CLI_PATH` 再更新此处。

## 方案 B（长期稳定，推荐）

让 `codex` 真正出现在 PATH 上，插件保持默认配置即可：

```powershell
npm i -g @openai/codex
where codex          # 期望 %APPDATA%\npm\codex.cmd
```

- 插件已处理 `.cmd` / `.bat`：Windows 上会用
  `cmd.exe /d /v:off /s /c "%DSH_CODEX_APP_SERVER_EXECUTABLE%" app-server`
  包裹执行，并通过环境变量传路径，避免配置文本进入命令行尾部。
- PATH 变更后必须**重启 DSH 桌面进程**；在终端里能跑不代表已启动的桌面进程能拿到新 PATH。
- Codex 需要已登录（复用 `~/.codex` 的凭据），否则插件会以 `AUTH` 错误提示 `codex login`。

### 方案 B 的替代：自定位包装脚本

不想装 npm 全局包时，可建一个稳定目录（如 `%LOCALAPPDATA%\dsh-bin`）并加入用户 PATH，
放入 `codex.cmd`，按修改时间取最新的桌面版二进制，桌面版升级后不会失效：

```bat
@echo off
setlocal
for /f "delims=" %%F in ('dir /b /s /o-d "%LOCALAPPDATA%\OpenAI\Codex\bin\codex.exe" 2^>nul') do (
  "%%F" %*
  exit /b %ERRORLEVEL%
)
```

## 排查清单

1. `where codex` —— 在**启动 DSH 的那个环境**里执行，而不是另开的终端。
2. 若已有 `~/.codex/config.toml`，比对 `CODEX_CLI_PATH` 与 `executable` 是否指向同一个 `codex.exe`。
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

## 已知遗留项

`package.json` 的 `engines.dsh` 仍是 `>=0.2.3-alpha.4 <0.3.0`，peerDependencies 也锁在 0.2.x，
而当前 DSH 运行时为 `0.3.0-rc.1`。本地以 `link:` 方式安装时该检查被跳过，但正式版本收紧后会被拒绝加载，
发版前需要把 engines 与 peer 区间提升到目标 DSH 版本。
