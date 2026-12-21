import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { expect, it } from 'vitest'
import { codexDynamicTools, codexToolSignature } from '../src/tools.ts'

// Use raw App Server RPC so the adapter cannot mask a CLI compatibility failure.
const enabled = process.env.RUN_CODEX_WIRE === '1'
const legacy = process.env.WIRE_EXPECT_LEGACY === '1'
async function withServer(check, restart) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-policy-'))
  try {
    const saved = await runProcess(home, check)
    if (restart) await runProcess(home, rpc => restart(rpc, saved))
  } finally {
    if (dirname(home) === tmpdir()) await rm(home, { recursive: true, force: true, maxRetries: 3 })
  }
}

async function runProcess(home, check) {
  const exe = process.env.WIRE_CODEX_EXE
  expect(isAbsolute(exe)).toBe(true)
  const child = spawn(exe, ['app-server'], {
    cwd: home, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, CODEX_HOME: home },
  })
  const closed = once(child, 'close')
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const timeout = setTimeout(() => child.kill(), 40000)
  let id = 0
  const send = frame => child.stdin.write(JSON.stringify(frame) + '\n')
  const rpc = async (method, params) => {
    send({ method, params, id: ++id })
    for (;;) {
      const { done, value } = await lines.next()
      if (done) throw new Error('Server closed during ' + method)
      const reply = JSON.parse(value)
      if (reply.method && reply.id != null) throw new Error('Unexpected server request: ' + reply.method)
      if (reply.id !== id) continue
      if (reply.error) throw new Error(reply.error.message)
      return reply.result
    }
  }
  try {
    await rpc('initialize', { clientInfo: { name: 'policy-test', version: '1' }, capabilities: { experimentalApi: true } })
    send({ method: 'initialized', params: {} })
    return await check(rpc, { cwd: home, sandbox: 'read-only', approvalPolicy: 'never', model: 'gpt-5.4' })
  } finally {
    child.stdin.end()
    const kill = setTimeout(() => child.kill(), 3000)
    try { await closed } finally {
      clearTimeout(kill)
      clearTimeout(timeout)
    }
  }
}

const message = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'history probe' }] }

it.skipIf(!enabled)('preserves ordinary threads and the explicit ephemeral-only constraint', () =>
  withServer(async (rpc, params) => {
    const normal = await rpc('thread/start', { ...params, ephemeral: false })
    expect(normal.toolSourcePolicy).toBeUndefined()
    expect(normal.thread.id).toBeTruthy()
    const isolated = { ...params, isolatedDynamicTools: true, baseInstructions: 'test',
      developerInstructions: 'test', environments: [], dynamicTools: [] }
    await expect(rpc('thread/start', { ...isolated, ephemeral: false })).rejects.toThrow(/ephemeral/)
    const temporary = await rpc('thread/start', { ...isolated, ephemeral: true })
    expect(temporary.isolatedDynamicTools).toBe(true)
    expect(temporary.toolSourcePolicy).toBeUndefined()
    await rpc('thread/inject_items', { threadId: normal.thread.id, items: [message] })
    return normal.thread.id
  }, async (rpc, threadId) => {
    const restored = await rpc('thread/resume', { threadId, excludeTurns: true })
    expect(restored.thread.id).toBe(threadId)
    expect(restored.toolSourcePolicy).toBeUndefined()
  }), 95000)

it.skipIf(!enabled || legacy)('rejects changed, omitted and mismatched persistent policy in the running CLI', () =>
  withServer(async (rpc, params) => {
    const tools = [{ name: 'bash', description: 'DSH Bash', parameters: { type: 'object', properties: {} } }]
    const policy = { mode: 'dynamicOnly', version: 1, catalogSignature: codexToolSignature(tools) }
    const changed = { ...policy, catalogSignature: codexToolSignature([]) }
    const start = { ...params, ephemeral: false, dynamicTools: codexDynamicTools(tools) }
    await expect(rpc('thread/start', { ...start, toolSourcePolicy: changed })).rejects.toThrow(/catalog|signature/i)
    const result = await rpc('thread/start', { ...start, toolSourcePolicy: policy })
    expect(result.toolSourcePolicy).toEqual(policy)
    const resume = { threadId: result.thread.id, excludeTurns: true }
    await expect(rpc('thread/resume', resume)).rejects.toThrow(/policy/i)
    await expect(rpc('thread/resume', { ...resume, toolSourcePolicy: changed })).rejects.toThrow(/policy/i)
    const accepted = await rpc('thread/resume', { ...resume, toolSourcePolicy: policy })
    expect(accepted.thread.id).toBe(result.thread.id)
    expect(accepted.toolSourcePolicy).toEqual(policy)
    const declaration = { type: 'additional_tools', role: 'developer', tools: [{ type: 'function', name: 'exec_command' }] }
    await expect(rpc('thread/inject_items', { threadId: resume.threadId, items: [declaration] }))
      .rejects.toThrow(/tool declarations|fixed tool catalog/i)
    await rpc('thread/inject_items', { threadId: resume.threadId, items: [message] })
    return { resume, policy, changed }
  }, async (rpc, { resume, policy, changed }) => {
    await expect(rpc('thread/resume', resume)).rejects.toThrow(/policy/i)
    await expect(rpc('thread/resume', { ...resume, toolSourcePolicy: changed })).rejects.toThrow(/policy/i)
    const restored = await rpc('thread/resume', { ...resume, toolSourcePolicy: policy })
    expect(restored.thread.id).toBe(resume.threadId)
    expect(restored.toolSourcePolicy).toEqual(policy)
  }), 95000)
