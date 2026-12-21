import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { offlineEnv } from './compat.mjs'

const cwd = dirname(import.meta.dirname)
const [current, release] = process.argv.slice(2).map(path => realpathSync(path))
assert.equal(dirname(current), realpathSync(join(cwd, '.candidates')))
const baseline = join(release, 'codex-plugin-dsh')
const exe = join(release, 'dsh-recovery/x86_64-pc-windows-msvc/release/codex.exe')
const pin = '99ce7abec6fdc70c1c91a9079b0fe8ffc6aa9d67849a3f6446043830dd349bf8'
async function sha(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}
function quantiles(values) {
  assert.equal(values.length, 24)
  const sorted = values.toSorted((a, b) => a - b)
  return { median: (sorted[11] + sorted[12]) / 2, p95: sorted[Math.ceil(sorted.length * 0.95) - 1] }
}
const root = mkdtempSync(join(tmpdir(), 'dsh-comparison-'))
try {
  assert.equal(await sha(exe), pin)
  const rows = []
  for (const [label, plugin] of [['current', current], ['baseline', baseline]]) {
    const report = join(root, label + '.json')
    const file = join(plugin, 'lib/adapter.js')
    const adapter = await sha(file)
    execFileSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', '--config', 'vitest.candidate.mjs',
      'tests/concurrent.spec.ts'], { cwd, stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true,
      env: { ...offlineEnv(process.env), DSH_PLUGIN_CANDIDATE: plugin, WIRE_CODEX_EXE: exe,
        CONCURRENT_LABEL: label, CONCURRENT_REPORT: report, CODEX_HOME: root } })
    assert.equal(await sha(file), adapter)
    const { firstMs, toolMs, rss, peak, running, launches, legacyClosures } = JSON.parse(readFileSync(report, 'utf8'))
    rows.push({ label, adapter, firstMs: quantiles(firstMs), toolMs: quantiles(toolMs),
      workerMiB: [rss[0], Math.max(...rss), rss.at(-1)].map(n => n / 1048576), peak, running, launches, legacyClosures })
  }
  assert.equal(await sha(exe), pin)
  const changePercent = {}
  for (const key of ['firstMs', 'toolMs']) {
    changePercent[key] = Object.fromEntries(['median', 'p95'].map(stat =>
      [stat, 100 * (rows[0][key][stat] / rows[1][key][stat] - 1)]))
  }
  console.log(JSON.stringify({ pin, rows, changePercent }))
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 })
}
