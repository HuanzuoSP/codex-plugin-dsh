/** DSH message history mapping and durable Codex thread checkpoints. */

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
  readonly checkpoint?: CodexReplayState
  readonly injectItems: readonly Record<string, unknown>[]
  readonly turnInput: readonly (CodexTextInput | CodexImageInput)[]
  /** Tool output recovered from the durable DSH transcript after an App Server restart. */
  readonly toolOutput?: {
    readonly namespace: 'dsh'
    readonly name: string
    readonly output: string | Record<string, unknown>[]
    readonly retain: true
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
      if (toolStep) continue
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

async function recoveredToolOutput(
  messages: readonly RequestMessage[],
  provider: string,
  resolveImageUrl: CodexImageUrlResolver,
  codexToolNames?: ReadonlyMap<string, string>,
): Promise<PreparedCodexHistory['toolOutput']> {
  const result = messages.at(-1)
  if (result?.role !== 'tool' || result.source.kind !== 'tool') return undefined
  // turn/start.toolOutput carries a name but no call ID. Only the immediately
  // preceding single-call step can establish an unambiguous match.
  const message = messages.at(-2)
  if (message?.role !== 'assistant' || message.source.kind !== 'model' || message.source.provider !== provider) return undefined
  const calls = message.content.filter(block => block.type === 'tool-call')
  const call = calls[0]
  if (calls.length !== 1 || !call || call.id !== result.toolCallId || call.id !== result.source.callId) return undefined
  return {
    namespace: 'dsh',
    name: codexToolNames?.get(call.name) ?? call.name,
    output: await toolOutput(result, resolveImageUrl),
    retain: true,
  }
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
  const checkpoint = ignoreCheckpoint ? undefined : latestCheckpoint(messages, provider)
  const pending = checkpoint === undefined ? messages : messages.slice(checkpoint.pendingStart)
  let inputStart = pending.length
  while (inputStart > 0 && isCurrentTurnInput(pending[inputStart - 1] as RequestMessage)) inputStart -= 1
  const historical = pending.slice(0, inputStart)
  const current = pending.slice(inputStart)
  if (checkpoint?.state.toolPolicyVersion === 1) {
    const id = checkpoint.state.pendingCallId
    const step = historical[0]
    const calls = step?.role === 'assistant' ? step.content.filter(block => block.type === 'tool-call') : []
    if (id !== undefined || (calls.length > 0 && step?.role === 'assistant' && step.source.kind === 'model' && step.source.provider === provider)) {
      const result = historical[1]
      if (!id || calls.length !== 1 || calls[0]?.id !== id ||
        step?.role !== 'assistant' || step.source.kind !== 'model' || replayState(step.source.replayState)?.pendingCallId !== id ||
        result?.role !== 'tool' || result.source.kind !== 'tool' || result.toolCallId !== id || result.source.callId !== id) {
        throw new Error('codex-plugin-dsh: unknown tool outcome or mismatched call checkpoint; refusing automatic replay')
      }
    }
    if (!current.length && historical.some(message => message.role === 'tool') &&
      (!id || historical.length !== 2)) {
      throw new Error('codex-plugin-dsh: missing or ambiguous tool call checkpoint; refusing automatic replay')
    }
  }
  if (current.length === 0) {
    if (checkpoint !== undefined) {
      const toolOutput = await recoveredToolOutput(historical, provider, resolveImageUrl, codexToolNames)
      if (toolOutput !== undefined) {
        return { checkpoint: checkpoint.state, injectItems: [], turnInput: [], toolOutput }
      }
      if (historical.some(message => message.role === 'tool')) {
        throw new Error(
          'codex-plugin-dsh: DSH has tool results but no matching Codex dynamic-tool call to resume; refusing to replay unrelated history.',
        )
      }
    }
    throw new Error('codex-plugin-dsh: the current Codex turn has no user input')
  }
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
  return {
    ...checkpoint === undefined ? {} : { checkpoint: checkpoint.state },
    injectItems: await responseItems(historical, resolveImageUrl, codexToolNames),
    turnInput,
  }
}
