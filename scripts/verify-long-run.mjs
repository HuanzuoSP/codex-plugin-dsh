// Verify the completed Vitest run against its two durable Codex rollouts.
// Only emit tool-policy identifiers, model names and counts.
import assert from 'node:assert/strict'
import { globSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const log = readFileSync(process.argv[2], 'utf8').replaceAll('\r', '')
const rounds = [...log.matchAll(/round: (\d+),\s+threadId: '([a-f0-9-]{36})',\s+signature: '([a-f0-9]{64})',\s+compacted: (true|false),\s+switched: (true|false)/g)]
assert.equal(rounds.length, 61)
assert.match(log, /Test Files\s+1 passed/)
const [, , first, signature] = rounds[0]
const last = rounds.at(-1)[2]
assert.notEqual(first, last)
for (const [index, [, round, thread, hash, compacted, switched]] of rounds.entries()) {
  assert.equal(Number(round), index + 1)
  assert.equal(thread, index < 60 ? first : last)
  assert.equal(hash, signature)
  assert.equal(compacted, String(index === 29))
  assert.equal(switched, String(index === 60))
}
const cwd = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions')
function inspect(id) {
  const files = globSync('**/*' + id + '.jsonl', { cwd })
  assert.equal(files.length, 1)
  const rows = readFileSync(join(cwd, files[0]), 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
  const meta = rows.find(row => row.type === 'session_meta' && row.payload.id === id)?.payload
  assert.deepEqual(meta?.tool_source_policy, { mode: 'dynamicOnly', version: 1, catalogSignature: signature })
  const models = new Set(rows.filter(row => row.type === 'turn_context').map(row => row.payload.model))
  assert.equal(models.size, 1)
  const result = { id, model: [...models][0] }
  if (id === first) {
    const boundary = rows.findIndex(row => row.type === 'compacted')
    assert.equal(rows.filter(row => row.type === 'compacted').length, 1)
    result.pairs = [rows.slice(0, boundary), rows.slice(boundary + 1)].map(part => {
      const ids = type => part.filter(row => row.type === 'response_item' && row.payload.type === type)
        .map(row => row.payload.call_id)
      const calls = ids('custom_tool_call')
      assert.ok(calls.every(Boolean))
      assert.equal(new Set(calls).size, calls.length)
      assert.deepEqual(ids('custom_tool_call_output'), calls)
      return calls.length
    })
    assert.deepEqual(result.pairs, [30, 30])
  }
  return result
}
const before = inspect(first)
const after = inspect(last)
assert.notEqual(before.model, after.model)
console.log(JSON.stringify({ rounds: 61, signature, before, after }))
