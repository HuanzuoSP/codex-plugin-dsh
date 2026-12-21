// Offline acceptance only. Never inherit opt-ins for live provider tests.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createReadStream, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const env = { ...process.env }
for (const key of Object.keys(env)) {
  if (/^(WIRE_|RUN_CODEX_)/i.test(key)) delete env[key]
}
const exe = realpathSync(env.RECOVERY_CODEX_EXE)
const plugin = realpathSync(env.DSH_PLUGIN_CANDIDATE)
if (env.DSH_RELEASE_ROOT) {
  const release = realpathSync(env.DSH_RELEASE_ROOT)
  assert.equal(plugin, join(release, 'codex-plugin-dsh'))
  assert.equal(exe, join(release, 'dsh-recovery/x86_64-pc-windows-msvc/release/codex.exe'))
} else assert.equal(dirname(plugin), realpathSync(join(root, '.candidates')))
assert.match(exe, /[\\/]dsh-recovery[\\/]x86_64-pc-windows-msvc[\\/]release[\\/]codex\.exe$/i)
const catalog = realpathSync(process.env.WIRE_MODEL_CATALOG)
Object.assign(env, { RECOVERY_CODEX_EXE: exe, WIRE_CODEX_EXE: exe, DSH_PLUGIN_CANDIDATE: plugin, RUN_CODEX_WIRE: '1' })
const files = [exe, ...['codex-code-mode-host.exe', 'codex-windows-sandbox-setup.exe', 'codex-command-runner.exe']
  .map(name => join(dirname(exe), name)), ...['index.mjs', 'adapter.js', 'history.js', 'tools.js']
  .map(name => join(plugin, 'lib', name))]
async function fingerprint() {
  const hash = createHash('sha256')
  for (const file of files) {
    const digest = createHash('sha256')
    for await (const chunk of createReadStream(file)) digest.update(chunk)
    hash.update(digest.digest())
  }
  return hash.digest('hex')
}
function node(args, extra = {}, capture = false) {
  return execFileSync(process.execPath, args, {
    cwd: root, env: { ...env, ...extra }, windowsHide: true,
    encoding: 'utf8', stdio: capture ? 'pipe' : 'inherit',
  })
}
const suite = ['node_modules/vitest/vitest.mjs', 'run', '--config', 'vitest.candidate.mjs']
const identity = await fingerprint()
console.log({ exe, plugin, identity, version: execFileSync(exe, ['--version'], { encoding: 'utf8' }).trim() })
for (let iteration = 1; iteration <= 3; iteration++) {
  console.log({ iteration, channel: 'direct' })
  node([...suite, 'tests/policy-rpc.spec.mjs', 'tests/wire-recovery.spec.ts'])
  console.log({ iteration, channel: 'nested' })
  node([...suite, 'tests/wire-recovery.spec.ts'], { WIRE_MODEL: 'gpt-6.3-astra', WIRE_MODEL_CATALOG: catalog })
  const staged = JSON.parse(node(['scripts/stage-desktop.mjs'], {}, true))
  assert.equal(staged.cliReady, true)
  console.log({ iteration, channel: 'desktop-host' })
  node(['--experimental-transform-types', 'scripts/check-desktop-host.mjs', staged.base, '--session'])
  assert.equal(await fingerprint(), identity, 'candidate changed during acceptance')
}
