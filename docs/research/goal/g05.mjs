// Windows Node 24. Use only a trusted portable candidate and seam checkout.
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'

const root = fs.realpathSync(process.argv[2])
const seam = fs.realpathSync(process.argv[3])
const mode = process.argv[4] ?? 'control'
assert(['control','early','during','before','handoff','recorded','revoked'].includes(mode))
const load = path => import(pathToFileURL(path).href)
const hash = path => createHash('sha256').update(fs.readFileSync(path)).digest('hex')
const archive = join(root, 'desktop/resources/app.asar')
assert.equal(hash(archive), 'e7a9ab9976ce263b085ddcbb6484425460da8aec6d905d40c2b417ac792ef949')
const { DesktopHostProcess } = await load(join(root, 'host.mjs'))
const base = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'g05-'))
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
const fixture = join(seam,'packages/goal/goal-round-driver/tests/fixtures/codex-model.mjs')
assert.equal(hash(fixture),'25b390ae921ac19bff62bb3e9f0e0ff4823c4fdb46d08efdd2bb897c61dcd247')
const modelFile = join(base,'model.mjs')
fs.writeFileSync(modelFile,fs.readFileSync(fixture,'utf8').replace('const item = n === 1',
  "if (n === 2 && ['recorded','revoked'].includes(" + JSON.stringify(mode) + ")) { writeFileSync(join(base,'seen'),'1'); return } const item = n === 1"))
const { codexModel } = await load(modelFile)
// In this copied adapter only, terminate the handle created by openConnection for wait-1.
const hook = `
const mode = process.env.G05_MODE
if (process.env.M2_BOOT !== '1' || pending.call.callId !== 'wait-1' ||
    options.sessionId !== process.env.M2_SESSION || process.platform !== 'win32') throw Error('unexpected fixture')
const { writeFileSync, existsSync, readdirSync, readFileSync } = await import('node:fs')
const { join } = await import('node:path')
const home = process.env.DSH_HOME
const args = pending.call.arguments
const fixture = JSON.parse(readFileSync(join(home,'../wait.json'),'utf8'))
if (args.goal_id !== fixture.goal_id || args.dependencies !== fixture.dependencies ||
  active.threadId !== pending.call.threadId || active.turnId !== pending.call.turnId) throw Error('fixture identity')
writeFileSync(join(home,'ids'),JSON.stringify([active.threadId,active.turnId,pending.call.callId]),{flag:'wx'})
if (mode === 'during') await globalThis.g05Settle()
if (mode !== 'before') pending.response.resolve(continuation.response);
if (['before','handoff','recorded','revoked'].includes(mode)) {
  if (['recorded','revoked'].includes(mode)) {
    const persisted = () => {
      if (!existsSync(join(home,'../seen'))) return false
      const root = join(home,'../codex/sessions')
      return existsSync(root) && readdirSync(root,{recursive:true}).some(f =>
        f.endsWith('.jsonl') && f.includes(active.threadId) &&
        readFileSync(join(root,f),'utf8').split(String.fromCharCode(10)).some(line => {
          try {
            const p = JSON.parse(line).payload
            return p?.type === 'function_call_output' && p.call_id === 'wait-1'
          } catch { return false }
        }))
    }
    for (let i=0;i<200 && !persisted();i++) await new Promise(r=>setTimeout(r,25))
    if (!persisted()) throw Error('no durable output')
  }
  active.connection.child.terminate()
  await active.connection.child.waitForExit()
  writeFileSync(join(home,'terminated'),mode,{flag:'wx'})
}
`
const resume = "const resumed = await connection.request('thread/resume',"
const instrumented = source.replace('const names = requestToolNames(', `
  if (process.env.M2_BOOT === '2' && process.env.G05_MODE === 'revoked') {
    const tools = options.tools.filter(tool => tool.name !== 'update_goal')
    if (tools.length !== options.tools.length - 1) throw Error('fixture catalog')
    options = { ...options, tools }
  }
  const names = requestToolNames(`).replace(point,hook).replace(resume,`
  const io = await import('node:fs')
  const ids = JSON.parse(io.readFileSync(process.env.DSH_HOME + '/ids','utf8'))
  const checkpoint = history.checkpoint
  const linked = ids[0] === threadId && checkpoint.sessionId === process.env.M2_SESSION &&
    ids[1] === checkpoint.turnId && (checkpoint.pendingCallId === undefined || ids[2] === checkpoint.pendingCallId)
  io.writeFileSync(process.env.DSH_HOME + '/linked',linked ? (checkpoint.pendingCallId ? 'call' : 'turn') : 'unknown')
  ` + resume)
fs.writeFileSync(adapter,instrumented.replace('active.awaiting = event;', `
  active.awaiting = event;
  if (process.env.G05_MODE === 'early') await globalThis.g05Settle();
`))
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
fs.copyFileSync(new URL('./g05-host.mjs',import.meta.url),join(probe,'index.js'))
const environment = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(SystemRoot|WINDIR|ComSpec|PATHEXT|OS|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS)$/i.test(key))),
  PATH: [root, join(process.env.SystemRoot,'System32'),process.env.SystemRoot].join(';'),
  DSH_HOME:home, HOME:home, USERPROFILE:home, APPDATA:home, LOCALAPPDATA:home,
  CODEX_HOME:join(base,'codex'), TEMP:join(base,'temp'), TMP:join(base,'temp'),
  M2_SESSION:'session-' + randomUUID(), G05_MODE:mode,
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
      const response = await fetch(new URL('/g05',ready.url),{method:'POST',redirect:'error',
        headers:{cookie:ready.authenticationCookie},signal:AbortSignal.timeout(35000)})
      assert.equal(response.status,200)
      const facts = await response.json()
      const receipts = model.observations.map(o => o.receipts)
      if (facts.error) throw Error(facts.step + ': ' + facts.error)
      const marker = fs.readFileSync(join(base,'workspace','job-marker'),'utf8')
      const read = name => fs.existsSync(join(home,name)) ? fs.readFileSync(join(home,name),'utf8') : null
      const terminated = read('terminated')
      const linked = read('linked')
      console.log(JSON.stringify({mode,boot,...facts,receipts,jobWrites:marker.length,terminated,linked}))
      assert.equal(marker,'x')
      const awake = boot>1 || ['early','during'].includes(mode)
      const killed = ['before','handoff','recorded','revoked'].includes(mode)
      const refused = ['before','handoff'].includes(mode)
      assert.equal(terminated,killed ? mode : null)
      assert.equal(facts.matchedCall,true)
      assert.equal(facts.trace.filter(e=>e==='job/settled').length,1)
      assert.equal(facts.trace.filter(e=>e==='turn/start').length,awake ? 2 : 1)
      assert.equal(facts.trace.filter(e=>e==='turn/end:error').length,
        Number(killed)+Number(boot>1 && (refused || mode==='revoked')))
      assert.equal(facts.orphan,boot>1 && refused)
      assert.equal(facts.catalogError,boot>1 && mode==='revoked')
      assert.equal(linked,awake && mode!=='revoked' ? (killed ? 'call' : 'turn') : null)
      assert.deepEqual(receipts,refused ? [0] : !awake || mode==='revoked' ? [0,1] : [0,1,1])
      if (killed && boot===1) assert.equal(facts.prior.activation,'disarmed')
      const pos = e=>facts.trace.indexOf(e)
      if (mode==='early') assert(pos('job/settled')<pos('goal/wait'))
      else if (mode==='during') assert(pos('job/settled')>pos('goal/wait') && pos('job/settled')<pos('turn/end:completed'))
      else assert(pos('job/settled')>pos(killed?'turn/end:error':'turn/end:completed'))
      assert.equal(facts.receiptOK,1)
      assert.equal(facts.settlement,'completed')
      assert.equal(facts.trace.filter(e=>e==='goal/wait').length,1)
      assert.equal(facts.trace.filter(e=>e==='goal/wake').length,Number(awake))
      assert.equal(facts.matched,awake)
      assert.equal(facts.after.roundsStarted,awake?2:1)
      assert.equal(facts.after.activation,'disarmed')
    } finally {
      clearTimeout(timer)
      await host.stop(true)
    }
  }
} finally {
  model.close()
  assert.equal(hash(join(original,'lib/adapter.js')),digest)
}
