// Loaded only by the isolated desktop profile. No command or session input from HTTP.
import { channel } from 'node:diagnostics_channel'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

export function apply(ctx) {
  let run
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/b4-ready',
    async handler(_req, res) {
      try {
        const preset = await ctx.agentPresets.resolve()
        res.end(JSON.stringify({ preset: preset.id, broken: Boolean(preset.broken),
          registered: ctx.llm.listProviders().some(provider => provider.id === 'codex-app-server') }))
      } catch { res.writeHead(503).end() }
    },
  }))
  if (!process.env.DSH_B4_SESSION) return
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/b4-session',
    async handler(req, res) {
      if (req.method !== 'POST') return res.writeHead(405).end()
      run ??= exercise(ctx).catch(error => ({ error: error.name, code: error.code }))
      res.end(JSON.stringify(await run))
    },
  }))
}

async function exercise(ctx) {
  const sessionId = process.env.DSH_B4_SESSION
  const resume = process.env.DSH_B4_BOOT === '2'
  const options = {
    agentOptions: { provider: 'codex-app-server', model: 'gpt-5.4' },
    setup: async owner => { await ctx.agentPresets.mount(owner, 'bash-ucrt64') },
  }
  const handle = resume
    ? await ctx.agents.resume({ ...options, resumeSessionId: sessionId })
    : await ctx.agents.create({ ...options, sessionId,
      meta: { cwd: join(process.env.DSH_HOME, '..', 'workspace'), agentPreset: 'bash-ucrt64' } })
  const agent = handle.agent
  const turns = []
  const diagnostics = channel('codex-plugin-dsh.tool-turn')
  const record = ({ threadId, turnId, resumed, catalog, count, calls, failures }) =>
    turns.push({ threadId, turnId, resumed, catalog, count, calls, failures })
  diagnostics.subscribe(record)
  try {
    ctx.permissionPresets.set(agent.session, resume ? 'read-only' : 'workspace-write')
    const count = () => agent.session.deriveMessages().filter(m => m.role === 'tool').length
    const prior = count()
    const idle = new Promise(resolve => {
      const off = ctx.on('agent/status', ({ agent: subject, status }) => {
        if (subject === agent && status === 'idle') { off(); resolve() }
      })
    })
    agent.followup({ role: 'user', id: randomUUID(), source: { kind: 'user' },
      content: [{ type: 'text', text: resume ? 'Check the workspace.' : 'Create the marker.' }] })
    await idle
    const messages = agent.session.deriveMessages()
    const assistant = messages.filter(m => m.role === 'assistant').at(-1)
    const result = messages.filter(m => m.role === 'tool').at(-1)
    const threadId = assistant?.source?.replayState?.response?.threadId
    const text = result?.content.map(block => block.text).join(' ') ?? ''
    const reason = agent.session.snapshotEvents().findLast(e => e.type === 'turn/end')?.data.reason
    const missing = reason?.kind === 'error' && /dsh-recovery.*codex\.exe.*not an executable file/.test(reason.error?.message)
    return { turns, prior, count: count(), threadId, missing, outcome: reason?.kind, ucrt: text.includes('UCRT64'),
      bash: text.toLowerCase().includes('msys2-dsh-fresh'), cwd: text.includes('workspace'),
      denied: text.includes('DENIED'), error: Boolean(result?.isError),
      events: agent.session.snapshotEvents().slice(-6).map(e => e.type) }
  } finally { diagnostics.unsubscribe(record); await handle.dispose() }
}
