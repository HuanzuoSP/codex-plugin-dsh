/** Owned Codex App Server process and JSONL connection. */
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess';
/** One App Server notification in arrival order. */
export interface AppServerNotification {
    readonly method: string;
    readonly params: Record<string, unknown>;
}
/** Handler for an App Server request that requires a client response. */
export type AppServerRequestHandler = (method: string, params: Record<string, unknown>) => Promise<unknown>;
/** Synchronous connection observations used to preserve inbound wire ordering. */
export interface AppServerConnectionObserver {
    readonly notification: (notification: AppServerNotification) => void;
    readonly failure: (error: Error) => void;
}
/** One initialized or initializing App Server child. */
export declare class CodexAppServerConnection {
    private readonly child;
    private readonly observer?;
    private readonly onClosed?;
    private readonly transport;
    private readonly queue;
    private readonly stopped;
    private closing?;
    private failure?;
    private readonly onPipeError;
    private readonly onPipeClosed;
    constructor(child: SubprocessHandle, requestHandler: AppServerRequestHandler, observer?: AppServerConnectionObserver | undefined, onClosed?: (() => void) | undefined);
    /** Attach protocol listeners and perform the required initialize handshake. */
    initialize(signal: AbortSignal): Promise<void>;
    private handshake;
    /** Send one typed-by-caller App Server request. */
    request(method: string, params: object, signal: AbortSignal): Promise<Record<string, unknown>>;
    /** Send a best-effort interrupt for an active turn. */
    interrupt(threadId: string, turnId: string): void;
    /** Notifications emitted by this single-operation connection. */
    notifications(): AsyncIterable<AppServerNotification>;
    /** Terminate the managed process tree and wait until it is gone. Idempotent. */
    close(): Promise<void>;
    private fail;
    private shutdown;
    private stderrSuffix;
    private transportFailure;
}
