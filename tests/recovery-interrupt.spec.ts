import { spawnSync } from 'node:child_process'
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
const boundaries = ['before', 'written', 'receipt', 'recorded', 'compact']
const cases = [...boundaries, ...boundaries, ...boundaries, 'readonly', 'revoked', 'session']
const enabled = process.env.RUN_CODEX_WIRE === '1' && process.env.WIRE_EXPECT_LEGACY !== '1'
it.skipIf(!enabled).each(cases)('isolated recovery %s #%#', async scenario => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-wire-'))
  const receipts: number[] = []
  const compact = scenario === 'compact'
  const compactions: number[] = []
  let nestedMode = false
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
    const nested = names(request.tools).includes('functions.exec')
    nestedMode = nested
    const count = request.input.filter((i: { type: string; output?: unknown }) =>
      i.type.endsWith('call_output') && JSON.stringify(i.output)?.includes('saved')).length
    if (compact && request.input.some((item: { type: string }) => item.type === 'compaction_trigger')) {
      compactions.push(count)
      const event = { type: 'response.failed', response: { id: 'failed', status: 'failed',
        error: { code: 'context_length_exceeded', message: 'Your input exceeds the context window of this model.' } } }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end('data: ' + JSON.stringify(event) + '\n\n')
      return
    }
    receipts.push(count)
    // Fail after the tool output reaches the CLI, before a final answer can be saved.
    if (scenario === 'recorded' && receipts.length === 2) {
      res.writeHead(400).end('intentional post-receipt failure')
      return
    }
    const id = 'r' + receipts.length
    const item = receipts.length === 1
      ? nested ? { type: 'custom_tool_call', namespace: 'functions', name: 'exec', input: 'text(await tools.dsh__append_probe({}))', call_id: 'probe1', id: 'fc1' }
      : { type: 'function_call', namespace: 'dsh', name: 'append_probe', arguments: '{}', call_id: 'probe1', id: 'fc1' }
      : { type: 'message', id: 'msg' + id, role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const event of [
      { type: 'response.created', response: { id } },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id, status: 'completed', output: [item],
        usage: compact ? { input_tokens: 89999, output_tokens: 1, total_tokens: 90000 } : undefined } },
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
${compact ? 'model_auto_compact_token_limit = 80000' : ''}
model_provider = "probe"
[model_providers.probe]
name = "${compact ? 'OpenAI' : 'probe'}"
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
    const tools = [{ name: 'append_probe', description: 'Write test marker', parameters: { type: 'object', properties: {} } }]
    const adapter = () => new CodexAppServerAdapter(ctx, {
      executable: process.env.WIRE_CODEX_EXE!, env: { CODEX_HOME: root }, modelCacheMs: 0, catalogTimeoutMs: 10000,
      turnTimeoutMs: 20000, disposeGraceMs: 3000, stderrMaxBytes: 4096, modelPageSize: 100,
    })
    const run = async (client: CodexAppServerAdapter, restart = false) => {
      const step = new BlockAssembler()
      for await (const chunk of client.stream({
        provider, model, sessionId, messages: [...messages], system: 'Use DSH tools only.',
        tools: restart && scenario === 'revoked' ? [] : tools,
      })) step.push(chunk)
      return step
    }
    const initial = adapter()
    try {
      const step = await run(initial)
      expect(nestedMode).toBe(Boolean(catalog))
      const call = step.blocks().find(b => b.type === 'tool-call')
      if (call?.type !== 'tool-call' || call.name !== 'append_probe') throw new Error('missing probe call')
      const replayState = JSON.parse(JSON.stringify(step.replayState))
      if (scenario === 'session') replayState.response.sessionId = 'other'
      messages.push(step.message({ provider, model, replayState }))
      const denied = scenario === 'readonly'
      if (denied) {
        const attempt = spawnSync(process.execPath, [
          '--permission', '--allow-fs-read=*', '-e', "require('node:fs').appendFileSync('marker', 'x')",
        ], { cwd: root, encoding: 'utf8' })
        expect(attempt.status).toBe(1)
        expect(attempt.stderr).toContain('ERR_ACCESS_DENIED')
      } else if (scenario !== 'before') await appendFile(marker, 'x')
      if (!['before', 'written'].includes(scenario)) {
        messages.push(createToolResultMessage({
          callId: call.id, content: [{ type: 'text', text: denied ? 'read-only' : 'saved' }], isError: denied,
        }))
      }
      if (compact) {
        await expect(run(initial)).rejects.toMatchObject({
          code: 'CONTEXT_WINDOW_EXCEEDED', message: expect.stringContaining('remote compact'),
        })
        expect(compactions).toEqual([1])
      }
      if (scenario === 'recorded') await expect(run(initial)).rejects.toThrow(/intentional post-receipt failure/)
    } finally {
      await initial.dispose()
    }
    if (scenario === 'written' || scenario === 'receipt') {
      messages.push(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'continue' }] }))
    }
    if (compact) {
      // An unchanged threshold should retry compression without executing the tool again.
      const retry = adapter()
      try {
        await expect(run(retry, true)).rejects.toMatchObject({ code: 'CONTEXT_WINDOW_EXCEEDED' })
        expect(compactions).toEqual([1, 1])
        expect(receipts).toEqual([0])
      } finally {
        await retry.dispose()
      }
      const config = join(root, 'config.toml')
      await writeFile(config, (await readFile(config, 'utf8')).replace('80000', '180000'))
    }
    const restarted = adapter()
    try {
      if (['recorded', 'compact', 'receipt', 'revoked'].includes(scenario)) {
        expect((await run(restarted, true)).finish.kind).toBe('stop')
        expect(receipts).toEqual(compact ? [0, 1] : scenario === 'recorded' ? [0, 1, 1] : [0, 1])
      } else {
        const reason = scenario === 'session' ? /session/ : /pending verification/
        await expect(run(restarted, true)).rejects.toThrow(reason)
        expect(receipts).toEqual([0])
      }
    } finally {
      await restarted.dispose()
    }
    if (['before', 'readonly'].includes(scenario)) {
      await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' })
    } else expect(await readFile(marker, 'utf8')).toBe('x')
  } finally {
    server.close()
    await ctx.fiber.dispose()
    if (dirname(root) === tmpdir()) await rm(root, { recursive: true, force: true })
  }
}, 60000)
