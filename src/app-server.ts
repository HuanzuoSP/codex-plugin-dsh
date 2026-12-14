/** Owned Codex App Server process and JSONL connection. */

import { Writable } from 'node:stream'
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { object, thrown } from './validation.ts'

/** One App Server notification in arrival order. */
export interface AppServerNotification {
  readonly method: string
  readonly params: Record<string, unknown>
}

/** Handler for an App Server request that requires a client response. */
export type AppServerRequestHandler = (
  method: string,
  params: Record<string, unknown>,
) => Promise<unknown>

/** Synchronous connection observations used to preserve inbound wire ordering. */
export interface AppServerConnectionObserver {
  readonly notification: (notification: AppServerNotification) => void
  readonly failure: (error: Error) => void
}

class NotificationQueue implements AsyncIterable<AppServerNotification> {
  private readonly values: AppServerNotification[] = []
  private readonly waiters: Array<PromiseWithResolvers<IteratorResult<AppServerNotification>>> = []
  private terminal: { readonly error?: Error } | undefined

  push(value: AppServerNotification): void {
    if (this.terminal !== undefined) return
    const waiter = this.waiters.shift()
    if (waiter === undefined) this.values.push(value)
    else waiter.resolve({ done: false, value })
  }

  end(): void {
    this.settle({})
  }

  fail(error: Error): void {
    this.settle({ error })
  }

  private settle(terminal: { readonly error?: Error }): void {
    if (this.terminal !== undefined) return
    this.terminal = terminal
    for (const waiter of this.waiters.splice(0)) {
      if (terminal.error === undefined) waiter.resolve({ done: true, value: undefined })
      else waiter.reject(terminal.error)
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<AppServerNotification> {
    return {
      next: (): Promise<IteratorResult<AppServerNotification>> => {
        const value = this.values.shift()
        if (value !== undefined) return Promise.resolve({ done: false, value })
        if (this.terminal?.error !== undefined) return Promise.reject(this.terminal.error)
        if (this.terminal !== undefined) return Promise.resolve({ done: true, value: undefined })
        const waiter = Promise.withResolvers<IteratorResult<AppServerNotification>>()
        this.waiters.push(waiter)
        return waiter.promise
      },
    }
  }
}

/** One initialized or initializing App Server child. */
export class CodexAppServerConnection {
  private readonly transport: JsonRpcLineTransport
  private readonly queue = new NotificationQueue()
  private readonly stopped = Promise.withResolvers<void>()
  private closing?: Promise<void>
  private failure?: Error
  private readonly onPipeError = (error: Error): void => this.fail(error)
  private readonly onPipeClosed = (): void => this.fail(new Error('codex-plugin-dsh: App Server pipe closed'))

  constructor(
    private readonly child: SubprocessHandle,
    requestHandler: AppServerRequestHandler,
    private readonly observer?: AppServerConnectionObserver,
    private readonly onClosed?: () => void,
  ) {
    if (child.stdout === undefined || child.stdin === undefined) {
      throw new Error('codex-plugin-dsh: App Server subprocess requires piped stdin and stdout')
    }
    const stdin = child.stdin
    // Older SDKs can still serialize a reply after transport.close(). Keep the
    // write barrier alive for those handlers, but detach it from the child.
    const output = new Writable({
      write: (chunk, _encoding, done) => {
        if (this.closing) return done()
        if (!stdin.writable || stdin.destroyed || stdin.writableEnded) {
          this.onPipeClosed()
          return done()
        }
        try {
          stdin.write(chunk, done)
        } catch (error) {
          done(thrown(error))
        }
      },
    })
    output.on('error', this.onPipeError)
    for (const pipe of [stdin, child.stdout]) {
      pipe.on('error', this.onPipeError)
      pipe.once('close', () => {
        pipe.off('error', this.onPipeError)
        this.onPipeClosed()
      })
    }
    stdin.once('finish', this.onPipeClosed)
    this.transport = new JsonRpcLineTransport(child.stdout, output)
    child.stdout.once('end', this.onPipeClosed)
    this.transport.onRequest(requestHandler)
    this.transport.onNotification((method, params) => {
      const notification = { method, params }
      if (this.observer === undefined) this.queue.push(notification)
      else this.observer.notification(notification)
    })
    void child.done.then(
      outcome => {
        if (this.closing) return
        const error = new Error(
          `codex-plugin-dsh: App Server exited unexpectedly (code ${String(outcome.exitCode)}, signal ${String(outcome.signal)})${this.stderrSuffix()}`,
        )
        this.fail(error)
      },
      error => {
        this.fail(thrown(error))
      },
    )
  }

  /** Attach protocol listeners and perform the required initialize handshake. */
  async initialize(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    if (this.closing) throw this.failure ?? new Error('codex-plugin-dsh: connection closed')
    const abort = (): void => this.fail(thrown(signal.reason))
    signal.addEventListener('abort', abort, { once: true })
    try {
      await this.handshake(signal)
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  private async handshake(signal: AbortSignal): Promise<void> {
    this.transport.start()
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
    }, signal)
    signal.throwIfAborted()
    if (this.closing) throw this.failure ?? new Error('codex-plugin-dsh: connection closed')
    this.transport.notify('initialized', {})
    await Promise.race([
      this.transport.flush(),
      this.stopped.promise.then(() => { throw this.failure ?? new Error('codex-plugin-dsh: connection closed') }),
    ])
  }

  /** Send one typed-by-caller App Server request. */
  async request(method: string, params: object, signal: AbortSignal): Promise<Record<string, unknown>> {
    try {
      return object(await this.transport.request(method, params, signal), `${method} response`)
    } catch (error) {
      throw this.failure ?? await this.transportFailure(error)
    }
  }

  /** Send a best-effort interrupt for an active turn. */
  interrupt(threadId: string, turnId: string): void {
    if (this.closing) return
    void this.transport.request('turn/interrupt', { threadId, turnId }).catch(() => {})
  }

  /** Notifications emitted by this single-operation connection. */
  notifications(): AsyncIterable<AppServerNotification> {
    return this.queue
  }

  /** Terminate the managed process tree and wait until it is gone. Idempotent. */
  close(): Promise<void> {
    if (this.closing) return this.closing
    const closed = Promise.withResolvers<void>()
    this.closing = closed.promise
    void this.shutdown().then(closed.resolve, closed.reject)
    return closed.promise
  }

  private fail(error: Error): void {
    if (this.closing) return
    this.failure = error
    this.queue.fail(error)
    const closing = this.close()
    this.observer?.failure(error)
    void closing.catch(failure => console.error('codex-plugin-dsh: cleanup failed', failure))
  }

  private async shutdown(): Promise<void> {
    this.stopped.resolve()
    this.queue.end()
    this.transport.close()
    const { stdin } = this.child
    try {
      if (stdin?.writable) stdin.end()
    } catch (error) {
      this.failure ??= thrown(error)
    }
    try {
      this.child.terminate()
      await this.child.waitForExit()
      await this.child.done.catch(() => {})
    } finally {
      stdin?.off('finish', this.onPipeClosed)
      this.child.stdout?.off('end', this.onPipeClosed)
      this.onClosed?.()
    }
  }

  private stderrSuffix(): string {
    const read = this.child.collected.stderr?.readFrom(0)
    const text = read?.text.trim()
    return text === undefined || text.length === 0 ? '' : `: ${text}`
  }

  private async transportFailure(error: unknown): Promise<Error> {
    const failure = thrown(error)
    if (!failure.message.toLowerCase().includes('json-rpc input closed')) return failure

    const outcome = await new Promise<Awaited<SubprocessHandle['done']> | undefined>((resolve) => {
      const timer = setTimeout(() => resolve(undefined), 250)
      void this.child.done.then(
        value => { clearTimeout(timer); resolve(value) },
        () => { clearTimeout(timer); resolve(undefined) },
      )
    })
    const exit = outcome === undefined
      ? ''
      : `; process exited with code ${String(outcome.exitCode)} and signal ${String(outcome.signal)}`
    return new Error(`${failure.message}${exit}${this.stderrSuffix()}`)
  }
}
