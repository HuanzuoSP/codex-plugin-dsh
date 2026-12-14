import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const output = join(root, 'lib')
rmSync(output, { recursive: true, force: true })

const result = spawnSync(process.execPath, [
  join(root, 'node_modules/typescript/bin/tsc'),
  '--project',
  join(root, 'tsconfig.build.json'),
], {
  cwd: root,
  stdio: 'inherit',
})

if (result.error) throw result.error
if (result.status !== 0) process.exit(result.status ?? 1)

function normalizeDeclarationImports(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      normalizeDeclarationImports(path)
    } else if (entry.name.endsWith('.d.ts')) {
      const source = readFileSync(path, 'utf8')
      writeFileSync(path, source.replace(/(['"])(\.{1,2}\/[^'"]+)\.ts\1/g, '$1$2.js$1'))
    }
  }
}

normalizeDeclarationImports(output)

for (const [from, to] of [
  ['index.js', 'index.mjs'],
  ['index.d.ts', 'index.d.mts'],
]) {
  const source = join(output, from)
  if (!existsSync(source)) throw new Error(`Missing TypeScript build output: ${source}`)
  renameSync(source, join(output, to))
}
