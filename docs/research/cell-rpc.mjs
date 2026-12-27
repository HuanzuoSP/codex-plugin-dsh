// Isolated real App Server + synthetic Responses endpoint. No user tools are dispatched.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { codexDynamicTools, codexToolSignature } from '../../lib/tools.js'

const { WIRE_CODEX_EXE: exe, WIRE_MODEL_CATALOG: catalog, WIRE_MODEL: model } = process.env
assert(isAbsolute(exe) && isAbsolute(catalog) && model)
const tools = [{ name: 'read_probe', description: 'Unused', parameters: { type: 'object', properties: {} } }]
const policy = { mode: 'dynamicOnly', version: 1, catalogSignature: codexToolSignature(tools) }

async function processRun(home, check) {
  const child = spawn(exe, ['app-server'], {
    cwd: home, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: { CODEX_HOME: home, GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0', ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(PATH|SystemRoot|WINDIR|ComSpec|PATHEXT|TEMP|TMP|OS|USERPROFILE)$/i.test(key))) },
  })
  const closed = once(child, 'exit')
  child.once('exit', () => {
    child.stdin.destroy()
    child.stdout.destroy()
  })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const timeout = setTimeout(() => child.kill(), 25000)
  let id = 0
  const send = frame => child.stdin.write(JSON.stringify(frame) + '\n')
  async function rpc(method, params) {
    send({ method, params, id: ++id })
    let turn
    for (;;) {
      const { done, value } = await lines.next()
      assert(!done, 'closed during ' + method)
      const frame = JSON.parse(value)
      if (frame.method && frame.id != null) throw Error('unexpected request ' + frame.method)
      if (frame.id === id) {
        assert(!frame.error, method + ' error ' + frame.error?.code)
        if (method !== 'turn/start') return frame.result
        turn = frame.result.turn.id
      }
      if (turn && frame.method === 'turn/completed' && frame.params.turn.id === turn) {
        assert.equal(frame.params.turn.status, 'completed')
        return
      }
    }
  }
  try {
    await rpc('initialize', { clientInfo: { name: 'cell-test', version: '1' }, capabilities: { experimentalApi: true } })
    send({ method: 'initialized', params: {} })
    return await check(rpc)
  } finally {
    child.stdin.end()
    const kill = setTimeout(() => child.kill(), 3000)
    try { await closed } finally { clearTimeout(kill); clearTimeout(timeout) }
  }
}

async function probe(mode, finished) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-cell-rpc-'))
  const token = randomUUID()
  const t0 = Date.now()
  const result = { mode, finished, turns: [] }
  let n = 0, cell, failure
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/responses')
      let body = ''
      for await (const chunk of req) body += chunk
      const input = JSON.parse(body).input
      const previous = JSON.stringify(input.find(i => i.call_id === 'p' + (n - 1) && i.output != null)?.output ?? '')
      const id = 'r' + n
      const exec = input => ({ type: 'custom_tool_call', namespace: 'functions', name: 'exec', input })
      const end = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }
      let item = end
      switch (n) {
        case 0: item = exec('store("key","' + token + '")'); break
        case 1: item = exec('text(load("key"))'); break
        case 2:
          assert(previous.includes(token), 'seed absent')
          item = exec('// @exec: {"yield_time_ms":1}\nawait new Promise(r=>setTimeout(r,1200));store("done",true);text("result-' + token + '")')
          break
        case 3:
          cell = previous.match(/cell ID (\d+)/)?.[1]
          assert(cell, 'no async cell')
          if (finished) await delay(1600)
          item = exec('text(load("done") ? "finished" : "pending")')
          break
        case 4:
          assert(previous.includes(finished ? 'finished' : 'pending'), 'unexpected task state')
          if (mode !== 'control') break
          n++
          // Same-turn control skips the turn boundary.
        case 5: item = exec('text(load("key") ?? "absent")'); break
        case 6:
          result.key = previous.includes(token)
          assert(result.key || previous.includes('absent'))
          if (!result.key || !['same', 'control'].includes(mode)) break
          item = { type: 'function_call', namespace: 'functions', name: 'wait',
            arguments: JSON.stringify({ cell_id: cell, yield_time_ms: 5000 }) }
          break
        case 7:
          result.receipt = previous.includes('result-' + token) ? 'matched' : previous.includes('not found') ? 'missing' : 'unknown'
          break
        default: throw Error('unexpected model request')
      }
      item.id = 'i' + n
      if (item !== end) item.call_id = 'p' + n
      n++
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const event of [
        { type: 'response.created', response: { id } },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { id, status: 'completed', output: [item] } },
      ]) res.write('data: ' + JSON.stringify(event) + '\n\n')
      res.end()
    } catch (error) { failure = error; res.writeHead(400).end() }
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    await writeFile(join(home, 'config.toml'), 'model_catalog_json = ' + JSON.stringify(catalog) +
      '\nmodel_provider = "probe"\n[model_providers.probe]\nname="probe"\nbase_url="http://127.0.0.1:' +
      server.address().port + '/v1"\nwire_api="responses"\nrequest_max_retries=0\nstream_max_retries=0\n')
    const params = { model, cwd: home, sandbox: 'read-only', approvalPolicy: 'never', toolSourcePolicy: policy }
    async function start(rpc, threadId) {
      const reply = threadId ? await rpc('thread/resume', { ...params, threadId, excludeTurns: true })
        : await rpc('thread/start', { ...params, ephemeral: false, dynamicTools: codexDynamicTools(tools) })
      assert.deepEqual(reply.toolSourcePolicy, policy)
      if (threadId) assert.equal(reply.thread.id, threadId)
      return reply.thread.id
    }
    async function turn(rpc, threadId) {
      await rpc('turn/start', { threadId, input: [{ type: 'text', text: 'probe', text_elements: [] }] })
      result.turns.push(Date.now() - t0)
    }
    const first = await processRun(home, async rpc => {
      const thread = await start(rpc)
      await turn(rpc, thread)
      if (mode === 'same') await turn(rpc, thread)
      if (mode === 'new') {
        const other = await start(rpc)
        assert.notEqual(thread, other)
        await turn(rpc, other)
      }
      return thread
    })
    if (mode === 'restart') await processRun(home, async rpc => turn(rpc, await start(rpc, first)))
    assert.equal(typeof result.key, 'boolean')
    if (mode === 'control') assert.equal(result.receipt, 'matched')
    if (mode === 'new') assert.equal(result.key, false)
  } catch (error) { throw failure ?? error } finally {
    server.close()
    server.closeAllConnections()
    assert.equal(dirname(home), tmpdir())
    await rm(home, { recursive: true, force: true, maxRetries: 3 })
  }
  console.log(JSON.stringify(result))
}
for (const mode of ['control', 'same', 'new', 'restart']) {
  for (const finished of [false, true]) await probe(mode, finished)
}
