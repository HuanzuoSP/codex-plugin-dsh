/** Owned Codex App Server process and JSONL connection. */
import { Writable } from 'node:stream';
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol';
import { object, thrown } from "./validation.js";
class NotificationQueue {
    values = [];
    waiters = [];
    terminal;
    push(value) {
        if (this.terminal !== undefined)
            return;
        const waiter = this.waiters.shift();
        if (waiter === undefined)
            this.values.push(value);
        else
            waiter.resolve({ done: false, value });
    }
    end() {
        this.settle({});
    }
    fail(error) {
        this.settle({ error });
    }
    settle(terminal) {
        if (this.terminal !== undefined)
            return;
        this.terminal = terminal;
        for (const waiter of this.waiters.splice(0)) {
            if (terminal.error === undefined)
                waiter.resolve({ done: true, value: undefined });
            else
                waiter.reject(terminal.error);
        }
    }
    [Symbol.asyncIterator]() {
        return {
            next: () => {
                const value = this.values.shift();
                if (value !== undefined)
                    return Promise.resolve({ done: false, value });
                if (this.terminal?.error !== undefined)
                    return Promise.reject(this.terminal.error);
                if (this.terminal !== undefined)
                    return Promise.resolve({ done: true, value: undefined });
                const waiter = Promise.withResolvers();
                this.waiters.push(waiter);
                return waiter.promise;
            },
        };
    }
}
/** One initialized or initializing App Server child. */
export class CodexAppServerConnection {
    child;
    observer;
    onClosed;
    transport;
    queue = new NotificationQueue();
    stopped = Promise.withResolvers();
    closing;
    failure;
    onPipeError = (error) => this.fail(error);
    onPipeClosed = () => this.fail(new Error('codex-plugin-dsh: App Server pipe closed'));
    constructor(child, requestHandler, observer, onClosed) {
        this.child = child;
        this.observer = observer;
        this.onClosed = onClosed;
        if (child.stdout === undefined || child.stdin === undefined) {
            throw new Error('codex-plugin-dsh: App Server subprocess requires piped stdin and stdout');
        }
        const stdin = child.stdin;
        // Older SDKs can still serialize a reply after transport.close(). Keep the
        // write barrier alive for those handlers, but detach it from the child.
        const output = new Writable({
            write: (chunk, _encoding, done) => {
                if (this.closing)
                    return done();
                if (!stdin.writable || stdin.destroyed || stdin.writableEnded) {
                    this.onPipeClosed();
                    return done();
                }
                try {
                    stdin.write(chunk, done);
                }
                catch (error) {
                    done(thrown(error));
                }
            },
        });
        output.on('error', this.onPipeError);
        for (const pipe of [stdin, child.stdout]) {
            pipe.on('error', this.onPipeError);
            pipe.once('close', () => {
                pipe.off('error', this.onPipeError);
                this.onPipeClosed();
            });
        }
        stdin.once('finish', this.onPipeClosed);
        this.transport = new JsonRpcLineTransport(child.stdout, output);
        child.stdout.once('end', this.onPipeClosed);
        this.transport.onRequest(requestHandler);
        this.transport.onNotification((method, params) => {
            const notification = { method, params };
            if (this.observer === undefined)
                this.queue.push(notification);
            else
                this.observer.notification(notification);
        });
        void child.done.then(outcome => {
            if (this.closing)
                return;
            const error = new Error(`codex-plugin-dsh: App Server exited unexpectedly (code ${String(outcome.exitCode)}, signal ${String(outcome.signal)})${this.stderrSuffix()}`);
            this.fail(error);
        }, error => {
            this.fail(thrown(error));
        });
    }
    /** Attach protocol listeners and perform the required initialize handshake. */
    async initialize(signal) {
        signal.throwIfAborted();
        if (this.closing)
            throw this.failure ?? new Error('codex-plugin-dsh: connection closed');
        const abort = () => this.fail(thrown(signal.reason));
        signal.addEventListener('abort', abort, { once: true });
        try {
            await this.handshake(signal);
        }
        finally {
            signal.removeEventListener('abort', abort);
        }
    }
    async handshake(signal) {
        this.transport.start();
        await this.request('initialize', {
            clientInfo: {
                name: 'codex-plugin-dsh',
                title: 'Codex Plugin for DeepSeek Harness',
                version: '0.1.0',
            },
            capabilities: {
                experimentalApi: true,
                requiredHumanApproval: true,
            },
        }, signal);
        signal.throwIfAborted();
        if (this.closing)
            throw this.failure ?? new Error('codex-plugin-dsh: connection closed');
        this.transport.notify('initialized', {});
        await Promise.race([
            this.transport.flush(),
            this.stopped.promise.then(() => { throw this.failure ?? new Error('codex-plugin-dsh: connection closed'); }),
        ]);
    }
    /** Send one typed-by-caller App Server request. */
    async request(method, params, signal) {
        try {
            return object(await this.transport.request(method, params, signal), `${method} response`);
        }
        catch (error) {
            throw this.failure ?? await this.transportFailure(error);
        }
    }
    /** Send a best-effort interrupt for an active turn. */
    interrupt(threadId, turnId) {
        if (this.closing)
            return;
        void this.transport.request('turn/interrupt', { threadId, turnId }).catch(() => { });
    }
    /** Notifications emitted by this single-operation connection. */
    notifications() {
        return this.queue;
    }
    /** Terminate the managed process tree and wait until it is gone. Idempotent. */
    close() {
        if (this.closing)
            return this.closing;
        const closed = Promise.withResolvers();
        this.closing = closed.promise;
        void this.shutdown().then(closed.resolve, closed.reject);
        return closed.promise;
    }
    fail(error) {
        if (this.closing)
            return;
        this.failure = error;
        this.queue.fail(error);
        const closing = this.close();
        this.observer?.failure(error);
        void closing.catch(failure => console.error('codex-plugin-dsh: cleanup failed', failure));
    }
    async shutdown() {
        this.stopped.resolve();
        this.queue.end();
        this.transport.close();
        const { stdin } = this.child;
        try {
            if (stdin?.writable)
                stdin.end();
        }
        catch (error) {
            this.failure ??= thrown(error);
        }
        try {
            this.child.terminate();
            await this.child.waitForExit();
            await this.child.done.catch(() => { });
        }
        finally {
            stdin?.off('finish', this.onPipeClosed);
            this.child.stdout?.off('end', this.onPipeClosed);
            this.onClosed?.();
        }
    }
    stderrSuffix() {
        const read = this.child.collected.stderr?.readFrom(0);
        const text = read?.text.trim();
        return text === undefined || text.length === 0 ? '' : `: ${text}`;
    }
    async transportFailure(error) {
        const failure = thrown(error);
        if (!failure.message.toLowerCase().includes('json-rpc input closed'))
            return failure;
        const outcome = await new Promise((resolve) => {
            const timer = setTimeout(() => resolve(undefined), 250);
            void this.child.done.then(value => { clearTimeout(timer); resolve(value); }, () => { clearTimeout(timer); resolve(undefined); });
        });
        const exit = outcome === undefined
            ? ''
            : `; process exited with code ${String(outcome.exitCode)} and signal ${String(outcome.signal)}`;
        return new Error(`${failure.message}${exit}${this.stderrSuffix()}`);
    }
}
