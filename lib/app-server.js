/** Owned Codex App Server process and JSONL connection. */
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
    transport;
    queue = new NotificationQueue();
    closing = false;
    constructor(child, requestHandler, observer) {
        this.child = child;
        this.observer = observer;
        if (child.stdout === undefined || child.stdin === undefined) {
            throw new Error('codex-plugin-dsh: App Server subprocess requires piped stdin and stdout');
        }
        this.transport = new JsonRpcLineTransport(child.stdout, child.stdin);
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
            if (this.observer === undefined)
                this.queue.fail(error);
            else
                this.observer.failure(error);
        }, error => {
            if (this.closing)
                return;
            const failure = thrown(error);
            if (this.observer === undefined)
                this.queue.fail(failure);
            else
                this.observer.failure(failure);
        });
    }
    /** Attach protocol listeners and perform the required initialize handshake. */
    async initialize(signal) {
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
        this.transport.notify('initialized', {});
        await this.transport.flush();
    }
    /** Send one typed-by-caller App Server request. */
    async request(method, params, signal) {
        try {
            return object(await this.transport.request(method, params, signal), `${method} response`);
        }
        catch (error) {
            throw await this.transportFailure(error);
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
    async close() {
        if (this.closing)
            return;
        this.closing = true;
        this.queue.end();
        this.transport.close();
        try {
            this.child.stdin?.end();
        }
        catch {
            // Concurrent process closure leaves tree termination below authoritative.
        }
        this.child.terminate();
        await this.child.waitForExit();
        await this.child.done.catch(() => { });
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
