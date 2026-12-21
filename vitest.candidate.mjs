import { existsSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

const normalizePath = path => path.replaceAll('\\', '/')

// Require an explicit staged bundle. A missing candidate must never test src or desktop lib.
const selected = process.env.DSH_PLUGIN_CANDIDATE
if (!selected) throw new Error('Set DSH_PLUGIN_CANDIDATE to the staged plugin directory')
const lib = realpathSync(resolve(selected, 'lib'))
if (lib === realpathSync('lib') || !existsSync(resolve(lib, 'index.mjs'))) {
  throw new Error('Expected an isolated plugin build')
}
console.info('Testing plugin from', lib)
export default defineConfig({
  plugins: [{
    name: 'reject-source-fallback',
    enforce: 'pre',
    load(id) {
      const file = normalizePath(id)
      for (const dir of ['src', 'lib']) {
        if (file.startsWith(normalizePath(resolve(dir)) + '/')) {
          throw new Error('Candidate tests tried to load ' + file)
        }
      }
    },
  }],
  resolve: {
    alias: [
      { find: /^\.\.\/src\/index\.ts$/, replacement: normalizePath(resolve(lib, 'index.mjs')) },
      { find: /^\.\.\/src\/(\w[\w-]*)\.ts$/, replacement: normalizePath(lib) + '/$1.js' },
    ],
  },
})
