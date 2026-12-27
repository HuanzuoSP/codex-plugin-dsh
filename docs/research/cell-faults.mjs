// Synthetic loopback only. Faults target handles created by this process.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import LocalRuntime from '@deepseek-ai/dsh-subprocess-local'
import { BlockAssembler, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { CodexAppServerAdapter as Stable, CODEX_APP_SERVER_PROVIDER as provider } from '../../lib/adapter.js'

const { DSH_PLUGIN_CANDIDATE, RECOVERY_CODEX_EXE, WIRE_MODEL_CATALOG } = process.env
const { CodexAppServerAdapter: Candidate } = await import(pathToFileURL(resolve(DSH_PLUGIN_CANDIDATE,'lib/adapter.js')))
const late = process.argv[2] === '--late'
const model = 'gpt-6.2-astra'
const user = text => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const root = await mkdtemp(join(tmpdir(), 'dsh-cell-fault-'))
const states = new Map(['left','right'].map(id => {
  const messages = [user('probe-session-' + id)]
  const cwd = join(root,id)
  return [id, { id, cwd, messages, n: 0, token: randomUUID(), outputs: [], children: [],
    session: { header: { id, cwd }, deriveMessages: () => messages } }]
}))
const pair = [...states.values()]
const ctx = new Context()
const adapters = []
const active = new Set()
let failed
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.url, '/v1/responses')
    let body = ''
    for await (const chunk of req) body += chunk
    const input = JSON.parse(body).input
    const owners = pair.filter(s => JSON.stringify(input).includes('probe-session-' + s.id))
    assert.equal(owners.length, 1)
    const s = owners[0]
    const n = s.n++
    const id = s.id + n
    const code = input => ({ type: 'custom_tool_call', namespace: 'functions', name: 'exec', input, call_id: 'p'+n })
    const output = input.find(i => i.call_id === 'p'+(n-1) && i.output !== undefined)?.output
    if (n === 4 || n === 6 || n === 10) s.outputs.push(JSON.stringify(output ?? ''))
    const end = { type:'message', role:'assistant', content:[{type:'output_text',text:'complete'}] }
    if (late && n === 8) s.cell = JSON.stringify(output)?.match(/cell ID (\d+)/)?.[1]
    if (late && n === 11) s.result = JSON.stringify(output)
    const item = late && n === 7 ? code('// @exec: {"yield_time_ms":1}\nawait new Promise(r=>setTimeout(r,1200)); try {text(await tools.dsh__record({}))} catch {text("late-rejected")}')
      : late && n === 10 && s.cell && JSON.stringify(output)?.includes(s.token)
        ? { type:'function_call', namespace:'functions', name:'wait', arguments:JSON.stringify({ cell_id:s.cell, yield_time_ms:4000 }), call_id:'p10' }
      : n === 0 ? code('store("session","'+s.token+'")')
      : n === 1 ? code('text(await tools.dsh__record({}))')
      : n === 3 || n === 5 || n === 9 ? code('text(load("session") ?? "absent")')
      : n === 7 ? code('text(await tools.dsh__record({}))') : end
    item.id = 'item'+id
    res.writeHead(200, { 'Content-Type':'text/event-stream' })
    for (const event of [
      {type:'response.created',response:{id}},
      {type:'response.output_item.done',output_index:0,item},
      {type:'response.completed',response:{id,status:'completed',output:[item]}},
    ]) res.write('data: '+JSON.stringify(event)+'\n\n')
    res.end()
  } catch (error) { failed = error; res.writeHead(400).end() }
})
async function step(adapter, s, signal) {
  const asm = new BlockAssembler()
  for await (const chunk of adapter.stream({
    provider, model, sessionId:s.id, messages:[...s.messages], system:'Isolated probe', signal,
    tools:[{name:'record',description:'Synthetic marker',parameters:{type:'object',properties:{}}}],
  })) asm.push(chunk)
  s.messages.push(asm.message({provider,model,replayState:asm.replayState}))
  return asm
}
async function until(predicate) {
  for (let i=0; i<200 && !predicate(); i++) await delay(30)
  assert(predicate(), 'cleanup deadline exceeded')
}
try {
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  await writeFile(join(root,'config.toml'),'model_catalog_json = '+JSON.stringify(WIRE_MODEL_CATALOG)+
    '\nmodel_provider="probe"\n[model_providers.probe]\nname="probe"\nbase_url="http://127.0.0.1:'+
    server.address().port+'/v1"\nwire_api="responses"\nrequest_max_retries=0\nstream_max_retries=0\n')
  await ctx.plugin(LocalRuntime)
  const runtime = ctx.subprocess
  const host = {
    agents:{get:id=>({id})}, sessions:{get:id=>states.get(id).session},
    subprocess:{
      resolveExecutable:(...args)=>runtime.resolveExecutable(...args),
      spawn:opts=>{
        const s = pair.find(s=>s.cwd===opts.cwd)
        assert(s)
        const child = runtime.spawn(opts)
        s.children.push(child)
        active.add(child)
        child.done.then(()=>active.delete(child),()=>active.delete(child))
        return child
      },
    },
  }
  function create(Adapter) {
    const adapter = new Adapter(host,{
      executable:RECOVERY_CODEX_EXE, env:{CODEX_HOME:root,GIT_ALLOW_PROTOCOL:'file'}, modelCacheMs:0,
      catalogTimeoutMs:10000,turnTimeoutMs:15000,disposeGraceMs:1500,stderrMaxBytes:1024,modelPageSize:100,reuseIdleMs:30000,
    })
    adapters.push(adapter)
    return adapter
  }
  const candidate = create(Candidate)
  await Promise.all(pair.map(async s=>{
    await mkdir(s.cwd)
    const first = await step(candidate,s)
    const call = first.blocks().find(b=>b.type==='tool-call')
    assert.equal(call?.name,'record')
    await appendFile(join(s.cwd,'marker'),s.token)
    s.messages.push(createToolResultMessage({callId:call.id,content:[{type:'text',text:'ok'}],isError:false}))
    assert.equal((await step(candidate,s)).finish.kind,'stop')
  }))
  assert.equal(active.size,2)
  await Promise.all(pair.map(async s=>{
    s.messages.push(user('check own marker'))
    assert.equal((await step(candidate,s)).finish.kind,'stop')
    assert(s.outputs[0].includes(s.token))
    assert.equal(s.children.length,1)
  }))
  const [left,right] = pair
  left.children[0].terminate()
  await until(()=>active.size===1 && candidate.connections.size===1)
  right.messages.push(user('second check'))
  left.messages.push(user('recover from disconnect'))
  await Promise.all(pair.map(async s=>{
    assert.equal((await step(candidate,s)).finish.kind,'stop')
    assert(s.outputs[1].includes(s===left?'absent':s.token))
  }))
  assert.equal(left.children.length,2)
  assert.equal(right.children.length,1)
  if (late) {
    right.messages.push(user('background check'))
    assert.equal((await step(candidate,right)).finish.kind,'stop')
    assert(right.cell)
    await delay(1800)
    right.messages.push(user('read background status'))
    assert.equal((await step(candidate,right)).finish.kind,'stop')
    assert.equal(right.children.length,1)
    const status = right.result?.includes('dynamic tool request failed') ? 'failure-text'
      : right.result?.includes('late-rejected') ? 'rejected' : 'unknown'
    assert.equal(await readFile(join(right.cwd,'marker'),'utf8'),right.token)
    await candidate.dispose()
    await until(()=>active.size===0)
    console.log(JSON.stringify({late:status,active:active.size}))
    assert(['failure-text','rejected'].includes(status))
  } else {
    const signal = new AbortController()
    left.messages.push(user('pause before execution'))
    assert.equal((await step(candidate,left,signal.signal)).finish.kind,'tool-calls')
    signal.abort()
    await until(()=>active.size===1 && candidate.connections.size===1)
    await candidate.dispose()
    await until(()=>active.size===0)
    const stable = create(Stable)
    right.n = 9
    const thread = right.messages.at(-1).source.replayState.response.threadId
    assert(thread)
    right.messages.push(user('check rollback'))
    assert.equal((await step(stable,right)).finish.kind,'stop')
    assert.equal(right.messages.at(-1).source.replayState.response.threadId,thread)
    assert(right.outputs[2].includes('absent'))
    assert.equal(right.children.length,2)
    for (const s of pair) assert.equal(await readFile(join(s.cwd,'marker'),'utf8'),s.token)
    await until(()=>active.size===0)
    console.log(JSON.stringify({parallel:2, writes:[1,1], idleDisconnect:true, pendingAbort:true, rollback:true, active:active.size}))
  }
} catch (error) { throw failed ?? error } finally {
  await Promise.allSettled(adapters.map(a=>a.dispose()))
  server.close()
  server.closeAllConnections()
  await ctx.fiber.dispose()
  assert.equal(dirname(root),tmpdir())
  await rm(root,{recursive:true,force:true,maxRetries:3})
}
