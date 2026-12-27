// Create a new desktop profile with no inherited user patches or credentials.
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pluginRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const candidate = realpathSync(process.env.DSH_PLUGIN_CANDIDATE)
const release = process.env.DSH_RELEASE_ROOT && realpathSync(process.env.DSH_RELEASE_ROOT)
if (release) assert.equal(candidate, join(release, 'codex-plugin-dsh'))
else assert.equal(dirname(candidate), realpathSync(join(pluginRoot, '.candidates')))
assert.ok(existsSync(join(candidate, 'lib/index.mjs')))
const cli = process.argv[2] === '--missing-cli'
  ? join(candidate, 'dsh-recovery', 'absent', 'release', 'codex.exe')
  : resolve(process.env.RECOVERY_CODEX_EXE)
if (process.argv[2] === '--missing-cli') assert.ok(!existsSync(cli))
assert.equal(basename(cli), 'codex.exe')
assert.equal(basename(dirname(dirname(dirname(cli)))), 'dsh-recovery')
const msys2Root = realpathSync(process.env.DSH_MSYS_ROOT)
const bashPath = realpathSync(join(msys2Root, 'usr/bin/bash.exe'))
const web = realpathSync(join(process.env.DSH_SEAM_ROOT, 'packages/bundle/web-app'))
const bash = realpathSync(release ? join(release, 'dsh-bash-ucrt64') : process.env.DSH_BASH_ROOT || join(pluginRoot, '../bash-ucrt64'))
const { Config, registerPresets } = await import(pathToFileURL(join(bash, 'presets.js')).href)
const preset = { bashPath, msys2Root, providerManagedCompaction: true }
let definition
await registerPresets({
  get: key => key === 'pluginPackages' ? { packageOf: () => ({ dir: web }) } : undefined,
  effect: () => {},
  agentPresets: { register: row => { definition = row; return () => {} } },
}, Config(preset), 'win32')
assert.equal(definition.id, 'bash-ucrt64')
const rows = JSON.stringify(definition.plugins)
assert.ok(rows.includes('dsh-tool-bash') && !rows.includes('dsh-tool-pwsh') && !rows.includes('dsh-compaction-'))
const base = mkdtempSync(join(tmpdir(), 'dsh-b4-'))
const home = join(base, 'home')
const profile = join(home, 'profiles/desktop')
const modules = join(profile, 'node_modules')
mkdirSync(modules, { recursive: true })
const dependencies = {}
for (const [name, dir] of [['codex-plugin-dsh', candidate], ['dsh-bash-ucrt64', bash]]) {
  symlinkSync(dir, join(modules, name), 'junction')
  dependencies[name] = 'link:' + dir.replaceAll('\\', '/')
}
const probe = join(modules, 'dsh-b4-probe')
mkdirSync(probe)
writeFileSync(join(probe, 'package.json'), JSON.stringify({
  name: 'dsh-b4-probe', version: '1.0.0', type: 'module', exports: './index.js',
  dsh: { bundle: { patch: './bundle.yml' } },
}))
writeFileSync(join(probe, 'bundle.yml'), '- insert:\n    - id: b4-probe\n      name: dsh-b4-probe\n      inject: [webServer, llm, agentPresets, agents, permissionPresets]\n')
copyFileSync(new URL('./desktop-session-probe.mjs', import.meta.url), join(probe, 'index.js'))
const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-desktop-host', ...Object.keys(dependencies), 'dsh-b4-probe']
const write = (name, data) => writeFileSync(join(profile, name), JSON.stringify(data, null, 2) + '\n', { flag: 'wx' })
write('package.json', { name: 'dsh-profile-desktop', private: true, dependencies, dsh: { profile: { bundles } } })
write('cordis.yml', [])
write('cordis.patch.yml', [
  { id: 'agent-default-model', name: '@deepseek-ai/dsh-agent-default-model', config: { provider: 'codex-app-server', model: 'gpt-6.3-astra' } },
  { id: 'agent-preset-registry', name: '@deepseek-ai/dsh-agent-preset-registry', config: { default: definition.id, selectedDefault: definition.id } },
  { id: 'bash-ucrt64-presets', name: 'dsh-bash-ucrt64/presets', config: preset },
  { id: 'codex-app-server-provider', name: 'codex-plugin-dsh', config: { executable: cli, env: { CODEX_HOME: join(base, 'codex') } } },
])
for (const dir of ['codex', 'browser', 'workspace']) mkdirSync(join(base, dir))
console.log(JSON.stringify({ base, home, profile, cliReady: existsSync(cli), preset: definition.id }))
