import assert from 'node:assert/strict'
import { once } from 'node:events'
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { BlockAssembler, createUserMessage, createToolResultMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { it, vi } from 'vitest'
import { CODEX_APP_SERVER_PROVIDER, CodexAppServerAdapter } from '../src/adapter.ts'

const provider = CODEX_APP_SERVER_PROVIDER
const model = 'gpt-5.4'
const now = () => performance.now()
type Messages = GenerateOptions['messages'][number][]
type Item = { type: string; call_id?: string; output?: string }

it.skipIf(!process.env.CONCURRENT_REPORT)('isolates three concurrent App Server sessions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-parallel-'))
  const ctx = new Context()
  const sessions = [0, 1, 2].map(index => ({
    index, id: SessionId('parallel' + index), cwd: join(root, 'work' + index),
    messages: [] as Messages, thread: '', signature: '', calls: [] as string[],
    tool: 'marker_' + index, controller: new AbortController(), requests: 0, issued: 0,
  }))
  const session = (id: string) => sessions.find(s => s.id === id)!
  const firstMs: number[] = []
  const toolMs: number[] = []
  const rss = [process.memoryUsage().rss]
  const turnIds = new Set<string>()
  let round = 0
  let cancel = -1
  let barrier = Promise.withResolvers<void>()
  let error: unknown
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || !req.url?.endsWith('/responses')) return void res.writeHead(404).end()
    try {
      let body = ''
      req.setEncoding('utf8')
      for await (const part of req) body += part
      const { tools, input } = JSON.parse(body) as {
        tools: { name: string; tools: { name: string }[] }[]; input: Item[]
      }
      const s = sessions.find(s => tools[0]?.tools?.[0]?.name === s.tool)
      assert(s, 'unexpected tool catalog')
      assert.deepEqual(tools.map(t => [t.name, t.tools.map(tool => tool.name)]), [['dsh', [s.tool]]])
      const seq = ++s.requests
      const id = 'lane' + s.index + 'wave' + round
      const outputs = input.filter(i => i.type === 'function_call_output')
      for (const row of outputs) assert(row.call_id?.startsWith('lane' + s.index + 'wave'), 'foreign receipt')
      if (seq === 1) {
        if (sessions.every(lane => lane.requests === 1)) {
          sessions[cancel]?.controller.abort(new Error('scheduled cancellation'))
          barrier.resolve()
        }
        await barrier.promise
        if (s.index === cancel || res.destroyed) return
      } else {
        assert(seq <= 3 && s.index !== cancel)
        assert.equal(outputs.filter(i => i.call_id === id && i.output === 'saved-' + id).length, 1)
        if (seq === 2) toolMs.push(now() - s.issued)
        if (seq === 3) assert(outputs.some(i => i.call_id === id + 'deny' &&
          /unsupported call: .*exec_command/.test(JSON.stringify(i.output))))
      }
      const item = seq === 1
        ? { type: 'function_call', namespace: 'dsh', name: s.tool, arguments: '{}', call_id: id, id: 'fc' + id }
        : seq === 2
          ? { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"echo no > forbidden"}',
            call_id: id + 'deny', id: 'fc' + id + 'deny' }
          : { type: 'message', role: 'assistant', id: 'msg' + id, content: [{ type: 'output_text', text: id }] }
      const response = { id: 'r' + id + seq }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (seq === 1) s.issued = now()
      for (const event of [
        { type: 'response.created', response },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { ...response, status: 'completed', output: [item] } },
      ]) res.write('data: ' + JSON.stringify(event) + '\n\n')
      res.end()
    } catch (cause) {
      error ??= cause
      res.writeHead(500).end()
      barrier.resolve()
    }
  })
  let adapter: CodexAppServerAdapter | undefined
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    assert(address && typeof address !== 'string')
    await writeFile(join(root, 'config.toml'), [
      'model_provider = "probe"', '[model_providers.probe]', 'name = "probe"',
      'base_url = "http://127.0.0.1:' + address.port + '/v1"', 'wire_api = "responses"',
      'request_max_retries = 0', 'stream_max_retries = 0',
    ].join('\n'))
    for (const s of sessions) await mkdir(s.cwd)
    await ctx.plugin(LocalSubprocessRuntime)
    Object.assign(ctx, {
      agents: { get: (id: string) => ({ id }) },
      sessions: { get: (id: string) => ({ header: { id, cwd: session(id).cwd },
        deriveMessages: () => session(id).messages }) },
    })
    let legacyClosures = 0
    let running = 0
    let peak = 0
    const spawn = ctx.subprocess.spawn.bind(ctx.subprocess)
    vi.spyOn(ctx.subprocess, 'spawn').mockImplementation(spec => {
      const child = spawn(spec)
      peak = Math.max(peak, ++running)
      const done = () => { running-- }
      void child.done.then(done, done)
      return child
    })
    for (; round < 9; round++) {
      cancel = [1, 3, 5].indexOf(round)
      barrier = Promise.withResolvers<void>()
      if (!adapter || round === 4) {
        await adapter?.dispose()
        adapter = new CodexAppServerAdapter(ctx, {
          executable: process.env.WIRE_CODEX_EXE!, env: { CODEX_HOME: root }, modelCacheMs: 0,
          catalogTimeoutMs: 15000, turnTimeoutMs: 30000, disposeGraceMs: 3000, stderrMaxBytes: 4096, modelPageSize: 100,
        })
      }
      for (const s of sessions) {
        s.requests = 0
        s.controller = new AbortController()
      }
      const results = await Promise.allSettled(sessions.map(async s => {
        const id = 'lane' + s.index + 'wave' + round
        s.messages.push(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: id }] }))
        const start = now()
        async function generate(first: boolean) {
          const step = new BlockAssembler()
          let seen = false
          for await (const chunk of adapter!.stream({
            provider, model, sessionId: s.id, messages: [...s.messages], system: 'Use DSH tools only.',
            signal: s.controller.signal, tools: [{ name: s.tool, description: 'Record marker',
              parameters: { type: 'object', properties: {} } }],
          })) {
            if (first && !seen && chunk.type === 'block-start') {
              seen = true
              firstMs.push(now() - start)
            }
            step.push(chunk)
          }
          return step
        }
        if (s.index === cancel) {
          await assert.rejects(generate(true), (cause: Error) => {
            assert(s.controller.signal.aborted)
            if (cause.message.includes('scheduled cancellation')) return true
            if (process.env.CONCURRENT_LABEL !== 'baseline') return false
            assert.match(cause.message, /turn closed before a pending DSH tool result was returned/)
            legacyClosures++
            return true
          })
          assert.equal(s.requests, 1)
          return
        }
        const request = await generate(true)
        const calls = request.blocks().filter(b => b.type === 'tool-call')
        assert.equal(calls.length, 1)
        const call = calls[0]!
        assert.equal(call.id, id)
        assert.equal(call.name, s.tool)
        const state = request.replayState?.response as {
          threadId: string; sessionId: string; turnId: string; toolSignature: string; pendingCallId: string
        }
        assert.equal(state.sessionId, s.id)
        assert.equal(state.pendingCallId, id)
        assert(state.turnId && !turnIds.has(state.turnId))
        turnIds.add(state.turnId)
        s.thread ||= state.threadId
        s.signature ||= state.toolSignature
        assert(s.thread && s.signature)
        assert.equal(state.threadId, s.thread)
        assert.equal(state.toolSignature, s.signature)
        await appendFile(join(s.cwd, 'marker'), id + '\n')
        s.calls.push(id)
        s.messages.push(request.message({ provider, model, replayState: request.replayState }),
          createToolResultMessage({ callId: call.id, content: [{ type: 'text', text: 'saved-' + id }], isError: false }))
        const response = await generate(false)
        assert.equal(response.finish.kind, 'stop')
        assert(response.blocks().some(b => b.type === 'text' && b.text === id))
        assert.equal(s.requests, 3)
        s.messages.push(response.message({ provider, model, replayState: response.replayState }))
      }))
      if (error) throw error
      for (const result of results) if (result.status === 'rejected') throw result.reason
      assert.equal(new Set(sessions.map(s => s.thread)).size, 3)
      assert.equal(new Set(sessions.map(s => s.signature)).size, 3)
      for (const s of sessions) {
        assert.equal(await readFile(join(s.cwd, 'marker'), 'utf8'), s.calls.join('\n') + '\n')
        assert(!(await readdir(s.cwd)).includes('forbidden'))
      }
      rss.push(process.memoryUsage().rss)
    }
    await adapter!.dispose()
    assert.equal(running, 0)
    assert(peak >= 3)
    const dir = join(root, 'sessions')
    const logs = (await readdir(dir, { recursive: true })).filter(file => file.endsWith('.jsonl'))
    assert.equal(logs.length, 3)
    for (const s of sessions) {
      const file = logs.find(path => path.includes(s.thread))
      assert(file)
      const rows = (await readFile(join(dir, file), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
      const meta = rows.find(r => r.type === 'session_meta').payload
      assert.equal(meta.id, s.thread)
      assert.equal(meta.tool_source_policy.catalogSignature, s.signature)
      const saved = rows.filter(r => r.type === 'response_item' && r.payload.type === 'function_call_output'
        && JSON.stringify(r.payload.output).includes('saved-')).map(r => r.payload)
      assert.deepEqual(saved.map(r => r.call_id), s.calls)
      for (const row of saved) assert(JSON.stringify(row.output).includes('saved-' + row.call_id))
      assert.equal(s.calls.length, 8)
    }
    assert.equal(firstMs.length, 24)
    assert.equal(toolMs.length, 24)
    await writeFile(process.env.CONCURRENT_REPORT!, JSON.stringify({
      firstMs, toolMs, rss, peak, running, legacyClosures, launches: vi.mocked(ctx.subprocess.spawn).mock.calls.length,
    }), { flag: 'wx' })
  } finally {
    barrier.resolve()
    server.close()
    server.closeAllConnections()
    await adapter?.dispose()
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}, 240000)
