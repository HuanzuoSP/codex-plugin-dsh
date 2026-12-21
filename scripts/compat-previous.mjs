// Test the previous bundle with the contracts shipped at its own revision.
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import config from '../vitest.candidate.mjs'

const revision = process.env.COMPAT_PREVIOUS_REVISION
if (!/^[0-9a-f]{40}$/.test(revision)) throw new Error('Expected previous plugin commit ID')
const contracts = new Map(['tests/wire-recovery.spec.ts', 'tests/policy-rpc.spec.mjs'].map(file => [
  resolve(file).replaceAll('\\', '/'),
  execFileSync('git', ['show', revision + ':' + file], { encoding: 'utf8' }),
]))

config.plugins.unshift({
  name: 'previous-contracts',
  enforce: 'pre',
  load(id) {
    return contracts.get(id.replaceAll('\\', '/'))
  },
})
export default config
