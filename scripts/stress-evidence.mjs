import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

export const digest = value => createHash('sha256').update(value).digest('hex')
export const policy = catalogSignature => ({ mode: 'dynamicOnly', version: 1, catalogSignature })

// Validate saved JSONL independently of the live test process. A partial run
// or a smoke test must never qualify a release for desktop activation.
export function verifyLongRun(rows, identity) {
  assert.equal(rows.length, 207, 'expected a complete 200-round report with five checkpoints')
  assert.match(identity, /^[a-f0-9]{64}$/)
  assert.deepEqual(rows[0], { identity, model: 'gpt-6.3-astra', plannedRounds: 200 })
  let index = 1
  const rounds = []
  let tokens = 0
  let compactions = 0
  for (let n = 1; n <= 200; n++) {
    const row = rows[index++]
    const boot = n <= 100 ? 1 : 2
    assert.equal(row.round, n)
    assert.equal(row.boot, boot)
    assert.equal(row.tools, 1)
    for (const key of ['threadHash', 'catalog']) {
      assert.match(row[key], /^[a-f0-9]{64}$/)
      assert.equal(row[key], rows[1][key])
    }
    rounds.push(row)
    if (![1, 60, 100, 140, 200].includes(n)) continue
    const checkpoint = rows[index++]
    assert.equal(checkpoint.pairs, n)
    assert.ok(Number.isSafeInteger(checkpoint.reportedTotalTokens) && checkpoint.reportedTotalTokens >= tokens)
    tokens = checkpoint.reportedTotalTokens
    assert.ok(Number.isSafeInteger(checkpoint.compactions) && checkpoint.compactions >= compactions)
    if (n === 60 || n === 140) {
      assert.equal(checkpoint.round, n)
      assert.equal(checkpoint.manualCompaction, true)
      assert.ok(checkpoint.compactions > compactions)
    }
    if (n === 100 || n === 200) assert.equal(checkpoint.boot, boot)
    compactions = checkpoint.compactions
  }
  assert.equal(rows.length, index + 1)
  assert.deepEqual(rows[index], { passed: true, smoke: false, identity, rounds: 200, metrics: summary(rounds) })
  return { pairs: rounds.length, compactions, tokens }
}

export function accept(rounds, row) {
  const first = rounds[0] ?? row
  assert.match(row.threadId, /^[a-f0-9-]{36}$/)
  assert.match(row.catalog, /^[a-f0-9]{64}$/)
  assert.ok(row.threadId === first.threadId && row.catalog === first.catalog)
  assert.ok(Number.isSafeInteger(row.count) && row.count > 0 && row.count === first.count)
  assert.equal(row.resumed, rounds.length > 0)
  for (const key of ['callId', 'turnId']) {
    assert.ok(typeof row[key] === 'string' && row[key] && !rounds.some(r => r[key] === row[key]))
  }
  const metrics = {}
  for (const key of ['firstMessageMs', 'toolMs', 'hostRss', 'elapsedMs', 'processes', 'desktopKiB']) {
    assert.ok(Number.isSafeInteger(row[key]) && row[key] >= 0)
    metrics[key] = row[key]
  }
  rounds.push(row)
  return { round: rounds.length, threadHash: digest(row.threadId), catalog: row.catalog, tools: row.count, ...metrics }
}

export function verify(rows, rounds) {
  const { threadId, catalog } = rounds[0]
  const meta = rows.filter(r => r.type === 'session_meta')
  assert.equal(meta.length, 1)
  assert.equal(meta[0].payload.id, threadId)
  assert.deepEqual(meta[0].payload.tool_source_policy, policy(catalog))
  const models = new Set()
  const outer = new Set()
  let pending, inner = 0, pairs = 0, compactions = 0, tokens
  for (const { type, payload } of rows) {
    if (type === 'turn_context') models.add(payload.model)
    if (type === 'compacted') {
      assert.equal(pending, undefined)
      compactions++
    }
    if (type === 'event_msg' && payload.type === 'token_count') {
      tokens = payload.info?.total_token_usage?.total_tokens ?? tokens
    }
    if (type === 'event_msg' && payload.type === 'item_completed' && payload.item?.type === 'DynamicToolCall') {
      const call = payload.item
      const marker = 'M4R' + (pairs + 1) + 'X'
      assert.ok(pending && inner === pairs && call.id === rounds[pairs]?.callId)
      assert.ok(call.namespace === 'dsh' && call.tool === 'echo' && call.success === true && call.status === 'completed')
      assert.deepEqual(call.arguments, { text: marker })
      assert.deepEqual(call.content_items, [{ type: 'inputText', text: marker }])
      inner++
    }
    if (type !== 'response_item') continue
    if (payload.type === 'custom_tool_call') {
      assert.equal(pending, undefined)
      assert.ok((payload.namespace === undefined || payload.namespace === 'functions') && payload.name === 'exec')
      // Code Mode owns the outer ID. The DSH echo has its own unique inner ID.
      assert.ok(payload.call_id && !outer.has(payload.call_id))
      outer.add(payload.call_id)
      assert.ok(payload.input.includes('dsh__echo') && payload.input.includes('M4R' + (pairs + 1) + 'X'))
      pending = payload.call_id
    } else if (payload.type === 'custom_tool_call_output') {
      assert.ok(pending && pending === payload.call_id && inner === pairs + 1)
      assert.ok(JSON.stringify(payload.output).includes('M4R' + (pairs + 1) + 'X'))
      pending = undefined
      pairs++
    } else assert.ok(!payload.type.includes('call'))
  }
  assert.deepEqual([...models], ['gpt-6.3-astra'])
  assert.equal(pairs, rounds.length)
  assert.equal(pending, undefined)
  assert.ok(Number.isSafeInteger(tokens) && tokens > 0)
  return { pairs, compactions, reportedTotalTokens: tokens }
}

export function summary(rounds, total = 200) {
  assert.equal(rounds.length, total)
  return Object.fromEntries(['firstMessageMs', 'toolMs', 'elapsedMs', 'hostRss', 'processes', 'desktopKiB'].map(key => {
    const values = rounds.map(r => r[key]).sort((a, b) => a - b)
    return [key, { median: (values[total / 2 - 1] + values[total / 2]) / 2, p95: values[Math.ceil(total * 0.95) - 1],
      peak: values.at(-1), delta: rounds.at(-1)[key] - rounds[0][key] }]
  }))
}
