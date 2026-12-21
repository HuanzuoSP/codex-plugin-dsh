// Run in a fresh temporary workspace. Never grant the repository a write SID.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { assertPatchedRuntime, ucrt64Env } from '../../bash-ucrt64/index.js'
import { provider } from '../../bash-ucrt64/msys2-namespace.mjs'

assert.equal(process.platform, 'win32')
const acl = resolve(process.env.DSH_SEAM_ROOT, 'packages/sandbox/sandbox-windows-acl/lib/index.js')
const { AclSandbox, workspaceWriteSid } = await import(pathToFileURL(acl).href)
const root = resolve(process.env.DSH_MSYS_ROOT)
const command = join(root, 'usr', 'bin', 'bash.exe')
assertPatchedRuntime(root)
const parent = mkdtempSync(join(tmpdir(), 'dsh-acl-probe-'))
const cwd = join(parent, 'workspace')
mkdirSync(cwd)
try {
  for (const mode of ['read-only', 'workspace-write', 'read-only']) {
    const writable = mode === 'workspace-write'
    const sandbox = new AclSandbox({
      mode, tempDir: null, privateNamespace: provider,
      writableDirs: writable ? [cwd] : [],
      ...(writable ? { writeSid: workspaceWriteSid(cwd) } : {}),
    })
    try {
      await sandbox.init()
      const child = sandbox.spawn({
        command, cwd, stdio: 'pipe', env: ucrt64Env(root, process.env.PATH),
        args: ['-c', [
          'printf "%s\\n" "$MSYSTEM" "$DSH_MSYS2_PRIVATE_NAMESPACE"',
          'pwd -W',
          'cygpath -w /usr/bin/bash.exe',
          'if printf x >>marker; then echo wrote; else echo denied; fi',
          'if printf x >>../outside; then exit 9; fi',
        ].join('\n')],
      })
      const result = await child.wait()
      assert.equal(result.exitCode, 0, result.stderr.toString())
      const [system, namespace, directory, executable, action] = result.stdout.toString().trim().split(/\r?\n/)
      assert.equal(system, 'UCRT64')
      assert.equal(namespace, '1')
      assert.equal(resolve(directory).toLowerCase(), cwd.toLowerCase())
      assert.equal(resolve(executable).toLowerCase(), command.toLowerCase())
      assert.equal(action, writable ? 'wrote' : 'denied')
      assert.equal(existsSync(join(parent, 'outside')), false)
      console.log({ mode, system, executable, action, cwdVerified: true })
    } finally {
      sandbox.dispose()
    }
  }
  assert.equal(readFileSync(join(cwd, 'marker'), 'utf8'), 'x')
} finally {
  assert.equal(dirname(parent), tmpdir())
  rmSync(parent, { recursive: true, force: true })
}
