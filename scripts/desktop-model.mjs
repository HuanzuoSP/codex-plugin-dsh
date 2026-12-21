import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

export async function desktopModel(base) {
  let requests = 0
  let signature, previousTurn
  const observations = []
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || !req.url.endsWith('/responses')) return res.writeHead(404).end()
    let body = ''
    req.setEncoding('utf8')
    for await (const chunk of req) body += chunk
    const observed = { status: 'invalid-payload' }
    observations.push(observed)
    let request
    try { request = JSON.parse(body) } catch {
      return res.writeHead(400).end('expected uncompressed JSON')
    }
    const tools = request?.tools ?? request?.input?.find?.(item => item?.type === 'additional_tools')?.tools
    const functions = tools?.[0]?.tools
    const valid = Array.isArray(tools) && tools.length === 1 && tools[0]?.name === 'dsh' &&
      Array.isArray(functions) && functions.some(t => t.name === 'bash') &&
      !functions.some(t => t.name === 'pwsh')
    observed.status = valid ? 'dsh-only' : 'unexpected-catalog'
    observed.functions = functions?.length ?? 0
    if (!valid) return res.writeHead(400).end('expected DSH-only tools')
    const names = functions.map(t => t.name).sort()
    observed.namesHash = createHash('sha256').update(JSON.stringify(names)).digest('hex')
    if (new Set(names).size !== names.length || observed.namesHash !== observations.find(o => o.namesHash)?.namesHash) {
      return res.writeHead(400).end('changed or duplicated tool names')
    }
    if (requests >= 4) return res.writeHead(400).end('unexpected extra request')
    const n = ++requests
    if (n % 2 === 0) {
      const outputs = request.input.filter(item =>
        item.type === 'function_call_output' && item.call_id === 'call' + (n - 1))
      observed.receipts = outputs.length
      if (outputs.length !== 1) return res.writeHead(400).end('expected one matching Bash receipt')
    }
    const id = 'b4-' + n
    const command = 'echo "$MSYSTEM"; pwd; cygpath -w /usr/bin/bash.exe; ' +
      (n === 1 ? 'printf x >>marker' : 'if printf x >>marker; then echo UNEXPECTED; else echo DENIED; fi')
    const item = n === 1 || n === 3
      ? { type: 'function_call', namespace: 'dsh', name: 'bash', id: 'fc' + n, call_id: 'call' + n,
          arguments: JSON.stringify({ description: 'Check isolated desktop workspace permissions', command }) }
      : { type: 'message', id: 'msg' + n, role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const event of [
      { type: 'response.created', response: { id } },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id, status: 'completed', output: [item] } },
    ]) res.write('data: ' + JSON.stringify(event) + '\n\n')
    res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  server.unref()
  writeFileSync(join(base, 'codex/config.toml'), `model_provider = "probe"
[model_providers.probe]
name = "probe"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
`, { flag: 'wx' })
  function verifyTurn(result, boot) {
    assert.equal(result.turns.length, 1)
    const [turn] = result.turns
    assert.equal(turn.threadId, result.threadId)
    assert.ok(turn.turnId && turn.turnId !== previousTurn)
    previousTurn = turn.turnId
    assert.equal(turn.resumed, boot === 2)
    assert.match(turn.catalog, /^[a-f0-9]{64}$/)
    signature ??= turn.catalog
    assert.equal(turn.catalog, signature)
    assert.equal(turn.calls, 1)
    assert.equal(turn.failures, 0)
    assert.equal(observations.length, boot * 2)
    for (const row of observations.slice(-2)) assert.equal(row.functions, turn.count)
    assert.equal(observations.at(-1).receipts, turn.calls)
  }
  return { requests: () => requests, observations, verifyTurn, close: () => server.close() }
}
