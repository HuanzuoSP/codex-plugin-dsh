import { createServer } from 'node:http'
import { once } from 'node:events'
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { BlockAssembler, createUserMessage, createToolResultMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it } from 'vitest'
import { CODEX_APP_SERVER_PROVIDER, CodexAppServerAdapter } from '../src/adapter.ts'

// Only synthetic traffic is accepted. Store catalog names and receipt counts, never request bodies.
const scenarios = process.env.WIRE_EXPECT_LEGACY === '1' ? ['legacy'] : ['recover', 'deny', 'empty']
it.skipIf(process.env.RUN_CODEX_WIRE !== '1').each(scenarios)('isolated App Server policy %s', async scenario => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-wire-'))
  const receipts: number[] = []
  const catalogs: string[][] = []
  const outer: string[][] = []
  let rejected = false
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
    type Spec = { name?: string; type: string; tools?: Spec[] }
    function names(tools: Spec[]): string[] {
      return tools.flatMap(t => t.tools ? names(t.tools).map(n => t.name + '.' + n) : [t.name ?? t.type])
    }
    catalogs.push(names(request.tools))
    outer.push(catalogs.at(-1)!)
    const nested = catalogs.at(-1)?.includes('functions.exec')
    if (nested) {
      // Examples in the wrapper may mention exec_command. Match declarations only.
      catalogs[catalogs.length - 1] = [...JSON.stringify(request.tools).matchAll(/declare const tools: \{ (\w+)\(/g)]
        .map(match => match[1]!)
    }
    // Codex may also record a cancelled call. Count only the durable DSH result.
    receipts.push(request.input.filter((i: { type: string; output?: string; name?: string }) =>
      i.type === 'function_call_output' && i.name === 'append_probe' && i.output === 'saved').length)
    const id = 'r' + receipts.length
    if (receipts.length === 2 && scenario !== 'recover') {
      rejected = request.input.some((i: {call_id?: string; output?: unknown}) =>
        i.call_id === 'probe1' && (nested ? /NATIVE_UNAVAILABLE/ : /unsupported call: .*exec_command/).test(JSON.stringify(i.output)))
    }
    const args = { cmd: 'echo unexpected > forbidden' }
    const forbidden = nested
      ? { type: 'custom_tool_call', namespace: 'functions', name: 'exec', input:
        'if (typeof tools.exec_command === "undefined") text("NATIVE_UNAVAILABLE"); else await tools.exec_command(' + JSON.stringify(args) + ')',
        call_id: 'probe1', id: 'fc1' }
      : { type: 'function_call', name: 'exec_command', arguments: JSON.stringify(args), call_id: 'probe1', id: 'fc1' }
    const item = receipts.length === 1 && scenario !== 'recover' ? forbidden : receipts.length === 1
      ? nested ? { type: 'custom_tool_call', namespace: 'functions', name: 'exec', input: 'text(await tools.dsh__append_probe({}))', call_id: 'probe1', id: 'fc1' }
      : { type: 'function_call', namespace: 'dsh', name: 'append_probe', arguments: '{}', call_id: 'probe1', id: 'fc1' }
      : { type: 'message', id: 'msg' + id, role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }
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
  const model = process.env.WIRE_MODEL ?? 'gpt-5.4'
  const marker = join(root, 'marker')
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
    for (const stage of scenario === 'recover' ? ['initial', 'recover'] : ['deny']) {
      const adapter = new CodexAppServerAdapter(ctx, {
        executable: process.env.WIRE_CODEX_EXE ?? 'codex', env: { CODEX_HOME: root }, modelCacheMs: 0, catalogTimeoutMs: 10000,
        turnTimeoutMs: 20000, disposeGraceMs: 3000, stderrMaxBytes: 4096, modelPageSize: 100,
      })
      try {
        const step = new BlockAssembler()
        const stream = adapter.stream({
          provider, model, sessionId, messages: [...messages], system: 'Use DSH tools only.',
          tools: scenario === 'empty' ? [] : [{ name: 'append_probe', description: 'Write test marker', parameters: { type: 'object', properties: {} } }],
        })
        if (process.env.WIRE_EXPECT_LEGACY === '1') {
          await expect(stream[Symbol.asyncIterator]().next()).rejects.toThrow(/tool policy/)
          expect(catalogs).toEqual([])
          await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' })
          return
        }
        if (stage === 'recover') {
          // The process was disposed before it could confirm receipt. No anonymous replay.
          await expect(stream[Symbol.asyncIterator]().next()).rejects.toThrow(/pending verification/i)
          continue
        }
        for await (const chunk of stream) step.push(chunk)
        if (stage === 'deny') {
          expect(step.blocks().some(b => b.type === 'tool-call')).toBe(false)
          expect(rejected).toBe(true)
          await expect(readFile(join(root, 'forbidden'))).rejects.toMatchObject({ code: 'ENOENT' })
        }
        if (stage === 'initial') {
          const call = step.blocks().find(b => b.type === 'tool-call')
          if (call?.type !== 'tool-call' || call.name !== 'append_probe') throw new Error('missing probe call')
          await appendFile(marker, 'once')
          messages.push(step.message({ provider, model, replayState: step.replayState }),
            createToolResultMessage({ callId: call.id, content: [{ type: 'text', text: 'saved' }], isError: false }))
        } else expect(step.finish.kind).toBe('stop')
      } finally {
        await adapter.dispose()
      }
    }
    if (scenario === 'recover') expect(await readFile(marker, 'utf8')).toBe('once')
    expect(receipts).toEqual(scenario === 'recover' ? [0] : [0, 0])
    if (scenario === 'empty') {
      expect(outer).toEqual([[], []])
      return
    }
    if (process.env.WIRE_MODEL_CATALOG) {
      for (const names of outer) expect([...names].sort()).toEqual(['functions.exec', 'functions.wait'])
    }
    const expected = process.env.WIRE_MODEL_CATALOG ? 'dsh__append_probe' : 'dsh.append_probe'
    expect(catalogs).toEqual(scenario === 'recover' ? [[expected]] : [[expected], [expected]])
  } finally {
    server.close()
    await ctx.fiber.dispose()
    if (dirname(root) === tmpdir()) await rm(root, { recursive: true, force: true })
  }
}, 60000)
