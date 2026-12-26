import {
  AttachmentId,
  type ImageAttachmentRef,
} from '@deepseek-ai/dsh-attachment'
import {
  ToolCallId,
  createAssistantMessage,
  createDeveloperMessage,
  createToolResultMessage,
  createUserMessage,
  type Message,
} from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import {
  verifyOrRebuildHistory,
  assertRecordedToolResult,
  prepareCodexHistory,
  prepareCodexToolStepRebuild,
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

  it('detaches an aborted Bash call only on explicit fresh recovery input', async () => {
    const id = ToolCallId('abort')
    const state = { ...checkpoint(), pendingCallId: id, toolPolicyVersion: 1 as const }
    const call = createAssistantMessage({
      content: [{ type: 'tool-call', id, name: 'bash', arguments: '{"command":"never-repeat"}' }],
      source: { provider, model: 'gpt-test', replayState: state },
    })
    const names = new Map([['bash', 'bash']])
    const skip = user('跳过中断命令')
    const context = createUserMessage({ content: [{ type: 'text', text: '跳过中断命令' }], source: { kind: 'user-approval' } })
    async function recover(input: Message[], text = 'Error: tool call aborted', isError = true, items: unknown[] = []) {
      const result = createToolResultMessage({ callId: id, content: [{ type: 'text', text }], isError })
      const messages = [user('query'), call, result, ...input]
      const history = await prepareCodexHistory(messages, provider, resolveImageUrl, false, names)
      return verifyOrRebuildHistory(history, { id: state.threadId, turns: [{ id: state.turnId, items }] }, messages, resolveImageUrl, names)
    }
    const rebuilt = await recover([user('old retry'), skip, context])
    expect(rebuilt.recoveryOnly).toBe(true)
    expect(rebuilt.checkpoint).toBeUndefined()
    expect(rebuilt.toolOutput).toBeUndefined()
    expect(JSON.stringify(rebuilt)).not.toMatch(/never-repeat|old retry/)
    for (const input of [[], [context], [skip, user('继续')], [user('继续')]]) {
      await expect(recover(input)).rejects.toThrow('[missing-call]')
    }
    await expect(recover([skip], 'other')).rejects.toThrow('[missing-call]')
    await expect(recover([skip], undefined, false)).rejects.toThrow('[missing-call]')
    await expect(recover([skip], undefined, true, [{ id }])).rejects.toThrow('[call-type-mismatch]')
  })

  it('imports confirmed provider removal only on fresh input without replaying the call', async () => {
    const id = ToolCallId('remove')
    const state = { ...checkpoint(), pendingCallId: id, toolPolicyVersion: 1 as const }
    const call = createAssistantMessage({
      content: [{ type: 'tool-call', id, name: 'plugin_manager', arguments: '{"action":"remove_bundle","target":"codex-plugin-dsh"}' }],
      source: { provider, model: 'gpt-test', replayState: state },
    })
    const names = new Map([['plugin_manager', 'plugin_manager']])
    const recover = async (application: string, fresh = true, items: unknown[] = [], context: Message[] = []) => {
      const receipt = { stage: 'remove', target: 'codex-plugin-dsh', application, changed: true, packageResult: { exitCode: 0 } }
      const result = createToolResultMessage({ callId: id, content: [{ type: 'text', text: JSON.stringify(receipt) }], isError: false })
      const messages = [user('switch'), call, result, ...(fresh ? [user('done')] : []), ...context]
      const history = await prepareCodexHistory(messages, provider, resolveImageUrl, false, names)
      return verifyOrRebuildHistory(history, { id: state.threadId, turns: [{ id: state.turnId, items }] }, messages, resolveImageUrl, names)
    }
    const rebuilt = await recover('applied')
    expect(rebuilt.checkpoint).toBeUndefined()
    expect(rebuilt.toolOutput).toBeUndefined()
    expect(rebuilt.injectItems.map(item => item.type)).toEqual(['message', 'message'])
    expect(rebuilt.turnInput).toMatchObject([{ text: 'done' }])
    const reminder = createUserMessage({
      content: [{ type: 'text', text: '<system-reminder>time</system-reminder>' }],
      source: { kind: 'user-approval' },
    })
    const withContext = await recover('applied', true, [], [reminder])
    expect(withContext.turnInput).toMatchObject([{ text: 'done' }, { text: '<system-reminder>time</system-reminder>' }])
    await expect(recover('applied', false, [], [reminder])).rejects.toThrow('[missing-call]')
    await expect(recover('pending')).rejects.toThrow('[missing-call]')
    await expect(recover('applied', false)).rejects.toThrow('[missing-call]')
    await expect(recover('applied', true, [{ id, type: 'other' }])).rejects.toThrow('[call-type-mismatch]')
  })

  it('requires the same durable call and result, including when a new user message follows', async () => {
    const id = ToolCallId('pending')
    const state = { ...checkpoint(), pendingCallId: id, toolPolicyVersion: 1 as const }
    const call = createAssistantMessage({
      content: [{ type: 'tool-call', id, name: 'mcp__search', arguments: '{"q":"x"}' }],
      source: { provider, model: 'gpt-test', replayState: state },
    })
    const result = createToolResultMessage({
      callId: id, content: [{ type: 'text', text: 'saved' }], isError: false,
    })
    const prepare = (messages: Message[], rebuild = false) => prepareCodexHistory(messages, provider,
      resolveImageUrl, rebuild, new Map([['mcp__search', 'alias']]))
    const item = { id, type: 'dynamicToolCall', namespace: 'dsh', tool: 'alias', arguments: { q: 'x' },
      status: 'completed', contentItems: [{ type: 'inputText', text: 'saved' }], success: true }
    const turn = { id: state.turnId, items: [item] }
    const thread = { id: state.threadId, turns: [turn] }
    const prepared = await prepare([call, result])
    const check = (items: unknown[]) => assertRecordedToolResult(prepared, {
      ...thread, turns: [{ ...turn, items }],
    })
    // Cancellation can leave only the outer exec in the rollout.
    expect(() => check([{ type: 'customToolCall', id: 'outer', name: 'exec' }])).toThrow('[missing-call]')
    expect(() => check([item, item])).toThrow('[duplicate-call]')
    expect(() => check([{ ...item, arguments: { q: 'private-input' } }])).toThrow('[arguments-mismatch]')
    expect(() => check([{ ...item, contentItems: [] }])).toThrow('[content-mismatch]')
    for (const tail of [[], [user('continue')]]) {
      await expect(prepare([call, ...tail])).rejects.toThrow(/unknown tool outcome/)
      await expect(prepare([call, result, ...tail], true)).rejects.toThrow(/pending tool checkpoint/)
      await expect(prepare([call, result, call, result, ...tail])).rejects.toThrow(/unknown tool outcome/)
      const history = await prepare([call, result, ...tail])
      expect(history.injectItems).toEqual([])
      expect(history.turnInput).toHaveLength(tail.length)
      expect(() => assertRecordedToolResult(history, thread)).not.toThrow()
      const failed = { ...turn, status: 'failed', error: { codexErrorInfo: 'contextWindowExceeded',
        message: 'Error running remote compact task: context exceeded' } }
      const empty = { id: 'retry', status: 'interrupted', error: null, items: [] }
      expect(() => assertRecordedToolResult(history, { ...thread, turns: [failed, empty] })).not.toThrow()
      const retry = { ...failed, id: 'retry-failed', items: [] }
      expect(() => assertRecordedToolResult(history, { ...thread, turns: [failed, retry, empty] })).not.toThrow()
      for (const turns of [[turn, empty], [failed, empty, empty], [failed, { ...empty, id: turn.id }],
        [failed, { ...empty, status: 'completed' }], [failed, { ...empty, items: [{ type: 'userMessage' }] }],
        [failed, { ...empty, error: {} }], [failed, { ...empty, items: [item] }], [failed, { ...retry, error: {} }],
        [{ ...failed, error: { ...failed.error, message: 'other' } }, empty]]) {
        expect(() => assertRecordedToolResult(history, { ...thread, turns })).toThrow(/pending verification/)
      }
      for (const bad of [{ id: 'other' }, { namespace: 'other' }, { tool: 'other' }, { arguments: {} },
        { status: 'inProgress' }, { success: false }, { contentItems: [] }]) {
        expect(() => assertRecordedToolResult(history, { ...thread, turns: [{ ...turn, items: [{ ...item, ...bad }] }] }))
          .toThrow(/pending verification/)
      }
      for (const turns of [[], [turn, turn], [{ ...turn, id: 'wrong' }], [{ ...turn, items: [item, item] }]]) {
        expect(() => assertRecordedToolResult(history, { ...thread, turns })).toThrow(/pending verification/)
      }
    }
  })

  it('rebuilds from canonical history when a verified receipt has a later Codex turn', async () => {
    const id = ToolCallId('lookup-after-cancel')
    const state = { ...checkpoint(), pendingCallId: id, toolPolicyVersion: 1 as const }
    const call = createAssistantMessage({
      content: [{ type: 'tool-call', id, name: 'lookup', arguments: '{"q":"x"}' }],
      source: { provider, model: 'gpt-test', replayState: { response: state } },
    })
    const result = createToolResultMessage({
      callId: id, content: [{ type: 'text', text: 'saved result' }], isError: false,
    })
    const messages = [user('first request'), call, result, user('next request')]
    const names = new Map([['lookup', 'lookup']])
    const history = await prepareCodexHistory(messages, provider, resolveImageUrl, false, names)
    const item = {
      id, type: 'dynamicToolCall', namespace: 'dsh', tool: 'lookup', arguments: { q: 'x' },
      status: 'completed', success: true, contentItems: [{ type: 'inputText', text: 'saved result' }],
    }
    const thread = {
      id: state.threadId,
      turns: [
        { id: state.turnId, items: [item] },
        { id: 'later-turn', items: [{ type: 'userMessage', id: 'later-user' }] },
      ],
    }
    expect(() => assertRecordedToolResult(history, thread)).toThrow('[unexpected-later-turn]')
    for (const later of [
      { id: state.turnId, items: [] },
      { id: '', items: [] },
      { id: 'retry', items: [{ type: 'dynamicToolCall', id: 'another-call' }] },
      { id: 'retry', items: [{ type: 'unknown' }] },
    ]) {
      await expect(verifyOrRebuildHistory(
        history, { ...thread, turns: [thread.turns[0], later] }, messages, resolveImageUrl, names, provider,
      )).rejects.toThrow(/pending verification/)
    }
    const rebuilt = await verifyOrRebuildHistory(
      history, thread, messages, resolveImageUrl, names, provider,
    )
    expect(rebuilt.checkpoint).toBeUndefined()
    expect(rebuilt.toolOutput).toBeUndefined()
    expect(rebuilt.injectItems).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'first request' }] },
      {
        type: 'function_call', call_id: id, name: 'lookup',
        arguments: '{"q":"x"}', status: 'completed',
      },
      { type: 'function_call_output', call_id: id, output: 'saved result' },
    ])
    expect(rebuilt.turnInput).toEqual([{ type: 'text', text: 'next request', text_elements: [] }])

    const mismatched = {
      ...thread,
      turns: [
        { ...thread.turns[0], items: [{ ...item, contentItems: [{ type: 'inputText', text: 'other' }] }] },
        thread.turns[1],
      ],
    }
    await expect(verifyOrRebuildHistory(
      history, mismatched, messages, resolveImageUrl, names, provider,
    )).rejects.toThrow('[content-mismatch]')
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
        .rejects.toThrow(/checkpoint/)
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

  it('rejects an unbound Codex tool step even with later user input', async () => {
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
    )).rejects.toThrow(/checkpoint/)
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

  it('rebuilds a completed pending tool step and omits tool-change notices', async () => {
    const id = ToolCallId('skill-call')
    const state = { ...checkpoint(), pendingCallId: id, toolPolicyVersion: 1 as const }
    const call = createAssistantMessage({
      content: [{ type: 'tool-call', id, name: 'skill', arguments: '{"name":"office"}' }],
      source: { provider, model: 'gpt-test', replayState: { response: state } },
    })
    const result = createToolResultMessage({
      callId: id, content: [{ type: 'text', text: 'office skill loaded' }], isError: false,
    })
    const developer = createDeveloperMessage({
      source: { kind: 'tool-registry' },
      content: [{ type: 'tool-addition', toolName: 'document_convert' }],
    })
    const prepared = await prepareCodexToolStepRebuild(
      [user('use the office skill'), call, result, developer],
      provider,
      resolveImageUrl,
      new Map([['skill', 'skill'], ['document_convert', 'document_convert']]),
    )
    expect(prepared).toEqual({
      injectItems: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'use the office skill' }] },
        {
          type: 'function_call', call_id: id, name: 'skill',
          arguments: '{"name":"office"}', status: 'completed',
        },
        { type: 'function_call_output', call_id: id, output: 'office skill loaded' },
      ],
      turnInput: [],
    })
  })

  it.each([false, true])('keeps an oversized result with its call across catalog changes (retry: %s)', async retry => {
    const id = ToolCallId('large-result')
    const state = { ...checkpoint(), pendingCallId: id, toolPolicyVersion: 1 as const }
    const call = createAssistantMessage({
      content: [{ type: 'tool-call', id, name: 'skill', arguments: '{}' }],
      source: { provider, model: 'gpt-test', replayState: state },
    })
    const output = '文'.repeat(70_000)
    const result = createToolResultMessage({ callId: id, content: [{ type: 'text', text: output }], isError: false })
    const prepared = await prepareCodexToolStepRebuild(
      [user('x'.repeat(220_000)), user('load skill'), call, result, ...(retry ? [user('continue')] : [])],
      provider, resolveImageUrl, new Map([['skill', 'skill']]),
    )
    expect(prepared.injectItems.map(item => item.type)).toEqual([
      'message', 'message', 'function_call', 'function_call_output',
    ])
    expect(prepared.injectItems[1]).toMatchObject({ content: [{ text: 'load skill' }] })
    expect(prepared.injectItems[2]?.call_id).toBe(id)
    expect(prepared.injectItems[3]).toEqual({ type: 'function_call_output', call_id: id, output })
    expect(prepared.turnInput.map(item => item.type === 'text' && item.text)).toEqual(retry ? ['continue'] : [])
  })

  it('refuses to rebuild a pending tool step without its matching result', async () => {
    const id = ToolCallId('skill-call')
    const state = { ...checkpoint(), pendingCallId: id, toolPolicyVersion: 1 as const }
    const call = createAssistantMessage({
      content: [{ type: 'tool-call', id, name: 'skill', arguments: '{}' }],
      source: { provider, model: 'gpt-test', replayState: { response: state } },
    })
    await expect(prepareCodexToolStepRebuild(
      [user('use the office skill'), call],
      provider,
      resolveImageUrl,
      new Map([['skill', 'skill']]),
    )).rejects.toThrow(/pending verification/)
  })
})

it('bounds rebuilt branch history without changing the current input', async () => {
  const assistant = createAssistantMessage({
    content: [{ type: 'text', text: 'recent answer' }],
    source: { provider, model: 'gpt-test', replayState: checkpoint() },
  })
  const replay = await prepareCodexHistory(
    [user('旧'.repeat(90000)), user('recent question'), assistant, user('next')],
    provider, resolveImageUrl, true,
  )
  expect(JSON.stringify(replay.injectItems)).not.toContain('旧')
  expect(JSON.stringify(replay.injectItems)).toContain('recent question')
  expect(JSON.stringify(replay.injectItems)).toContain('recent answer')
  expect(replay.turnInput).toEqual([{ type: 'text', text: 'next', text_elements: [] }])
})

describe('recovery from a durable DSH result without a Codex receipt', () => {
  const id = ToolCallId('durable')
  const state = { ...checkpoint(), pendingCallId: id, toolPolicyVersion: 1 as const }
  const reminder = createUserMessage({ source: { kind: 'user-approval' }, content: [{ type: 'text', text: 'context' }] })
  const interrupted = 'Error: tool call aborted: execution canceled; retained variables were preserved'
  async function recover(text: string, isError: boolean, tail: Message[], items: unknown[] = []) {
    const call = createAssistantMessage({
      content: [{ type: 'tool-call', id, name: 'cua_run_code', arguments: '{}' }],
      source: { provider, model: 'test', replayState: state },
    })
    const result = createToolResultMessage({ callId: id, content: [{ type: 'text', text }], isError })
    const messages = [user('run'), call, result, ...tail]
    const names = new Map([['cua_run_code', 'cua_run_code']])
    const history = await prepareCodexHistory(messages, provider, resolveImageUrl, false, names)
    return verifyOrRebuildHistory(history, { id: state.threadId, turns: [{ id: state.turnId, items }] },
      messages, resolveImageUrl, names)
  }
  it('imports a successful result exactly once on human input', async () => {
    const r = await recover('saved', false, [user('next'), reminder])
    expect(r.toolOutput).toBeUndefined()
    expect(r.checkpoint).toBeUndefined()
    expect(r.injectItems.filter(i => i.call_id === id)).toEqual([
      expect.objectContaining({ type: 'function_call' }),
      { type: 'function_call_output', call_id: id, output: 'saved' },
    ])
    expect(r.turnInput).toHaveLength(2)
  })
  it('preserves an ordinary failure as a failure', async () => {
    const r = await recover('invalid arguments', true, [user('explain')])
    expect(r.injectItems.at(-1)?.output).toContain('invalid arguments')
    expect(r.injectItems.at(-1)?.output).toMatch(/failed/i)
  })
  it('blocks tools after partial execution and discards retry prompts', async () => {
    const r = await recover(interrupted, true, [user('repeat everything'), reminder])
    expect(r.recoveryOnly).toBe(true)
    expect(JSON.stringify(r.turnInput)).not.toContain('repeat everything')
    expect(JSON.stringify(r.turnInput)).toContain('interrupted')
  })
  it('rejects missing input, empty failures and conflicting receipts', async () => {
    for (const tail of [[], [reminder], [user(' '), reminder]]) {
      await expect(recover('saved', false, tail)).rejects.toThrow('[missing-call]')
    }
    await expect(recover('', true, [user('next')])).rejects.toThrow(/pending verification/)
    await expect(recover('saved', false, [user('next')], [{ id, type: 'other' }])).rejects.toThrow('[call-type-mismatch]')
  })
})

it('requires human input after a recovery-only acknowledgement even when rebuilding', async () => {
  const acknowledgement = createAssistantMessage({
    content: [{ type: 'text', text: 'interrupted' }],
    source: { provider, model: 'test', replayState: { ...checkpoint(), recoveryOnly: true } },
  })
  const notice = createUserMessage({ source: { kind: 'user-approval' }, content: [{ type: 'text', text: 'update' }] })
  for (const rebuild of [false, true]) {
    await expect(prepareCodexHistory([acknowledgement, notice], provider, resolveImageUrl, rebuild))
      .rejects.toThrow(/waiting for new user instructions/)
    await expect(prepareCodexHistory([acknowledgement, user('inspect'), notice], provider, resolveImageUrl, rebuild))
      .resolves.toMatchObject({ turnInput: [{ text: 'inspect' }, { text: 'update' }] })
  }
})
