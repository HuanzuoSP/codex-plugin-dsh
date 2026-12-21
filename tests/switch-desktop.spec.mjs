import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { test } from 'vitest'
import { prepare, switchProfile } from '../scripts/switch-desktop.mjs'

function fixture(t, withArchive = false) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'b4-profile-'))
  t.onTestFinished(() => {
    assert.equal(dirname(realpathSync(home)), realpathSync(tmpdir()))
    assert.match(basename(home), /^b4-profile-\w{6}$/)
    rmSync(home, { recursive: true, force: true })
  })
  const profile = join(home, 'profiles', 'desktop')
  const modules = join(profile, 'node_modules')
  mkdirSync(join(modules, '.pnpm'), { recursive: true })
  const names = ['codex-plugin-dsh', 'dsh-bash-ucrt64']
  const dependencies = {}
  let lock = ''
  for (const name of names) {
    for (const version of ['before', 'after']) {
      const dir = join(home, version, name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name }))
      if (version === 'before') symlinkSync(dir, join(modules, name), 'junction')
    }
    dependencies[name] = 'link:../../before/' + name
    lock += 'specifier: ' + dependencies[name] + '\nversion: ' + dependencies[name] + '\n'
  }
  for (const version of ['before', 'after']) writeFileSync(join(home, version, 'codex.exe'), version)
  const files = {
    'package.json': JSON.stringify({ dependencies }),
    'pnpm-lock.yaml': lock,
    'node_modules/.pnpm/lock.yaml': lock,
    'cordis.patch.yml': "    executable: '" + join(home, 'before', 'codex.exe') + "'\r\n" +
      '    default: standard\n    selectedDefault: codex\n' +
      '- id: bash-ucrt64-presets\r\n  name: dsh-bash-ucrt64/presets\r\n  config:\r\n',
  }
  for (const [name, data] of Object.entries(files)) writeFileSync(join(profile, name), data)
  const receipt = join(home, 'receipt')
  writeFileSync(receipt, 'once')
  const archive = join(home, 'before', 'app.asar')
  const source = join(home, 'after', 'app.asar')
  const hash = text => createHash('sha256').update(text).digest('hex')
  writeFileSync(archive, 'original')
  writeFileSync(source, 'candidate')
  const stage = prepare(profile, join(home, 'after', 'codex.exe'), ...names.map(n => join(home, 'after', n)),
    withArchive ? { live: archive, source, before: hash('original'), after: hash('candidate') } : undefined)
  function check(version) {
    for (const name of names) assert.equal(realpathSync(join(modules, name)), join(home, version, name))
    assert.equal(readFileSync(receipt, 'utf8'), 'once')
    for (const [name, data] of Object.entries(files)) {
      const current = readFileSync(join(profile, name), 'utf8')
      if (version === 'before') assert.ok(current === data)
      else {
        assert.ok(current.includes('after') && !current.includes('before'))
        if (name === 'cordis.patch.yml') assert.match(current, /providerManagedCompaction: true/)
      }
    }
  }
  return { stage, profile, check, archive }
}

test('desktop archive and profile switch and roll back together', t => {
  const { stage, check, archive } = fixture(t, true)
  assert.throws(() => switchProfile(stage), /archive path mismatch/)
  check('before')
  switchProfile(stage, false, archive)
  check('after')
  assert.equal(readFileSync(archive, 'utf8'), 'candidate')
  switchProfile(stage, true, archive)
  check('before')
  assert.equal(readFileSync(archive, 'utf8'), 'original')
})

test('archive drift blocks activation before profile changes', t => {
  const { stage, check, archive } = fixture(t, true)
  writeFileSync(join(stage, 'next', 'app.asar'), 'drift')
  assert.throws(() => switchProfile(stage, false, archive), /staged profile changed/)
  check('before')
  assert.equal(readFileSync(archive, 'utf8'), 'original')
})

test('switch and rollback restore both junctions and exact file bytes', t => {
  const { stage, check } = fixture(t)
  check('before')
  switchProfile(stage)
  check('after')
  switchProfile(stage, true)
  check('before')
})

test('a changed patch prevents any link changes', t => {
  const { stage, profile } = fixture(t)
  writeFileSync(join(profile, 'cordis.patch.yml'), 'changed')
  assert.throws(() => switchProfile(stage), /live profile changed/)
  assert.equal(basename(dirname(realpathSync(join(profile, 'node_modules', 'codex-plugin-dsh')))), 'before')
})

test('a desktop operation in progress keeps its own lock and profile', t => {
  const { stage, profile, check } = fixture(t)
  const lock = join(profile, 'lock')
  writeFileSync(lock, 'busy')
  assert.throws(() => switchProfile(stage), /profile is locked/)
  assert.equal(readFileSync(lock, 'utf8'), 'busy')
  check('before')
})
