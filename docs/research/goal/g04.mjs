// Windows Node 24. Use only a trusted portable candidate and seam checkout.
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'

const root = fs.realpathSync(process.argv[2])
const seam = fs.realpathSync(process.argv[3])
const mode = process.argv[4] ?? 'cut'
assert(['control','cut'].includes(mode))
const load = path => import(pathToFileURL(path).href)
const hash = path => createHash('sha256').update(fs.readFileSync(path)).digest('hex')
const archive = join(root, 'desktop/resources/app.asar')
assert.equal(hash(archive), 'e7a9ab9976ce263b085ddcbb6484425460da8aec6d905d40c2b417ac792ef949')
const { DesktopHostProcess } = await load(join(root, 'host.mjs'))
const { codexModel } = await load(join(seam, 'packages/goal/goal-round-driver/tests/fixtures/codex-model.mjs'))
const base = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'g04-'))
for (const dir of ['workspace','codex','temp','home']) fs.mkdirSync(join(base, dir))
const home = join(base, 'home')
const plugin = join(base, 'codex-plugin-dsh')
const original = join(root, 'codex-plugin-dsh')
const digest = hash(join(original, 'lib/adapter.js'))
assert.equal(digest, '110e7c4c3325630f103dbe7ab53168dcb6f789d73c738552ad7c6d3139e0dd25')
fs.mkdirSync(plugin)
for (const name of ['lib','package.json','cordis.patch.yml']) fs.cpSync(join(original,name), join(plugin,name), { recursive:true })
fs.symlinkSync(join(original,'node_modules'), join(plugin,'node_modules'), 'junction')
const adapter = join(plugin,'lib/adapter.js')
assert.equal(fs.realpathSync(adapter), adapter)
const point = 'pending.response.resolve(continuation.response);'
const source = fs.readFileSync(adapter,'utf8')
assert.equal(source.split(point).length, 2)
if (mode === 'cut') {
  // Resolve locally, then shut the connection synchronously before the next microtask.
  fs.writeFileSync(adapter, source.replace(point, point + `
            if (process.env.M2_BOOT === '1' && pending.call.callId === 'wait-1') {
                void active.connection.close();
                (await import('node:fs')).writeFileSync(process.env.DSH_HOME + '/cut', '1', { flag:'wx' });
                throw new Error('G04 injected disconnect');
            }`))
}
const stageFile = join(base, 'stage.mjs')
const stageSource = fs.readFileSync(join(root,'profile.mjs'),'utf8')
  .replace('const root = import.meta.dirname', 'const root = ' + JSON.stringify(root))
  .replace('const target = join(root, name)', "const target = name === 'codex-plugin-dsh' ? join(base, name) : join(root, name)")
fs.writeFileSync(stageFile,stageSource,{flag:'wx'})
const profile = (await load(stageFile)).stage(base)
assert.equal(fs.realpathSync(join(profile,'node_modules/codex-plugin-dsh')),plugin)
const probe = join(profile,'node_modules/dsh-b4-probe')
const patch = join(probe,'bundle.yml')
fs.writeFileSync(patch,fs.readFileSync(patch,'utf8').replace('permissionPresets]', 'permissionPresets, tools, goals, sessions, jobs]'))
fs.copyFileSync(new URL('./g04-host.mjs',import.meta.url),join(probe,'index.js'))
const environment = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(SystemRoot|WINDIR|ComSpec|PATHEXT|OS|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS)$/i.test(key))),
  PATH: [root, join(process.env.SystemRoot,'System32'),process.env.SystemRoot].join(';'),
  DSH_HOME:home, HOME:home, USERPROFILE:home, APPDATA:home, LOCALAPPDATA:home,
  CODEX_HOME:join(base,'codex'), TEMP:join(base,'temp'), TMP:join(base,'temp'),
  M2_SESSION:'session-' + randomUUID(), G04_MODE:mode,
}
const model = await codexModel(base)
try {
  for (const boot of [1,2,3]) {
    const host = new DesktopHostProcess(join(root,'desktop/DeepSeek Harness.exe'),join(archive,'dsh'),profile,{
      environment:{ ...environment, M2_BOOT:String(boot) },
      primaryRuntime:join(root,'desktop/resources/runtime/primary-runtime'),
      channels:[{attach(child) { child.stdout.unpipe(process.stdout); child.stdout.resume(); return () => false }}],
    })
    let timer
    try {
      const ready = await Promise.race([host.start(),new Promise((_,reject) => {
        timer = setTimeout(() => reject(Error('host timeout')),90000)
      })])
      assert.equal(new URL(ready.url).hostname,'127.0.0.1')
      const response = await fetch(new URL('/g04',ready.url),{method:'POST',redirect:'error',
        headers:{cookie:ready.authenticationCookie},signal:AbortSignal.timeout(35000)})
      assert.equal(response.status,200)
      const facts = await response.json()
      const receipts = model.observations.map(o => o.receipts)
      if (facts.error) throw Error(facts.step + ': ' + facts.error)
      const marker = fs.readFileSync(join(base,'workspace','job-marker'),'utf8')
      console.log(JSON.stringify({mode,boot,...facts,receipts,jobWrites:marker.length}))
      assert.equal(marker,'x')
      const end = mode === 'cut' ? 'turn/end:error' : 'turn/end:completed'
      const expected = ['turn/start','goal/wait','tool/result',end,'job/settled']
      if (boot > 1) expected.push('goal/wake','turn/start',end)
      assert.deepEqual(facts.trace,expected)
      assert(model.observations.every(o => o.waitTool))
      if (boot > 1) assert.equal(facts.prior.roundsStarted,boot - 1)
      if (mode === 'cut') {
        assert.equal(facts.prior.activation,'disarmed')
        assert.equal(facts.after.phase,'active')
      }
      assert.equal(fs.existsSync(join(home,'cut')),mode === 'cut')
      assert.equal(facts.receiptOK,1)
      assert.equal(facts.settlement,'completed')
      assert.equal(facts.trace.filter(e => e === 'goal/wait').length,1)
      assert.equal(facts.trace.filter(e => e === 'goal/wake').length,Number(boot > 1))
      assert.equal(facts.matched,boot > 1)
      assert.equal(facts.after.roundsStarted,boot === 1 ? 1 : 2)
      assert.equal(facts.after.activation,'disarmed')
      assert.equal(facts.orphan,boot > 1 && mode === 'cut')
      assert.deepEqual(receipts,mode === 'cut' ? [0] : boot === 1 ? [0,1] : [0,1,1])
    } finally {
      clearTimeout(timer)
      await host.stop(true)
    }
  }
} finally {
  model.close()
  assert.equal(hash(join(original,'lib/adapter.js')),digest)
}
