// Use a synthetic B4 profile and fresh sessions. Never accept a live profile path.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, sep } from 'node:path'
import { createRequire } from 'node:module'
import { prepare, switchProfile } from './switch-desktop.mjs'

const { stringify } = createRequire(new URL('../../bash-ucrt64/package.json', import.meta.url))('yaml')
const [old, next] = process.argv.slice(2).map(path => realpathSync(path))
assert.notEqual(old, next)
const cli = root => join(root, 'dsh-recovery/x86_64-pc-windows-msvc/release/codex.exe')
const env = { ...process.env, DSH_RELEASE_ROOT: old, DSH_PLUGIN_CANDIDATE: join(old, 'codex-plugin-dsh'),
  RECOVERY_CODEX_EXE: cli(old) }
const run = (name, ...args) => execFileSync(process.execPath, ['--experimental-transform-types', join(import.meta.dirname, name), ...args],
  { env, encoding: 'utf8', timeout: 240000, stdio: ['ignore', 'pipe', 'pipe'] })
const { base, profile } = JSON.parse(run('stage-desktop.mjs'))
assert.equal(dirname(realpathSync(base)), realpathSync(tmpdir()))
assert.match(basename(base), /^dsh-b4-\w{6}$/)
assert.equal(realpathSync(profile), join(base, 'home/profiles/desktop'))
const patch = join(profile, 'cordis.patch.yml')
const rows = JSON.parse(readFileSync(patch, 'utf8'))
const yaml = stringify(rows, { lineWidth: 0, singleQuote: true }).replace(/^    executable: .*$/m,
  "    executable: '" + cli(old) + "'")
writeFileSync(patch, yaml)
const manifest = JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8'))
let lock = ''
for (const [name, dependency] of Object.entries(manifest.dependencies)) {
  const path = relative(profile, join(old, name)).split(sep).join('/')
  lock += 'specifier: ' + dependency + '\nversion: link:' + path + '\n'
}
mkdirSync(join(profile, 'node_modules/.pnpm'))
for (const path of ['pnpm-lock.yaml', 'node_modules/.pnpm/lock.yaml']) {
  writeFileSync(join(profile, path), lock, { flag: 'wx' })
}
const stage = prepare(profile, cli(next), join(next, 'codex-plugin-dsh'), join(next, 'dsh-bash-ucrt64'))
const fingerprint = createHash('sha256').update(readFileSync(join(stage, 'state.json'))).digest('hex')
console.log({ base, fingerprint })
const check = root => {
  for (const name of ['codex-plugin-dsh', 'dsh-bash-ucrt64']) {
    assert.equal(realpathSync(join(profile, 'node_modules', name)), join(root, name))
  }
  assert.ok(readFileSync(patch, 'utf8').includes(cli(root)))
}
check(old)
switchProfile(stage)
check(next)
env.DSH_TEST_DESKTOP = join(next, 'desktop')
run('check-desktop-host.mjs', base, '--session')
console.log('Candidate host restart, UCRT64, receipt and permission checks passed')
switchProfile(stage, true)
check(old)
delete env.DSH_TEST_DESKTOP
assert.equal(readFileSync(patch, 'utf8'), yaml)
run('check-desktop-host.mjs', base)
assert.equal(readFileSync(join(base, 'workspace/marker'), 'utf8'), 'x')
console.log('Original profile restored and host restarted twice without resuming the candidate session')
