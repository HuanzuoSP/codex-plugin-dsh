// Loaded only in the temporary profile made by g04.mjs.
import { join } from 'node:path'
import { appendFileSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

export function apply(ctx) {
  let run, step = 'mount'
  async function test() {
    const base = join(process.env.DSH_HOME, '..')
    const boot = Number(process.env.M2_BOOT)
    const sessionId = process.env.M2_SESSION
    const options = {
      agentOptions: { provider: 'codex-app-server', model: 'gpt-5.4' },
      setup: async owner => { await ctx.agentPresets.mount(owner, 'bash-ucrt64') },
    }
    const handle = boot === 1
      ? await ctx.agents.create({ ...options, sessionId, meta: { cwd: join(base, 'workspace'), agentPreset: 'bash-ucrt64' } })
      : await ctx.agents.resume({ ...options, resumeSessionId: sessionId })
    const { agent } = handle
    const events = type => agent.session.snapshotEvents().filter(e => e.type === type)
    const job = Promise.withResolvers()
    const until = async predicate => {
      for (let i = 0; i < 300; i++) {
        if (predicate()) return
        await delay(50)
      }
      throw Error('timeout')
    }
    const state = () => {
      const { phase, activation, roundsStarted, revision } = ctx.goals.get(agent)
      return { phase, activation, roundsStarted, revision }
    }
    try {
      let prior
      if (boot === 1) {
        step = 'job'
        ctx.permissionPresets.set(agent.session, 'read-only')
        const id = ctx.jobs.start({ owner: agent.id, kind: 'bash', label: 'controlled wait',
          run: () => {
            appendFileSync(join(base, 'workspace', 'job-marker'), 'x')
            return { done: job.promise, cancel() { job.resolve({ status: 'killed' }) } }
          } })
        const goal = ctx.goals.create(agent, { objective: 'wait for controlled job', maxGoalRounds: process.env.G04_MODE === 'control' ? 2 : 5 })
        writeFileSync(join(base, 'wait.json'), JSON.stringify({
          action: 'wait', goal_id: goal.id, revision: goal.revision, wait_for: 'all', dependencies: id,
        }), { flag: 'wx' })
        step = 'first-turn'
        await until(() => events('turn/end').length)
        await agent.whenIdle()
        prior = state()
        // Allow the settlement to persist without starting a new automatic round.
        if (prior.activation === 'armed') ctx.goals.disarm(agent)
        step = 'settle'
        job.resolve({ status: 'completed' })
        await until(() => events('job/settled').length)
      } else {
        await delay(400)
        prior = state()
        if (prior.activation !== 'disarmed') throw Error('automatic startup')
        if (boot === 2) {
          step = 'explicit-resume'
          ctx.goals.resume(agent, ctx.goals.get(agent))
          await until(() => events('turn/end').length >= 2)
        }
      }
      await delay(900)
      await agent.whenIdle()
      await ctx.sessions.flush(agent.session)
      const trace = agent.session.snapshotEvents().filter(e =>
        ['goal/wait','goal/wake','job/settled','turn/start','tool/result','turn/end'].includes(e.type)
      ).map(e => e.type === 'turn/end' ? e.type + ':' + e.data.reason.kind : e.type)
      const wait = events('goal/wait')[0]?.data
      const wake = events('goal/wake')[0]?.data
      return { prior, after: state(), trace,
        matched: Boolean(wait && wake && wait.waitId === wake.waitId && wait.goalId === wake.goalId),
        receiptOK: events('tool/result').filter(e => !e.data.message.isError).length,
        orphan: events('turn/end').some(e => /pending verification/.test(e.data.reason.error?.message)),
        settlement: events('job/settled')[0]?.data.status }
    } finally {
      job.resolve({ status: 'killed' })
      await handle.dispose()
    }
  }
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/g04', async handler(req, res) {
    if (req.method !== 'POST') return res.writeHead(405).end()
    run ??= test().catch(error => ({ step, error: error.name, code: error.code }))
    res.end(JSON.stringify(await run))
  } }))
}
