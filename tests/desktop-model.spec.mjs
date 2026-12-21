import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'vitest'
import { desktopModel } from '../scripts/desktop-model.mjs'

async function probe(t) {
  const base = mkdtempSync(join(tmpdir(), 'dsh-b4-model-'))
  mkdirSync(join(base, 'codex'))
  const model = await desktopModel(base)
  t.onTestFinished(() => {
    model.close()
    assert.equal(dirname(base), tmpdir())
    rmSync(base, { recursive: true, force: true })
  })
  const config = readFileSync(join(base, 'codex/config.toml'), 'utf8')
  const url = config.match(/base_url = "(http:\/\/127\.0\.0\.1:\d+\/v1)"/)[1]
  return { model, post: body => fetch(url + '/responses', { method: 'POST', body: JSON.stringify(body) }) }
}

const tools = [{ name: 'dsh', tools: [{ name: 'bash' }] }]
const receipt = id => ({ type: 'function_call_output', call_id: 'call' + id, output: 'ok' })

test('desktop probe distinguishes a rejected native catalog from zero requests', async t => {
  const { model, post } = await probe(t)
  for (const catalog of [[], [...tools, { name: 'apply_patch' }], [{ name: 'dsh', tools: [{ name: 'bash' }, { name: 'pwsh' }] }]]) {
    assert.equal((await post({ tools: catalog })).status, 400)
  }
  assert.equal(model.requests(), 0)
  assert.equal(model.observations.length, 3)
  assert.ok(model.observations.every(item => item.status === 'unexpected-catalog'))
})

test('desktop probe rejects a duplicated matching receipt', async t => {
  const { model, post } = await probe(t)
  assert.equal((await post({ tools, input: [] })).status, 200)
  assert.equal((await post({ tools, input: [receipt(1), receipt(1)] })).status, 400)
  assert.equal(model.observations.at(-1).receipts, 2)
})

test('desktop probe counts only the current call after restart', async t => {
  const { model, post } = await probe(t)
  for (const input of [[], [receipt(1)], [receipt(1)], [receipt(1), receipt(3)]]) {
    const response = await post({ tools, input })
    assert.equal(response.status, 200)
    assert.match(await response.text(), /response.completed/)
  }
  assert.deepEqual(model.observations.map(item => item.receipts), [undefined, 1, undefined, 1])
})

test('desktop probe refuses changed names even when the count stays constant', async t => {
  const { post } = await probe(t)
  const catalog = name => [{ name: 'dsh', tools: [{ name: 'bash' }, { name }] }]
  assert.equal((await post({ tools: catalog('read') })).status, 200)
  assert.equal((await post({ tools: catalog('write'), input: [receipt(1)] })).status, 400)
})
