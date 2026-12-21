import {
  AttachmentId,
  type ImageAttachmentRef,
} from '@deepseek-ai/dsh-attachment'
import {
  ToolCallId,
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  type Message,
} from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import {
  prepareCodexHistory,
  responseItems,
  type CodexReplayState,
} from '../src/history.ts'

const provider = 'codex-app-server'
const imageRef: ImageAttachmentRef = {
  attachmentId: AttachmentId('image-1'),
  mediaType: 'image/png',
  bytes: 68,
  width: 1,
  height: 1,
  name: 'pixel.png',
}
const resolveImageUrl = async (attachment: ImageAttachmentRef): Promise<string> =>
  `data:${attachment.mediaType};base64,${attachment.attachmentId}`

function user(text: string): Message {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function checkpoint(threadId = 'thread-1', turnId = 'turn-1'): CodexReplayState {
  return {
    kind: 'codex-app-server',
    version: 1,
    threadId,
    turnId,
    sessionId: 'session-1',
    toolSignature: 'tools-1',
    systemSignature: '["", "gpt-test"]',
  }
}

describe('prepareCodexHistory', () => {
  it('uses all trailing user messages as a fresh turn', async () => {
    await expect(prepareCodexHistory([user('context'), user('task')], provider, resolveImageUrl)).resolves.toEqual({
      injectItems: [],
      turnInput: [
        { type: 'text', text: 'context', text_elements: [] },
        { type: 'text', text: 'task', text_elements: [] },
      ],
    })
  })

  it('passes current images to App Server as inline turn input', async () => {
    const input = createUserMessage({
      content: [
        { type: 'text', text: 'describe this' },
        { type: 'image', attachment: imageRef },
      ],
      source: { kind: 'user' },
    })
    await expect(prepareCodexHistory([input], provider, resolveImageUrl)).resolves.toEqual({
      injectItems: [],
      turnInput: [
        { type: 'text', text: 'describe this', text_elements: [] },
        { type: 'image', url: 'data:image/png;base64,image-1' },
      ],
    })
  })

  it('pins the newest compatible Codex checkpoint', async () => {
    const state = checkpoint()
    const assistant = createAssistantMessage({
      content: [{ type: 'text', text: 'prior answer' }],
      source: { provider, model: 'gpt-test', replayState: state },
    })
    await expect(prepareCodexHistory(
      [user('old'), assistant, user('next')],
      provider,
      resolveImageUrl,
    )).resolves.toEqual({
      checkpoint: state,
      injectItems: [],
      turnInput: [{ type: 'text', text: 'next', text_elements: [] }],
    })
  })

  it('rebuilds legacy checkpoints without system signature to establish thread invariants', async () => {
    const { systemSignature: _systemSignature, ...legacy } = checkpoint()
    const assistant = createAssistantMessage({
      content: [{ type: 'text', text: 'legacy answer' }],
      source: { provider, model: 'gpt-test', replayState: { response: legacy } },
    })
    await expect(prepareCodexHistory([user('old prompt'), assistant, user('new prompt')], provider, resolveImageUrl))
      .resolves.toMatchObject({ checkpoint: { threadId: 'thread-1' }, injectItems: [], turnInput: [{ text: 'new prompt' }] })
  })

  it('preserves the thread checkpoint across multiple user turns', async () => {
    const first = checkpoint()
    const assistant = createAssistantMessage({
      content: [{ type: 'text', text: 'first response' }],
      source: { provider, model: 'gpt-test', replayState: { response: first } },
    })
    await expect(prepareCodexHistory([user('first'), assistant, user('second')], provider, resolveImageUrl))
      .resolves.toMatchObject({ checkpoint: first, injectItems: [], turnInput: [{ text: 'second' }] })
  })

  it('recovers a completed DSH tool result into the original Codex thread', async () => {
    const state = checkpoint()
    const completed = createAssistantMessage({
      content: [{ type: 'text', text: 'prior answer' }],
      source: { provider, model: 'gpt-test', replayState: state },
    })
    const callId = ToolCallId('call-pending')
    const call = createAssistantMessage({
      content: [{ type: 'tool-call', id: callId, name: 'mcp__search', arguments: '{"query":"weather"}' }],
      source: { provider, model: 'gpt-test' },
    })
    const result = createToolResultMessage({
      callId,
      content: [{ type: 'text', text: 'side effect completed' }],
      isError: false,
    })
    await expect(prepareCodexHistory(
      [user('original request'), completed, user('search weather'), call, result],
      provider,
      resolveImageUrl,
      false,
      new Map([['mcp__search', 'dsh_mcp__search']]),
    )).resolves.toEqual({
      checkpoint: state,
      injectItems: [],
      turnInput: [],
      toolOutput: {
        namespace: 'dsh',
        name: 'dsh_mcp__search',
        output: 'side effect completed',
        retain: true,
      },
    })
  })

  it('rejects stale, duplicated and inconsistently attributed tool results', async () => {
    const completed = createAssistantMessage({
      content: [{ type: 'text', text: 'answer' }],
      source: { provider, model: 'test', replayState: checkpoint() },
    })
    const call = (id: string) => createAssistantMessage({
      content: [{ type: 'tool-call', id: ToolCallId(id), name: 'lookup', arguments: '{}' }],
      source: { provider, model: 'test' },
    })
    const result = createToolResultMessage({
      callId: ToolCallId('old'), content: [{ type: 'text', text: 'old result' }], isError: false,
    })
    for (const tail of [
      [call('old'), result, call('new'), result],
      [call('old'), result, result],
      [call('old'), user('next request'), result],
      [createAssistantMessage({
        source: { provider, model: 'test' },
        content: [...call('old').content, ...call('new').content],
      }), result],
      [call('old'), { ...result, source: { ...result.source, callId: ToolCallId('other') } }],
    ]) {
      await expect(prepareCodexHistory([completed, ...tail], provider, resolveImageUrl))
        .rejects.toThrow('no matching Codex dynamic-tool call')
    }
  })

  it('does not treat unrelated tool output as a pending Codex dynamic call', async () => {
    const state = checkpoint()
    const completed = createAssistantMessage({
      content: [{ type: 'text', text: 'prior answer' }],
      source: { provider, model: 'gpt-test', replayState: state },
    })
    const result = createToolResultMessage({
      callId: ToolCallId('call-unrelated'),
      content: [{ type: 'text', text: 'side effect completed' }],
      isError: false,
    })
    await expect(prepareCodexHistory([user('request'), completed, result], provider, resolveImageUrl))
      .rejects.toThrow('no matching Codex dynamic-tool call')
  })

  it('imports intervening completed text and tool history', async () => {
    const foreignCall = ToolCallId('call-1')
    const foreign = createAssistantMessage({
      content: [
        { type: 'text', text: 'checking' },
        { type: 'tool-call', id: foreignCall, name: 'read_file', arguments: '{"path":"a"}' },
      ],
      source: { provider: 'deepseek', model: 'deepseek-chat' },
    })
    const result = createToolResultMessage({
      callId: foreignCall,
      content: [{ type: 'text', text: 'contents' }],
      isError: false,
    })
    const prepared = await prepareCodexHistory(
      [user('read a'), foreign, result, user('continue')],
      provider,
      resolveImageUrl,
    )
    expect(prepared.turnInput).toEqual([{ type: 'text', text: 'continue', text_elements: [] }])
    expect(prepared.injectItems).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'read a' }] },
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'checking', annotations: [] }],
      },
      {
        type: 'function_call',
        call_id: 'call-1',
        name: 'read_file',
        arguments: '{"path":"a"}',
        status: 'completed',
      },
      { type: 'function_call_output', call_id: 'call-1', output: 'contents' },
    ])
  })

  it('continues from the last checkpoint across an intermediate Codex tool step', async () => {
    const state = checkpoint()
    const completed = createAssistantMessage({
      content: [{ type: 'text', text: 'prior answer' }],
      source: { provider, model: 'gpt-test', replayState: state },
    })
    const callId = ToolCallId('call-pending')
    const call = createAssistantMessage({
      content: [{ type: 'tool-call', id: callId, name: 'echo', arguments: '{"text":"x"}' }],
      source: { provider, model: 'gpt-test' },
    })
    const result = createToolResultMessage({
      callId,
      content: [{ type: 'text', text: 'x' }],
      isError: false,
    })
    await expect(prepareCodexHistory(
      [user('old'), completed, call, result, user('next')],
      provider,
      resolveImageUrl,
    )).resolves.toEqual({
      checkpoint: state,
      injectItems: [
        {
          type: 'function_call',
          call_id: 'call-pending',
          name: 'echo',
          arguments: '{"text":"x"}',
          status: 'completed',
        },
        { type: 'function_call_output', call_id: 'call-pending', output: 'x' },
      ],
      turnInput: [{ type: 'text', text: 'next', text_elements: [] }],
    })
  })

  it('rebuilds importable DSH history when a caller discards the checkpoint', async () => {
    const completed = createAssistantMessage({
      content: [{ type: 'text', text: 'prior answer' }],
      source: { provider, model: 'gpt-test', replayState: checkpoint() },
    })
    await expect(prepareCodexHistory(
      [user('old'), completed, user('next')],
      provider,
      resolveImageUrl,
      true,
    )).resolves.toEqual({
      injectItems: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'old' }] },
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'prior answer', annotations: [] }],
        },
      ],
      turnInput: [{ type: 'text', text: 'next', text_elements: [] }],
    })
  })

  it('imports historical user and tool-result images as inline Responses items', async () => {
    const callId = ToolCallId('call-image')
    const historicalImage = createUserMessage({
      content: [{ type: 'image', attachment: imageRef }],
      source: { kind: 'user' },
    })
    const call = createAssistantMessage({
      content: [{ type: 'tool-call', id: callId, name: 'inspect_image', arguments: '{}' }],
      source: { provider: 'deepseek', model: 'deepseek-chat' },
    })
    const result = createToolResultMessage({
      callId,
      content: [{ type: 'text', text: 'result' }, { type: 'image', attachment: imageRef }],
      isError: false,
    })
    const prepared = await prepareCodexHistory(
      [historicalImage, call, result, user('continue')],
      provider,
      resolveImageUrl,
    )
    expect(prepared.injectItems).toEqual([
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_image', image_url: 'data:image/png;base64,image-1' }],
      },
      {
        type: 'function_call',
        call_id: 'call-image',
        name: 'inspect_image',
        arguments: '{}',
        status: 'completed',
      },
      {
        type: 'function_call_output',
        call_id: 'call-image',
        output: [
          { type: 'input_text', text: 'result' },
          { type: 'input_image', image_url: 'data:image/png;base64,image-1' },
        ],
      },
    ])
  })

  it('omits foreign reasoning while preserving the assistant answer', async () => {
    const foreign = createAssistantMessage({
      content: [{ type: 'reasoning', text: 'private chain' }, { type: 'text', text: 'answer' }],
      source: { provider: 'deepseek', model: 'deepseek-reasoner' },
    })
    await expect(responseItems([foreign], resolveImageUrl)).resolves.toEqual([
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'answer', annotations: [] }],
      },
    ])
  })

  it('rebuilds from visible history after an interrupted reply, even with an older checkpoint', async () => {
    const complete = createAssistantMessage({
      content: [{ type: 'text', text: 'done' }],
      source: { provider, model: 'gpt-test', replayState: checkpoint() },
    })
    const partial = createAssistantMessage({
      content: [{ type: 'text', text: 'partial' }],
      source: { provider, model: 'gpt-test' },
    })
    for (const prefix of [[], [user('first'), complete]]) {
      const history = [...prefix, user('work'), partial]
      expect(await prepareCodexHistory([...history, user('next')], provider, resolveImageUrl)).toEqual({
        injectItems: await responseItems(history, resolveImageUrl),
        turnInput: [{ type: 'text', text: 'next', text_elements: [] }],
      })
    }
    await expect(prepareCodexHistory([complete, partial], provider, resolveImageUrl))
      .rejects.toThrow('no compatible App Server checkpoint')
  })

  it('rejects an explicitly incompatible checkpoint', async () => {
    const old = createAssistantMessage({
      content: [{ type: 'text', text: 'answer' }],
      source: { provider, model: 'gpt-test', replayState: { ...checkpoint(), version: 2 } },
    })
    await expect(prepareCodexHistory(
      [old, user('next')],
      provider,
      resolveImageUrl,
    )).rejects.toThrow('no compatible App Server checkpoint')
  })
})
