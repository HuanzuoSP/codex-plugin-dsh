// Paid. Set CODEX_HOME explicitly to the existing test login. No credentials copied.
// --live-200 or --live-smoke plus --use-existing-codex-home. Capture stdout as JSONL.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, createReadStream, existsSync, globSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { compact } from './stress-compact.mjs'
import { accept, summary, verify } from './stress-evidence.mjs'

const log = row => console.log(JSON.stringify(row))
const rounds = []
let phase = 'opt-in'
async function run() {
  const smoke = process.argv[2] === '--live-smoke'
  assert.ok(process.argv.length === 4 && (smoke || process.argv[2] === '--live-200') &&
    process.argv[3] === '--use-existing-codex-home' && process.env.CODEX_HOME)
  // A cancelled shell pipeline can leave its Windows child alive.
  const stop = process.env.STRESS_STOP_FILE
  function checkpoint() {
    if (stop && existsSync(stop)) {
      phase = 'stopped'
      throw new Error('stop requested')
    }
  }
  checkpoint()
  const codex = realpathSync(process.env.CODEX_HOME)
  const half = smoke ? 1 : 100
  phase = 'stage'
  const root = realpathSync(process.env.DSH_SEAM_ROOT)
  const plugin = realpathSync(process.env.DSH_PLUGIN_CANDIDATE)
  const cli = realpathSync(process.env.RECOVERY_CODEX_EXE)
  const desktop = process.env.DSH_UNPACKED || join(root, 'apps/desktop/.desktop-build/targets/win-x64/unsigned-artifacts/win-unpacked')
  const executablePath = join(desktop, 'DeepSeek Harness.exe')
  const { _electron } = await import(pathToFileURL(process.env.PLAYWRIGHT_CORE_ENTRY ||
    join(root, 'node_modules/.pnpm/playwright-core@1.61.1/node_modules/playwright-core/index.mjs')).href)
  const staged = JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL('./stage-desktop.mjs', import.meta.url))],
    { encoding: 'utf8', stdio: 'pipe', windowsHide: true }))
  const base = realpathSync(staged.base)
  assert.ok(staged.cliReady && dirname(base) === realpathSync(tmpdir()))
  assert.match(basename(base), /^dsh-b4-\w{6}$/)
  const home = join(base, 'home')
  const browser = join(base, 'browser')
  const workspace = join(base, 'workspace')
  const profile = join(home, 'profiles/desktop')
  const probe = join(profile, 'node_modules/dsh-b4-probe/index.js')
  copyFileSync(new URL('./stress-probe.mjs', import.meta.url), probe)
  const bundle = join(dirname(probe), 'bundle.yml')
  const descriptor = readFileSync(bundle, 'utf8')
  assert.ok(descriptor.includes('permissionPresets]'))
  writeFileSync(bundle, descriptor.replace('permissionPresets]', 'permissionPresets, tools]'))
  const patch = join(profile, 'cordis.patch.yml')
  const configs = JSON.parse(readFileSync(patch, 'utf8'))
  configs.find(c => c.id === 'agent-default-model').config.model = 'gpt-6.3-astra'
  assert.equal(realpathSync(configs.find(c => c.id === 'codex-app-server-provider').config.executable), cli)
  configs.find(c => c.id === 'codex-app-server-provider').config.env.CODEX_HOME = codex
  writeFileSync(patch, JSON.stringify(configs))
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      /^(PATH|SystemRoot|WINDIR|ComSpec|PATHEXT|TEMP|TMP|OS|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS)$/i.test(name))),
    DSH_HOME: home, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, CODEX_HOME: codex,
  }
  const files = [cli, executablePath, join(desktop, 'resources/app.asar'), probe, bundle,
    join(profile, 'node_modules/dsh-bash-ucrt64/presets.js'), join(process.env.DSH_MSYS_ROOT, 'usr/bin/bash.exe'),
    ...['index.mjs', 'adapter.js', 'history.js', 'diagnostics.js', 'tools.js'].map(name => join(plugin, 'lib', name)),
    ...['codex-code-mode-host.exe', 'codex-windows-sandbox-setup.exe', 'codex-command-runner.exe'].map(name => join(dirname(cli), name))]
  async function fingerprint() {
    const hash = createHash('sha256')
    for (const file of files) {
      const part = createHash('sha256')
      for await (const chunk of createReadStream(file)) part.update(chunk)
      hash.update(part.digest())
    }
    return hash.digest('hex')
  }
  const identity = await fingerprint()
  log({ identity, model: 'gpt-6.3-astra', plannedRounds: half * 2 })
  function audit() {
    const cwd = join(codex, 'sessions')
    const files = globSync('**/*' + rounds[0].threadId + '.jsonl', { cwd })
    assert.equal(files.length, 1)
    const rows = readFileSync(join(cwd, files[0]), 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
    assert.equal(realpathSync(rows.find(row => row.type === 'session_meta').payload.cwd), workspace)
    return verify(rows, rounds)
  }
  const session = 'session-' + randomUUID()
  for (const boot of [1, 2]) {
    checkpoint()
    phase = 'launch'
    const nonce = randomUUID()
    const app = await _electron.launch({ executablePath, cwd: base, args: ['--user-data-dir=' + browser],
      env: { ...env, DSH_B4_SESSION: session, DSH_B4_BOOT: String(boot), STRESS_NONCE: nonce, STRESS_HALF: String(half) }, timeout: 45000 })
    try {
      assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), browser)
      await app.firstWindow({ timeout: 45000 })
      const request = round => app.evaluate(async ({ net }, { nonce, round }) => {
        const res = await net.fetch('dsh-app://app/stress', { method: 'POST',
          headers: { 'x-stress': nonce, 'x-round': String(round) }, signal: AbortSignal.timeout(240000) })
        if (!res.ok && round === 'ready') return {}
        if (!res.ok) throw new Error('probe failed')
        return res.json()
      }, { nonce, round })
      phase = 'ready'
      for (let attempt = 0; !(await request('ready')).ready; attempt++) {
        assert.ok(attempt < 60)
        await delay(1000)
      }
      while (rounds.length < boot * half) {
        checkpoint()
        phase = 'turn'
        const round = rounds.length + 1
        const start = Date.now()
        const result = await request(round)
        if (result.failed) {
          if (['sequence', 'session', 'catalog', 'history', 'dispose', 'provider', 'receipt', 'diagnostics'].includes(result.failed)) {
            phase = result.failed
          }
          throw new Error('turn failed')
        }
        const elapsedMs = Date.now() - start
        const metrics = await app.evaluate(({ app }) => {
          const rows = app.getAppMetrics()
          return { processes: rows.length, desktopKiB: rows.reduce((n, r) => n + r.memory.workingSetSize, 0) }
        })
        phase = 'continuity'
        log({ boot, ...accept(rounds, { ...result, elapsedMs, ...metrics }) })
        if (round === 1 && !smoke) {
          phase = 'rollout'
          log(audit())
        }
        if (smoke ? round === 1 : round === 60 || round === 140) {
          phase = 'rollout'
          const before = audit()
          checkpoint()
          phase = 'compact'
          await compact(cli, workspace, env, rounds[0])
          const after = audit()
          assert.ok(after.compactions > before.compactions)
          log({ round, manualCompaction: true, ...after })
        }
      }
    } finally { await app.close() }
    phase = 'verify'
    assert.equal(await fingerprint(), identity)
    const evidence = audit()
    assert.ok(evidence.compactions >= (smoke ? 1 : boot))
    log({ boot, ...evidence })
  }
  log({ passed: true, smoke, identity, rounds: rounds.length, metrics: summary(rounds, half * 2) })
}
run().catch(() => {
  log({ passed: false, phase, completed: rounds.length })
  process.exitCode = 1
})
