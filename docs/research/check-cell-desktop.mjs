// Verify persisted observations independently of the desktop runner.
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

const records = readFileSync(new URL('cell-desktop-results.ndjson', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).map(line => JSON.parse(line))
assert.equal(records.length, 12)
assert.equal(new Set(records.map(r => r.stage)).size, 12)
for (const mode of ['control', 'steer', 'approval', 'both']) {
  const rows = records.filter(row => row.mode === mode)
  assert.equal(rows.length, 3)
  const user = mode === 'both' || mode === 'steer'
  const approval = mode === 'both' || mode === 'approval'
  for (const row of rows) {
    assert.equal(row.turns, 1)
    assert.equal(row.n, 6)
    assert.equal(row.outcome, 'completed')
    assert.equal(row.policyChanges, approval ? 2 : 1)
    assert.equal(row.user, user)
    assert.equal(row.steered, user)
    assert.equal(row.notice, approval)
    assert.equal(row.switched, approval)
    assert.equal(row.changedSystem, false)
    assert(row.triggered && row.matched && row.toolOK && row.key && row.ordered && row.unique)
    assert.deepEqual(row.trace, [{ outcome: 'called', calls: 1, pending: false }])
    assert.deepEqual(row.blocks, ['progress-check', 'final-check'])
  }
  console.log(mode, rows.length)
}
