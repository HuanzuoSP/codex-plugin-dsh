import { PassThrough } from 'node:stream'
import { setImmediate as tick } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it, vi } from 'vitest'
import { CodexAppServerAdapter, CODEX_APP_SERVER_PROVIDER } from '../src/adapter.ts'

function fixture(tool = 'bash') {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const write = vi.spyOn(stdin, 'write')
  const done = Promise.withResolvers<{ exitCode: number; signal: null }>()
  const terminate = vi.fn(() => done.resolve({ exitCode: 0, signal: null }))
  const sessionId = SessionId('cancel')
  const signal = new AbortController()
  const send = (frame: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  const call = (id: number) => send({
    id, method: 'item/tool/call',
    params: { threadId: 't', turnId: 'u', callId: String(id), namespace: 'dsh', tool, arguments: {} },
  })
  const approval = vi.fn(({ signal }: { signal: AbortSignal }) =>
    new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })))
  const ctx = Object.assign(new Context(), {
    approval: { request: approval },
    sessions: { get: () => ({ header: { cwd: process.cwd() } }) },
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
    turnTimeoutMs: 30000, disposeGraceMs: 100, stderrMaxBytes: 1024, modelPageSize: 100,
  })
  stdin.on('data', chunk => {
    if (!chunk.length) return
    const { id, method } = JSON.parse(String(chunk))
    if (!id || !method) return
    const result = method === 'thread/start' ? { thread: { id: 't' } }
      : method === 'turn/start' ? { turn: { id: 'u' } } : {}
    send({ id, result })
    if (method === 'turn/start') call(1)
  })
  async function start(resume = false) {
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: CODEX_APP_SERVER_PROVIDER, model: 'test', sessionId, signal: signal.signal,
      system: 'test', tools: [{ name: tool, description: tool, parameters: { type: 'object', properties: {} } }],
      messages: resume ? [createToolResultMessage({
        callId: ToolCallId('1'), content: [{ type: 'text', text: 'ok' }], isError: false,
      })] : [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'test' }] })],
    })) chunks.push(chunk)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })
  }
  async function cleanup() {
    await adapter.dispose()
    stdin.destroy()
    stdout.destroy()
    await tick()
    await ctx.fiber.dispose()
  }
  return { adapter, approval, send, start, cleanup, stdin, stdout, signal, sessionId, terminate, done, call, write }
}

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
