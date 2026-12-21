import assert from 'node:assert/strict'
import test from 'node:test'
import { classify, offlineEnv } from '../scripts/compat.mjs'

test('tracks the six CLI surfaces including overlapping paths', () => {
  const paths = [
    'codex-rs/core/src/thread_manager.rs',
    'codex-rs/core/src/session/session.rs',
    'codex-rs/core/src/tools/spec_plan.rs',
    'codex-rs/app-server-protocol/src/protocol/v2/thread.rs',
    'codex-rs/rollout/src/recorder.rs',
    'codex-rs/code-mode-host/src/lib.rs',
    'codex-rs/core/src/tools/code_mode.rs',
    'other/core/src/session.rs',
  ]
  assert.deepEqual(classify(paths), {
    ThreadManager: [paths[0]], Session: [paths[1]], tools: [paths[2], paths[6]],
    appServer: [paths[3]], rollout: [paths[4]], codeMode: [paths[5], paths[6]],
  })
})

test('does not inherit live test flags, credentials or candidate selection', () => {
  const env = { Path: 'bin', TEMP: 'tmp' }
  const unsafe = ['RUN_CODEX_LIVE', 'run_codex_wire', 'WIRE_MODEL', 'wire_expect_legacy',
    'DSH_PLUGIN_CANDIDATE', 'CODEX_HOME', 'OPENAI_API_KEY', 'NODE_OPTIONS', 'VITEST']
  assert.deepEqual(offlineEnv({ ...env, ...Object.fromEntries(unsafe.map(key => [key, '1'])) }), env)
})
