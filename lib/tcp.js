/** Private IPv4 JSONL bridge. Each socket owns one App Server. */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isIPv4, connect as connectTcp, createServer as serveTcp } from 'node:net';
import { networkInterfaces } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { connect, createServer } from 'node:tls';
import { fileURLToPath } from 'node:url';
function privateAddress(host) {
    return isIPv4(host) && /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host);
}
export function validateTcp(host, port, dir, listener = false) {
    if (!(listener && host === '0.0.0.0') && !privateAddress(host))
        throw new Error('Expected a private or loopback IPv4 address (0.0.0.0 is listener-only)');
    if (!Number.isInteger(port) || port < 1 || port > 65535)
        throw new Error('Invalid tcpPort');
    if (dir !== undefined && !isAbsolute(dir))
        throw new Error('tcpCertDir must be an absolute path');
}
export function tcpEndpoint(address) {
    const match = /^([0-9.]+):([0-9]{1,5})$/.exec(address);
    if (!match?.[1])
        throw new Error('Expected tcpRemote IPv4:port');
    const host = match[1];
    const port = Number(match[2]);
    validateTcp(host, port, undefined);
    return { host, port };
}
function run() {
    const [command, host = '', rawPort, arg = '', binary = 'codex'] = process.argv.slice(2);
    const mode = command === 'serve-wg' ? 'serve-tcp' : command === 'client-wg' ? 'client-tcp' : command;
    const port = Number(rawPort);
    const plain = mode === 'serve-tcp' || mode === 'client-tcp';
    const dir = plain ? undefined : arg;
    const executable = plain ? arg || 'codex' : binary;
    validateTcp(host, port, dir, mode === 'serve-tcp' || mode === 'serve');
    const options = dir === undefined ? undefined : {
        ca: readFileSync(join(dir, 'ca.pem')),
        cert: readFileSync(join(dir, 'cert.pem')),
        key: readFileSync(join(dir, 'key.pem')),
        minVersion: 'TLSv1.3',
        rejectUnauthorized: true,
    };
    if (mode === 'client' || mode === 'client-tcp') {
        const socket = !options ? connectTcp({ host, port }) : connect({ ...options, host, port });
        const timer = setTimeout(() => socket.destroy(new Error('TCP handshake timed out')), 10000);
        socket.setKeepAlive(true, 30000);
        socket.once(plain ? 'connect' : 'secureConnect', () => {
            clearTimeout(timer);
            process.stdin.pipe(socket);
            socket.pipe(process.stdout, { end: false });
        });
        socket.on('error', error => { console.error(error.message); process.exitCode = 1; });
        socket.once('close', () => {
            clearTimeout(timer);
            process.stdin.destroy();
        });
        return;
    }
    if (mode !== 'serve' && mode !== 'serve-tcp')
        throw new Error('Expected serve, client, serve-tcp or client-tcp');
    const handle = (socket) => {
        socket.setKeepAlive(true, 30000);
        const child = spawn(executable, ['app-server'], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
        child.on('error', error => { console.error(error.message); socket.destroy(); });
        child.stdin.on('error', () => socket.destroy());
        child.stdout.on('error', () => socket.destroy());
        socket.on('error', () => socket.destroy());
        socket.once('close', () => {
            if (child.exitCode === null && child.signalCode === null)
                child.kill();
        });
        child.once('close', () => socket.end());
        socket.pipe(child.stdin);
        child.stdout.pipe(socket);
    };
    const server = options
        ? createServer({ ...options, requestCert: true, handshakeTimeout: 10000 }, handle)
        : serveTcp(handle);
    const label = plain ? 'Plain TCP (external access control required)' : 'Codex TLS';
    server.listen(port, host, () => {
        console.error(label + ' ready on ' + host + ':' + port);
        if (!plain)
            return;
        const addresses = host === '0.0.0.0'
            ? Object.values(networkInterfaces()).flatMap(entries => entries ?? [])
                .filter(entry => !entry.internal && privateAddress(entry.address)).map(entry => entry.address)
            : [host];
        for (const ip of new Set(addresses))
            console.error(`客户端配置: tcpRemote: '${ip}:${port}'`);
        if (!addresses.length)
            console.error('未找到内网 IPv4 地址，请检查网卡配置。');
    });
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
    run();
