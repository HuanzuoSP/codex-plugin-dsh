import { PassThrough } from 'node:stream'
import { setImmediate as tick } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import {
  BlockAssembler,
  createAssistantMessage,
  createDeveloperMessage,
  createToolResultMessage,
  createUserMessage,
  ToolCallId,
  type Message,
} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it, vi } from 'vitest'
import { CODEX_APP_SERVER_PROVIDER, CodexAppServerAdapter } from '../src/adapter.ts'
import { codexToolSignature } from '../src/tools.ts'

interface WireFrame {
  readonly id?: number | string
  readonly method?: string
  readonly params?: Record<string, unknown>
  readonly result?: unknown
}

interface FakeConnection {
  readonly stdin: PassThrough
  readonly stdout: PassThrough
  readonly done: PromiseWithResolvers<{ exitCode: number; signal: null }>
  readonly terminate: ReturnType<typeof vi.fn>
  readonly frames: WireFrame[]
  readonly responses: WireFrame[]
  readonly phase: 'initial' | 'rebuilt' | 'other'
  threadId?: string
  turnId?: string
}

const tool = (name: string) => ({
  name, description: name, parameters: { type: 'object', properties: {} },
})

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function fixture() {
  const sessionId = SessionId('tool-updates')
  let sessionMessages: readonly Message[] = []
  const session = { header: { cwd: process.cwd() }, deriveMessages: () => sessionMessages }
  const signal = new AbortController()
  const connections: FakeConnection[] = []
  let threadCounter = 0
  let turnCounter = 0
  let serverRequestCounter = 0

  const send = (connection: FakeConnection, frame: object): void => {
    connection.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  }

  const reply = (connection: FakeConnection, id: number | string, result: unknown): void => {
    send(connection, { id, result })
  }

  const requestDynamicTool = (connection: FakeConnection, name: string, callId: string): void => {
    const id = ++serverRequestCounter
    send(connection, {
      id,
      method: 'item/tool/call',
      params: {
        threadId: connection.threadId,
        turnId: connection.turnId,
        callId,
        namespace: 'dsh',
        tool: name,
        arguments: {},
      },
    })
  }

  const finish = (connection: FakeConnection): void => {
    send(connection, {
      method: 'item/completed',
      params: {
        threadId: connection.threadId,
        turnId: connection.turnId,
        item: { type: 'agentMessage', id: 'final-message', phase: 'final_answer', text: 'final answer' },
      },
    })
    send(connection, {
      method: 'turn/completed',
      params: { threadId: connection.threadId, turn: { id: connection.turnId, status: 'completed' } },
    })
  }

  const spawn = (): object => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const done = Promise.withResolvers<{ exitCode: number; signal: null }>()
    const terminate = vi.fn(() => done.resolve({ exitCode: 0, signal: null }))
    const connection: FakeConnection = {
      stdin, stdout, done, terminate, frames: [], responses: [],
      phase: connections.length === 0 ? 'initial' : connections.length === 1 ? 'rebuilt' : 'other',
    }
    connections.push(connection)
    stdin.on('data', (chunk: Buffer) => {
      for (const line of String(chunk).split('\n')) {
        if (!line.trim()) continue
        const frame = JSON.parse(line) as WireFrame
        if (frame.method === undefined) {
          connection.responses.push(frame)
          if (frame.id !== undefined && connection.phase === 'rebuilt' &&
            connection.turnId !== undefined) {
            // The second DSH step consumed the rebuilt thread's tool call.
            // Complete the turn after the adapter submits its result.
            finish(connection)
          }
          continue
        }
        connection.frames.push(frame)
        const id = frame.id
        const params = frame.params ?? {}
        if (id === undefined) continue
        if (frame.method === 'thread/start') {
          connection.threadId = `thread-${++threadCounter}`
          reply(connection, id, {
            thread: { id: connection.threadId },
            toolSourcePolicy: params.toolSourcePolicy,
          })
        } else if (frame.method === 'turn/start') {
          connection.turnId = `turn-${++turnCounter}`
          reply(connection, id, { turn: { id: connection.turnId } })
          if (connection.phase === 'initial') {
            requestDynamicTool(connection, 'skill', 'call-skill')
          } else if (connection.phase === 'rebuilt') {
            requestDynamicTool(connection, 'document_convert', 'call-convert')
          }
        } else {
          reply(connection, id, {})
        }
      }
    })
    return {
      stdin, stdout, collected: {}, terminate, done: done.promise,
      waitForExit: () => done.promise,
    }
  }

  const ctx = Object.assign(new Context(), {
    approval: { request: vi.fn(() => new Promise(() => {})) },
    sessions: { get: () => session },
    agents: { get: () => ({}) },
    subprocess: { resolveExecutable: async () => 'codex.exe', spawn },
  })
  const adapter = new CodexAppServerAdapter(ctx, {
    executable: 'codex', env: {}, modelCacheMs: 0, catalogTimeoutMs: 5000,
    turnTimeoutMs: 30000, disposeGraceMs: 100, stderrMaxBytes: 1024, modelPageSize: 100,
  })

  async function run(tools: ReturnType<typeof tool>[], messages: readonly Message[]) {
    const step = new BlockAssembler()
    const chunks: Parameters<BlockAssembler['push']>[0][] = []
    for await (const chunk of adapter.stream({
      provider: CODEX_APP_SERVER_PROVIDER,
      model: 'test',
      sessionId,
      signal: signal.signal,
      system: 'test',
      tools,
      messages: [...messages],
    })) {
      chunks.push(chunk)
      step.push(chunk)
    }
    return { step, chunks }
  }

  async function cleanup() {
    await adapter.dispose()
    for (const connection of connections) {
      connection.stdin.destroy()
      connection.stdout.destroy()
    }
    await tick()
    await ctx.fiber.dispose()
  }

  return {
    adapter, session, sessionId, signal, connections, run, cleanup,
    setSessionMessages: (messages: readonly Message[]) => { sessionMessages = messages },
  }
}

it('rebuilds the App Server thread when a skill adds tools during a pending tool call', async () => {
  const f = fixture()
  try {
    const skill = tool('skill')
    const convert = tool('document_convert')
    const user = createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'prepare the document' }],
    })
    f.setSessionMessages([user])

    const first = await f.run([skill], [user])
    expect(first.step.finish.kind).toBe('tool-calls')
    expect(f.connections).toHaveLength(1)
    const firstAssistant = first.step.message({
      provider: CODEX_APP_SERVER_PROVIDER,
      model: 'test',
      replayState: clone(first.step.replayState),
    })
    expect(first.step.replayState?.response).toMatchObject({
      threadId: 'thread-1', turnId: 'turn-1', pendingCallId: 'call-skill',
    })
    const skillResult = createToolResultMessage({
      callId: ToolCallId('call-skill'),
      content: [{ type: 'text', text: 'office skill loaded' }],
      isError: false,
    })
    const toolAddition = createDeveloperMessage({
      source: { kind: 'tool-registry' },
      content: [{ type: 'tool-addition', toolName: 'document_convert' }],
    })
    const canonical = [user, firstAssistant, skillResult, toolAddition]
    f.setSessionMessages(canonical)
    // DSH removes developer update notices for routes without toolUpdate.
    const projected = canonical.filter(message => message.role !== 'developer')

    const second = await f.run([skill, convert], projected)
    expect(second.step.finish.kind).toBe('tool-calls')
    expect(second.step.replayState?.response).toMatchObject({
      kind: 'codex-app-server', version: 1, threadId: 'thread-2', turnId: 'turn-2',
      sessionId: String(f.sessionId), pendingCallId: 'call-convert',
      toolPolicyVersion: 1, toolSignature: codexToolSignature([skill, convert]),
    })
    expect(f.connections).toHaveLength(2)
    const [firstConnection, rebuilt] = f.connections
    expect(firstConnection!.terminate).toHaveBeenCalled()
    expect(rebuilt!.terminate).not.toHaveBeenCalled()
    expect(firstConnection!.responses).toEqual([])
    expect(firstConnection!.frames.map(frame => frame.method)).not.toContain('thread/resume')

    const start = rebuilt!.frames.find(frame => frame.method === 'thread/start')
    expect(start?.params?.toolSourcePolicy).toEqual({
      mode: 'dynamicOnly', version: 1, catalogSignature: codexToolSignature([skill, convert]),
    })
    const namespaces = start?.params?.dynamicTools as { tools: { name: string }[] }[]
    expect(namespaces.flatMap(namespace => namespace.tools.map(tool => tool.name)))
      .toEqual(['skill', 'document_convert'])

    const injected = rebuilt!.frames.find(frame => frame.method === 'thread/inject_items')
    expect(injected?.params).toMatchObject({ threadId: 'thread-2' })
    expect(injected?.params?.items).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'prepare the document' }] },
      {
        type: 'function_call', call_id: 'call-skill', name: 'skill',
        arguments: '{}', status: 'completed',
      },
      { type: 'function_call_output', call_id: 'call-skill', output: 'office skill loaded' },
    ])
    expect(rebuilt!.frames.find(frame => frame.method === 'turn/start')?.params)
      .toMatchObject({ threadId: 'thread-2', input: [] })

    const secondAssistant = second.step.message({
      provider: CODEX_APP_SERVER_PROVIDER,
      model: 'test',
      replayState: clone(second.step.replayState),
    })
    const convertResult = createToolResultMessage({
      callId: ToolCallId('call-convert'),
      content: [{ type: 'text', text: 'document converted' }],
      isError: false,
    })
    const continuation = [...canonical, secondAssistant, convertResult]
    f.setSessionMessages(continuation)
    const third = await f.run(
      [skill, convert],
      continuation.filter(message => message.role !== 'developer'),
    )
    expect(third.step.finish.kind).toBe('stop')
    expect(JSON.stringify(third.chunks)).toContain('final answer')
    expect(f.connections).toHaveLength(2)
    expect(rebuilt!.responses).toContainEqual(expect.objectContaining({
      result: {
        contentItems: [{ type: 'inputText', text: 'document converted' }],
        success: true,
      },
    }))
    expect(JSON.parse(f.adapter.diagnosticReport(f.session))).toMatchObject({
      state: 'completed', tools: 2, calls: 2, repliesToAdapter: 2, pending: false,
    })
  } finally {
    await f.cleanup()
  }
})

it('recovers a completed tool result and trailing user request after a catalog change', async () => {
  const f = fixture()
  try {
    const skill = tool('skill')
    const convert = tool('document_convert')
    const user = createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'prepare the document' }],
    })
    const callId = ToolCallId('call-previous')
    const previous = createAssistantMessage({
      content: [
        { type: 'text', text: 'loading the skill' },
        { type: 'tool-call', id: callId, name: 'skill', arguments: '{}' },
      ],
      source: {
        provider: CODEX_APP_SERVER_PROVIDER,
        model: 'test',
        replayState: {
          response: {
            kind: 'codex-app-server', version: 1,
            threadId: 'old-thread', turnId: 'old-turn', sessionId: String(f.sessionId),
            toolSignature: codexToolSignature([skill]), toolPolicyVersion: 1,
            systemSignature: JSON.stringify(['test', 'test']),
            pendingCallId: callId,
          },
        },
      },
    })
    const previousResult = createToolResultMessage({
      callId,
      content: [{ type: 'text', text: 'office skill loaded' }],
      isError: false,
    })
    const retry = createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'continue with the document' }],
    })
    const transcript = [user, previous, previousResult, retry]
    f.setSessionMessages(transcript)

    const next = await f.run([skill, convert], transcript)
    expect(next.step.finish.kind).toBe('tool-calls')
    expect(f.connections).toHaveLength(1)
    const connection = f.connections[0]!
    expect(connection.frames.some(frame => frame.method === 'thread/resume')).toBe(false)
    const start = connection.frames.find(frame => frame.method === 'thread/start')
    const namespaces = start?.params?.dynamicTools as { tools: { name: string }[] }[]
    expect(namespaces.flatMap(namespace => namespace.tools.map(tool => tool.name)))
      .toEqual(['skill', 'document_convert'])
    expect(connection.frames.find(frame => frame.method === 'thread/inject_items')?.params?.items)
      .toEqual([
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'prepare the document' }] },
        {
          type: 'message', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: 'loading the skill', annotations: [] }],
        },
        {
          type: 'function_call', call_id: 'call-previous', name: 'skill',
          arguments: '{}', status: 'completed',
        },
        { type: 'function_call_output', call_id: 'call-previous', output: 'office skill loaded' },
      ])
    expect(connection.frames.find(frame => frame.method === 'turn/start')?.params).toMatchObject({
      threadId: 'thread-1',
      input: [{ type: 'text', text: 'continue with the document', text_elements: [] }],
    })
  } finally {
    await f.cleanup()
  }
})

it('refuses to import a different recorded turn during a live catalog change', async () => {
  const f = fixture()
  try {
    const skill = tool('skill')
    const user = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'load skill' }] })
    const first = await f.run([skill], [user])
    const response = first.step.replayState?.response as Record<string, unknown>
    const stale = first.step.message({
      provider: CODEX_APP_SERVER_PROVIDER, model: 'test',
      replayState: { response: { ...response, turnId: 'unrelated' } },
    })
    const result = createToolResultMessage({
      callId: ToolCallId('call-skill'), content: [{ type: 'text', text: 'loaded' }], isError: false,
    })
    f.setSessionMessages([user, stale, result])
    await expect(f.run([skill, tool('document_convert')], [result])).rejects.toThrow(/pending verification/)
    expect(f.connections).toHaveLength(1)
  } finally {
    await f.cleanup()
  }
})

it('keeps an interrupted Bash call pending when the catalog changes', async () => {
  const f = fixture()
  try {
    const bash = tool('bash')
    const id = ToolCallId('interrupted')
    const call = createAssistantMessage({
      content: [{ type: 'tool-call', id, name: 'bash', arguments: '{}' }],
      source: { provider: CODEX_APP_SERVER_PROVIDER, model: 'test', replayState: { response: {
        kind: 'codex-app-server', version: 1, sessionId: String(f.sessionId),
        threadId: 'old', turnId: 'old-turn', pendingCallId: id,
        toolPolicyVersion: 1, toolSignature: codexToolSignature([bash]),
        systemSignature: JSON.stringify(['test', 'test']),
      } } },
    })
    const result = createToolResultMessage({
      callId: id, content: [{ type: 'text', text: 'Error: tool call aborted' }], isError: true,
    })
    const retry = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'continue' }] })
    await expect(f.run([bash, tool('skill')], [call, result, retry])).rejects.toThrow(/pending verification/)
    expect(f.connections).toHaveLength(0)
  } finally {
    await f.cleanup()
  }
})
