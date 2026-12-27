import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const rows = name => readFileSync(new URL('cell-' + name + '-results.ndjson', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).map(line => JSON.parse(line))
const rpc = rows('rpc')
assert.equal(rpc.length, 24)
for (const mode of ['control', 'same', 'new', 'restart']) {
  for (const finished of [true, false]) {
    const selected = rpc.filter(r => r.mode === mode && r.finished === finished)
    assert.equal(selected.length, 3)
    for (const r of selected) {
      const original = mode === 'control' || mode === 'same'
      assert.equal(r.key, original)
      assert.equal(r.receipt, original ? 'matched' : undefined)
      assert.equal(r.turns.length, mode === 'control' ? 1 : 2)
    }
  }
}
const results = rows('candidate')
assert.equal(results.length, 9)
const pairs = results.filter(r => r.parallel === 2)
assert.equal(pairs.length, 3)
for (const r of pairs) {
  assert.deepEqual(r.writes, [1, 1])
  assert(r.idleDisconnect && r.pendingAbort && r.rollback)
  assert.equal(r.active, 0)
}
const stages = new Set()
for (const mode of ['cross', 'tighten']) {
  const group = results.filter(r => r.mode === mode)
  assert.equal(group.length, 3)
  for (const r of group) {
    stages.add(r.stage)
    assert.equal(r.turns, 2)
    assert.equal(r.outcome, 'completed')
    assert.equal(r.n, 7)
    assert(r.key && r.ordered && r.unique && r.toolOK)
    assert.equal(r.trace.length, 2)
    assert(r.trace.every(t => !t.pending))
    assert.equal(r.trace[0].calls, 1)
    assert.equal(r.trace[1].calls, mode === 'tighten' ? 1 : 0)
    assert(mode === 'tighten' ? r.denied : r.matched)
  }
}
assert.equal(stages.size, 6)
const late = rows('late')
assert.equal(late.length, 3)
for (const r of late) {
  assert.equal(r.late, 'failure-text')
  assert.equal(r.active, 0)
}
console.log('RPC 24, parallel faults 3, desktop 6, late rejection 3')
