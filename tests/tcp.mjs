import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from 'node:net'
import { connect } from 'node:tls'
import { createInterface } from 'node:readline'
import { validateTcp, tcpEndpoint } from '../lib/tcp.js'
import { test } from 'node:test'

test('restricts listener and client addresses', () => {
  for (const host of ['0.0.0.0','8.8.8.8','172.32.1.1','localhost'])
    assert.throws(() => validateTcp(host, 7443, tmpdir()))
  assert.deepEqual(tcpEndpoint('10.66.66.1:4500'), {host:'10.66.66.1',port:4500})
  assert.throws(() => tcpEndpoint('0.0.0.0:4500'))
  validateTcp('0.0.0.0', 4500, undefined, true)
  assert.throws(() => validateTcp('0.0.0.0', 65536, undefined, true))
  assert.throws(() => validateTcp('8.8.8.8', 4500, undefined, true))
  validateTcp('192.168.0.5', 7443, tmpdir())
  assert.throws(() => validateTcp('10.0.0.1', 65536, tmpdir()))
})
for (const suffix of ['-tcp','-wg','']) test('Codex TCP bridge ' + (suffix || 'TLS'), { timeout: 30000 }, async t => {
  const plain = Boolean(suffix)
  const cwd = mkdtempSync(join(tmpdir(), 'codex-tcp-'))
  t.after(() => rmSync(cwd, {recursive:true,force:true}))
  if (!plain) {
    const ssl = args => execFileSync('openssl', args.split(' '), {cwd,stdio:'pipe'})
    ssl('req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout ca.key -out ca.pem -days 1 -subj /CN=test-ca -addext basicConstraints=critical,CA:TRUE')
    for (const role of ['server','client']) {
      mkdirSync(join(cwd,role))
      copyFileSync(join(cwd,'ca.pem'),join(cwd,role,'ca.pem'))
      writeFileSync(join(cwd,'ext'),role==='server'?'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth':'extendedKeyUsage=clientAuth')
      ssl('req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout '+role+'/key.pem -out csr -subj /CN='+role)
      ssl('x509 -req -in csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 1 -extfile ext -out '+role+'/cert.pem')
    }
  }
  const host = '127.0.0.1'
  const probe = createServer().listen(0,host)
  await once(probe,'listening')
  const {port} = probe.address()
  probe.close()
  await once(probe,'close')
  const launch = (mode,role,extra=[]) => {
    const child = spawn(process.execPath,[resolve('lib/tcp.js'),mode+suffix,host,String(port),...(plain ? [] : [join(cwd,role)]),...extra])
    t.after(() => child.kill())
    return child
  }
  const server = launch('serve','server',[process.env.CODEX_BIN || 'codex'])
  assert.match(String((await once(server.stderr,'data'))[0]), plain ? /Plain TCP/ : /TLS ready/)
  if (!plain) {
    const invalid = connect({host,port,ca:readFileSync(join(cwd,'ca.pem'))})
    const [error] = await once(invalid,'error')
    assert.match(error.message,/certificate required|reset/i)
  }
  const client = launch('client','client')
  client.stderr.pipe(process.stderr)
  const lines = createInterface({input:client.stdout})[Symbol.asyncIterator]()
  async function request(id, method, params) {
    client.stdin.write(JSON.stringify({id,method,params})+'\n')
    for (;;) {
      const line = await lines.next()
      assert.ok(!line.done, 'connection closed')
      const response = JSON.parse(line.value)
      if (response.id===id) {
        assert.equal(response.error,undefined)
        return response.result
      }
    }
  }
  const init = await request(1,'initialize',{clientInfo:{name:'tcp_test',version:'1.0'}})
  assert.ok(init.userAgent)
  client.stdin.write('{"method":"initialized","params":{}}\n')
  const catalog = await request(2,'model/list',{limit:1})
  assert.ok(Array.isArray(catalog.data))
  client.stdin.end()
  assert.equal((await once(client,'exit'))[0],0)
})
