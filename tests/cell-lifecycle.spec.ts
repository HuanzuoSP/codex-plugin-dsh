import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { BlockAssembler, createUserMessage, createToolResultMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it } from 'vitest'
import { CODEX_APP_SERVER_PROVIDER, CodexAppServerAdapter } from '../src/adapter.ts'

// Loopback model and real CLI. Never wait on an ID from a previous context.
it.skipIf(!process.env.WIRE_MODEL_CATALOG || process.env.RUN_CODEX_WIRE !== '1')
.each(['control', 'steer', 'approval', 'both', 'next-turn'])('cell lifetime on %s', async scenario => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cell-'))
  let n = -1
  const outputs: string[] = []
  const user = scenario === 'steer' || scenario === 'both'
  const approval = scenario === 'approval' || scenario === 'both'
  const notice = 'The user changed the approval policy from "ask the user for approval" to "never ask the user for approval".'
  let notified = false
  let steered = false
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || !req.url?.endsWith('/responses')) {
      res.writeHead(404).end()
      return
    }
    let body = ''
    req.setEncoding('utf8')
    for await (const chunk of req) body += chunk
    let request
    try {
      request = JSON.parse(body)
      request.tools ??= request.input.find((i: {type:string}) => i.type === 'additional_tools')?.tools ?? []
      if (!Array.isArray(request.tools) || !Array.isArray(request.input)) throw new Error('missing arrays')
    } catch {
      res.writeHead(400).end('Unexpected request encoding: ' + (req.headers['content-encoding'] ?? 'none'))
      return
    }
    n++
    const id = 'r' + n
    const input = request.input as { call_id?: string; output?: unknown }[]
    if (n > 1) outputs.push(JSON.stringify(input.find(i => i.call_id === 'probe' + (n - 1) && i.output !== undefined)?.output ?? ''))
    notified ||= JSON.stringify(input).includes('The user changed the approval policy from')
    steered ||= JSON.stringify(input).includes('extra-user-marker')
    const cell = outputs[0]?.match(/cell ID (\d+)/)?.[1]
    const exec = (code: string) => ({ type: 'custom_tool_call', namespace: 'functions', name: 'exec',
      input: code, call_id: 'probe' + n, id: 'fc' + n })
    const end = { type: 'message', id: 'msg' + id, role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }
    const item = n === 0 ? exec('store("key","ready")')
      : n === 1 ? exec('// @exec: {"yield_time_ms": 1}\nawait new Promise(r=>setTimeout(r,2000)); text("probe-complete")')
      : n === 2 ? exec('await tools.dsh__read_probe({}); text(load("key") ?? "absent")')
      : n === 3 && scenario !== 'next-turn' && cell ? { type: 'function_call', namespace: 'functions', name: 'wait',
        arguments: JSON.stringify({ cell_id: cell, yield_time_ms: 5000 }), call_id: 'probe3', id: 'fc3' }
      : n === 4 ? exec('text(load("key") ?? "absent")') : end
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const event of [
      { type: 'response.created', response: { id } },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id, status: 'completed', output: [item] } },
    ]) res.write('data: ' + JSON.stringify(event) + '\n\n')
    res.end()
  })
  const ctx = new Context()
  const sessionId = SessionId('wire')
  const messages: GenerateOptions['messages'][number][] = []
  const provider = CODEX_APP_SERVER_PROVIDER
  const model = process.env.WIRE_MODEL ?? 'gpt-6.2-astra'
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing listener')
    const catalog = process.env.WIRE_MODEL_CATALOG
    await writeFile(join(root, 'config.toml'), `${catalog ? 'model_catalog_json = ' + JSON.stringify(catalog) : ''}
model_provider = "probe"
[model_providers.probe]
name = "probe"
base_url = "http://127.0.0.1:${address.port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
`)
    await ctx.plugin(LocalSubprocessRuntime)
    Object.assign(ctx, {
      agents: { get: () => ({ id: sessionId }) },
      sessions: { get: () => ({ header: { id: sessionId, cwd: root }, deriveMessages: () => messages }) },
    })
    messages.push(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'probe' }] }))
    const adapter = new CodexAppServerAdapter(ctx, {
      executable: process.env.WIRE_CODEX_EXE ?? 'codex', env: { CODEX_HOME: root }, modelCacheMs: 0, catalogTimeoutMs: 10000,
      turnTimeoutMs: 20000, disposeGraceMs: 3000, stderrMaxBytes: 4096, modelPageSize: 100,
    })
    async function step() {
      const asm = new BlockAssembler()
      for await (const chunk of adapter.stream({
        provider, model, sessionId, messages: [...messages], system: 'Use DSH tools only.',
        tools: [{ name: 'read_probe', description: 'Read marker', parameters: { type: 'object', properties: {} } }],
      })) asm.push(chunk)
      messages.push(asm.message({ provider, model, replayState: asm.replayState }))
      return asm
    }
    try {
      const first = await step()
      const call = first.blocks().find(b => b.type === 'tool-call')
      if (call?.type !== 'tool-call') throw new Error('missing probe ' + outputs.join().slice(0,300))
      messages.push(createToolResultMessage({ callId: call.id, content: [{ type: 'text', text: 'ok' }], isError: false }))
      // Reproduce the injected DSH notice at the adapter boundary without changing host permissions.
      if (approval) messages.push(createUserMessage({ source: { kind: 'user-approval' }, content: [{ type: 'text', text: notice }] }))
      if (user) messages.push(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'extra-user-marker' }] }))
      expect((await step()).finish.kind).toBe('stop')
      if (scenario === 'next-turn') {
        messages.push(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'again' }] }))
        expect((await step()).finish.kind).toBe('stop')
      }
      expect(outputs[0]).toMatch(/cell ID/)
      expect(steered).toBe(user)
      expect(notified).toBe(approval)
      if (scenario === 'next-turn') {
        expect(outputs[1]).toContain('ready')
        expect(outputs.at(-1)).toContain('absent')
      } else {
        expect(outputs[2]).toContain('probe-complete')
        expect(outputs.at(-1)).toContain('ready')
      }
    } finally {
      await adapter.dispose()
    }
  } finally {
    server.close()
    await ctx.fiber.dispose()
    if (dirname(root) === tmpdir()) await rm(root, { recursive: true, force: true })
  }
}, 60000)
