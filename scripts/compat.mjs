import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = dirname(import.meta.dirname)
const areas = {
  ThreadManager: /^core\/src\/thread_manager/,
  Session: /^core\/src\/(session|codex_thread)/,
  tools: /^(core\/src\/tools|tools\/|protocol\/src\/dynamic_tools)/,
  appServer: /^(app-server(-protocol)?|protocol)\//,
  rollout: /^(rollout|history\/|core\/src\/.*rollout)/,
  codeMode: /(^code-mode|\/code_mode)/,
}

export function classify(paths) {
  return Object.fromEntries(Object.entries(areas).map(([name, pattern]) => [
    name, paths.filter(path => path.startsWith('codex-rs/') && pattern.test(path.slice(9))),
  ]))
}

export function offlineEnv(source) {
  return Object.fromEntries(Object.entries(source).filter(([key]) =>
    !/^(WIRE_|RUN_CODEX_|CODEX_|OPENAI_|DSH_|VITEST|NODE_OPTIONS)/i.test(key)))
}

export function upstream(repo, base) {
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trimEnd()
  const branch = git('branch', '--show-current')
  assert(branch && !/^(main|master)$/.test(branch), 'Use a dedicated CLI integration branch')
  assert.equal(git('status', '--porcelain', '--', 'codex-rs', ':!codex-rs/.xmake/'), '', 'Commit CLI changes before checking')
  const head = git('rev-parse', 'HEAD')
  assert.match(base, /^[0-9a-f]{7,40}$/i, 'Use an ancestor commit ID')
  const from = git('rev-parse', '--verify', '--end-of-options', base)
  git('merge-base', '--is-ancestor', from, head)
  const paths = git('diff', '--no-renames', '--name-only', '-z', from, head, '--', 'codex-rs').split('\0').filter(Boolean)
  return { branch, from, head, changed: paths.length, areas: classify(paths) }
}

async function hash(file) {
  const digest = createHash('sha256')
  for await (const data of createReadStream(file)) digest.update(data)
  return digest.digest('hex')
}

const json = file => JSON.parse(readFileSync(file, 'utf8'))
async function bundle(plugin, bash) {
  const { composePreset } = await import(pathToFileURL(join(bash, 'preset-data.js')))
  const preset = composePreset({ rows: [
    { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash' },
    { id: 'tool-pwsh', name: '@deepseek-ai/dsh-tool-pwsh' },
  ] }, {})
  assert.equal(preset.id, 'bash-ucrt64')
  assert.deepEqual(preset.plugins.map(row => row.id), ['bash-ucrt64-shell'])
  const lib = join(plugin, 'lib')
  const digest = createHash('sha256')
  for (const name of readdirSync(lib).sort()) digest.update(name).update(await hash(join(lib, name)))
  return {
    plugin: json(join(plugin, 'package.json')).version, lib: digest.digest('hex'),
    dsh: json(createRequire(join(plugin, 'package.json')).resolve('@deepseek-ai/dsh-agent/package.json')).version,
    bash: json(join(bash, 'package.json')).version, preset: await hash(join(bash, 'preset-data.js')),
  }
}

async function main([repo, base, current, pin, previous, legacy, legacyPin, previousRevision, previousPin = pin]) {
  assert.match(previousRevision ?? '', /^[0-9a-f]{7,40}$/, 'See docs/compat.md for required arguments')
  const env = offlineEnv(process.env)
  const node = (args, extra = {}) => execFileSync(process.execPath, args, {
    cwd: root, env: { ...env, ...extra }, encoding: 'utf8', windowsHide: true, stdio: 'pipe',
  })
  const report = { node: process.version, upstream: upstream(repo, base), rows: [], passed: false }
  const home = mkdtempSync(join(tmpdir(), 'compat-'))
  env.CODEX_HOME = home
  try {
    const catalog = realpathSync(join(repo, 'codex-rs/models-manager/models.json'))
    report.catalog = await hash(catalog)
    const plugin = realpathSync(node(['scripts/build.mjs', '--candidate']).trim().split(/\r?\n/).at(-1))
    assert.equal(dirname(plugin), realpathSync(join(root, '.candidates')))
    const old = realpathSync(join(previous, 'codex-plugin-dsh'))
    assert.notEqual(old, plugin)
    assert.notEqual(realpathSync(join(old, 'lib')), realpathSync(join(root, 'lib')))
    report.current = await bundle(plugin, resolve(root, '../bash-ucrt64'))
    report.previous = await bundle(old, join(previous, 'dsh-bash-ucrt64'))
    report.previousRevision = execFileSync('git', ['rev-parse', '--verify', previousRevision], { cwd: root, encoding: 'utf8' }).trim()
    const previousExe = join(previous, 'dsh-recovery/x86_64-pc-windows-msvc/release/codex.exe')
    assert.notEqual(pin, legacyPin)
    const rpc = 'tests/policy-rpc.spec.mjs'
    const wire = 'tests/wire-recovery.spec.ts'
    async function run(name, exe, expected, staged, files, extra = {}, count) {
      const row = { name, bundle: staged === old ? 'previous' : 'current', passed: false }
      report.rows.push(row)
      const binary = realpathSync(exe)
      row.sha256 = await hash(binary)
      assert.equal(row.sha256, expected, 'CLI pin mismatch')
      row.version = execFileSync(binary, ['--version'], { cwd: home, env, encoding: 'utf8', stdio: 'pipe' }).trim()
      const output = join(home, name + '.json')
      const config = staged === old ? 'scripts/compat-previous.mjs' : 'vitest.candidate.mjs'
      node(['node_modules/vitest/vitest.mjs', 'run', '--config', config,
        '--reporter=json', '--outputFile', output, ...files], {
        DSH_PLUGIN_CANDIDATE: staged, WIRE_CODEX_EXE: binary, RUN_CODEX_WIRE: '1', ...extra,
      })
      const result = json(output)
      row.tests = result.numPassedTests
      row.cases = result.testResults.flatMap(suite => suite.assertionResults.map(test => test.title))
      assert(result.success && row.tests >= count && row.tests === result.numTotalTests, 'Incomplete contract suite')
      assert.equal(await hash(binary), expected)
      row.passed = true
    }
    await run('current', current, pin, plugin, [wire], {}, 3)
    await run('nested', current, pin, plugin, [wire], { WIRE_MODEL: 'gpt-6.3-astra', WIRE_MODEL_CATALOG: catalog }, 3)
    await run('previous', previousExe, previousPin, old, [rpc, wire], { COMPAT_PREVIOUS_REVISION: report.previousRevision }, 5)
    await run('legacy-rejection', legacy, legacyPin, plugin, [wire], { WIRE_EXPECT_LEGACY: '1' }, 1)
    await run('standalone', current, pin, plugin, [rpc], {}, 2)
    assert.deepEqual(report.upstream, upstream(repo, base))
    assert.deepEqual(report.current, await bundle(plugin, resolve(root, '../bash-ucrt64')))
    assert.deepEqual(report.previous, await bundle(old, join(previous, 'dsh-bash-ucrt64')))
    report.passed = true
  } finally {
    console.log(JSON.stringify(report))
    rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  }
}

if (import.meta.main) main(process.argv.slice(2)).catch(error => {
  console.error(error.status ? 'Compatibility subprocess failed, status ' + error.status : error.message)
  process.exitCode = 1
})
