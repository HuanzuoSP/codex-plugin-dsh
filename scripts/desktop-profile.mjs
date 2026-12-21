// Prepare the three profile files in memory. Do not serialize the YAML:
// local profiles can contain custom !!js tags and private provider settings.
import assert from 'node:assert/strict'
import { readFileSync, realpathSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'

function once(text, before, after) {
  const parts = text.split(before)
  assert.equal(parts.length, 2, 'expected one matching profile entry')
  return parts.join(after)
}

export function planProfile(profile, cli, plugin, bash) {
  const read = file => readFileSync(join(profile, file), 'utf8')
  let patch = read('cordis.patch.yml')
  let manifest = read('package.json')
  let lock = read('pnpm-lock.yaml')
  const links = []
  for (const [name, destination] of [['codex-plugin-dsh', plugin], ['dsh-bash-ucrt64', bash]]) {
    const link = join(profile, 'node_modules', name)
    const old = realpathSync(link)
    const target = realpathSync(destination)
    assert.equal(JSON.parse(readFileSync(join(target, 'package.json'), 'utf8')).name, name)
    const dependency = JSON.parse(manifest).dependencies[name]
    assert.ok(dependency.startsWith('link:'))
    assert.equal(realpathSync(resolve(profile, dependency.slice(5))), old)
    const portable = path => path.replaceAll(sep, '/')
    const next = 'link:' + portable(target)
    manifest = once(manifest, JSON.stringify(dependency), JSON.stringify(next))
    lock = once(lock, 'specifier: ' + dependency, 'specifier: ' + next)
    const version = dir => 'version: link:' + portable(relative(profile, dir))
    lock = once(lock, version(old), version(target))
    links.push({ link, old, target })
  }
  const executable = realpathSync(cli)
  assert.ok(!/['\r\n]/.test(executable))
  const line = patch.match(/^    executable: '([^'\r\n]+[\\/]codex\.exe)'\r?$/m)
  assert.ok(line, 'missing original CLI')
  const previous = realpathSync(line[1])
  assert.notEqual(previous, executable)
  patch = once(patch, line[1], executable)
  const registry = patch.match(/^    default: standard\r?\n    selectedDefault: codex\r?\n/m)?.[0]
  if (registry) {
    patch = once(patch, registry, registry.replace('standard', 'bash-ucrt64').replace('codex', 'bash-ucrt64'))
  } else {
    assert.match(patch, /^    default: bash-ucrt64\r?\n    selectedDefault: bash-ucrt64\r?$/m)
  }
  const preset = patch.match(/^- id: bash-ucrt64-presets\r?\n  name: dsh-bash-ucrt64\/presets\r?\n  config:(\r?\n)/m)?.[0]
  assert.ok(preset)
  const nl = preset.endsWith('\r\n') ? '\r\n' : '\n'
  const section = patch.slice(patch.indexOf(preset) + preset.length).split(/^- /m)[0]
  const compaction = section.match(/^    providerManagedCompaction:.*$/gm) ?? []
  if (!compaction.length) patch = once(patch, preset, preset + '    providerManagedCompaction: true' + nl)
  else assert.deepEqual(compaction, ['    providerManagedCompaction: true'])
  return { previous, executable, links, files: {
    'package.json': manifest, 'pnpm-lock.yaml': lock, 'cordis.patch.yml': patch,
  } }
}
