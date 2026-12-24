import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, compose } from '../preset.mjs'

const standard = ['persona','tool-bash','tool-pwsh','tool-fs','compaction','delegation'].map(id => ({id}))

test('keeps host shell and other tools, delegates compaction only in Codex', () => {
  const preset = compose(standard)
  assert.equal(preset.id, 'codex')
  assert.deepEqual(preset.plugins.map(p => p.id), ['persona','tool-bash','tool-pwsh','tool-fs','delegation'])
  assert.equal(standard.length, 6)
})

test('isolates UCRT64 and prevents a competing pwsh tool', () => {
  const paths = { bashPath:'bash.exe', msys2Root:'root' }
  const preset = compose(structuredClone(standard), paths)
  assert.equal(preset.plugins.some(p => p.id === 'tool-pwsh'), false)
  const group = preset.plugins.find(p => p.id === 'codex-msys2-shell')
  assert.deepEqual(group.isolate, {shell:true, terminals:true})
  assert.equal(group.config[0].config.bashPath, paths.bashPath)
  assert.equal(group.config.filter(p => p.id === 'tool-bash').length, 1)
})

test('leaves SDK and manually declared Codex presets alone', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'preset-test-'))
  t.after(() => rm(dir, {recursive:true}))
  const ctx = { get(key) { assert.equal(key,'profileContext'); return {dir} } }
  for (const bundle of ['sdk','web']) {
    await writeFile(join(dir,'package.json'), JSON.stringify({dsh:{profile:{bundles:['@deepseek-ai/dsh-'+bundle+'-app']}}}))
    if (bundle === 'web') await writeFile(join(dir,'cordis.patch.yml'),
      '- insert:\n    - name: "@deepseek-ai/dsh-agent-preset"\n      config: {id: codex}\n')
    await apply(ctx)
  }
})
