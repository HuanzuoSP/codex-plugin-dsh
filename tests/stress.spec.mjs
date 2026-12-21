import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { accept, policy, summary, verify, verifyLongRun } from '../scripts/stress-evidence.mjs'

const catalog = 'a'.repeat(64)
const threadId = '12345678-abcd-abcd-abcd-123456789abc'
const row = n => ({ threadId, catalog, count: 1, callId: 'exec-private-' + n, turnId: 'turn-private-' + n,
  resumed: n > 1, firstMessageMs: n, toolMs: 3, elapsedMs: n + 3, hostRss: 4096, desktopKiB: 123, processes: 5,
  prompt: 'secret', error: 'private file' })
const item = payload => ({ type: 'response_item', payload })
const receipt = n => ({ type: 'event_msg', payload: { type: 'item_completed', item: {
  type: 'DynamicToolCall', id: row(n).callId, namespace: 'dsh', tool: 'echo', success: true,
  status: 'completed', arguments: { text: 'M4R' + n + 'X' }, content_items: [{ type: 'inputText', text: 'M4R' + n + 'X' }],
} } })
const fixture = () => [
  { type: 'session_meta', payload: { id: threadId, tool_source_policy: policy(catalog) } },
  { type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
  item({ type: 'custom_tool_call', name: 'exec', input: 'tools.dsh__echo M4R1X', call_id: 'outer-1' }),
  receipt(1),
  item({ type: 'custom_tool_call_output', call_id: 'outer-1', output: 'M4R1X' }),
  { type: 'compacted', payload: {} },
  item({ type: 'custom_tool_call', name: 'exec', namespace: 'functions', input: 'tools.dsh__echo M4R2X', call_id: 'outer-2' }),
  receipt(2),
  item({ type: 'custom_tool_call_output', call_id: 'outer-2', output: 'M4R2X' }),
  { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 890 } } } },
]

test('requires both explicit paid switches before staging or reading credentials', () => {
  for (const args of [[], ['--live-smoke'], ['--live-200'], ['--use-existing-codex-home']]) {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/stress-desktop.mjs', import.meta.url)), ...args],
      { encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot, CODEX_HOME: 'private' } })
    assert.equal(result.status, 1)
    assert.deepEqual(JSON.parse(result.stdout), { passed: false, phase: 'opt-in', completed: 0 })
    assert.equal(result.stderr, '')
  }
})

test('redacts identifiers and payloads and computes nearest-rank P95', () => {
  const rounds = []
  for (let n = 1; n <= 200; n++) {
    const metrics = accept(rounds, row(n))
    assert.ok(!JSON.stringify(metrics).includes(threadId))
    assert.doesNotMatch(JSON.stringify(metrics), /secret|private/)
  }
  assert.deepEqual(summary(rounds).firstMessageMs, { median: 100.5, p95: 190, peak: 200, delta: 199 })
  assert.throws(() => summary(rounds.slice(1)))
})

test('rejects drift and stale turn or nested call IDs after restart', () => {
  for (const bad of [{ resumed: false }, { catalog: 'b'.repeat(64) }, { threadId: 'a'.repeat(36) },
    { count: 2 }, { callId: row(1).callId }, { turnId: row(1).turnId }, { toolMs: 'private' }]) {
    assert.throws(() => accept([row(1)], { ...row(2), ...bad }))
  }
})

test('pairs distinct outer receipts across compaction, rejects native calls and lost or stale output', () => {
  const rounds = [row(1), row(2)]
  assert.deepEqual(verify(fixture(), rounds), { pairs: 2, compactions: 1, reportedTotalTokens: 890 })
  for (const change of [
    rows => { rows[0].payload.tool_source_policy.mode = 'default' },
    rows => { rows[1].payload.model = 'other' },
    rows => { rows[2].payload.type = 'function_call' },
    rows => { rows[2].payload.input = 'tools.dsh__bash M4R1X' },
    rows => { rows[4].payload.call_id = 'outer-2' },
    rows => { rows[8].payload.output = 'M4R1X' },
    rows => { rows[3].payload.item.id = 'stale' },
    rows => { rows[2].payload.namespace = 'other' },
    rows => { rows.splice(3, 1) },
    rows => { rows.splice(4, 1) },
    rows => { rows.push(rows[8]) },
  ]) {
    const rows = fixture()
    change(rows)
    assert.throws(() => verify(rows, rounds))
  }
})

test('only a complete long run with both compactions and matching identity qualifies', () => {
  const identity = 'b'.repeat(64)
  const rows = [{ identity, model: 'gpt-6.3-astra', plannedRounds: 200 }]
  const rounds = []
  for (let n = 1; n <= 200; n++) {
    const boot = n <= 100 ? 1 : 2
    rows.push({ boot, ...accept(rounds, row(n)) })
    if ([1, 60, 100, 140, 200].includes(n)) rows.push({
      boot, round: n, pairs: n, compactions: Number(n >= 60) + Number(n >= 140),
      manualCompaction: n === 60 || n === 140, reportedTotalTokens: n * 100,
    })
  }
  rows.push({ passed: true, smoke: false, identity, rounds: 200, metrics: summary(rounds) })
  assert.deepEqual(verifyLongRun(rows, identity), { pairs: 200, compactions: 2, tokens: 20000 })
  assert.throws(() => verifyLongRun(rows.slice(0, -1), identity))
  assert.throws(() => verifyLongRun(rows, 'c'.repeat(64)))
  for (const change of [
    list => { list.at(-1).passed = false },
    list => { list.at(-2).pairs = 199 },
    list => { list.find(x => x.pairs === 140).compactions = 1 },
    list => { list.at(-3).boot = 1 },
    list => { list.at(-3).threadHash = identity },
  ]) {
    const altered = structuredClone(rows)
    change(altered)
    assert.throws(() => verifyLongRun(altered, identity))
  }
})

test('stop file prevents staging or spending a live turn', () => {
  const script = fileURLToPath(new URL('../scripts/stress-desktop.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [script, '--live-200', '--use-existing-codex-home'], {
    encoding: 'utf8', env: { ...process.env, CODEX_HOME: 'unused', STRESS_STOP_FILE: script },
  })
  assert.equal(result.status, 1)
  assert.deepEqual(JSON.parse(result.stdout), { passed: false, phase: 'stopped', completed: 0 })
})
