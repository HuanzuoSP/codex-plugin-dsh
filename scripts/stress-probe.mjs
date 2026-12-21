// Copied only into a freshly staged desktop. HTTP cannot supply commands or session IDs.
import assert from 'node:assert/strict'
import { channel } from 'node:diagnostics_channel'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'

export function apply(ctx) {
  const { DSH_B4_SESSION: sessionId, DSH_B4_BOOT: boot, STRESS_NONCE: nonce } = process.env
  if (!nonce || !sessionId || !['1', '2'].includes(boot)) return
  const half = Number(process.env.STRESS_HALF)
  assert.ok(half === 1 || half === 100)
  let handle, busy = false, failed = false
  let phase = 'ready'
  let round = boot === '1' ? 0 : half
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/stress',
    async handler(req, res) {
      if (req.method !== 'POST' || req.headers['x-stress'] !== nonce || busy || failed) {
        return res.writeHead(403).end()
      }
      busy = true
      try {
        const next = req.headers['x-round']
        if (next === 'ready') {
          const preset = await ctx.agentPresets.resolve()
          const ready = !preset.broken && preset.id === 'bash-ucrt64' &&
            ctx.llm.listProviders().some(p => p.id === 'codex-app-server')
          return res.end(JSON.stringify({ ready }))
        }
        phase = 'sequence'
        assert.equal(next, String(round + 1))
        assert.ok(round < Number(boot) * half)
        if (!handle) {
          phase = 'session'
          const options = {
            agentOptions: { provider: 'codex-app-server', model: 'gpt-6.3-astra' },
            setup: (owner, agent) => {
              phase = 'catalog'
              owner.tools.restrict({ allow: [] })
              owner.tools.register({
                name: 'echo', description: 'Return the supplied text unchanged.',
                parameters: { type: 'object', properties: { text: { type: 'string' } },
                  required: ['text'], additionalProperties: false },
                output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
                async execute({ text }) { return text },
              })
              assert.deepEqual(owner.tools.getAll(agent).map(t => t.name), ['echo'])
            },
          }
          handle = round ? await ctx.agents.resume({ ...options, resumeSessionId: sessionId })
            : await ctx.agents.create({ ...options, sessionId,
              meta: { cwd: join(process.env.DSH_HOME, '..', 'workspace'), agentPreset: 'bash-ucrt64' } })
          ctx.permissionPresets.set(handle.agent.session, 'read-only')
        }
        phase = 'history'
        const result = await exercise(ctx, handle.agent, ++round, value => { phase = value })
        phase = 'dispose'
        if (round % half === 0) await handle.dispose()
        res.end(JSON.stringify(result))
      } catch {
        failed = true
        res.end(JSON.stringify({ failed: phase }))
      } finally { busy = false }
    },
  }))
}

async function exercise(ctx, agent, round, mark) {
  const session = agent.session
  const before = session.deriveMessages()
  assert.equal(before.filter(m => m.role === 'tool').length, round - 1)
  const offset = session.snapshotEvents().length
  const turns = []
  const diagnostics = channel('codex-plugin-dsh.tool-turn')
  const record = turn => turns.push(turn)
  diagnostics.subscribe(record)
  const marker = 'M4R' + round + 'X'
  try {
    const idle = new Promise(resolve => {
      const off = ctx.on('agent/status', ({ agent: subject, status }) => {
        if (subject === agent && status === 'idle') { off(); resolve() }
      })
    })
    mark('provider')
    agent.followup({ role: 'user', id: randomUUID(), source: { kind: 'user' },
      content: [{ type: 'text', text: 'Call DSH echo exactly once with text ' +
        marker + '. Print the tool result with text(await tools.dsh__echo(...)) and reply with its output only. Use no other tools.' }] })
    await idle
    const events = session.snapshotEvents().slice(offset)
    const one = type => {
      const rows = events.filter(e => e.type === type)
      assert.equal(rows.length, 1)
      return rows[0]
    }
    assert.equal(one('turn/end').data.reason.kind, 'completed')
    mark('receipt')
    const messages = session.deriveMessages().slice(before.length)
    const assistant = messages.filter(m => m.role === 'assistant')
    const calls = assistant.flatMap(m => m.content.filter(b => b.type === 'tool-call'))
    assert.equal(calls.length, 1)
    assert.equal(calls[0].name, 'echo')
    const tools = messages.filter(m => m.role === 'tool')
    assert.equal(tools.length, 1)
    assert.ok(!tools[0].isError && tools[0].toolCallId === calls[0].id)
    for (const message of [tools[0], assistant.at(-1)]) {
      assert.ok(message.content.some(b => b.type === 'text' && b.text.includes(marker)))
    }
    mark('diagnostics')
    assert.equal(turns.length, 1)
    const { threadId, turnId, resumed, catalog, count, calls: total, failures, outcome } = turns[0]
    assert.ok(count === 1 && total === 1 && turns[0].repliesToAdapter === 1 && !turns[0].pending && failures === 0 && outcome === 'called')
    assert.equal(turns[0].callRef, createHash('sha256').update(calls[0].id).digest('hex').slice(0, 12))
    const state = assistant.at(-1).source.replayState.response
    assert.ok(state.threadId === threadId && state.toolSignature === catalog && state.toolPolicyVersion === 1)
    return { threadId, turnId, resumed, catalog, count, callId: calls[0].id,
      firstMessageMs: events.find(e => e.type === 'assistant/message').time - one('turn/start').time,
      toolMs: one('tool/result').time - one('tool/call').time, hostRss: process.memoryUsage().rss }
  } finally { diagnostics.unsubscribe(record) }
}
