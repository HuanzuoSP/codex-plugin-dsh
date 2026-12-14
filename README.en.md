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

Enter `/codex-usage` to view the Codex account's five-hour and weekly limits, reset times, and credits. The command reads the account through Codex App Server's `account/rateLimits/read` method; it does not start model inference or read or store authentication credentials. The result appears as a command response in the session.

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
    turnTimeoutMs: 600000
    disposeGraceMs: 3000
    stderrMaxBytes: 16384
    modelPageSize: 100
```

`executable` is resolved by DSH in the subprocess provider's execution environment, so a remote or sandbox subprocess provider must make Codex available in that same environment. `env` is an explicit child-process overlay; do not put credentials in a committed profile.

## Runtime behavior

- The DSH Agent Loop does not call a fixed HTTP API. It sends the current Session's selected provider and model through the DSH LLM service; selecting Codex routes the request to this plugin and then over stdio to the local Codex App Server. A DSH default model only affects new Sessions without an explicit selection and is not a second upstream for the Codex route.
- DSH assembles its system prompt and tools normally. The plugin consumes only that request's `options.tools`; it never enumerates the global registry again, so preset, scope, allow/deny, and code-mode decisions are neither bypassed nor duplicated.
- When App Server requests a dynamic tool in the `dsh` namespace, the plugin first emits an ordinary DSH `tool-call`. The DSH Agent Loop owns permission checks, scheduling, execution, and `tool/call` / `tool/result` logs. The next Provider step returns the result to the same still-running App Server turn; the plugin does not execute the tool a second time.
- DSH image tool results return to Codex as dynamic-tool image output. Tool `additionalContexts` enter the active turn through `turn/steer` instead of being folded into the tool result.
- An App Server thread retains its dynamic-tool catalog. Later turns with the same catalog fork from the checkpoint without retransmitting it. A changed catalog starts a new thread and rebuilds all importable history from durable DSH messages.
- The DSH workspace is the App Server thread working directory. App Server uses a read-only sandbox and `on-request` approval. Codex-native shell, file mutation, Web, MCP, Apps, Plugins, view-image, and multi-agent capabilities remain disabled or denied; if App Server emits an MCP tool approval request, the plugin forwards it to the active DSH Agent approval service. A DSH `never` policy rejects it without showing a prompt.
- Native Codex image generation is the intentional exception. App Server performs it directly instead of routing it through the DSH tool loop.
- DSH image attachments are verified by the attachment service and sent to App Server as inline data URLs, without relying on a shared local filesystem path.
- Completed App Server image generations are saved as DSH image attachments and displayed as assistant images in the existing conversation. Image-generation availability depends on the selected Codex account, model, and App Server capabilities; no separate OpenAI API key is required in DSH.
- Successful turns persist the App Server thread, turn, and tool-catalog signature in the DSH model replay state. Later turns fork from that exact checkpoint.
- Completed text, user-image, and tool history from another DSH provider is imported through App Server's `thread/inject_items` method when a session switches to Codex.
- The App Server process is owned by DSH's subprocess service. One process may span several tool steps in the same DSH turn, and the process tree is terminated when the turn, Session, or plugin lifecycle ends.

## Stopping tools and retrying requests

Stopping a turn during tool execution or approval closes the App Server connection, cancels pending approvals and drops late RPC replies. Tool actions that already ran are not rolled back. Check their results before starting another request to avoid repeating work.

The plugin reports recognized content refusals as `CONTENT_REFUSED`, which DSH excludes from retries by default. If you see `the current Codex turn has no user input`, check the first failure in the same turn. After a disconnect, a retry containing only tool results cannot resume the original request.

## Known limitations

- Ordinary App Server form elicitation is still declined. `item/tool/requestUserInput` bridges only recognized Codex MCP tool approval questions; other interactive requests fail clearly. Whether a prompt appears is controlled by the active DSH Agent approval policy and approval UI.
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
