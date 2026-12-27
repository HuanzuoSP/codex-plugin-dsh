import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { copyFileSync, readFileSync, existsSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

const mode = process.argv[2]
assert(['control', 'approval', 'steer', 'both', 'cross', 'tighten'].includes(mode))
const cross = mode === 'cross' || mode === 'tighten'
const stage = fileURLToPath(new URL('../../scripts/stage-desktop.mjs', import.meta.url))
const { base, profile, home, cliReady } = JSON.parse(execFileSync(process.execPath, [stage], { encoding: 'utf8' }))
assert(cliReady)
assert.equal(dirname(realpathSync(base)), realpathSync(tmpdir()))
assert.match(basename(base), /^dsh-b4-\w{6}$/)
const probe = join(profile, 'node_modules/dsh-b4-probe')
copyFileSync(new URL('cell-desktop-agent.mjs', import.meta.url), join(probe, 'index.js'))
writeFileSync(join(probe, 'bundle.yml'), '- insert:\n    - id: b4-probe\n      name: dsh-b4-probe\n      inject: [webServer, llm, agentPresets, agents, permissionPresets, approval, workspaceRegistry]\n')
const root = process.env.DSH_SEAM_ROOT
const { _electron } = await import(pathToFileURL(join(root, 'node_modules/.pnpm/playwright-core@1.61.1/node_modules/playwright-core/index.mjs')).href)
const executablePath = join(root, 'apps/desktop/.desktop-build/targets/win-x64/unsigned-artifacts/win-unpacked/DeepSeek Harness.exe')
const browser = join(base, 'browser')
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|SystemRoot|WINDIR|ComSpec|PATHEXT|TEMP|TMP|OS|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS)$/i.test(key))),
  DSH_HOME: home, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
  CODEX_HOME: join(base, 'codex'), DSH_CELL_CASE: mode, GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0',
}
let n = 0, cell
const facts = { mode, stage: basename(base), user: false, notice: false, matched: false, key: false }
const server = createServer(async (req, res) => {
  if (!req.url.endsWith('/responses') || n > 6) return res.writeHead(404).end()
  let body = ''
  for await (const chunk of req) body += chunk
  const input = JSON.parse(body).input
  const output = JSON.stringify(input.find(i => i.call_id === 'p' + (n - 1) && i.output !== undefined)?.output ?? '')
  facts.user ||= JSON.stringify(input).includes('additional-cell-message')
  facts.notice ||= JSON.stringify(input).includes('The user changed the approval policy from')
  const exec = code => ({ type: 'custom_tool_call', namespace: 'functions', name: 'exec', input: code })
  const message = (text, phase) => ({ type:'message', role:'assistant', phase, content:[{type:'output_text',text}] })
  let item
  if (cross && n >= 3) {
    if (n === 3) item = message('phase-one','final_answer')
    if (n === 4) item = exec('text(load("marker") ?? "absent")')
    if (n === 5) {
      facts.key = output.includes('saved')
      if (mode === 'tighten') {
        item = exec('text(await tools.dsh__bash({command:"if printf x >>denial-marker; then echo WROTE; else echo DENIED; fi",description:"Check restricted workspace write denial"}))')
      } else if (facts.key && cell) {
        item = { type:'function_call', namespace:'functions', name:'wait', arguments:JSON.stringify({cell_id:cell, yield_time_ms:6000}) }
      } else item = message('final-check','final_answer')
    }
    if (n === 6) {
      facts.matched = output.includes('cell-returned')
      facts.denied = mode === 'tighten' && output.includes('DENIED') && existsSync(join(base,'workspace/denial-marker')) && readFileSync(join(base,'workspace/denial-marker'),'utf8') === 'x'
      item = message('final-check','final_answer')
    }
  } else switch (n) {
    case 0: item = exec('store("marker","saved")'); break
    case 1: item = exec('// @exec: {"yield_time_ms":1}\nawait new Promise(r=>setTimeout(r,3000)); text("cell-returned")'); break
    case 2:
      cell = output.match(/cell ID (\d+)/)?.[1]
      item = exec('text(await tools.dsh__bash({command:"' + (mode === 'tighten' ? 'printf x >>denial-marker && ' : '') + 'echo desktop-check-ok",description:"Check isolated workspace read access"}))')
      break
    case 3: item = { type:'function_call', namespace:'functions', name:'wait', arguments:JSON.stringify({cell_id:cell, yield_time_ms:6000}) }; break
    case 4: facts.matched = output.includes('cell-returned'); item = exec('text(load("marker") ?? "absent")'); break
    default: facts.key = output.includes('saved'); item = message('final-check','final_answer')
  }
  if (item.type !== 'message') item.call_id = 'p' + n
  item.id = 'i' + n
  const items = n === 2 ? [{ ...message('progress-check','commentary'), id:'progress' }, item] : [item]
  const id = 'r' + n++
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  for (const event of [
    { type: 'response.created', response: { id } },
    ...items.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item })),
    { type: 'response.completed', response: { id, status: 'completed', output: items } },
  ]) res.write('data: ' + JSON.stringify(event) + '\n\n')
  res.end()
})
server.listen(0,'127.0.0.1')
await once(server, 'listening')
server.unref()
writeFileSync(join(base,'codex/config.toml'), 'model_catalog_json = ' + JSON.stringify(process.env.WIRE_MODEL_CATALOG) +
  '\nmodel_provider="probe"\n[model_providers.probe]\nname="probe"\nbase_url="http://127.0.0.1:' +
  server.address().port + '/v1"\nwire_api="responses"\nrequest_max_retries=0\nstream_max_retries=0\n', { flag:'wx' })
const app = await _electron.launch({ executablePath, cwd:base, args:['--user-data-dir=' + browser], env, timeout:45000 })
try {
  assert.equal(await app.evaluate(({app}) => app.getPath('userData')), browser)
  const page = await app.firstWindow()
  let result
  for (let i=0; i<30; i++) {
    result = await app.evaluate(async ({net}) => {
    const res = await net.fetch('dsh-app://app/cell-test',{method:'POST',signal:AbortSignal.timeout(60000)})
    return res.ok ? res.json() : {status:res.status}
  })
    if (result.status !== 503) break
    await page.waitForTimeout(1000)
  }
  await page.waitForTimeout(600)
  await page.reload()
  await page.getByText("desktop cell experiment",{exact:true}).first().click({timeout:8000})
  await page.getByText("final-check",{exact:true}).first().waitFor({timeout:7000})
  await page.waitForTimeout(800)
  for (const header of await page.locator("[data-turn-process],[data-process-activity]").all()) {
    if (await header.isVisible() && await header.getAttribute("aria-expanded")==="false") await header.click()
  }
  const body = await page.locator("body").innerText()
  const pos = ['progress-check','Check isolated workspace','final-check'].map(s => body.indexOf(s))
  facts.ordered = pos[0] >= 0 && pos[0] < pos[1] && pos[1] < pos[2]
  facts.unique = ['progress-check','final-check'].every(s => body.split(s).length === 2)
  console.log(JSON.stringify({ ...facts, n, ...result }))
  assert(facts.ordered && facts.unique)
  assert.equal(result.turns, cross ? 2 : 1)
  assert.equal(result.outcome, 'completed')
  assert.equal(facts.notice, result.switched)
  assert.equal(facts.user, result.steered)
  assert.equal(result.triggered, true)
  assert.equal(result.steered, ['both','steer'].includes(mode))
  assert.equal(result.switched, ['both','approval'].includes(mode))
  assert(result.toolOK)
  if (mode === 'tighten') assert(facts.denied)
  else assert(facts.key && facts.matched)
  assert.deepEqual(result.blocks, ['progress-check','final-check'])
} finally { await app.close(); server.close() }
