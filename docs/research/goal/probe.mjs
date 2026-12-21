// Node 24. Synthetic records only. Import the actual host reducer and plugin verifier.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { assertRecordedToolResult } from '../../../src/history.ts'

const root = process.argv[2]
if (!root) throw Error('Pass a trusted seam checkout as the first argument')
const source = resolve(root, 'packages/goal/goal-round-driver/src/wait.ts')
const { waitProjection: projection, checkWait } = await import(pathToFileURL(source))
const agent = { id: 'session-A' }
const ctx = { get: () => ({ list: () => [] }) }
let state = projection.init()
const emit = (type, data) => { state = projection.apply(state, { type, data }) }
const condition = { kind: 'jobs', mode: 'all', ids: ['a', 'b'] }
const wait = { sessionId: agent.id, waitId: 'w1', goalId: 'g', revision: 1, condition }
const settle = (jobId, status, owner = agent.id) => emit('job/settled', { owner, jobId, status })
const check = (mode) => checkWait(ctx, agent, state, { ...condition, mode })
settle('a', 'failed')
settle('b', 'completed', 'other-session')
emit('goal/wait', wait)
assert.equal(check('any').ready, true)
assert.equal(check('all').ready, false)
console.log('early failure + foreign b:', check('any'), check('all'))
settle('b', 'killed')
for (let i = 0; i < 10; i++) settle('b', 'killed')
assert.equal(check('all').reason, 'a=failed, b=killed')
emit('goal/wake', { ...wait, reason: check('all').reason })
assert.equal(state.wait, null)
emit('goal/wait', { ...wait, waitId: 'w2' })
emit('goal/wake', { ...wait, reason: 'late' })
assert.equal(state.wait.waitId, 'w2')
console.log('10 duplicates + stale wake: retained', state.wait.waitId)
emit('goal/change', { operation: 'resume', goal: { id: 'g', revision: 2 } })
assert.equal(state.wait.revision, 2)
emit('user/message', { source: { kind: 'user' } })
assert.equal(state.wait, null)
console.log('resume revision=2; human input cleared wait')

const args = { action: 'wait', wait_for: 'all', dependencies: 'a,b', goal_id: 'g', revision: 1 }
const contentItems = [{ type: 'inputText', text: 'registered' }]
const history = {
  checkpoint: { threadId: 'thread', turnId: 'turn', pendingCallId: 'call' },
  toolOutput: { name: 'update_goal', arguments: args, contentItems, success: true }
}
const item = { type: 'dynamicToolCall', namespace: 'dsh', tool: 'update_goal',
  id: 'call', arguments: args, contentItems, status: 'completed', success: true }
const thread = { id: 'thread', turns: [{ id: 'turn', items: [item] }] }
assertRecordedToolResult(history, thread)
console.log('matching receipt: accepted')
const mutations = {
  thread: t => { t.id = 'other' },
  turn: t => { t.turns[0].id = 'other' },
  missing: t => { t.turns[0].items = [] },
  duplicate: t => t.turns[0].items.push(item),
  call: (_, i) => { i.id = 'other' },
  tool: (_, i) => { i.tool = 'other' },
  revision: (_, i) => { i.arguments.revision++ },
  result: (_, i) => { i.contentItems[0].text = 'different' },
  incomplete: (_, i) => { i.status = 'inProgress' }
}
for (const [name, mutate] of Object.entries(mutations)) {
  const copy = structuredClone(thread)
  mutate(copy, copy.turns[0].items[0])
  assert.throws(() => assertRecordedToolResult(history, copy), /pending verification/)
  console.log(name + ': refused')
}
