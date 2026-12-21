# codex-plugin-dsh

[中文](https://github.com/wingoo/codex-plugin-dsh/blob/main/README.md) | English

![Local Codex App Server provider architecture for DeepSeek Harness](docs/assets/codex-dsh-hero.png)

Use the Codex account already signed in on your computer directly from DeepSeek Harness. No OpenAI API key needs to be configured in DSH. After installing the plugin and restarting DSH, select a model from **Codex App Server (local)** in the existing model selector and start chatting.

DSH continues to own the conversation and tool execution, so the existing DSH plugin and tool ecosystem remains available. Model requests reach the current Codex account through the local Codex App Server. The plugin also supports image input and writes native Codex image-generation results back into the DSH conversation.

## Quick install through DSH

In a DSH session with full host permissions, send this prompt:

```text
Install github:wingoo/codex-plugin-dsh into the current DSH web profile without modifying DeepSeek Harness source.

1. Check whether a Codex CLI version that satisfies the plugin requirements is installed. If it is missing or outdated, install or upgrade it using the official OpenAI method.
2. Run codex login status. If Codex is not signed in, ask me to run codex login in a terminal on the DSH host. Wait until I complete the browser flow and reply "signed in" before continuing.
3. Confirm that codex app-server --help succeeds.
4. Install the plugin and use dsh --profile web --dump-config to confirm that codex-app-server-provider is loaded.
5. Restart the current DSH Web service using its original launch method without starting a second instance on the same port. Before restarting, tell me that the connection will be interrupted.
6. When the service returns, tell me to refresh the page and select Codex App Server (local) in the existing model selector.

If the original launch method cannot be determined reliably, do not guess or terminate unrelated processes. Give me the exact restart command instead.
```

This modifies the DSH profile and executes plugin code on the host, so verify the repository source first. The active connection will briefly drop during the restart; refresh the page after the service returns.

## Install from the command line

```sh
dsh plugin --profile web add github:wingoo/codex-plugin-dsh
```

When running DeepSeek Harness from its source checkout:

```sh
pnpm dsh plugin --profile web add github:wingoo/codex-plugin-dsh
```

Before a versioned release exists, pin a tested commit for a reproducible installation:

```sh
dsh plugin --profile web add github:wingoo/codex-plugin-dsh#<commit-sha>
```

## Install a local checkout

```sh
dsh plugin --profile web add /absolute/path/to/codex-plugin-dsh
```

From a DeepSeek Harness source checkout:

```sh
pnpm dsh plugin --profile web add /absolute/path/to/codex-plugin-dsh
```

## Use it after installation

Restart DSH Web using its original launch method; do not start a second instance on the same port. When the service returns, refresh the browser, open the existing model selector below the composer, and select a model from **Codex App Server (local)**.

A blank workspace initially uses the current default model. You can switch to Codex before sending the first message.

Enter `/codex-usage` to view the Codex account's limits, reset times, and credits. Window labels use the reported durations and fall back to Primary or Secondary. Included usage availability appears only when the server explicitly reports it. The command reads the account through Codex App Server's `account/rateLimits/read` method; it does not start model inference or read or store authentication credentials. The result appears as a command response in the session.

## Update an installed plugin through DSH

An installed copy does not need to be removed first. Send the following prompt to a DSH session with full host access:

```text
Update the installed codex-plugin-dsh in the current DSH web profile to the latest GitHub main revision. Do not modify DeepSeek Harness source and do not remove the plugin first.

1. Run command -v dsh to check whether this environment can invoke dsh directly.
2. If it can, run dsh plugin --profile web update codex-plugin-dsh. If there is no global dsh command and the current service was launched through npx, use npx --yes @deepseek-ai/dsh plugin --profile web update codex-plugin-dsh instead.
3. Inspect ~/.dsh/profiles/web/pnpm-lock.yaml and confirm that the GitHub tarball commit for codex-plugin-dsh changed. Also run dsh --profile web --dump-config, using the corresponding npx command when applicable, and confirm that codex-app-server-provider is still present.
4. After the update succeeds, restart the existing Web service with its original launch method. Do not start a second instance on the same port. Warn me before the connection is interrupted.
5. After the service returns, remind me to refresh the page and test a Codex model in a new conversation.

If the sandbox blocks the update, request only the permission required for that operation. If the original launch method cannot be determined reliably, do not guess or terminate unrelated processes; tell me the restart command I should run.
```

The update refreshes the commit resolved for the GitHub dependency while preserving the existing plugin bundle entry in the web profile.

### Update from a terminal

With a globally installed `dsh` command:

```sh
dsh plugin --profile web update codex-plugin-dsh
```

When DSH is run through `npx`:

```sh
npx --yes @deepseek-ai/dsh plugin --profile web update codex-plugin-dsh
```

From a DeepSeek Harness source checkout:

```sh
pnpm dsh plugin --profile web update codex-plugin-dsh
```

Restart the existing DSH Web service after the update. A running process does not automatically load new plugin code from disk.

## Requirements

- Node.js `^22.19.0` or `>=24`
- DeepSeek Harness `>=0.2.3-alpha.4 <0.3.0`
- A local Codex CLI `>=0.147.0`
- A Codex account signed in through `codex login`

### Prepare the Codex CLI

The plugin uses the Codex CLI installed on the DSH host. It does not download, upgrade, or sign in to Codex for you. Prepare the runtime using the [OpenAI Codex CLI](https://github.com/openai/codex) installation:

```sh
npm install -g @openai/codex
codex login
```

Confirm that Codex is visible in the environment where DSH runs and that App Server is available:

```sh
codex --version
codex app-server --help
```

Codex CLI owns account authentication and product settings. The plugin does not read or store an API key, and no OpenAI API key needs to be entered in DSH.

## Current status

The plugin is adapted to the message, tool-call, and replay-state APIs in DeepSeek Harness `0.2.3-alpha.4`. This version has passed type checking, a production build, and entry-module loading; a real App Server conversation still needs verification on the target Windows DSH host.

Codex App Server is launched through the DSH subprocess service. The Windows batch shim and a real Codex turn need verification on the target Windows host. When installing a local checkout, run `pnpm install` in the plugin directory so runtime dependencies, including `@deepseek-ai/schemastery`, are present.

## Configuration

Installation activates the provider with safe defaults. A profile can override the inserted plugin row in its own `cordis.patch.yml`:

```yaml
- id: codex-app-server-provider
  config:
    executable: codex
    env: {}
    modelCacheMs: 30000
    catalogTimeoutMs: 10000
    # Starts at turn setup and resets after each matched tool result. A stalled step still times out.
    turnTimeoutMs: 600000
    disposeGraceMs: 3000
    stderrMaxBytes: 16384
    modelPageSize: 100
```

`executable` is resolved by DSH in the subprocess provider's execution environment, so a remote or sandbox subprocess provider must make Codex available in that same environment. `env` is an explicit child-process overlay; do not put credentials in a committed profile.

## Model discovery and usage

DSH displays the preset ID. Preparation binds the Codex model slug and capabilities to the same catalog snapshot. Refreshing the catalog cannot redirect a prepared request. Concurrent callers share discovery and can cancel independently.

- **Image input** follows the advertised modalities. Older entries that omit `inputModalities` default to text and images. Explicit text-only entries remain text-only.
- **Context capacity** comes from a positive integer `contextWindow` in `model/list`. Missing or null values leave capacity unknown.
- **Token counts** separate uncached input, cache reads and cache writes. Output already includes reasoning. The adapter reports the latest model call. Codex may defer usage until tools finish, so intermediate calls can be missing from multi-step totals. Use `/codex-usage` for account limits.

## Runtime behavior

- The DSH Agent Loop does not call a fixed HTTP API. It sends the current Session's selected provider and model through the DSH LLM service; selecting Codex routes the request to this plugin and then over stdio to the local Codex App Server. A DSH default model only affects new Sessions without an explicit selection and is not a second upstream for the Codex route.
- DSH assembles its system prompt and tools normally. The plugin consumes only that request's `options.tools`; it never enumerates the global registry again, so preset, scope, allow/deny, and code-mode decisions are neither bypassed nor duplicated.
- The adapter aliases reserved names (`mcp`, `mcp__*`), names longer than 128 characters and names outside `[A-Za-z0-9_-]`. DSH executes and logs the original name. Non-object arguments fail with `INVALID_TOOL_ARGUMENTS` before dispatch.
- When App Server requests a dynamic tool in the `dsh` namespace, the plugin first emits an ordinary DSH `tool-call`. The DSH Agent Loop owns permission checks, scheduling, execution, and `tool/call` / `tool/result` logs. The next Provider step returns the result to the same still-running App Server turn; the plugin does not execute the tool a second time.
- DSH image tool results return to Codex as dynamic-tool image output. Tool `additionalContexts` enter the active turn through `turn/steer` instead of being folded into the tool result.
- The App Server's persisted thread history retains its dynamic-tool catalog. When resuming a compatible checkpoint, a new App Server process calls `thread/resume` before `turn/start`, restoring the same thread and catalog without retransmitting tool definitions. For ordinary requests, a changed or missing catalog signature, a different DSH session, or intervening history requiring import triggers a fresh `thread/start` with current tools and a history import. Rebuilding loses Codex-private context and internal compaction state. Pending tool results require the same session, system configuration, model and matching catalog when recorded. A legacy recovery without a catalog signature forces a rebuild on the next ordinary request.
- The DSH workspace is the App Server thread working directory. App Server uses a read-only sandbox and `on-request` approval. Codex-native shell, file mutation, Web, MCP, Apps, Plugins, view-image, and multi-agent capabilities remain disabled or denied; if App Server emits an MCP tool approval request, the plugin forwards it to the active DSH Agent approval service. A DSH `never` policy rejects it without showing a prompt.
- Native Codex image generation is the intentional exception. App Server performs it directly instead of routing it through the DSH tool loop.
- DSH image attachments are verified by the attachment service and sent to App Server as inline data URLs, without relying on a shared local filesystem path.
- Completed App Server image generations are saved as DSH image attachments and displayed as assistant images in the existing conversation. Image-generation availability depends on the selected Codex account, model, and App Server capabilities; no separate OpenAI API key is required in DSH.
- Successful turns persist the App Server thread, turn, and tool-catalog signature in the DSH model replay state. Later turns reuse that thread when its system configuration and tool catalog still match.
- If the App Server process exits after a DSH tool completes but before Codex finishes the turn, the plugin finds the result by tool-call ID in `Session.deriveMessages()`, calls `thread/resume` to load the persisted thread, then continues that thread with `turn/start.toolOutput`. It does not rerun the DSH tool or ask the user to repeat the original request. Every tool step carries a thread checkpoint, including the first step before any final answer. Recovery requires a loadable thread and a result at the end of the same DSH Session immediately after a single Codex tool call. Both result and source call IDs must match.
- Completed text, user-image, and tool history from another DSH provider is imported through App Server's `thread/inject_items` method when a session switches to Codex.
- The App Server process is owned by DSH's subprocess service. One process may span several tool steps in the same DSH turn, and the process tree is terminated when the turn, Session, or plugin lifecycle ends.

## Session history and context compaction

The DSH Session transcript and the Codex App Server thread are separate state. The plugin stores Codex thread/turn checkpoints in DSH model replay state so later turns can resume the same Codex thread. The DSH transcript is not a copy of the full context actually sent to Codex, and it does not expose Codex's internal compacted context.

When using the `codex` Agent preset supplied by the integration bundle, DSH `compaction-basic` and `command-compact` are not loaded. DSH therefore does not run automatic summary compaction for this preset, and `/compact` is unavailable. A command-not-found response for `/compact` is expected. Codex CLI/App Server owns context management and its internal compaction for the Codex thread. The `contextWindow` model metadata reported by App Server is used by DSH capacity checks and model-switch logic; it does not activate DSH compaction extensions.

Check the state in the system that owns it:

- **Codex's effective context or internal compaction**: inspect the corresponding Codex thread/App Server state. DSH compaction events do not prove that a Codex thread was compacted.
- **Whether DSH ran summary compaction**: inspect that DSH Session's events. `compaction/start` marks an attempt, `compaction/summary` records a generated summary, and `compaction/end` closes the attempt; an `error` on the end event means it failed. These events should normally be absent for the Codex preset.
- **Which preset the Session uses**: confirm that `codex` was selected when creating the Session. Model selection and Agent preset selection are independent; choosing a Codex model does not switch the preset.

Session event logs may be stored as compressed JSONL. Plain text search will not find event names in those files; use DSH's Session event viewer or decompress the corresponding log before searching for the event types above.

## Stopping tools and retrying requests

Stopping a turn during tool execution or approval closes the App Server connection, cancels pending approvals and drops late RPC replies. Tool actions that already ran are not rolled back. Check their results before starting another request to avoid repeating work.

The plugin reports recognized content refusals as `CONTENT_REFUSED`, which DSH excludes from retries by default. If you see `the current Codex turn has no user input`, check the first failure in the same turn. When canonical DSH history contains a matching Codex dynamic-tool call and result, the plugin can recover that turn automatically.

### Missing checkpoint after an interrupted reply

> codex-plugin-dsh: a prior Codex response has no compatible App Server checkpoint; start a new session

**To continue**, load the updated plugin and send a new request in the same DSH Session. If the partial reply lacks `source.replayState`, the plugin creates a fresh Codex thread and imports representable history, including visible text and tool results. Importing history does not execute tools. Check completed actions before repeating them.

**If the error persists**, inspect the `assistant/message` event. Stopping streamed text can leave `data.interrupted: true`. Check `data.message.source.replayState`. Recovery still stops for a non-tool reply with explicitly incompatible state or missing state without new user input. In that case, open a new DSH Session in the same workspace and summarize completed and remaining work.

## Known limitations

- If the previous process received a result before exiting, recovery may submit it again. Check DSH tool logs before retrying actions that write files or affect external services.

- The adapter declines ordinary forms and MCP requests marked `codex_requires_user_input`, even when the form has no fields. `item/tool/requestUserInput` bridges only recognized Codex MCP tool approval questions; other interactive requests fail clearly. Whether a prompt appears is controlled by the active DSH Agent approval policy and approval UI.
- Reasoning blocks from another provider are provider-private state and are skipped when switching providers or rebuilding a Codex thread; they are never imported as user-visible assistant text. Ordinary answers and tool history are preserved. Assistant images still cannot be imported into App Server, so that history remains an explicit failure case.
- Configuration fields that App Server cannot honor (`temperature`, `maxTokens`, and `stop`) are rejected instead of being ignored.

See [docs/architecture.md](docs/architecture.md) for ownership and protocol details.

## Development

```sh
pnpm install
pnpm run typecheck
pnpm test
pnpm run build
RUN_CODEX_LIVE=1 pnpm run test:live
RUN_CODEX_TOOL_LIVE=1 pnpm run test:live
RUN_CODEX_IMAGE_LIVE=1 pnpm run test:live
```

The live commands cover real image input; dynamic DSH tool pause/resume, steering, catalog inheritance, and catalog replacement; and image generation with PNG persistence. They use the host's existing Codex login. Run the image-generation case only when that provider action is intended.

## License

MIT
