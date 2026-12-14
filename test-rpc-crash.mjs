import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const target = process.argv[2]
  ? pathToFileURL(process.argv[2]).href
  : import.meta.resolve('@deepseek-ai/dsh-sdk-protocol')
console.log('Testing', target)
const { JsonRpcLineTransport } = await import(target)

for (const reject of [true, false]) {
  const input = new PassThrough()
  const output = new PassThrough()
  const transport = new JsonRpcLineTransport(input, output)
  const gate = Promise.withResolvers()
  let entered = false
  let completed = false
  transport.onRequest(async () => {
    entered = true
    await gate.promise
    completed = true
    if (reject) throw new Error('Simulated handler failure')
    return 'late result'
  })
  transport.start()
  input.write('{"jsonrpc":"2.0","id":1,"method":"slow"}\n')
  await setImmediate()
  assert.ok(entered, 'Request did not reach the handler')
  transport.close()
  output.end()
  gate.resolve()
  await setImmediate()
  assert.ok(completed)
  assert.equal(output.errored, null)
  assert.equal(output.readableLength, 0)
  console.log('PASS', reject ? 'late error' : 'late result')
}
