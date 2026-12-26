/** Codex App Server implementation of the DeepSeek Harness LLM adapter API. */
import type { Context } from '@deepseek-ai/cordis';
import { LlmAdapter, type GenerateOptions, type LlmModelInfo, type LlmProviderInfo, type LlmResolvedModelInfo, type PreparedAdapterCall, type StreamChunk } from '@deepseek-ai/dsh-llm';
/** Provider route registered in the existing DSH model catalog. */
export declare const CODEX_APP_SERVER_PROVIDER = "codex-app-server";
/** Provider instructions that separate DSH dynamic tools from Codex host capabilities. */
export declare const CODEX_APP_SERVER_DEVELOPER_INSTRUCTIONS: string;
/** Resolved process and timeout configuration owned by the plugin deployment. */
export interface AdapterConfig {
    readonly tcp?: {
        host: string;
        port: number;
        dir?: string;
        cwd: string;
    };
    readonly executable: string;
    readonly env: Record<string, string>;
    readonly modelCacheMs: number;
    readonly catalogTimeoutMs: number;
    readonly turnTimeoutMs: number;
    readonly disposeGraceMs: number;
    readonly stderrMaxBytes: number;
    readonly modelPageSize: number;
}
/** Process invocation for one resolved Codex executable. */
export interface CodexAppServerInvocation {
    readonly argv: readonly string[];
    readonly env: Readonly<Record<string, string>>;
}
/**
 * Build the fixed App Server command without allowing configured text into a Windows command tail.
 * @param executable - Absolute executable path resolved by the DSH subprocess provider.
 * @param env - Explicit child environment from plugin configuration.
 * @param platform - Host platform selecting the Windows batch-shim path.
 * @param commandInterpreter - Resolved Windows command interpreter.
 * @returns Child argv and environment for the managed subprocess.
 */
export declare function codexAppServerInvocation(executable: string, env: Readonly<Record<string, string>>, platform?: NodeJS.Platform, commandInterpreter?: string): CodexAppServerInvocation;
/** Local Codex App Server route with session-aware history, permissions, and process ownership. */
export declare class CodexAppServerAdapter extends LlmAdapter {
    private readonly ctx;
    private readonly config;
    private cachedModels;
    private pendingModels;
    private readonly lifetime;
    private readonly diagnostics;
    /** Only the caller's live Session object can retrieve this snapshot. */
    diagnosticReport(session: object): string;
    private readonly sessionTurns;
    private readonly starting;
    private readonly connections;
    private readonly activeTurns;
    constructor(ctx: Context, config: AdapterConfig);
    providerInfo(provider: string): LlmProviderInfo;
    listModels(provider: string): Promise<readonly LlmModelInfo[]>;
    resolveModel(provider: string, modelId: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo>;
    prepareCall(provider: string, modelId: string, signal?: AbortSignal): Promise<PreparedAdapterCall>;
    private modelInfo;
    /** Read the account's current Codex limits through the official App Server API. */
    readUsage(signal: AbortSignal): Promise<string>;
    stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
    private streamResolved;
    private startTurn;
    private closeTurn;
    private finishCloseTurn;
    /** A host turn spans multiple model steps. Ignore late ends from older turns. */
    beginSessionTurn(sessionId: string, turn: number): void;
    /** Close an unfinished App Server turn after the owning DSH turn ends. */
    closeSession(sessionId: string, turn?: number): void;
    private closeInBackground;
    /** Dispose every App Server process retained across DSH tool execution. */
    dispose(): Promise<void>;
    private threadParams;
    private isolationConfig;
    private models;
    private loadModels;
    private openConnection;
    private handleServerRequest;
    private handleMcpElicitation;
    private handleMcpApprovalQuestion;
    private requestDshApproval;
}
