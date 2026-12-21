import assert from 'node:assert/strict'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { desktopModel } from './desktop-model.mjs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const base = realpathSync(process.argv[2])
assert.equal(dirname(base), realpathSync(tmpdir()))
assert.match(basename(base), /^dsh-b4-\w{6}$/)
const desktop = resolve(process.env.DSH_SEAM_ROOT, 'apps/desktop')
const { DesktopHostProcess } = await import(pathToFileURL(join(desktop, 'src/host-process.ts')).href)
const bundle = process.env.DSH_TEST_DESKTOP || join(desktop, '.desktop-build/targets/win-x64/unsigned-artifacts/win-unpacked')
const home = join(base, 'home')
const profile = join(home, 'profiles/desktop')
const environment = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(PATH|SystemRoot|WINDIR|ComSpec|PATHEXT|TEMP|TMP|OS|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS)$/i.test(name))),
  DSH_HOME: home, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
  CODEX_HOME: join(base, 'codex'),
}
const missing = process.argv[3] === '--missing-cli'
const model = missing || process.argv[3] === '--session' ? await desktopModel(base) : undefined
if (model) environment.DSH_B4_SESSION = 'session-' + randomUUID()
let threadId
for (let boot = 1; boot <= 2; boot++) {
  environment.DSH_B4_BOOT = String(boot)
  const host = new DesktopHostProcess(join(bundle, 'DeepSeek Harness.exe'),
    join(bundle, 'resources/app.asar/dsh'), profile, {
      environment, primaryRuntime: join(bundle, 'resources/runtime/primary-runtime'),
      // The desktop Host prints a temporary login URL. Drain it without logging.
      channels: [{ attach(child) {
        child.stdout.unpipe(process.stdout)
        child.stdout.resume()
        return () => false
      } }],
    })
  let timer
  try {
    const ready = await Promise.race([host.start(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Host startup timeout')), 90000)
    })])
    assert.equal(new URL(ready.url).hostname, '127.0.0.1')
    const get = path => fetch(new URL(path, ready.url), {
      headers: { cookie: ready.authenticationCookie }, redirect: 'error', signal: AbortSignal.timeout(15000),
    })
    const page = await get('/')
    assert.equal(page.status, 200)
    assert.match(await page.text(), /<html/)
    const probe = await get('/b4-ready')
    assert.equal(probe.status, 200)
    const facts = await probe.json()
    assert.deepEqual(facts, { preset: 'bash-ucrt64', broken: false, registered: true })
    console.log({ boot, ...facts })
    if (model) {
      const response = await fetch(new URL('/b4-session', ready.url), {
        method: 'POST', headers: { cookie: ready.authenticationCookie }, redirect: 'error',
        signal: AbortSignal.timeout(90000),
      })
      assert.equal(response.status, 200)
      const session = await response.json()
      console.log({ boot, requests: model.requests(), observations: model.observations, ...session })
      if (missing) {
        assert.equal(session.missing, true)
        assert.equal(session.count, 0)
        assert.equal(model.requests(), 0)
        assert.equal(model.observations.length, 0)
        assert.equal(existsSync(join(base, 'workspace/marker')), false)
        continue
      }
      model.verifyTurn(session, boot)
      assert.equal(model.requests(), boot * 2)
      assert.equal(model.observations.length, boot * 2)
      assert.equal(model.observations.at(-1).receipts, 1)
      assert.notEqual(session.outcome, 'error')
      assert.equal(session.prior, boot - 1)
      assert.equal(session.count, boot)
      assert.ok(session.ucrt && session.bash && session.cwd && !session.error)
      assert.equal(session.denied, boot === 2)
      assert.ok(session.threadId)
      threadId ??= session.threadId
      assert.equal(session.threadId, threadId)
      assert.equal(readFileSync(join(base, 'workspace/marker'), 'utf8'), 'x')
    }
  } finally {
    clearTimeout(timer)
    await host.stop(true)
  }
}
model?.close()
