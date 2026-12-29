# codex-plugin-dsh

[中文](README.md) | English

Use your existing Codex login in DeepSeek Harness (DSH). The plugin sends model requests through a local Codex App Server. DSH handles tool permissions, approvals, execution, and logging. You do not need to enter an OpenAI API key in DSH.

**Check CLI compatibility before installing.** This branch requires the App Server to confirm the `dynamicOnly` v1 policy and tool catalog signature in `toolSourcePolicy` when starting and resuming threads. The CLI version and a successful App Server launch alone cannot establish compatibility. The plugin stops the request if the server cannot confirm the policy. See the [compatibility matrix](docs/compat.md).

![DSH and the local Codex App Server](docs/assets/codex-dsh-hero.png)

## Quick start

If you use a desktop bundle that already includes the plugin and matching CLI, skip to step 3. Installing the plugin alone does not install the CLI.

### 1. Check your environment

- Node.js `^22.19.0 || >=24.0.0`
- DeepSeek Harness `>=0.2.3-alpha.4 <0.3.0`
- A Codex CLI that supports the policy above. Run these checks under the account and environment that run DSH.

```sh
codex --version
codex login status
codex app-server --help
```

Run `codex login` if needed. If you set a custom `executable`, use that binary for both checks and login.

### 2. Install into the active profile

These examples use the `web` profile. Substitute your actual profile name if it differs.

```sh
dsh plugin --profile web add github:HuanzuoSP/codex-plugin-dsh
```

For a local checkout, run `pnpm install --frozen-lockfile` in the plugin directory, then run `dsh plugin --profile web add /absolute/path/to/codex-plugin-dsh`.

Restart the same DSH instance using its usual launch method. Refresh the browser if you use the web interface. To update a GitHub installation, run `dsh plugin --profile web update codex-plugin-dsh`. For a linked checkout or desktop bundle, use the original deployment method and keep the plugin and CLI compatible.

### 3. Verify the connection

Start a session and choose a model under **Codex App Server (local)**. Send a short message, then ask the model to list workspace files using an authorized read-only tool. Check that DSH shows a matching tool call and result.

| Command | Purpose |
| --- | --- |
| `/codex-status` | Inspect the latest Codex turn in this session, including state, tool calls, replies, context window, and compactions. |
| `/codex-usage` | Check account limits, reset times, and credits when the server reports them. |

Neither command runs model inference. The status snapshot lasts for the lifetime of the session object. The account query requires an App Server connection.

## Configuration

By default, DSH looks up `codex` on the subprocess environment’s `PATH`. To select another CLI, edit the existing plugin entry in the active profile’s `cordis.patch.yml`. The defaults are shown below.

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

- `executable` accepts an absolute path. On Windows, the desktop process may have a different `PATH` from your terminal. See the [Windows deployment guide](docs/deployment-windows.md).
- `env` overrides child process environment variables. Keep credentials out of version-controlled configuration files.
- `turnTimeoutMs` starts at turn setup and resets after each matching tool result. The default limit for a single wait is 10 minutes.
- For `job_output` with `wait: true`, the adapter reserves the requested wait (default 30 seconds, capped at 600 seconds) plus 15 seconds for receipt processing. It only extends a shorter remaining deadline. A matching receipt restores the normal timeout.

## Tools, images, and context

Codex receives only the tools available to the current DSH session. The selected preset and approval policy govern execution. Models with image input can receive DSH image attachments. Use an authorized DSH tool to generate images. The plugin rejects native Codex image generation.

DSH stores the session transcript. Codex manages its own thread and internal compaction. Changes to the model, system instructions, or tool catalog can cause an ordinary request to rebuild the thread from supported history. When a skill adds tools after its call completes, the plugin rebuilds the thread with the updated catalog and imports the completed call/result pair before continuing. A rebuild cannot preserve private reasoning or internal compaction state, and importing assistant images is unsupported. The DSH preset determines whether `/compact` is available.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Missing models or tool policy error | Check the CLI that DSH actually launches, its login, and the [compatibility requirements](docs/compat.md). Test a conversation and a tool call even if model discovery succeeds. |
| `TIMEOUT` | Check for a running tool or pending approval. Stopping a turn leaves completed actions in place. Check the outcome before retrying. |
| `verification-required` or `pending verification` | Recovery stopped because the plugin could not verify a tool receipt. Check DSH records and the affected files or external service before repeating an action. |
| `CONTEXT_WINDOW_EXCEEDED` | If compaction repeatedly fails, start a session in the same workspace with a summary of completed actions and remaining work. Increasing the timeout cannot expand the model window. |

In `/codex-status`, `repliesToAdapter` counts replies received by the plugin. During recovery, the plugin checks the call ID, tool name, arguments, and result against the original thread. The `recoveredReceiptVerified` flag records a successful check.

### Missing checkpoint after an interrupted reply

If a text reply stopped before replay state was saved, send a new message in the same session to rebuild the thread from supported history. If a tool checkpoint is missing or stored state is incompatible, verify what the tool actually did before continuing.

## Development

```sh
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm test
node --test tests/stress.spec.mjs
node scripts/build.mjs --candidate
```

The `--candidate` build uses a separate directory. The default `pnpm run build` replaces `lib/`, which may affect linked installations. Live tests use the current Codex login and consume quota. Review the [test instructions](docs/tool-recovery-plan.md) and [acceptance results](docs/stability-roadmap.md) before running them.

[Architecture and protocol](docs/architecture.md) · [Concurrency tests](docs/concurrent.md) · [MIT license](LICENSE)
