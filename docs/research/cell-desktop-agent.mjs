// Fixed synthetic workload, loaded only into a fresh staged desktop profile.
import { randomUUID } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { join } from 'node:path'

export function apply(ctx) {
  let run
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/cell-test',
    async handler(req, res) {
      if (req.method !== 'POST' || !process.env.DSH_CELL_CASE) return res.writeHead(405).end()
      run ??= exercise(ctx).catch(e => ({ error: e.name, code: e.code }))
      res.end(JSON.stringify(await run))
    },
  }))
}

async function exercise(ctx) {
  const mode = process.env.DSH_CELL_CASE
  const handle = await ctx.agents.create({
    sessionId: 'session-' + randomUUID(),
    meta: { cwd: join(process.env.DSH_HOME, '..', 'workspace'), agentPreset: 'bash-ucrt64' },
    agentOptions: { provider: 'codex-app-server', model: 'gpt-6.2-astra' },
    setup: async owner => { await ctx.agentPresets.mount(owner, 'bash-ucrt64') },
  })
  const { agent } = handle
  const workspace = await ctx.workspaceRegistry.create(join(process.env.DSH_HOME, '..', 'workspace'))
  await workspace.attachSession(agent.session.header.id)
  const msg = text => ({ role: 'user', id: randomUUID(), source: { kind: 'user' }, content: [{ type: 'text', text }] })
  const trace = []
  const diag = channel('codex-plugin-dsh.tool-turn')
  const record = ({ outcome, calls, pending }) => trace.push({ outcome, calls, pending })
  diag.subscribe(record)
  let switched = false, triggered = false, steered = false
  const off = ctx.on('session/event', (session, event) => {
    if (session !== agent.session || event.type !== 'tool/call' || triggered) return
    triggered = true
    queueMicrotask(() => {
      if (mode === 'approval' || mode === 'both') {
        const before = ctx.approval.effectivePolicy(session)
        ctx.approval.setPolicy(agent, before === 'ask' ? 'never' : 'ask')
        switched = ctx.approval.effectivePolicy(session) !== before
      }
      if (mode === 'steer' || mode === 'both') {
        agent.steer(msg('additional-cell-message'))
        steered = true
      }
    })
  })
  try {
    ctx.permissionPresets.set(agent.session, mode === 'tighten' ? 'workspace-write' : 'read-only')
    const idle = () => new Promise(resolve => {
      const stop = ctx.on('agent/status', ({ agent: subject, status }) => {
        if (subject === agent && status === 'idle') { stop(); resolve() }
      })
    })
    const first = idle()
    agent.followup(msg('desktop cell experiment'))
    await first
    if (mode === 'cross' || mode === 'tighten') {
      if (mode === 'tighten') ctx.permissionPresets.set(agent.session, 'read-only')
      const next = idle()
      agent.followup(msg('retrieve cell'))
      await next
    }
    const events = agent.session.snapshotEvents()
    const messages = agent.session.deriveMessages()
    const texts = messages.filter(m => m.role === 'assistant').flatMap(m => m.content.map(b => b.text))
    const reason = events.findLast(e => e.type === 'turn/end')?.data.reason
    return { triggered, switched, steered, trace, turns: events.filter(e => e.type === 'turn/start').length,
      policyChanges: events.filter(e => e.type === 'approval/policy').length,
      toolOK: messages.some(m => m.role === 'tool' && !m.isError && m.content.some(b => b.text?.includes('desktop-check-ok'))),
      blocks: texts.filter(t => ['progress-check', 'final-check'].includes(t)),
      outcome: reason?.kind, changedSystem: /system instructions/.test(reason?.error?.message) }
  } finally { off(); diag.unsubscribe(record); await handle.dispose() }
}
