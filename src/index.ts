/** External DSH plugin that registers local Codex App Server as a native model provider. */

import type { Context } from '@deepseek-ai/cordis'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import z from '@deepseek-ai/schemastery'
import { validateTcp, tcpEndpoint } from './tcp.ts'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-user-approval'
import {
  CODEX_APP_SERVER_PROVIDER,
  CodexAppServerAdapter,
  type AdapterConfig,
} from './adapter.ts'

export const name = 'codex-plugin-dsh'
export const inject = ['llm', 'subprocess', 'sessions', 'agents', 'approval', 'attachments', 'commands']

/** Deployment configuration for the local Codex CLI process. */
export interface Config {
  /** Optional private IPv4 of a trusted Codex TLS bridge. */
  tcpRemote?: string
  /** @deprecated Use tcpRemote. */
  wireguardRemote?: string
  tcpHost?: string
  tcpPort?: number
  tcpCertDir?: string
  tcpCwd?: string
  /** Bare command or absolute path resolved in the DSH subprocess execution world. */
  executable?: string
  /** Explicit environment layered over DSH's credential-scrubbed child environment. */
  env?: Record<string, string>
  /** Milliseconds to retain one successful App Server model catalog. */
  modelCacheMs?: number
  /** Milliseconds allowed for login and model discovery. */
  catalogTimeoutMs?: number
  /** Milliseconds until the next accepted tool result or final answer. */
  turnTimeoutMs?: number
  /** Grace between managed subprocess termination tiers. */
  disposeGraceMs?: number
  /** Maximum App Server stderr bytes retained for a failure diagnostic. */
  stderrMaxBytes?: number
  /** Number of models requested per App Server catalog page. */
  modelPageSize?: number
}

export const Config: z<Config> = z.object({
  tcpRemote: z.string().default(''),
  wireguardRemote: z.string().default(''),
  tcpHost: z.string().default(''),
  tcpPort: z.number().default(7443),
  tcpCertDir: z.string().default(''),
  tcpCwd: z.string().default(''),
  executable: z.string().default('codex'),
  env: z.dict(z.string()).default({}),
  modelCacheMs: z.number().default(30_000),
  // App Server startup can be slow on a cold Windows launch; this timeout
  // covers process startup, initialize, auth lookup, and model pagination.
  catalogTimeoutMs: z.number().default(60_000),
  turnTimeoutMs: z.number().default(10 * 60_000),
  disposeGraceMs: z.number().default(3_000),
  stderrMaxBytes: z.number().default(16_384),
  modelPageSize: z.number().default(100),
})

function resolvedConfig(config: Config): AdapterConfig {
  const resolved = config as Required<Config>
  if (resolved.executable.trim().length === 0) throw new Error('codex-plugin-dsh: executable must be non-empty')
  const positive = [
    ['catalogTimeoutMs', resolved.catalogTimeoutMs],
    ['turnTimeoutMs', resolved.turnTimeoutMs],
    ['disposeGraceMs', resolved.disposeGraceMs],
    ['stderrMaxBytes', resolved.stderrMaxBytes],
  ] as const
  for (const [field, value] of positive) {
    if (!Number.isFinite(value) || value <= 0) throw new Error(`codex-plugin-dsh: ${field} must be positive and finite`)
  }
  if (!Number.isFinite(resolved.modelCacheMs) || resolved.modelCacheMs < 0) {
    throw new Error('codex-plugin-dsh: modelCacheMs must be non-negative and finite')
  }
  if (!Number.isSafeInteger(resolved.modelPageSize) || resolved.modelPageSize <= 0) {
    throw new Error('codex-plugin-dsh: modelPageSize must be a positive safe integer')
  }
  if (resolved.tcpRemote && resolved.wireguardRemote && resolved.tcpRemote !== resolved.wireguardRemote)
    throw new Error('Conflicting tcpRemote and wireguardRemote addresses')
  const address = resolved.tcpRemote || resolved.wireguardRemote
  if (address && (resolved.tcpHost || resolved.tcpCertDir))
    throw new Error('Use either tcpRemote or TLS settings')
  if (resolved.tcpHost) validateTcp(resolved.tcpHost, resolved.tcpPort, resolved.tcpCertDir)
  const tcp = address
    ? { ...tcpEndpoint(address), cwd: resolved.tcpCwd }
    : resolved.tcpHost
      ? { host: resolved.tcpHost, port: resolved.tcpPort, dir: resolved.tcpCertDir, cwd: resolved.tcpCwd }
      : undefined
  return {
    ...(tcp ? { tcp } : {}),
    executable: resolved.executable,
    env: resolved.env,
    modelCacheMs: resolved.modelCacheMs,
    catalogTimeoutMs: resolved.catalogTimeoutMs,
    turnTimeoutMs: resolved.turnTimeoutMs,
    disposeGraceMs: resolved.disposeGraceMs,
    stderrMaxBytes: resolved.stderrMaxBytes,
    modelPageSize: resolved.modelPageSize,
  }
}

/** Register the adapter inside the existing DSH provider and session lifecycles. */
export function apply(ctx: Context, config: Config): void {
  const adapter = new CodexAppServerAdapter(ctx, resolvedConfig(config))
  ctx.llm.registerAdapter([CODEX_APP_SERVER_PROVIDER], adapter)
  ctx.effect(() => ctx.commands.register({
    name: 'codex-usage',
    description: 'Show the Codex account limits and credit balance',
    handler: (invocation: CommandInvocation): Promise<CommandResult> => readUsageCommand(adapter, invocation),
  }), 'codex-plugin-dsh: usage command')
  ctx.effect(() => ctx.commands.register({
    name: 'codex-status',
    description: 'Show the current session’s redacted Codex turn, tools, compaction and context metrics',
    handler: async (invocation: CommandInvocation): Promise<CommandResult> => {
      if (invocation.rawInput.trim()) return { kind: 'error', text: 'Usage: /codex-status' }
      return { kind: 'success', text: adapter.diagnosticReport(invocation.agent.session) }
    },
  }), 'codex-plugin-dsh: status command')
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start') adapter.beginSessionTurn(String(session.header.id), event.data.turn)
    if (event.type === 'turn/end') adapter.closeSession(String(session.header.id), event.data.turn)
  })
  ctx.effect(() => () => adapter.dispose(), 'codex-plugin-dsh: close active App Server turns')
}

async function readUsageCommand(
  adapter: CodexAppServerAdapter,
  invocation: CommandInvocation,
): Promise<CommandResult> {
  if (invocation.rawInput.trim().length > 0) {
    return { kind: 'error', text: 'Usage: /codex-usage' }
  }
  try {
    return { kind: 'success', text: await adapter.readUsage(invocation.signal) }
  } catch (error: unknown) {
    if (invocation.signal.aborted) return { kind: 'error', text: 'Codex usage request cancelled.' }
    return {
      kind: 'error',
      text: error instanceof Error ? error.message : `Codex usage request failed: ${String(error)}`,
    }
  }
}

export { CODEX_APP_SERVER_PROVIDER, CodexAppServerAdapter }
