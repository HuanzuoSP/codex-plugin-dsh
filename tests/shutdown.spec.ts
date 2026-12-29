import { channel } from 'node:diagnostics_channel'
import { PassThrough } from 'node:stream'
import { setImmediate as tick } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { BlockAssembler, createAssistantMessage, createToolResultMessage, createUserMessage, ToolCallId, type Message } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it, vi } from 'vitest'
import { codexToolSignature } from '../src/tools.ts'
import { CodexAppServerAdapter, CODEX_APP_SERVER_PROVIDER } from '../src/adapter.ts'

function fixture(tool = 'bash', resumedThreadId = 't', autoCall = true, policyReply = 'ok', turnTimeoutMs = 30000) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const write = vi.spyOn(stdin, 'write')
  const done = Promise.withResolvers<{ exitCode: number; signal: null }>()
  const terminate = vi.fn(() => done.resolve({ exitCode: 0, signal: null }))
  const sessionId = SessionId('cancel')
  let sessionMessages: readonly Message[] = []
  const session = { header: { cwd: process.cwd() }, deriveMessages: () => sessionMessages }
  const signal = new AbortController()
  const accountErrors: string[] = []
  const requests: string[] = []
  const modelRequests: string[] = []
  const send = (frame: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  let recordedTurns: unknown[] = []
  let wireTool = tool
  const call = (id: number, args: object = {}) => send({
    id, method: 'item/tool/call',
    params: { threadId: 't', turnId: 'u', callId: String(id), namespace: 'dsh', tool: wireTool, arguments: args },
  })
  const approval = vi.fn(({ signal }: { signal: AbortSignal }) =>
    new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })))
  const ctx = Object.assign(new Context(), {
    approval: { request: approval },
    sessions: { get: () => session },
    agents: { get: () => ({}) },
    subprocess: {
      resolveExecutable: async () => 'codex.exe',
      spawn: () => ({
        stdin, stdout, collected: {}, terminate, done: done.promise,
        waitForExit: () => done.promise,
      }),
    },
  })
  const adapter = new CodexAppServerAdapter(ctx, {
    executable: 'codex', env: {}, modelCacheMs: 0, catalogTimeoutMs: 5000,
    turnTimeoutMs, disposeGraceMs: 100, stderrMaxBytes: 1024, modelPageSize: 100,
  })
  stdin.on('data', chunk => {
    if (!chunk.length) return
    const { id, method, params } = JSON.parse(String(chunk))
    if (method === 'thread/start') wireTool = params.dynamicTools[0]?.tools[0]?.name ?? tool
    if (!id || !method) return
    requests.push(method)
    if (method === 'account/read' && accountErrors.length) {
      send({ id, error: { code: -32603, message: accountErrors.shift() } })
      return
    }
    if (method === 'model/list') {
      modelRequests.push(id)
      return
    }
    const result = method === 'thread/start' ? { thread: { id: 't' } }
      : method === 'thread/resume' ? { thread: { id: resumedThreadId, turns: recordedTurns } }
      : method === 'turn/start' ? { turn: { id: 'u' } } : {}
    if (method === 'thread/start' || method === 'thread/resume') {
      const policy = { ...params.toolSourcePolicy }
      if (policyReply === 'downgrade') policy.mode = 'default'
      if (policyReply === 'version') policy.version = 2
      if (policyReply === 'mismatch') policy.catalogSignature = 'wrong'
      if (policyReply !== 'missing') Object.assign(result, { toolSourcePolicy: policy })
    }
    send({ id, result })
    if (method === 'turn/start') {
      if (autoCall) call(1)
      else finishReply()
    }
  })
  function finishReply() {
    send({ method: 'item/completed', params: { threadId: 't', turnId: 'u',
      item: { type: 'agentMessage', id: 'b', phase: 'final_answer', text: 'secret reply' } } })
    send({ method: 'turn/completed', params: { threadId: 't', turn: { id: 'u', status: 'completed' } } })
  }
  async function start(resume: boolean | number = false, onChunk?: (chunk: Parameters<BlockAssembler['push']>[0]) => void, finish = 'tool-calls') {
    const chunks = []
    const messages = resume ? [createToolResultMessage({
      callId: ToolCallId(String(resume === true ? 1 : resume)), content: [{ type: 'text', text: 'ok' }], isError: false,
    })] : [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'test' }] })]
    if (sessionMessages.length === 0) sessionMessages = messages
    for await (const chunk of adapter.stream({
      provider: CODEX_APP_SERVER_PROVIDER, model: 'test', sessionId, signal: signal.signal,
      system: 'test', tools: [{ name: tool, description: tool, parameters: { type: 'object', properties: {} } }],
      messages,
    })) {
      onChunk?.(chunk)
      chunks.push(chunk)
    }
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: finish } })
  }
  async function cleanup() {
    await adapter.dispose()
    stdin.destroy()
    stdout.destroy()
    await tick()
    await ctx.fiber.dispose()
  }
  return {
    adapter, session, approval, send, start, cleanup, stdin, stdout, signal, sessionId, finishReply,
    terminate, done, call, write, modelRequests, accountErrors, requests, subprocess: ctx.subprocess,
    recordResult: (turnId: string, id: string, args: object, text: string) => {
      recordedTurns = [{ id: turnId, status: 'interrupted', items: [{
        type: 'dynamicToolCall', namespace: 'dsh', tool, id, arguments: args,
        status: 'completed', success: true, contentItems: [{ type: 'inputText', text }],
      }] }]
    },
    setRecordedTurns: (turns: unknown[]) => { recordedTurns = turns },
    setSessionMessages: (messages: readonly Message[]) => { sessionMessages = messages },
  }
}

it('renews the deadline on a matched reply and reports TIMEOUT when progress stops', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const f = fixture()
  try {
    await f.start()
    await vi.advanceTimersByTimeAsync(25000)
    const next = f.start(true)
    const timedOut = expect(next).rejects.toMatchObject({ code: 'TIMEOUT' })
    await tick()
    await vi.advanceTimersByTimeAsync(6000)
    expect(f.terminate).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(24000)
    await timedOut
    expect(f.terminate).toHaveBeenCalledTimes(1)
  } finally {
    vi.useRealTimers()
    await f.cleanup()
  }
})

it.each(['missing', 'downgrade', 'version', 'mismatch'])('rejects %s tool policy before starting a turn', async reply => {
  const f = fixture('bash', 't', true, reply)
  try {
    await expect(f.start()).rejects.toThrow(/tool policy/)
    expect(f.write.mock.calls.some(([data]) => String(data).includes('turn/start'))).toBe(false)
  } finally {
    await f.cleanup()
  }
})

it.each(['empty-catalog', 'no-call', 'tool-error'])('reports %s without message content', async outcome => {
  const f = fixture('probe', 't', outcome === 'tool-error')
  const diagnostics = channel('codex-plugin-dsh.tool-turn')
  const events: unknown[] = []
  const capture = (event: unknown) => { events.push(event) }
  diagnostics.subscribe(capture)
  try {
    const failed = outcome === 'tool-error'
    if (failed) await f.start()
    const messages = failed
      ? [createToolResultMessage({ callId: ToolCallId('1'), content: [{ type: 'text', text: 'secret error' }], isError: true })]
      : [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'secret input' }] })]
    if (failed) f.finishReply()
    const chunks = []
    for await (const chunk of f.adapter.stream({
      provider: CODEX_APP_SERVER_PROVIDER, model: 'test', sessionId: f.sessionId, system: 'test',
      tools: outcome === 'empty-catalog' ? [] : [{ name: 'probe', description: 'probe', parameters: { type: 'object', properties: {} } }],
      messages,
    })) chunks.push(chunk)
    expect(events).toMatchObject([{ outcome, count: outcome === 'empty-catalog' ? 0 : 1,
      calls: Number(failed), failures: Number(failed), threadId: 't', turnId: 'u' }])
    expect(JSON.stringify(events)).not.toContain('secret')
  } finally {
    diagnostics.unsubscribe(capture)
    await f.cleanup()
  }
})

it('binds the Codex slug to a prepared call while retaining the DSH preset ID', async () => {
  const f = fixture()
  const provider = CODEX_APP_SERVER_PROVIDER
  try {
    const catalog = f.adapter.listModels(provider)
    const prepared = f.adapter.prepareCall(provider, 'preset')
    await tick()
    f.send({ id: f.modelRequests[0], result: { data: [
      { id: 'preset', model: 'model-slug', displayName: 'Test model', contextWindow: 12345,
        supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'low' }, { reasoningEffort: 'ultra' }],
        defaultReasoningEffort: 'unknown' },
      { id: 'text-only', inputModalities: ['text', 'audio', 'text'] },
      { id: 'hidden', hidden: true },
    ], nextCursor: 'page2' } })
    await tick()
    f.send({ id: f.modelRequests[1], result: { data: [{ id: 'preset', model: 'other' }], nextCursor: null } })
    const call = await prepared
    expect(await catalog).toMatchObject([
      { id: 'preset', inputModalities: ['text', 'image'] },
      { id: 'text-only', inputModalities: ['text'] },
    ])
    expect(call.model).toMatchObject({ provider, id: 'preset', context: { contextWindow: 12345 } })
    expect(call.model.reasoning).toEqual({ efforts: [{ id: 'low', name: 'low' }, { id: 'ultra', name: 'ultra' }] })
    // A refresh after preparation must not change the target of the prepared request.
    const refresh = fixture()
    try {
      f.subprocess.spawn = refresh.subprocess.spawn
      const updated = f.adapter.listModels(provider)
      await tick()
      refresh.send({ id: refresh.modelRequests[0], result: {
        data: [{ id: 'preset', model: 'replacement', displayName: 'Replacement' }], nextCursor: null,
      } })
      expect(await updated).toMatchObject([{ id: 'preset', name: 'Replacement' }])
    } finally {
      await refresh.cleanup()
    }
    const wire = fixture()
    try {
      f.subprocess.spawn = wire.subprocess.spawn
      const step = new BlockAssembler()
      for await (const chunk of call.stream({
        provider, model: 'preset', sessionId: f.sessionId,
        tools: [{ name: 'bash', description: 'bash', parameters: { type: 'object', properties: {} } }],
        messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] })],
      })) step.push(chunk)
      expect(step.finish.kind).toBe('tool-calls')
      const frames = wire.write.mock.calls.filter(([data]) => String(data).trim()).map(([data]) => JSON.parse(String(data)))
        .filter(frame => ['thread/start', 'turn/start'].includes(frame.method))
      expect(frames.map(frame => frame.params.model)).toEqual(['model-slug', 'model-slug'])
    } finally {
      await f.adapter.dispose()
      await wire.cleanup()
    }
  } finally {
    await f.cleanup()
  }
})

it('retains explicit image exclusion and a supported default effort', async () => {
  const f = fixture()
  try {
    const exact = f.adapter.resolveModel(CODEX_APP_SERVER_PROVIDER, 'custom')
    await tick()
    f.send({ id: f.modelRequests[0], result: { data: [{
      id: 'custom', inputModalities: ['text'], defaultReasoningEffort: 'custom-level',
      supportedReasoningEfforts: [{ reasoningEffort: 'custom-level', description: 'Custom' }],
    }] } })
    expect(await exact).toMatchObject({
      id: 'custom', inputModalities: ['text'],
      reasoning: { defaultEffort: 'custom-level', efforts: [{ id: 'custom-level', description: 'Custom' }] },
    })
  } finally {
    await f.cleanup()
  }
})

it.each([0, 1])('cancels only catalog subscriber %i while the shared child serves the other', async index => {
  const f = fixture()
  const callers = [new AbortController(), new AbortController()] as const
  const results = callers.map(caller => f.adapter.resolveModel(CODEX_APP_SERVER_PROVIDER, 'test', caller.signal)
    .catch((error: unknown) => error))
  try {
    await tick()
    expect(f.modelRequests).toHaveLength(1)
    const reason = new Error('lookup cancelled')
    callers[index]!.abort(reason)
    await tick()
    expect(await Promise.race([results[index], tick()])).toBe(reason)
    expect(f.terminate).not.toHaveBeenCalled()
    f.send({ id: f.modelRequests[0], result: { data: [{ id: 'test', displayName: 'Shared' }], nextCursor: null } })
    expect(await results[1 - index]).toMatchObject({ id: 'test', name: 'Shared' })
    expect(f.terminate).toHaveBeenCalledOnce()
  } finally {
    await f.cleanup()
  }
})

it('terminates catalog discovery when the last subscriber cancels', async () => {
  const f = fixture()
  try {
    const request = f.adapter.resolveModel(CODEX_APP_SERVER_PROVIDER, 'test', f.signal.signal)
    await tick()
    f.signal.abort()
    await expect(request).rejects.toMatchObject({ name: 'AbortError' })
    await tick()
    expect(f.terminate).toHaveBeenCalledOnce()
  } finally {
    await f.cleanup()
  }
})

it.each(['models', 'usage'])('disposes a blocked %s handshake and rejects later work', async operation => {
  const f = fixture()
  const writing = Promise.withResolvers<void>()
  f.write.mockImplementation(() => { writing.resolve(); return false })
  try {
    const request = operation === 'models'
      ? f.adapter.listModels(CODEX_APP_SERVER_PROVIDER)
      : f.adapter.readUsage(f.signal.signal)
    const rejected = expect(request).rejects.toMatchObject({ name: 'AbortError' })
    await writing.promise
    await f.adapter.dispose()
    await rejected
    expect(f.terminate).toHaveBeenCalledOnce()
    await expect(f.adapter.listModels(CODEX_APP_SERVER_PROVIDER)).rejects.toMatchObject({ name: 'AbortError' })
    expect(f.write).toHaveBeenCalledOnce()
  } finally {
    await f.cleanup()
  }
})

it('does not return partial catalog data for malformed pagination', async () => {
  const f = fixture()
  try {
    const result = f.adapter.listModels(CODEX_APP_SERVER_PROVIDER)
    await tick()
    f.send({ id: f.modelRequests[0], result: { data: [{ id: 'test' }], nextCursor: 42 } })
    await expect(result).rejects.toThrow('invalid model cursor')
    expect(f.terminate).toHaveBeenCalledOnce()
  } finally {
    await f.cleanup()
  }
})

it('rejects a cyclic model cursor before requesting the same page twice', async () => {
  const f = fixture()
  const result = f.adapter.listModels(CODEX_APP_SERVER_PROVIDER).catch((error: unknown) => error)
  try {
    for (const [index, nextCursor] of ['a', 'b', 'a'].entries()) {
      await tick()
      expect(f.modelRequests).toHaveLength(index + 1)
      f.send({ id: f.modelRequests[index], result: { data: [{ id: 'test' }], nextCursor } })
    }
    await tick()
    expect(f.modelRequests).toHaveLength(3)
    expect(await result).toMatchObject({ message: expect.stringContaining('cursor') })
    expect(f.terminate).toHaveBeenCalledOnce()
  } finally {
    await f.cleanup()
  }
})

it.each(['commentary', 'final_answer'])('splits %s around tool calls without replaying prefixes', async phase => {
  const f = fixture()
  const emit = (method: string, data: object) => f.send({
    method, params: { threadId: 't', turnId: 'u', ...data },
  })
  const item = { type: 'agentMessage', id: 'a', phase, text: 'one' }
  const type = phase === 'commentary' ? 'reasoning' : 'text'
  try {
    await f.start()
    const first = new BlockAssembler()
    const pending = f.start(true, chunk => first.push(chunk))
    emit('item/started', { item })
    emit('item/agentMessage/delta', { itemId: 'a', delta: '!' })
    f.call(2)
    await pending
    expect(first.blocks()).toMatchObject([{ type, text: 'one!' }, { type: 'tool-call', id: '2' }])
    const second = new BlockAssembler()
    const more = f.start(2, chunk => second.push(chunk))
    emit('item/started', { item })
    emit('item/agentMessage/delta', { itemId: 'a', delta: 'two' })
    f.call(3)
    await more
    expect(second.blocks()).toMatchObject([{ type, text: 'two' }, { type: 'tool-call', id: '3' }])
    const last = new BlockAssembler()
    const done = f.start(3, chunk => last.push(chunk), 'stop')
    emit('item/completed', { item: { ...item, text: 'one!twothree' } })
    emit('item/completed', { item: { ...item, id: 'b', phase: 'final_answer', text: 'done' } })
    emit('turn/completed', { turn: { id: 'u', status: 'completed' } })
    await done
    expect(last.blocks()).toEqual([{ type, text: 'three' }, { type: 'text', text: 'done' }])
  } finally {
    await f.cleanup()
  }
})

it.each(['same', 'mismatch'])('validates a suspended message with %s completion', async mode => {
  const f = fixture()
  const emit = (method: string, data: object) => f.send({
    method, params: { threadId: 't', turnId: 'u', ...data },
  })
  try {
    await f.start()
    const pending = f.start(true)
    emit('item/agentMessage/delta', { itemId: 'a', delta: 'prefix' })
    f.call(2)
    await pending
    const final = new BlockAssembler()
    const done = f.start(2, chunk => final.push(chunk), 'stop')
    emit('item/completed', { item: {
      type: 'agentMessage', id: 'a', text: mode === 'same' ? 'prefix' : 'changed',
    } })
    if (mode === 'mismatch') {
      await expect(done).rejects.toThrow('did not match its streamed deltas')
      return
    }
    emit('item/completed', { item: { type: 'agentMessage', id: 'b', text: 'done' } })
    emit('turn/completed', { turn: { id: 'u', status: 'completed' } })
    await done
    expect(final.blocks()).toEqual([{ type: 'text', text: 'done' }])
  } finally {
    await f.cleanup()
  }
})

it('streams seeded commentary and final text exactly once across a tool boundary', async () => {
  const f = fixture()
  const emit = (method: string, data: object) => f.send({
    method, params: { threadId: 't', turnId: 'u', ...data },
  })
  const comment = { type: 'agentMessage', id: 'a', phase: 'commentary', text: 'checking' }
  const answer = { type: 'agentMessage', id: 'b', phase: 'final_answer', text: 'Hello' }
  try {
    await f.start()
    const middle = new BlockAssembler()
    const next = f.start(true, chunk => middle.push(chunk))
    emit('item/started', { item: comment })
    emit('item/agentMessage/delta', { itemId: 'a', delta: ' now' })
    emit('item/completed', { item: { ...comment, text: 'checking now' } })
    f.call(2)
    await next
    expect(middle.blocks()[0]).toEqual({ type: 'reasoning', text: 'checking now' })
    const final = new BlockAssembler()
    const chunks: Parameters<BlockAssembler['push']>[0][] = []
    const done = f.start(2, chunk => {
      final.push(chunk)
      chunks.push(chunk)
    }, 'stop')
    emit('item/completed', { item: { ...comment, text: 'checking now' } })
    emit('item/started', { item: answer })
    emit('item/started', { item: answer })
    emit('item/agentMessage/delta', { itemId: 'b', delta: ' world' })
    emit('item/completed', { item: { ...answer, text: 'Hello world!' } })
    emit('item/completed', { item: { ...answer, text: 'Hello world!' } })
    emit('item/agentMessage/delta', { itemId: 'b', delta: 'late' })
    emit('turn/completed', { turn: { id: 'u', status: 'completed' } })
    await done
    expect(final.blocks()).toEqual([{ type: 'text', text: 'Hello world!' }])
    expect(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text))
      .toEqual(['Hello', ' world', '!'])
    expect(chunks.filter(chunk => chunk.type === 'block-end')).toHaveLength(1)
  } finally {
    await f.cleanup()
  }
})

it.each(['bash', 'grep'])('stops %s with pending and queued calls without late writes', async tool => {
  const f = fixture(tool)
  try {
    await f.start()
    f.call(2)
    f.call(3)
    f.write.mockClear()
    if (tool === 'bash') f.signal.abort()
    f.adapter.closeSession(f.sessionId)
    f.adapter.closeSession(f.sessionId)
    await f.adapter.dispose()
    await tick()
    expect(f.stdin.writableEnded).toBe(true)
    expect(f.stdin.errored).toBeNull()
    expect(f.terminate).toHaveBeenCalledTimes(1)
    for (const [chunk] of f.write.mock.calls) {
      expect(JSON.parse(String(chunk)).method).toBe('turn/interrupt')
    }
  } finally {
    await f.cleanup()
  }
})

it.each(['exit', 'EPIPE', 'stdout', 'finish', 'EOF'])('reclaims a pending turn on %s', async reason => {
  const f = fixture()
  try {
    await f.start()
    if (reason === 'exit') f.done.resolve({ exitCode: 1, signal: null })
    if (reason === 'EPIPE') f.stdin.destroy(new Error('EPIPE'))
    if (reason === 'stdout') f.stdout.destroy(new Error('read failed'))
    if (reason === 'finish') f.stdin.end()
    if (reason === 'EOF') f.stdout.end()
    await tick()
    expect(f.terminate).toHaveBeenCalledTimes(1)
  } finally {
    await f.cleanup()
  }
})

it('waits for an already closing child during disposal and handles late pipe errors', async () => {
  const f = fixture()
  try {
    await f.start()
    f.terminate.mockImplementation(() => {})
    f.adapter.closeSession(f.sessionId)
    let disposed = false
    const disposal = f.adapter.dispose().then(() => { disposed = true })
    await tick()
    expect(disposed).toBe(false)
    f.stdin.destroy(new Error('EPIPE'))
    f.done.resolve({ exitCode: 0, signal: null })
    await disposal
    await tick()
    expect(f.stdin.listenerCount('error')).toBe(0)
    expect(f.terminate).toHaveBeenCalledTimes(1)
  } finally {
    f.done.resolve({ exitCode: 0, signal: null })
    await f.cleanup()
  }
})

it('retains the registered alias across a tool-only continuation with reduced history', async () => {
  const f = fixture('mcp__read')
  try {
    const callId = ToolCallId('historic')
    f.setSessionMessages([
      createAssistantMessage({
        content: [{ type: 'tool-call', id: callId, name: 'dsh_mcp__read', arguments: '{}' }],
        source: { provider: 'other', model: 'test' },
      }),
      createToolResultMessage({ callId, content: [{ type: 'text', text: 'old' }], isError: false }),
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'next' }] }),
    ])
    const first = new BlockAssembler()
    await f.start(false, chunk => first.push(chunk))
    expect(first.blocks()[0]).toMatchObject({ name: 'mcp__read' })
    f.call(2)
    const next = new BlockAssembler()
    await f.start(true, chunk => next.push(chunk))
    expect(next.blocks()[0]).toMatchObject({ name: 'mcp__read', id: '2' })
  } finally {
    await f.cleanup()
  }
})

it('declines an empty MCP form requiring user input without asking for generic approval', async () => {
  const f = fixture()
  try {
    await f.start()
    f.send({ id: 8, method: 'mcpServer/elicitation/request', params: {
      mode: 'form', requestedSchema: { type: 'object', properties: {} },
      _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'test', codex_requires_user_input: true },
    } })
    await tick()
    expect(f.approval).not.toHaveBeenCalled()
    expect(f.write.mock.calls.some(([data]) => String(data).includes('"action":"decline"'))).toBe(true)
  } finally {
    await f.cleanup()
  }
})

it.each([{ value: null }, { value: 'bad' }, { value: 42 }, { value: [1] }])('rejects non-object tool arguments $value before dispatch', async ({ value }) => {
  const f = fixture()
  try {
    await f.start()
    f.send({ id: 8, method: 'item/tool/call', params: {
      threadId: 't', turnId: 'u', callId: '8', namespace: 'dsh', tool: 'bash', arguments: value,
    } })
    const received: unknown[] = []
    await expect(f.start(true, chunk => received.push(chunk))).rejects.toMatchObject({
      failure: { code: 'INVALID_TOOL_ARGUMENTS' },
    })
    expect(received).toEqual([])
    expect(f.terminate).toHaveBeenCalledOnce()
  } finally {
    await f.cleanup()
  }
})

it('cancels a pending approval during plugin disposal without writing its reply', async () => {
  const f = fixture()
  try {
    await f.start()
    f.send({
      id: 2, method: 'mcpServer/elicitation/request',
      params: { mode: 'form', _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'test' } },
    })
    expect(f.approval).toHaveBeenCalledOnce()
    await f.adapter.dispose()
    await tick()
    expect(f.approval.mock.calls[0]?.[0].signal.aborted).toBe(true)
    expect(f.stdin.errored).toBeNull()
    expect(f.terminate).toHaveBeenCalledTimes(1)
  } finally {
    await f.cleanup()
  }
})

it.each([
  ['unauthorized', 'AUTH'],
  ['rateLimitExceeded', 'RATE_LIMIT'],
  ['usageLimitExceeded', 'QUOTA'],
  ['projectSpendLimitExceeded', 'QUOTA'],
  ['badRequest', 'INVALID_REQUEST'],
  ['modelNotFound', 'UNKNOWN_MODEL'],
  ['cyberPolicy', 'CONTENT_REFUSED'],
  ['bioPolicy', 'CONTENT_REFUSED'],
  ['misalignmentPolicyViolation', 'CONTENT_REFUSED'],
  ['contextWindowExceeded', 'CONTEXT_WINDOW_EXCEEDED'],
  [{ responseStreamDisconnected: { httpStatusCode: null } }, 'STREAM_CLOSED'],
  ['futureError', 'SERVER'],
] as const)('maps Codex %j on both terminal paths', async (codexErrorInfo, code) => {
  for (const method of ['error', 'turn/completed']) {
    const f = fixture()
    try {
      await f.start()
      const received: unknown[] = []
      const resumed = f.start(true, chunk => received.push(chunk))
      await tick()
      const error = { message: 'provider detail', codexErrorInfo }
      const params = { threadId: 't', turnId: 'u', error }
      f.send({ method: 'error', params: { ...params, error: { message: 'temporary' }, willRetry: true } })
      f.send({ method: 'thread/tokenUsage/updated', params: {
        threadId: 't', turnId: 'u',
        tokenUsage: { last: { inputTokens: 10, cachedInputTokens: 2, outputTokens: 3, reasoningOutputTokens: 1 } },
      } })
      f.send({ method, params: { ...params, willRetry: false, turn: { id: 'u', status: 'failed', error } } })
      await expect(resumed).rejects.toMatchObject({
        message: expect.stringContaining(error.message), failure: { code },
      })
      expect(received).toEqual([{ type: 'usage', usage: {
        inputTokens: 8, cacheReadTokens: 2, outputTokens: 3, reasoningTokens: 1, totalTokens: 13,
      } }])
      expect(f.terminate).toHaveBeenCalledOnce()
    } finally {
      await f.cleanup()
    }
  }
})

it.each(['error', 'turn/completed'])('preserves content refusal after a tool result via %s', async method => {
  const f = fixture()
  try {
    await f.start()
    const error = { message: 'This content was flagged for possible cybersecurity risk.' }
    const resumed = f.start(true)
    await tick()
    expect(f.write.mock.calls.some(([data]) => String(data).includes('"success":true'))).toBe(true)
    f.send({ method, params: { threadId: 't', turnId: 'u', error, turn: { id: 'u', status: 'failed', error } } })
    await expect(resumed).rejects.toMatchObject({
      message: expect.stringContaining(error.message), failure: { code: 'CONTENT_REFUSED' },
    })
    expect(f.terminate).toHaveBeenCalledOnce()
  } finally {
    await f.cleanup()
  }
})

it.each([1, 2])('recovers tool step %i in a new process without a previous final answer', async count => {
  const original = fixture('lookup')
  const transcript: Message[] = [
    createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'test' }] }),
  ]
  try {
    for (let id = 1; id <= count; id++) {
      const step = new BlockAssembler()
      if (id > 1) original.call(id)
      await original.start(id > 1, chunk => step.push(chunk))
      expect(step.replayState?.response).toMatchObject({ threadId: 't', turnId: 'u', sessionId: 'cancel' })
      transcript.push(step.message({
        provider: CODEX_APP_SERVER_PROVIDER, model: 'test',
        replayState: JSON.parse(JSON.stringify(step.replayState)),
      }), createToolResultMessage({
        callId: ToolCallId(String(id)), content: [{ type: 'text', text: id === count ? 'saved' : 'ok' }], isError: false,
      }))
    }
  } finally {
    await original.cleanup()
  }
  const restarted = fixture('lookup', 't', false)
  try {
    restarted.recordResult('u', String(count), {}, 'saved')
    restarted.setSessionMessages(transcript)
    await restarted.start(true, undefined, 'stop')
    const frames = restarted.write.mock.calls.filter(([data]) => String(data).trim()).map(([data]) => JSON.parse(String(data)))
      .filter(frame => /^(thread\/|turn\/start)/.test(frame.method))
    expect(frames.map(frame => frame.method)).toEqual(['thread/resume', 'turn/start'])
    expect(frames[1].params).toMatchObject({
      threadId: 't', input: [],
    })
  } finally {
    await restarted.cleanup()
  }
})

it.each(['same', 'catalog', 'session', 'intervening', 'legacy', 'downgrade'])('selects the correct thread for a %s checkpoint', async scenario => {
  const f = fixture('lookup', 't', true, scenario === 'downgrade' ? 'downgrade' : 'ok')
  try {
    const tool = { name: 'lookup', description: 'lookup', parameters: { type: 'object', properties: {} } }
    const previous = createAssistantMessage({
      content: [{ type: 'text', text: 'prior answer' }],
      source: { provider: CODEX_APP_SERVER_PROVIDER, model: 'test', replayState: { response: {
        kind: 'codex-app-server', version: 1, threadId: 't', turnId: 'previous',
        sessionId: scenario === 'session' ? 'parent' : String(f.sessionId),
        systemSignature: '["test","test"]',
        ...(scenario === 'legacy' ? {} : { toolPolicyVersion: 1 }),
        toolSignature: codexToolSignature(scenario === 'catalog' ? [] : [tool]),
      } } },
    })
    const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    const other = createAssistantMessage({
      content: [{ type: 'text', text: 'other answer' }],
      source: { provider: 'other', model: 'test' },
    })
    f.setSessionMessages([user('old'), previous,
      ...(scenario === 'intervening' ? [user('middle'), other] : []), user('new')])
    if (scenario === 'downgrade') {
      await expect(f.start()).rejects.toThrow(/tool policy/)
      expect(f.write.mock.calls.some(([data]) => String(data).includes('thread/resume'))).toBe(true)
      expect(f.write.mock.calls.some(([data]) => String(data).includes('turn/start'))).toBe(false)
      return
    }
    await f.start()
    const frames = f.write.mock.calls.filter(([data]) => String(data).trim()).map(([data]) => JSON.parse(String(data)))
      .filter(frame => /^(thread\/|turn\/start)/.test(frame.method))
    expect(frames.map(frame => frame.method)).toEqual(scenario === 'same'
      ? ['thread/resume', 'turn/start']
      : ['thread/start', 'thread/inject_items', 'turn/start'])
    expect(frames.at(-1).params.input).toEqual([{ type: 'text', text: 'new', text_elements: [] }])
    expect(frames[0].params).toMatchObject({
      model: 'test', sandbox: 'read-only', approvalPolicy: 'on-request',
      developerInstructions: expect.stringContaining('dsh dynamic-tool namespace'),
      config: { features: { shell_tool: false, unified_exec: false, plugins: false } },
    })
    if (scenario === 'same') {
      expect(frames[0].params).not.toHaveProperty('dynamicTools')
      expect(frames[0].params).not.toHaveProperty('ephemeral')
    } else {
      expect(frames[0].params.dynamicTools[0].tools[0].name).toBe('lookup')
      expect(frames[1].params.items.map((item: { content: { text: string }[] }) => item.content[0]?.text))
        .toEqual(scenario === 'intervening' ? ['old', 'prior answer', 'middle', 'other answer'] : ['old', 'prior answer'])
    }
  } finally {
    await f.cleanup()
  }
})

it.each(['same', 'session', 'catalog', 'thread', 'wrong-id', 'missing', 'unbound', 'duplicate'])('checks %s ownership for canonical App Server toolOutput recovery', async scenario => {
  const f = fixture('lookup', scenario === 'thread' ? 'unexpected' : 't')
  try {
    const callId = ToolCallId(scenario === 'duplicate' ? '1' : 'lookup-call')
    f.recordResult('current-turn', String(callId), { key: 'value' }, 'persisted result')
    const checkpoint = createAssistantMessage({
      content: [{ type: 'text', text: 'prior answer' }],
      source: {
        provider: CODEX_APP_SERVER_PROVIDER,
        model: 'test',
        replayState: {
          response: {
            kind: 'codex-app-server', version: 1, threadId: 't', turnId: 'previous-turn',
            sessionId: scenario === 'session' ? 'parent' : String(f.sessionId), systemSignature: '["test","test"]',
            toolPolicyVersion: 1,
            toolSignature: codexToolSignature(scenario === 'catalog' ? [] : [
              { name: 'lookup', description: 'lookup', parameters: { type: 'object', properties: {} } },
            ]),
          },
        },
      },
    })
    const toolCall = createAssistantMessage({
      content: [{ type: 'tool-call', id: callId, name: 'lookup', arguments: '{"key":"value"}' }],
      source: { provider: CODEX_APP_SERVER_PROVIDER, model: 'test', replayState: scenario === 'unbound' ? undefined : {
        response: {
          ...(checkpoint.source.replayState as { response: object }).response,
          turnId: 'current-turn', pendingCallId: scenario === 'wrong-id' ? 'other' : callId,
        },
      } },
    })
    const toolResult = createToolResultMessage({
      callId,
      content: [{ type: 'text', text: 'persisted result' }],
      isError: false,
    })
    // The adapter request itself contains only the tool result. The Session log
    // still carries the original call and checkpoint needed for safe recovery.
    const requestMessages = [toolResult]
    const adapter = f.adapter as unknown as {
      stream: (options: Record<string, unknown>) => AsyncIterable<Record<string, unknown>>
    }
    f.setSessionMessages([
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'lookup this' }] }),
      checkpoint,
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'lookup this' }] }),
      toolCall,
      ...(scenario === 'missing' ? [] : [toolResult]),
    ])
    if (scenario === 'duplicate') {
      await expect(f.start(true)).rejects.toThrow(/duplicate dynamic tool call ID/)
      return
    }
    if (['missing', 'wrong-id', 'unbound'].includes(scenario)) {
      await expect(f.start(true)).rejects.toThrow(/checkpoint|unknown tool outcome/)
      expect(f.write).not.toHaveBeenCalled()
      return
    }
    if (scenario === 'thread') {
      await expect(f.start(true)).rejects.toThrow(/thread ID/)
      expect(f.write.mock.calls.some(([data]) => String(data).includes('turn/start'))).toBe(false)
      expect(f.terminate).toHaveBeenCalledOnce()
      return
    }
    if (scenario === 'session') {
      await expect(f.start(true)).rejects.toThrow(/session|catalog/)
      expect(f.write).not.toHaveBeenCalled()
      return
    }
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: CODEX_APP_SERVER_PROVIDER,
      model: 'test',
      sessionId: f.sessionId,
      signal: f.signal.signal,
      system: 'test',
      tools: [{ name: 'lookup', description: 'lookup', parameters: { type: 'object', properties: {} } }],
      messages: requestMessages,
    })) chunks.push(chunk)
    const startRequest = f.write.mock.calls
      .flatMap(([data]) => {
        try {
          return [JSON.parse(String(data)) as { method?: string; params?: Record<string, unknown> }]
        } catch {
          return []
        }
      })
      .find(frame => frame.method === 'turn/start')
    expect(startRequest?.params).toMatchObject({
      threadId: 't',
      input: [],
    })
    expect(startRequest?.params).not.toHaveProperty('toolOutput')
    const requests = f.write.mock.calls
      .flatMap(([data]) => {
        try {
          return [JSON.parse(String(data)) as { method?: string; params?: Record<string, unknown> }]
        } catch {
          return []
        }
      })
    if (scenario === 'same') {
      const resumeRequest = requests.find(frame => frame.method === 'thread/resume')
      expect(resumeRequest?.params).toMatchObject({
        threadId: 't', excludeTurns: false, sandbox: 'read-only', approvalPolicy: 'on-request',
        developerInstructions: expect.stringContaining('dsh dynamic-tool namespace'),
        config: { features: { shell_tool: false, unified_exec: false }, web_search: 'disabled' },
      })
      expect(resumeRequest?.params).not.toHaveProperty('dynamicTools')
    } else {
      // A catalog mismatch after the matching DSH result rebuilds instead of
      // moving the unresolved call to the new thread.
      expect(requests.some(frame => frame.method === 'thread/resume')).toBe(false)
      const rebuild = requests.find(frame => frame.method === 'thread/start')
      expect(rebuild?.params?.dynamicTools).toMatchObject([{
        name: 'dsh', tools: [{ name: 'lookup' }],
      }])
      expect(requests.find(frame => frame.method === 'thread/inject_items')?.params?.items)
        .toMatchObject([
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'lookup this' }] },
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'prior answer' }] },
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'lookup this' }] },
          { type: 'function_call', call_id: callId, name: 'lookup', arguments: '{"key":"value"}' },
          { type: 'function_call_output', call_id: callId, output: 'persisted result' },
        ])
    }
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })
  } finally {
    await f.cleanup()
  }
})

it('rebuilds from canonical history when a verified receipt has a later Codex turn', async () => {
  const f = fixture('lookup')
  try {
    const tool = { name: 'lookup', description: 'lookup', parameters: { type: 'object', properties: {} } }
    const callId = ToolCallId('lookup-call')
    const state = {
      kind: 'codex-app-server', version: 1, threadId: 't', turnId: 'current-turn',
      sessionId: String(f.sessionId), toolSignature: codexToolSignature([tool]),
      systemSignature: '["test","test"]', toolPolicyVersion: 1, pendingCallId: callId,
    }
    const toolCall = createAssistantMessage({
      content: [{ type: 'tool-call', id: callId, name: 'lookup', arguments: '{"key":"value"}' }],
      source: { provider: CODEX_APP_SERVER_PROVIDER, model: 'test', replayState: { response: state } },
    })
    const toolResult = createToolResultMessage({
      callId, content: [{ type: 'text', text: 'persisted result' }], isError: false,
    })
    const next = createUserMessage({
      source: { kind: 'user' }, content: [{ type: 'text', text: 'next request' }],
    })
    f.setSessionMessages([
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'lookup this' }] }),
      toolCall,
      toolResult,
      next,
    ])
    f.setRecordedTurns([
      {
        id: 'current-turn', status: 'interrupted', error: null,
        items: [{
          type: 'dynamicToolCall', namespace: 'dsh', tool: 'lookup', id: callId, arguments: { key: 'value' },
          status: 'completed', success: true, contentItems: [{ type: 'inputText', text: 'persisted result' }],
        }],
      },
      { id: 'later-turn', status: 'interrupted', error: null, items: [{ type: 'userMessage', id: 'later-user' }] },
    ])
    await f.start(true)
    const frames = f.write.mock.calls
      .flatMap(([data]) => {
        try {
          return [JSON.parse(String(data)) as { method?: string; params?: Record<string, unknown> }]
        } catch {
          return []
        }
      })
    expect(frames.map(frame => frame.method).filter(method => /^(thread\/|turn\/start)/.test(method ?? '')))
      .toEqual(['thread/resume', 'thread/start', 'thread/inject_items', 'turn/start'])
    expect(frames.find(frame => frame.method === 'thread/inject_items')?.params?.items).toMatchObject([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'lookup this' }] },
      { type: 'function_call', call_id: callId, name: 'lookup', arguments: '{"key":"value"}' },
      { type: 'function_call_output', call_id: callId, output: 'persisted result' },
    ])
    expect(frames.find(frame => frame.method === 'turn/start')?.params).toMatchObject({
      input: [{ type: 'text', text: 'next request', text_elements: [] }],
    })
  } finally {
    await f.cleanup()
  }
})

it('stops a child during initialization even when the output write is blocked', async () => {
  const f = fixture()
  const started = Promise.withResolvers<void>()
  f.write.mockImplementation(() => { started.resolve(); return false })
  try {
    const pending = f.start()
    await started.promise
    f.adapter.closeSession(f.sessionId)
    await expect(pending).rejects.toThrow()
    expect(f.terminate).toHaveBeenCalledTimes(1)
  } finally {
    await f.cleanup()
  }
})

it('does not report a missing tool result when closed after sending the reply', async () => {
  const f = fixture()
  try {
    await f.start()
    const reply = f.start(true)
    await tick()
    expect(f.write.mock.calls.some(([chunk]) => String(chunk).trim() && JSON.parse(String(chunk)).id === 1)).toBe(true)
    f.adapter.closeSession(f.sessionId)
    await expect(reply).rejects.toMatchObject({ code: 'ABORTED', message: expect.stringContaining('DSH turn ended') })
  } finally {
    await f.cleanup()
  }
})

it('ignores a delayed end from a previous DSH turn', async () => {
  const f = fixture()
  try {
    f.adapter.beginSessionTurn(f.sessionId, 12)
    await f.start()
    f.adapter.closeSession(f.sessionId, 11)
    f.finishReply()
    await f.start(true, undefined, 'stop')
  } finally {
    await f.cleanup()
  }
})

it('records a pending result once on repeated shutdown without exposing arguments', async () => {
  const f = fixture()
  const diagnostics = channel('codex-plugin-dsh.tool-turn')
  const events: unknown[] = []
  const capture = (event: unknown) => { events.push(event) }
  diagnostics.subscribe(capture)
  try {
    await f.start()
    f.adapter.closeSession(f.sessionId)
    f.adapter.closeSession(f.sessionId)
    await f.adapter.dispose()
    expect(events).toMatchObject([{ outcome: 'session-ended', pending: true, calls: 1 }])
    expect(JSON.stringify(events)).not.toContain('arguments')
  } finally {
    diagnostics.unsubscribe(capture)
    await f.cleanup()
  }
})

it.each(['disposed', 'cancelled', 'connection-lost'] as const)('retains the first shutdown source: %s', async cause => {
  const f = fixture()
  const diagnostics = channel('codex-plugin-dsh.tool-turn')
  const events: unknown[] = []
  const capture = (event: unknown) => { events.push(event) }
  diagnostics.subscribe(capture)
  try {
    await f.start()
    if (cause === 'disposed') await f.adapter.dispose()
    if (cause === 'cancelled') f.signal.abort(new Error('private cancellation reason'))
    if (cause === 'connection-lost') f.stdout.destroy(new Error('private pipe failure'))
    await tick()
    f.adapter.closeSession(f.sessionId)
    expect(events).toMatchObject([{ outcome: cause, pending: true }])
    expect(JSON.stringify(events)).not.toContain('private')
  } finally {
    diagnostics.unsubscribe(capture)
    await f.cleanup()
  }
})

it('keeps status scoped to the owning session and omits credentials, private paths and messages', async () => {
  const secret = 'fake-private-token'
  const f = fixture(secret)
  const report = () => JSON.parse(f.adapter.diagnosticReport(f.session))
  try {
    await f.start()
    expect(report()).toMatchObject({ state: 'tool', calls: 1, pending: true, effectiveWindow: null })
    expect(JSON.parse(f.adapter.diagnosticReport({}))).toEqual({ state: 'unknown' })
    const resumed = f.start(true, undefined, 'stop')
    await tick()
    for (let i = 0; i < 2; i++) f.send({ method: 'item/completed', params: {
      threadId: 't', turnId: 'u', item: { type: 'contextCompaction', id: secret },
    } })
    f.send({ method: 'thread/tokenUsage/updated', params: {
      threadId: 't', turnId: 'u', tokenUsage: { modelContextWindow: 258400,
        last: { inputTokens: 10, cachedInputTokens: 2, outputTokens: 3, reasoningOutputTokens: 1 } },
    } })
    f.finishReply()
    await resumed
    expect(report()).toMatchObject({ state: 'completed', pending: false, calls: 1, repliesToAdapter: 1,
      effectiveWindow: 258400, lastCallTokens: 13, compactions: 1 })
    for (const value of [secret, process.cwd(), 'secret reply', 'cancel']) {
      expect(f.adapter.diagnosticReport(f.session)).not.toContain(value)
    }
  } finally {
    await f.cleanup()
  }
})

it('denies a new computer action during recovery of an interrupted multi-step call', async () => {
  const name = 'cua_run_code'
  const f = fixture(name)
  try {
    const id = ToolCallId('partial-action')
    const tool = { name, description: name, parameters: { type: 'object', properties: {} } }
    const state = {
      kind: 'codex-app-server', version: 1, threadId: 't', turnId: 'interrupted',
      sessionId: String(f.sessionId), toolSignature: codexToolSignature([tool]),
      systemSignature: '["test","test"]', toolPolicyVersion: 1, pendingCallId: id,
    }
    f.setSessionMessages([
      createAssistantMessage({
        content: [{ type: 'tool-call', id, name, arguments: '{}' }],
        source: { provider: CODEX_APP_SERVER_PROVIDER, model: 'test', replayState: { response: state } },
      }),
      createToolResultMessage({ callId: id, isError: true, content: [
        { type: 'text', text: 'Error: tool call aborted: execution canceled; retained variables were preserved' },
      ] }),
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'continue' }] }),
    ])
    f.setRecordedTurns([{ id: 'interrupted', items: [] }])
    f.stdin.on('data', chunk => {
      const frame = JSON.parse(String(chunk))
      if (frame.id === 1 && frame.result?.success === false) f.finishReply()
    })
    await f.start(true, undefined, 'stop')
    expect(f.write.mock.calls.some(([data]) => String(data).includes('Tools disabled during recovery'))).toBe(true)
  } finally {
    await f.cleanup()
  }
})

const routingTimeout = 'workspace routing discovery timed out'

it('shares one account retry before model listing without starting a turn', async () => {
  const f = fixture()
  try {
    f.accountErrors.push(routingTimeout)
    const result = Promise.all([1, 2].map(() => f.adapter.listModels(CODEX_APP_SERVER_PROVIDER)))
    await vi.waitFor(() => expect(f.modelRequests).toHaveLength(1), { timeout: 2500 })
    f.send({ id: f.modelRequests[0], result: { data: [{ id: 'test' }] } })
    await expect(result).resolves.toHaveLength(2)
    expect(f.requests).toEqual(['initialize', 'account/read', 'account/read', 'model/list'])
  } finally {
    await f.cleanup()
  }
})

it.each([routingTimeout, 'workspace routing discovery unauthorized (401)'])('bounds usage retries for %s', async message => {
  const f = fixture()
  try {
    f.accountErrors.push(message, message, message)
    await expect(f.adapter.readUsage(f.signal.signal)).rejects.toThrow(message)
    expect(f.requests).toEqual(['initialize', 'account/read', ...(message === routingTimeout ? ['account/read'] : [])])
  } finally {
    await f.cleanup()
  }
})

it('cancels account backoff when the last catalog subscriber leaves', async () => {
  const f = fixture()
  try {
    f.accountErrors.push(routingTimeout)
    const result = f.adapter.resolveModel(CODEX_APP_SERVER_PROVIDER, 'test', f.signal.signal)
    await tick()
    f.signal.abort()
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    await tick()
    expect(f.terminate).toHaveBeenCalledOnce()
    expect(f.requests).toEqual(['initialize', 'account/read'])
  } finally {
    await f.cleanup()
  }
})

function interleavedMessage(f: ReturnType<typeof fixture>, phase: string = 'final_answer') {
  const item = { type: 'agentMessage', id: 'split', phase, text: 'prefix' }
  const emit = (method: string, data: object) => f.send({
    method, params: { threadId: 't', turnId: 'u', ...data },
  })
  emit('item/started', { item })
  f.call(2)
  return () => {
    emit('item/agentMessage/delta', { itemId: item.id, delta: '' })
    emit('item/completed', { item })
    emit('turn/completed', { turn: { id: 'u', status: 'completed' } })
  }
}

it.each(['final_answer', 'commentary'])('checks the complete %s with no new suffix after queued calls', async phase => {
  const f = fixture()
  try {
    await f.start()
    const before = new BlockAssembler()
    const pending = f.start(true, chunk => before.push(chunk))
    const complete = interleavedMessage(f, phase)
    f.call(3)
    await pending
    expect(before.blocks()).toMatchObject([{ text: 'prefix' }, { id: '2' }])
    const between = new BlockAssembler()
    await f.start(2, chunk => between.push(chunk))
    expect(between.blocks()).toMatchObject([{ type: 'tool-call', id: '3' }])
    const last = new BlockAssembler()
    const done = f.start(3, chunk => last.push(chunk), 'stop')
    await tick()
    complete()
    if (phase === 'commentary') await expect(done).rejects.toThrow('without a final answer')
    else await done
    expect(last.blocks()).toEqual([])
    const replies = f.write.mock.calls.filter(([raw]) => String(raw).length).map(([raw]) => JSON.parse(String(raw)))
      .filter(frame => typeof frame.id === 'number' && frame.result?.success)
    expect(replies.map(reply => reply.id)).toEqual([1, 2, 3])
  } finally {
    await f.cleanup()
  }
})

it.each(['abort', 'timeout', 'duplicate'])('cleans up a split message on %s', async cause => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const f = fixture()
  try {
    await f.start()
    const pending = f.start(true)
    interleavedMessage(f)
    await pending
    await tick()
    f.write.mockClear()
    if (cause === 'duplicate') {
      const resumed = f.start(2)
      await tick()
      f.send({ id: 33, method: 'item/tool/call', params: {
        threadId: 't', turnId: 'u', callId: '2', namespace: 'dsh', tool: 'bash', arguments: {},
      } })
      await expect(resumed).rejects.toThrow('duplicate dynamic tool call ID')
    } else {
      f.call(3)
      if (cause === 'abort') f.signal.abort()
      else await vi.advanceTimersByTimeAsync(30001)
    }
    await tick()
    expect(f.terminate).toHaveBeenCalledOnce()
    const replies = f.write.mock.calls.filter(([raw]) => String(raw).length).map(([raw]) => JSON.parse(String(raw)))
      .filter(frame => frame.result?.success)
    expect(replies.map(reply => reply.id)).toEqual(cause === 'duplicate' ? [2] : [])
  } finally {
    vi.useRealTimers()
    await f.cleanup()
  }
})

it('accepts only one concurrent receipt while a message is split', async () => {
  const f = fixture()
  try {
    await f.start()
    const pending = f.start(true)
    const complete = interleavedMessage(f)
    await pending
    expect(JSON.parse(f.adapter.diagnosticReport(f.session))).not.toHaveProperty('cellHint')
    const results = Promise.allSettled([f.start(2, undefined, 'stop'), f.start(2, undefined, 'stop')])
    await tick()
    complete()
    const settled = await results
    expect(settled.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    expect(settled.find(r => r.status === 'rejected')?.reason.message).toMatch(/duplicate dynamic tool result/)
    const status = JSON.parse(f.adapter.diagnosticReport(f.session))
    expect(status).toMatchObject({ state: 'completed', repliesToAdapter: 2 })
    expect(status.cellHint).toContain('verify saved results')
  } finally {
    await f.cleanup()
  }
})

it('keeps a 600s job_output poll live through dispatch and returns its receipt exactly once', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  const f = fixture('job_output', 't', true, 'ok', 600000)
  try {
    await f.start()
    const next = f.start(true)
    await tick()
    await vi.advanceTimersByTimeAsync(3900)
    f.call(2, { job_id: 'probe', wait: true, timeout_ms: 600000 })
    await next
    await vi.advanceTimersByTimeAsync(602300)
    expect(f.terminate).not.toHaveBeenCalled()
    const resumed = f.start(2, undefined, 'stop')
    await tick()
    await vi.advanceTimersByTimeAsync(16000)
    expect(f.terminate).not.toHaveBeenCalled()
    f.finishReply()
    await resumed
    const frames = f.write.mock.calls.filter(([raw]) => String(raw).trim()).map(([raw]) => JSON.parse(String(raw)))
    expect(frames.filter(x => x.id === 2 && x.result?.success)).toHaveLength(1)
    expect(f.requests.filter(m => m === 'turn/start')).toHaveLength(1)
  } finally {
    await f.cleanup()
    vi.useRealTimers()
  }
})

it.each([
  ['job_output', { wait: true, timeout_ms: 999999999 }, 615000],
  ['job_output', { wait: true }, 45000],
  ['job_output', { wait: true, timeout_ms: 1 }, 30000],
  ['job_output', { wait: false, timeout_ms: 600000 }, 30000],
  ['job_output', { wait: true, timeout_ms: -1 }, 30000],
  ['bash', { wait: true, timeout_ms: 600000 }, 30000],
] as const)('bounds %s %j at %i ms', async (tool, args, limit) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  const f = fixture(tool)
  try {
    await f.start()
    const next = f.start(true)
    await tick()
    f.call(2, args)
    await next
    await vi.advanceTimersByTimeAsync(limit - 1)
    expect(f.terminate).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(f.terminate).toHaveBeenCalledOnce()
  } finally {
    await f.cleanup()
    vi.useRealTimers()
  }
})

it('cancels an extended job poll immediately and clears its timer', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  const f = fixture('job_output')
  try {
    await f.start()
    const next = f.start(true)
    await tick()
    f.call(2, { wait: true, timeout_ms: 600000 })
    await next
    f.signal.abort()
    await tick()
    expect(f.terminate).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(615001)
    expect(f.terminate).toHaveBeenCalledOnce()
  } finally {
    await f.cleanup()
    vi.useRealTimers()
  }
})
