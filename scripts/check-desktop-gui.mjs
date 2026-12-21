// Use only the throwaway profile created by stage-desktop.mjs.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { desktopModel } from './desktop-model.mjs'

const base = realpathSync(process.argv[2])
assert.equal(dirname(base), realpathSync(tmpdir()))
assert.match(basename(base), /^dsh-b4-\w{6}$/)
const root = process.env.DSH_SEAM_ROOT
const { _electron } = await import(pathToFileURL(process.env.PLAYWRIGHT_CORE_ENTRY ||
  join(root, 'node_modules/.pnpm/playwright-core@1.61.1/node_modules/playwright-core/index.mjs')).href)
const executablePath = join(root, 'apps/desktop/.desktop-build/targets/win-x64/unsigned-artifacts/win-unpacked/DeepSeek Harness.exe')
const home = join(base, 'home')
const browser = join(base, 'browser')
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|SystemRoot|WINDIR|ComSpec|PATHEXT|TEMP|TMP|OS|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS)$/i.test(key))),
  DSH_HOME: home, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
  CODEX_HOME: join(base, 'codex'), DSH_B4_SESSION: 'session-' + randomUUID(),
}
const model = await desktopModel(base)
let id
try {
  for (let boot = 1; boot <= 2; boot++) {
    const app = await _electron.launch({ executablePath, cwd: base, args: ['--user-data-dir=' + browser],
      env: { ...env, DSH_B4_BOOT: String(boot) }, timeout: 45000 })
    try {
      assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), browser)
      await app.firstWindow({ timeout: 45000 })
      const request = path => app.evaluate(async ({ net }, path) => {
        const response = await net.fetch('dsh-app://app/' + path, {
          method: path === 'b4-ready' ? 'GET' : 'POST', signal: AbortSignal.timeout(90000),
        })
        return response.ok ? response.json() : { status: response.status }
      }, path)
      let ready
      for (let i = 0; i < 60; i++) {
        ready = await request('b4-ready')
        if (ready.preset) break
        await delay(1000)
      }
      assert.deepEqual(ready, { preset: 'bash-ucrt64', broken: false, registered: true })
      const result = await request('b4-session')
      console.log({ boot, ...ready, ...result })
      assert.ok(result.threadId && result.ucrt && result.bash && result.cwd && !result.error)
      assert.notEqual(result.outcome, 'error')
      id ??= result.threadId
      assert.equal(result.threadId, id)
      assert.equal(result.prior, boot - 1)
      assert.equal(result.count, boot)
      assert.equal(result.denied, boot === 2)
      model.verifyTurn(result, boot)
      assert.equal(model.requests(), boot * 2)
      assert.equal(model.observations.at(-1).receipts, 1)
      assert.equal(readFileSync(join(base, 'workspace/marker'), 'utf8'), 'x')
    } finally {
      await app.close()
    }
  }
} finally {
  model.close()
}
