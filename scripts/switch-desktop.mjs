// Only operate on an explicitly supplied desktop profile. Never restart the host here.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { planProfile } from './desktop-profile.mjs'

const names = ['codex-plugin-dsh', 'dsh-bash-ucrt64']
const internal = 'node_modules/.pnpm/lock.yaml'
const files = ['package.json', 'pnpm-lock.yaml', internal, 'cordis.patch.yml']
const digest = data => createHash('sha256').update(data).digest('hex')

function entries(profile, directory) {
  return [...names.map(name => 'node_modules/' + name), ...files].map((name, index) => {
    const link = index < names.length
    const key = String(index)
    return {
      key, live: join(profile, name), old: join(directory, 'old', key), next: join(directory, 'next', key),
      identify(path) {
        const stat = lstatSync(path)
        assert.ok(link ? stat.isSymbolicLink() : stat.isFile(), 'unexpected desktop entry type: ' + name)
        return link ? realpathSync(path) : digest(readFileSync(path))
      },
    }
  })
}

function validate(profile) {
  assert.equal(basename(profile), 'desktop')
  assert.equal(basename(dirname(profile)), 'profiles')
  assert.ok(!existsSync(join(profile, 'lock')), 'desktop profile is locked')
}

export function prepare(profile, cli, plugin, bash) {
  profile = realpathSync(profile)
  validate(profile)
  const originals = files.map(name => digest(readFileSync(join(profile, name))))
  assert.equal(originals[1], originals[2], 'pnpm locks differ')
  const plan = planProfile(profile, cli, plugin, bash)
  plan.files[internal] = plan.files['pnpm-lock.yaml']
  const directory = mkdtempSync(join(dirname(dirname(profile)), '.b4-switch-'))
  for (const sub of ['old', 'next']) mkdirSync(join(directory, sub), { mode: 0o700 })
  const rows = entries(profile, directory)
  const old = [...plan.links.map(link => link.old), ...originals]
  for (const [i, row] of rows.entries()) {
    assert.equal(row.identify(row.live), old[i], 'profile changed during staging')
    if (i < names.length) symlinkSync(plan.links[i].target, row.next, 'junction')
    else writeFileSync(row.next, plan.files[files[i - names.length]], { flag: 'wx', mode: 0o600 })
  }
  const next = rows.map(row => row.identify(row.next))
  writeFileSync(join(directory, 'state.json'), JSON.stringify({ profile, old, next }), { flag: 'wx' })
  return directory
}

export function switchProfile(directory, rollback = false) {
  directory = realpathSync(directory)
  assert.match(basename(directory), /^\.b4-switch-[a-zA-Z0-9]{6}$/)
  const profile = realpathSync(join(dirname(directory), 'profiles', 'desktop'))
  validate(profile)
  const lock = join(profile, 'lock')
  const owner = String(process.pid) + '\n'
  writeFileSync(lock, owner, { flag: 'wx', mode: 0o600, flush: true })
  try {
    exchange(profile, directory, rollback)
  } finally {
    assert.equal(realpathSync(lock), lock)
    assert.equal(readFileSync(lock, 'utf8'), owner)
    unlinkSync(lock)
  }
}

function exchange(profile, directory, rollback) {
  const state = JSON.parse(readFileSync(join(directory, 'state.json'), 'utf8'))
  assert.equal(state.profile, profile)
  const rows = entries(profile, directory)
  const from = rollback ? 'next' : 'old'
  const to = rollback ? 'old' : 'next'
  for (const row of rows) {
    assert.equal(row.identify(row.live), state[from][row.key], 'live profile changed')
    assert.equal(row.identify(row[to]), state[to][row.key], 'staged profile changed')
    assert.ok(!lstatSync(row[from], { throwIfNoEntry: false }))
  }
  const undo = []
  function move(source, destination) {
    renameSync(source, destination)
    undo.push(() => renameSync(destination, source))
  }
  try {
    for (const row of rows) {
      assert.equal(row.identify(row.live), state[from][row.key])
      move(row.live, row[from])
      move(row[to], row.live)
    }
    for (const row of rows) assert.equal(row.identify(row.live), state[to][row.key])
  } catch (error) {
    for (const restore of undo.reverse()) restore()
    throw error
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [, , action, path] = process.argv
  if (action === 'prepare') {
    console.log(prepare(path, process.env.RECOVERY_CODEX_EXE, process.env.DSH_PLUGIN_CANDIDATE,
      process.env.DSH_RELEASE_ROOT ? join(process.env.DSH_RELEASE_ROOT, 'dsh-bash-ucrt64')
        : resolve(import.meta.dirname, '../../bash-ucrt64')))
  } else {
    assert.ok(action === 'activate' || action === 'rollback')
    switchProfile(path, action === 'rollback')
    console.log(action + ' verified')
  }
}
