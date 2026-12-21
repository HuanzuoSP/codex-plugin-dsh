import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { policy } from './stress-evidence.mjs'

// A separate fresh App Server owns each manual compaction between idle DSH turns.
export async function compact(cli, cwd, env, { threadId, catalog }) {
  const child = spawn(cli, ['app-server'], { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  const closed = once(child, 'close').catch(() => [])
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const timeout = setTimeout(() => child.kill(), 180000)
  child.stdin.on('error', () => child.kill())
  let id = 0
  const send = data => child.stdin.write(JSON.stringify(data) + '\n')
  async function read() {
    const line = await lines.next()
    assert.ok(!line.done)
    const frame = JSON.parse(line.value)
    if (frame.error) throw new Error('RPC ' + id + ' code ' + frame.error.code)
    assert.ok(!(frame.method && frame.id != null))
    return frame
  }
  async function rpc(method, params) {
    send({ method, params, id: ++id })
    for (;;) {
      const frame = await read()
      if (frame.id === id) return frame.result
    }
  }
  try {
    await rpc('initialize', { clientInfo: { name: 'stress', version: '1' }, capabilities: { experimentalApi: true } })
    send({ method: 'initialized', params: {} })
    const { config } = await rpc('config/read', { includeLayers: false })
    const disabled = entries => Object.fromEntries(Object.keys(entries ?? {}).map(key => [key, { enabled: false }]))
    const toolSourcePolicy = policy(catalog)
    const resumed = await rpc('thread/resume', { threadId, toolSourcePolicy, cwd, model: 'gpt-6.3-astra',
      sandbox: 'read-only', approvalPolicy: 'on-request', excludeTurns: true,
      config: { mcp_servers: disabled(config.mcp_servers), apps: { _default: { enabled: false }, ...disabled(config.apps) },
        features: { shell_tool: false, goals: false, view_image: false, unified_exec: false,
        multi_agent: false, plugins: false }, agents: { enabled: false }, web_search: 'disabled',
        tools: { apply_patch: false, experimental_request_user_input: { enabled: false }, update_plan: { enabled: false } } } })
    assert.equal(resumed.thread.id, threadId)
    assert.deepEqual(resumed.toolSourcePolicy, toolSourcePolicy)
    await rpc('thread/compact/start', { threadId })
    let observed = false
    for (;;) {
      const { method, params } = await read()
      if (params?.threadId !== threadId) continue
      if (method === 'thread/compacted' ||
        (method === 'item/completed' && params.item.type === 'contextCompaction')) observed = true
      if (method === 'turn/completed') {
        assert.ok(observed && params.turn.status === 'completed')
        return
      }
    }
  } finally {
    child.stdin.end()
    const kill = setTimeout(() => child.kill(), 5000)
    await closed
    clearTimeout(kill)
    clearTimeout(timeout)
  }
}
