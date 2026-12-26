/** DSH message history mapping and durable Codex thread checkpoints. */

import { isDeepStrictEqual } from 'node:util'
import { codexDynamicToolResult } from './tools.ts'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock, Message, RequestMessage, ToolResultMessage } from '@deepseek-ai/dsh-llm'

/** Replay data persisted on each successful DSH assistant message. */
export interface CodexReplayState {
  readonly kind: 'codex-app-server'
  readonly version: 1
  readonly threadId: string
  readonly turnId: string
  readonly sessionId: string
  readonly systemSignature?: string
  /** DSH tool catalog persisted by the App Server thread, absent on older plugin checkpoints. */
  readonly toolPolicyVersion?: 1
  readonly recoveryOnly?: boolean
  readonly pendingCallId?: string
  readonly toolSignature?: string
}

/** App Server text input for the current turn. */
export interface CodexTextInput {
  readonly type: 'text'
  readonly text: string
  readonly text_elements: readonly []
}

/** App Server inline image input for the current turn. */
export interface CodexImageInput {
  readonly type: 'image'
  readonly url: string
}

/** Resolve one durable DSH image reference to an App Server-safe inline URL. */
export type CodexImageUrlResolver = (attachment: ImageAttachmentRef) => Promise<string>

/** History work required before the current App Server turn starts. */
export interface PreparedCodexHistory {
  readonly recoveryOnly?: boolean
  readonly checkpoint?: CodexReplayState
  readonly injectItems: readonly Record<string, unknown>[]
  readonly turnInput: readonly (CodexTextInput | CodexImageInput)[]
  /** Local evidence for comparison only. Never send as turn/start.toolOutput (no call ID). */
  readonly toolOutput?: Awaited<ReturnType<typeof codexDynamicToolResult>>['response'] & {
    readonly name: string
    readonly arguments: unknown
  }
}

function replayState(value: unknown): CodexReplayState | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const envelope = value as Record<string, unknown>
  // DSH 0.2 stores adapter state inside ReplayEnvelope.response. Accept the
  // previous direct form as well so existing Codex checkpoints remain usable.
  const candidate = envelope.response !== null && typeof envelope.response === 'object' && !Array.isArray(envelope.response)
    ? envelope.response as Record<string, unknown>
    : envelope
  if (candidate.kind !== 'codex-app-server' || candidate.version !== 1) return undefined
  if (typeof candidate.threadId !== 'string' || candidate.threadId.length === 0) return undefined
  if (typeof candidate.turnId !== 'string' || candidate.turnId.length === 0) return undefined
  if (typeof candidate.sessionId !== 'string' || candidate.sessionId.length === 0) return undefined
  return {
    kind: 'codex-app-server',
    version: 1,
    threadId: candidate.threadId,
    ...candidate.recoveryOnly === true ? { recoveryOnly: true } : {},
    ...candidate.toolPolicyVersion === 1 ? { toolPolicyVersion: 1 as const } : {},
    ...typeof candidate.pendingCallId === 'string' ? { pendingCallId: candidate.pendingCallId } : {},
    turnId: candidate.turnId,
    sessionId: candidate.sessionId,
    ...typeof candidate.systemSignature === 'string' ? { systemSignature: candidate.systemSignature } : {},
    ...typeof candidate.toolSignature === 'string' && candidate.toolSignature.length > 0
      ? { toolSignature: candidate.toolSignature }
      : {},
  }
}

function latestCheckpoint(
  messages: readonly RequestMessage[],
  provider: string,
): { readonly pendingStart: number; readonly state: CodexReplayState } | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'assistant' || message.source.kind !== 'model' || message.source.provider !== provider) continue
    const state = replayState(message.source.replayState)
    const toolStep = message.content.some(block => block.type === 'tool-call')
    if (state === undefined) {
      if (toolStep) throw new Error('codex-plugin-dsh: missing tool checkpoint, pending verification')
      // DSH can persist a streamed prefix without replay state on cancellation.
      // deriveMessages() omits the event's interrupted flag. Rebuild from the
      // full transcript on new input, never resume across this gap.
      if (message.source.replayState === undefined && isCurrentTurnInput(messages[messages.length - 1]!)) {
        return undefined
      }
      throw new Error(
        'codex-plugin-dsh: a prior Codex response has no compatible App Server checkpoint; start a new session',
      )
    }
    // Keep a checkpointed tool call in the pending slice for result correlation.
    return { pendingStart: toolStep ? index : index + 1, state }
  }
  return undefined
}

function textBlocks(blocks: readonly ContentBlock[], label: string): string[] {
  return blocks.map((block) => {
    if (block.type !== 'text') {
      throw new Error(`codex-plugin-dsh: ${label} contains unsupported ${JSON.stringify(block.type)} content`)
    }
    return block.text
  })
}

function isCurrentTurnInput(message: RequestMessage): boolean {
  return message.role === 'user'
    && message.content.length > 0
    && message.content.every(block => block.type === 'text' || block.type === 'image')
}

class MissingCallError extends Error {}
class VerifiedRetryError extends Error {}

export function removesOwnBundle(name: string, args: unknown): boolean {
  const command = args as { action?: unknown; target?: unknown } | null
  return name === 'plugin_manager' && command?.action === 'remove_bundle' && command.target === 'codex-plugin-dsh'
}

/** A cancellation can follow successful subcalls. Never infer rollback. */
function receiptOutcome(success: boolean, text: string): 'success' | 'failure' | 'interrupted' | 'unknown' {
  text = text.trim()
  if (/^(?:error:\s*)?(?:tool call aborted|execution cancell?ed|operation aborted)\b/i.test(text)) {
    return success ? 'unknown' : 'interrupted'
  }
  if (success) return 'success'
  if (!text) return 'unknown'
  return /\b(?:aborted|cancelled|canceled|interrupted|timeout|timed out|partial(?:ly)?)\b|取消|中断|超时|部分执行/i.test(text)
    ? 'interrupted' : 'failure'
}

function humanInput(message: RequestMessage): boolean {
  return message.role === 'user' && message.source?.kind === 'user' &&
    message.content.some(block => block.type === 'image' || (block.type === 'text' && !!block.text.trim()))
}

function explicitBashSkip(messages: readonly RequestMessage[]): boolean {
  const last = messages.findLast(m => m.role === 'user' && m.source?.kind === 'user')
  const block = last?.content[0]
  return last?.content.length === 1 && block?.type === 'text' && block.text.trim() === '跳过中断命令'
}

/** Detach narrowly identified interruptions on fresh input. Never answer a pending RPC. */
export async function verifyOrRebuildHistory(
  history: PreparedCodexHistory,
  thread: unknown,
  messages: readonly RequestMessage[],
  resolveImageUrl: CodexImageUrlResolver,
  names: ReadonlyMap<string, string>,
  provider = 'codex-app-server',
): Promise<PreparedCodexHistory> {
  const output = history.toolOutput
  const outcome = output && receiptOutcome(output.success,
    output.contentItems.filter(item => item.type === 'inputText').map(item => item.text).join('\n'))
  try {
    assertRecordedToolResult(history, thread)
    if (outcome === 'interrupted' || outcome === 'unknown') {
      return prepareCodexToolStepRebuild(messages, provider, resolveImageUrl, names)
    }
    return history
  } catch (error) {
    if (!(error instanceof MissingCallError || error instanceof VerifiedRetryError) ||
      !output || !history.turnInput.length) throw error
    const index = messages.findIndex(m => m.role === 'tool' && m.toolCallId === history.checkpoint?.pendingCallId)
    // DSH appends time and workspace context after the human message.
    if (index < 1 || !messages.slice(index + 1).some(humanInput)) throw error
    const step = messages[index - 1]
    if (outcome === 'unknown') throw error
    const skipBash = explicitBashSkip(messages.slice(index + 1))
    if (output.name === names.get('bash') && !output.success) {
      if (outcome === 'interrupted' && !skipBash) {
        throw new Error(error.message + ' To recover without executing tools, send exactly: 跳过中断命令')
      }
      if (skipBash && outcome !== 'interrupted') throw error
    }
    if (output.name !== names.get('plugin_manager')) {
      return prepareCodexToolStepRebuild(messages, provider, resolveImageUrl, names)
    }
    const item = output.contentItems[0]
    if (!output.success || output.contentItems.length !== 1 || item?.type !== 'inputText') throw error
    if (step?.role !== 'assistant' || !step.content.some(block =>
      block.type === 'tool-call' && removesOwnBundle(block.name, output.arguments))) throw error
    let receipt
    try { receipt = JSON.parse(item.text) } catch { throw error }
    if (receipt?.stage !== 'remove' || receipt.target !== 'codex-plugin-dsh' ||
      receipt.changed !== true || receipt.application !== 'applied' || receipt.packageResult?.exitCode !== 0) throw error
    const prior = await responseItems(messages.slice(0, index - 1), resolveImageUrl, names)
    return {
      turnInput: history.turnInput,
      injectItems: boundedReplay([...prior, {
        type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', annotations: [], text:
          'DSH confirmed removal of codex-plugin-dsh before the provider disconnected. Do not repeat removal. Check current installation before any further changes.' }],
      }]),
    }
  }
}

/** Compare a durable DSH receipt with the recovered App Server turn, never a live acknowledgement. */
export function assertRecordedToolResult(history: PreparedCodexHistory, thread: unknown): void {
  const { checkpoint, toolOutput } = history
  // Only static reason codes may cross the diagnostics boundary.
  const fail = (reason: string) => new Error(
    'codex-plugin-dsh: tool receipt pending verification, refusing automatic replay [' + reason +
    ']. Verify the operation externally before retrying. Cancellation does not prove it never ran.',
  )
  const record = thread as { id?: unknown; turns?: unknown } | null
  if (!checkpoint?.pendingCallId || !toolOutput) throw fail('missing-checkpoint-or-output')
  if (!record || record.id !== checkpoint.threadId) throw fail('thread-mismatch')
  if (!Array.isArray(record.turns)) throw fail('missing-turns')
  const index = record.turns.findIndex(t => t?.id === checkpoint.turnId)
  if (index < 0) throw fail('missing-turn')
  if (record.turns.some(t => !Array.isArray(t?.items))) throw fail('invalid-turn-items')
  const turn = record.turns[index]
  // A retry containing user input cannot resume directly. Validate the
  // receipt below before signalling that a separate thread is safe.
  let rebuild = false
  if (index !== record.turns.length - 1) {
    const tail = record.turns.slice(index + 1)
    const ids = record.turns.map(t => t.id)
    if (ids.some(id => typeof id !== 'string' || !id.trim()) || new Set(ids).size !== ids.length) {
      throw fail('unexpected-later-turn')
    }
    const compactFailure = (value: unknown): boolean => {
      const row = value as { status?: unknown; error?: { codexErrorInfo?: unknown; message?: unknown } }
      return row.status === 'failed' && row.error?.codexErrorInfo === 'contextWindowExceeded' &&
        typeof row.error.message === 'string' && row.error.message.startsWith('Error running remote compact task:')
    }
    const emptyRetry = (t: typeof turn) => t.items.length === 0 &&
      (compactFailure(t) || (t.status === 'interrupted' && t.error === null))
    if (!compactFailure(turn) || !tail.every(emptyRetry)) {
      if (!tail.every(t => emptyRetry(t) || (t.items.length > 0 &&
        t.items.every((entry: { type?: unknown } | null) => entry?.type === 'userMessage')))) {
        throw fail('unexpected-later-turn')
      }
      rebuild = true
    }
  }
  const matches = record.turns.flatMap(t => t.items).filter(item => item?.id === checkpoint.pendingCallId)
  const item = matches[0]
  if (!matches.length && rebuild) throw fail('missing-call')
  if (!matches.length) throw new MissingCallError(fail('missing-call').message)
  if (matches.length !== 1) throw fail('duplicate-call')
  if (!turn.items.includes(item)) throw fail('wrong-turn')
  if (item.type !== 'dynamicToolCall') throw fail('call-type-mismatch')
  if (item.namespace !== 'dsh') throw fail('namespace-mismatch')
  if (item.tool !== toolOutput.name) throw fail('tool-mismatch')
  if (!isDeepStrictEqual(item.arguments, toolOutput.arguments)) throw fail('arguments-mismatch')
  if (item.status !== (toolOutput.success ? 'completed' : 'failed')) throw fail('status-mismatch')
  if (item.success !== toolOutput.success) throw fail('success-mismatch')
  // Interrupted requests can also leave failed, empty cancellation records.
  if (!item.success && toolOutput.contentItems.length === 0) throw fail('empty-failure')
  if (!isDeepStrictEqual(item.contentItems, toolOutput.contentItems)) throw fail('content-mismatch')
  if (rebuild) throw new VerifiedRetryError(fail('unexpected-later-turn').message)
}

async function inputContent(
  blocks: readonly ContentBlock[],
  label: string,
  resolveImageUrl: CodexImageUrlResolver,
): Promise<Record<string, unknown>[]> {
  return Promise.all(blocks.map(async (block) => {
    if (block.type === 'text') return { type: 'input_text', text: block.text }
    if (block.type === 'image') {
      return { type: 'input_image', image_url: await resolveImageUrl(block.attachment) }
    }
    throw new Error(`codex-plugin-dsh: ${label} contains unsupported ${JSON.stringify(block.type)} content`)
  }))
}

async function toolOutput(
  message: ToolResultMessage,
  resolveImageUrl: CodexImageUrlResolver,
): Promise<string | Record<string, unknown>[]> {
  const label = `tool result ${JSON.stringify(message.toolCallId)}`
  if (message.content.every(item => item.type === 'text')) {
    return textBlocks(message.content, label).join('\n')
  }
  return inputContent(message.content, label, resolveImageUrl)
}

async function userHistoryItem(
  message: RequestMessage,
  resolveImageUrl: CodexImageUrlResolver,
): Promise<Record<string, unknown>[]> {
  return [{
    type: 'message',
    role: message.role,
    content: await inputContent(message.content, 'user history', resolveImageUrl),
  }]
}

function assistantHistoryItems(
  message: Message,
  codexToolNames?: ReadonlyMap<string, string>,
): Record<string, unknown>[] {
  const items: Record<string, unknown>[] = []
  let text: Array<{ readonly type: 'output_text'; readonly text: string; readonly annotations: readonly [] }> = []
  const flushText = (): void => {
    if (text.length === 0) return
    items.push({ type: 'message', role: 'assistant', status: 'completed', content: text })
    text = []
  }
  for (const block of message.content) {
    switch (block.type) {
      case 'text':
        text.push({ type: 'output_text', text: block.text, annotations: [] })
        break
      case 'tool-call':
        flushText()
        items.push({
          type: 'function_call',
          call_id: block.id,
          name: codexToolNames?.get(block.name) ?? block.name,
          arguments: block.arguments,
          status: 'completed',
        })
        break
      case 'reasoning':
        // Reasoning is provider-private state, not user-visible conversation content.
        // It is not portable across providers or App Server thread rebuilds, so omit it
        // instead of rejecting an otherwise importable conversation or exposing it as text.
        break
      case 'image':
        throw new Error(`codex-plugin-dsh: assistant history contains unsupported ${JSON.stringify(block.type)} content`)
      default:
        throw new Error('codex-plugin-dsh: assistant history contains a plugin-defined content block that App Server cannot import')
    }
  }
  flushText()
  return items
}

// Large DSH forks can exceed the model window before remote compaction runs.
// Bound only completed replay items. Live inputs and pending tool results stay intact.
function boundedReplay(items: readonly Record<string, unknown>[]): readonly Record<string, unknown>[] {
  let remaining = 192 * 1024
  let start = items.length
  while (start > 0) {
    remaining -= Buffer.byteLength(JSON.stringify(items[start - 1])) + 1
    if (remaining < 0) break
    start--
  }
  if (start === 0) return items
  // Keep a contiguous suffix, starting after any tool sequence cut by the limit.
  while (start < items.length && items[start]?.type !== 'message') start++
  const prefix = items.slice(0, start).filter(item => item.role === 'system')
  return [...prefix, {
    type: 'message', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: '[Earlier history omitted during DSH replay. Verify prior actions before repeating them.]', annotations: [] }],
  }, ...items.slice(start)]
}

/** Map completed DSH history to raw Responses items accepted by `thread/inject_items`. */
export async function responseItems(
  messages: readonly RequestMessage[],
  resolveImageUrl: CodexImageUrlResolver,
  codexToolNames?: ReadonlyMap<string, string>,
): Promise<readonly Record<string, unknown>[]> {
  const items = await Promise.all(messages.map(async (message) => {
    if (message.role === 'assistant') return assistantHistoryItems(message, codexToolNames)
    if (message.role === 'tool') {
      return [{
        type: 'function_call_output',
        call_id: message.toolCallId,
        output: await toolOutput(message, resolveImageUrl),
      }]
    }
    if (message.role === 'user' || message.role === 'system') return userHistoryItem(message, resolveImageUrl)
    throw new Error(`codex-plugin-dsh: unsupported history role ${JSON.stringify(message.role)}`)
  }))
  return items.flat()
}

/**
 * Split a DSH request into a pinned Codex checkpoint, completed history to import, and current user input.
 * @param messages - Exact DSH provider message sequence for this request.
 * @param provider - Registered Codex provider route.
 * @param ignoreCheckpoint - Rebuild from DSH history instead of reusing a persisted Codex thread.
 * @returns Work required to construct the matching App Server thread.
 */
export async function prepareCodexHistory(
  messages: readonly RequestMessage[],
  provider: string,
  resolveImageUrl: CodexImageUrlResolver,
  ignoreCheckpoint = false,
  codexToolNames?: ReadonlyMap<string, string>,
): Promise<PreparedCodexHistory> {
  const latest = latestCheckpoint(messages, provider)
  if (latest?.state.recoveryOnly && !messages.slice(latest.pendingStart).some(humanInput)) {
    throw new Error('codex-plugin-dsh: recovery complete, waiting for new user instructions')
  }
  const checkpoint = ignoreCheckpoint ? undefined : latest
  if (ignoreCheckpoint && latest?.state.pendingCallId !== undefined) {
    throw new Error('codex-plugin-dsh: cannot rebuild a pending tool checkpoint')
  }
  const pending = checkpoint === undefined ? messages : messages.slice(checkpoint.pendingStart)
  let inputStart = pending.length
  while (inputStart > 0 && isCurrentTurnInput(pending[inputStart - 1] as RequestMessage)) inputStart -= 1
  const historical = pending.slice(0, inputStart)
  const current = pending.slice(inputStart)
  let toolOutput: PreparedCodexHistory['toolOutput']
  const state = checkpoint?.state
  const step = historical[0]
  const calls = step?.role === 'assistant' && step.source.kind === 'model' && step.source.provider === provider
    ? step.content.filter(block => block.type === 'tool-call') : []
  if (state && (state.pendingCallId !== undefined || calls.length)) {
    const id = state.pendingCallId
    const result = historical[1]
    const call = calls[0]
    if (!id || state.toolPolicyVersion !== 1 || !state.toolSignature || !state.systemSignature ||
      calls.length !== 1 || !call || call.id !== id || historical.length !== 2 ||
      result?.role !== 'tool' || result.source.kind !== 'tool' || result.toolCallId !== id ||
      result.source.callId !== id || messages.slice(0, checkpoint?.pendingStart).some(message =>
        message.role === 'tool' ? message.toolCallId === id || message.source.callId === id :
          message.role === 'assistant' && message.content.some(block => block.type === 'tool-call' && block.id === id))) {
      throw new Error('codex-plugin-dsh: unknown tool outcome or mismatched call checkpoint, pending verification')
    }
    const name = codexToolNames?.get(call.name)
    if (!name) throw new Error('codex-plugin-dsh: tool catalog missing pending tool')
    const { response } = await codexDynamicToolResult([result], id, resolveImageUrl)
    toolOutput = { ...response, name, arguments: JSON.parse(call.arguments) }
    if (!current.length) return { checkpoint: state, injectItems: [], turnInput: [], toolOutput }
  }
  if (!current.length) {
    if (historical.some(message => message.role === 'tool')) {
      throw new Error('codex-plugin-dsh: no matching Codex dynamic-tool call checkpoint, pending verification')
    }
    throw new Error('codex-plugin-dsh: the current Codex turn has no user input')
  }
  const turnInput = await currentTurnInput(current, resolveImageUrl)
  return {
    ...checkpoint === undefined ? {} : { checkpoint: checkpoint.state },
    ...toolOutput ? { toolOutput } : {},
    injectItems: toolOutput ? [] : boundedReplay(await responseItems(historical, resolveImageUrl, codexToolNames)),
    turnInput,
  }
}

async function currentTurnInput(
  current: readonly RequestMessage[],
  resolveImageUrl: CodexImageUrlResolver,
): Promise<PreparedCodexHistory['turnInput']> {
  if (current.length === 0) return []
  const turnInput = (await Promise.all(current.map(message => Promise.all(message.content.map(async (block) => {
    if (block.type === 'text') {
      return { type: 'text' as const, text: block.text, text_elements: [] as const }
    }
    if (block.type === 'image') {
      return { type: 'image' as const, url: await resolveImageUrl(block.attachment) }
    }
    throw new Error(
      `codex-plugin-dsh: current user input contains unsupported ${JSON.stringify(block.type)} content`,
    )
  }))))).flat()
  if (turnInput.every(input => input.type === 'text' && input.text.trim().length === 0)) {
    throw new Error('codex-plugin-dsh: the current Codex turn is empty')
  }
  return turnInput
}

/**
 * Rebuild an App Server thread after DSH completed the dynamic-tool step that
 * changed its tool catalog. The old thread cannot accept new declarations, so
 * its pending call is abandoned and the completed DSH call/result pair is
 * imported into a fresh thread that starts with the current catalog.
 *
 * Developer tool-addition/removal messages describe a catalog change relative
 * to the old thread. The fresh thread declares the current catalog up front,
 * so those messages are omitted instead of being replayed as user content.
 * @param messages - Canonical DSH transcript after the matching tool result.
 * @param provider - Registered Codex provider route.
 * @param resolveImageUrl - Durable-image resolver for imported history.
 * @param codexToolNames - Wire aliases for the current and historical tools.
 * @returns Complete represented history to import, plus any trailing current
 *   user input. With no trailing input, the empty turn wakes the new thread on
 *   the already recorded function_call_output.
 */
export async function prepareCodexToolStepRebuild(
  messages: readonly RequestMessage[],
  provider: string,
  resolveImageUrl: CodexImageUrlResolver,
  codexToolNames?: ReadonlyMap<string, string>,
): Promise<PreparedCodexHistory> {
  const latest = latestCheckpoint(messages, provider)
  if (latest === undefined || latest.state.pendingCallId === undefined) {
    throw new Error('codex-plugin-dsh: no pending Codex dynamic-tool step to rebuild')
  }
  const state = latest.state
  const id = state.pendingCallId
  const step = messages[latest.pendingStart]
  const calls = step?.role === 'assistant' && step.source.kind === 'model' && step.source.provider === provider
    ? step.content.filter(block => block.type === 'tool-call') : []
  const result = messages[latest.pendingStart + 1]
  const call = calls[0]
  if (state.toolPolicyVersion !== 1 || !state.toolSignature || !state.systemSignature ||
    calls.length !== 1 || call === undefined || call.id !== id ||
    result?.role !== 'tool' || result.source.kind !== 'tool' || result.toolCallId !== id ||
    result.source.callId !== id ||
    messages.slice(0, latest.pendingStart).some(message =>
      message.role === 'tool' ? message.toolCallId === id || message.source.callId === id :
        message.role === 'assistant' && message.content.some(block => block.type === 'tool-call' && block.id === id))) {
    throw new Error('codex-plugin-dsh: unknown tool outcome or mismatched call checkpoint, pending verification')
  }
  const name = codexToolNames?.get(call.name)
  if (!name) throw new Error('codex-plugin-dsh: tool catalog missing pending tool')
  const tail = messages.slice(latest.pendingStart + 2)
  if (tail.some(message => message.role === 'assistant' || message.role === 'tool')) {
    throw new Error(`codex-plugin-dsh: unexpected message followed DSH tool result ${JSON.stringify(String(id))}`)
  }
  let inputStart = messages.length
  while (inputStart > latest.pendingStart + 2 && isCurrentTurnInput(messages[inputStart - 1]!)) inputStart--
  const outcome = receiptOutcome(result.isError !== true,
    result.content.filter(block => block.type === 'text').map(block => block.text).join('\n'))
  if (outcome === 'unknown') throw new Error('codex-plugin-dsh: unknown tool outcome, pending verification')
  if (outcome === 'interrupted') {
    if (call.name === 'bash' && !explicitBashSkip(tail)) {
      throw new Error('codex-plugin-dsh: interrupted Bash call, pending verification. Send exactly: 跳过中断命令')
    }
    if (!tail.some(humanInput)) {
      throw new Error('codex-plugin-dsh: interrupted tool call, pending verification')
    }
    // Drop retry prompts and executable arguments. The original DSH log stays intact.
    const prior = messages.slice(0, latest.pendingStart).filter(message => message.role !== 'developer')
    return {
      recoveryOnly: true,
      injectItems: boundedReplay(await responseItems(prior, resolveImageUrl, codexToolNames)),
      turnInput: [{ type: 'text', text_elements: [], text:
        'DSH reported an interrupted tool call (' + call.name + '). Some operations may already have taken effect. ' +
        'Do not repeat them. Explain the interruption, ask the user to verify the outcome and wait for fresh instructions.' }],
    }
  }
  // Bound older history only. The latest step is the input that wakes the
  // replacement thread and must survive as a complete call/result pair.
  const prior = messages.slice(0, latest.pendingStart).filter(message => message.role !== 'developer')
  const completed = messages.slice(latest.pendingStart, inputStart).filter(message => message.role !== 'developer')
  const current = messages.slice(inputStart)
  const pair = await responseItems(completed, resolveImageUrl, codexToolNames)
  // Responses function_call_output has no separate DSH isError field.
  if (outcome === 'failure') {
    const receipt = pair.find(item => item.type === 'function_call_output' && item.call_id === id)
    if (!receipt) throw new Error('codex-plugin-dsh: missing tool output, pending verification')
    const label = 'DSH tool failed. Do not repeat automatically. '
    receipt.output = Array.isArray(receipt.output)
      ? [{ type: 'input_text', text: label }, ...receipt.output] : label + String(receipt.output)
  }
  return {
    injectItems: [
      ...boundedReplay(await responseItems(prior, resolveImageUrl, codexToolNames)),
      ...pair,
    ],
    turnInput: await currentTurnInput(current, resolveImageUrl),
  }
}
