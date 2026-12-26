/** External DSH plugin that registers local Codex App Server as a native model provider. */
import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import { CODEX_APP_SERVER_PROVIDER, CodexAppServerAdapter } from './adapter.js';
export declare const name = "codex-plugin-dsh";
export declare const inject: string[];
/** Deployment configuration for the local Codex CLI process. */
export interface Config {
    /** Optional private IPv4 of a trusted Codex TLS bridge. */
    tcpRemote?: string;
    /** @deprecated Use tcpRemote. */
    wireguardRemote?: string;
    tcpHost?: string;
    tcpPort?: number;
    tcpCertDir?: string;
    tcpCwd?: string;
    /** Bare command or absolute path resolved in the DSH subprocess execution world. */
    executable?: string;
    /** Explicit environment layered over DSH's credential-scrubbed child environment. */
    env?: Record<string, string>;
    /** Milliseconds to retain one successful App Server model catalog. */
    modelCacheMs?: number;
    /** Milliseconds allowed for login and model discovery. */
    catalogTimeoutMs?: number;
    /** Milliseconds until the next accepted tool result or final answer. */
    turnTimeoutMs?: number;
    /** Grace between managed subprocess termination tiers. */
    disposeGraceMs?: number;
    /** Maximum App Server stderr bytes retained for a failure diagnostic. */
    stderrMaxBytes?: number;
    /** Number of models requested per App Server catalog page. */
    modelPageSize?: number;
}
export declare const Config: z<Config>;
/** Register the adapter inside the existing DSH provider and session lifecycles. */
export declare function apply(ctx: Context, config: Config): void;
export { CODEX_APP_SERVER_PROVIDER, CodexAppServerAdapter };
