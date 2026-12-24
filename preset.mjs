// Loaded separately from the model provider. Only the selected preset changes.
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parse } from 'yaml'

export const name = 'codex-preset'
export const inject = ['agentPresets']

function readPatch(text) {
  return parse(text, { customTags: [{
    tag: 'tag:yaml.org,2002:js',
    resolve: expression => ({ __jsExpr: expression }),
  }] }) ?? []
}

export function compose(standard, paths) {
  if (!Array.isArray(standard) || !standard.some(row => row.id === 'persona')) {
    throw new Error('Codex requires a compatible DSH standard preset')
  }
  const plugins = standard.filter(row => row.id !== 'compaction')
  if (paths) {
    const index = plugins.findIndex(row => row.id === 'tool-bash')
    if (index < 0) throw new Error('Missing standard bash tool')
    plugins.splice(index, 1, {
      id: 'codex-msys2-shell', name: 'cordis:group', group: true,
      isolate: { shell: true, terminals: true },
      config: [
        { id: 'codex-msys2-executor', name: 'dsh-bash-ucrt64/executor',
          config: { ...paths, promptSection: true } },
        { id: 'codex-msys2-terminal', name: '@deepseek-ai/dsh-terminal' },
        { id: 'codex-msys2-terminal-pty', name: '@deepseek-ai/dsh-terminal-bash',
          inject: ['shell'], config: {
            backendType: 'shell', shellDialect: 'bash', timeoutMs: 300000,
            shellPath: { __jsExpr: "ctx.get('shell')?.enginePath ?? ''" },
            shellArgs: { __jsExpr: "ctx.get('shell')?.engineArgs ?? []" },
          } },
        { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash' },
      ],
    })
    const pwsh = plugins.findIndex(row => row.id === 'tool-pwsh')
    if (pwsh >= 0) plugins.splice(pwsh, 1)
    const persona = plugins.find(row => row.id === 'persona')
    persona.config = { ...persona.config, prefix: [persona.config?.prefix,
      'Use MSYS2 UCRT64 Bash syntax for shell commands. Pass workspace-relative or native Windows paths to host file tools.'].join('\n') }
  }
  return { id: 'codex', name: 'Codex', order: 6, plugins,
    description: '使用 Codex App Server 管理上下文压缩，保留标准工具。' +
      (paths ? '使用 MSYS2 UCRT64 Bash。' : '使用标准 Shell。') }
}

export async function apply(ctx) {
  const profile = ctx.get('profileContext')
  if (!profile) return
  const manifest = JSON.parse(await readFile(join(profile.dir, 'package.json'), 'utf8'))
  const bundles = manifest.dsh?.profile?.bundles ?? []
  if (!bundles.some(id => /dsh-(web-app|desktop-app|sdk-preset)$/.test(id))) return
  const local = readPatch(await readFile(join(profile.dir, 'cordis.patch.yml'), 'utf8'))
  if (local.some(entry => entry.insert?.some(row =>
    row.name === '@deepseek-ai/dsh-agent-preset' && row.config?.id === 'codex'))) return
  const registry = ctx.agentPresets
  const host = ctx.get('pluginPackages').packageOf('@deepseek-ai/dsh-web-app', registry.ctx.baseUrl)
  const patch = readPatch(await readFile(join(host.dir, 'presets', 'standard.patch.yml'), 'utf8'))
  const standard = patch.flatMap(entry => entry.insert ?? []).find(row =>
    row.name === '@deepseek-ai/dsh-agent-preset' && row.config?.id === 'standard')
  const bash = local.find(row => row.id === 'bash-ucrt64-presets')
  const paths = process.platform === 'win32' && bundles.includes('dsh-bash-ucrt64') &&
    bash && !bash.disabled && bash.config?.bashPath && bash.config?.msys2Root ? bash.config : undefined
  const definition = compose(standard?.config?.plugins, paths)
  try {
    const dispose = await registry.register(definition)
    ctx.effect(() => dispose, 'Codex preset')
  } catch (err) {
    if (err.message !== 'Duplicate agent preset: codex') throw err
  }
}
