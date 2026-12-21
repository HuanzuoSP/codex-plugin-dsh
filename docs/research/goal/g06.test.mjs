import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { diagnose } from './g06.mjs'

const rows = readFileSync(process.env.G06_TRACES || new URL('./g05-traces.ndjson',import.meta.url),'utf8').trim()
  .split('\n').map(line => JSON.parse(line))
const modes = ['control','early','during','before','handoff','recorded','revoked']
assert.equal(rows.length,21)
for (const mode of modes) test(mode + ' across three boots', () => {
  const samples = rows.filter(r => r.mode === mode)
  assert.deepEqual(samples.map(r => r.boot),[1,2,3])
  const [a,b,c] = samples
  assert.deepEqual(b.trace,c.trace)
  assert.deepEqual(b.receipts,c.receipts)
  const denied = ['before','handoff'].includes(mode)
  const reason = denied ? 'receipt-unverified' : mode === 'revoked' ? 'catalog-changed' : 'round-finished'
  const link = mode === 'revoked' ? 'unknown' : denied || mode === 'recorded' ? 'call' : 'turn'
  assert.equal(diagnose(a).reason,['during','early'].includes(mode) ? 'round-finished' : 'explicit-resume')
  for (const row of [b,c]) {
    assert.deepEqual(diagnose(row),{reason,link})
    assert.equal(row.jobWrites,1)
    assert.equal(row.trace.filter(e=>e==='goal/wake').length,1)
  }
})
const base = rows.find(r=>r.mode==='control' && r.boot===1)
test('synthetic running and missing records need positive evidence', () => {
  const s = { ...base, trace:base.trace.filter(e=>e!=='job/settled'),settlement:undefined,
    after:{activation:'armed',phase:'active'} }
  assert.equal(diagnose(s).reason,'unknown')
  assert.equal(diagnose({...s,jobStatus:'running'}).reason,'waiting-job')
  assert.equal(diagnose({...s,blockCode:'missing-job',after:{phase:'blocked'}}).reason,'missing-job')
})
test('ambiguous join fails closed', () => {
  for (const patch of [{matchedCall:false},{matched:true},{trace:[...base.trace,'goal/wait']},
    {receiptOK:2},{orphan:true,catalogError:true}]) {
    assert.deepEqual(diagnose({...base,...patch}),{link:'unknown',reason:'unknown'})
  }
})
