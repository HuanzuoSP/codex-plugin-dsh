/** DSH message history mapping and durable Codex thread checkpoints. */
import { codexDynamicToolResult } from './tools.js';
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment';
import type { RequestMessage } from '@deepseek-ai/dsh-llm';
/** Replay data persisted on each successful DSH assistant message. */
export interface CodexReplayState {
    readonly kind: 'codex-app-server';
    readonly version: 1;
    readonly threadId: string;
    readonly turnId: string;
    readonly sessionId: string;
    readonly systemSignature?: string;
    /** DSH tool catalog persisted by the App Server thread, absent on older plugin checkpoints. */
    readonly toolPolicyVersion?: 1;
    readonly recoveryOnly?: boolean;
    readonly pendingCallId?: string;
    readonly toolSignature?: string;
}
/** App Server text input for the current turn. */
export interface CodexTextInput {
    readonly type: 'text';
    readonly text: string;
    readonly text_elements: readonly [];
}
/** App Server inline image input for the current turn. */
export interface CodexImageInput {
    readonly type: 'image';
    readonly url: string;
}
/** Resolve one durable DSH image reference to an App Server-safe inline URL. */
export type CodexImageUrlResolver = (attachment: ImageAttachmentRef) => Promise<string>;
/** History work required before the current App Server turn starts. */
export interface PreparedCodexHistory {
    readonly recoveryOnly?: boolean;
    readonly checkpoint?: CodexReplayState;
    readonly injectItems: readonly Record<string, unknown>[];
    readonly turnInput: readonly (CodexTextInput | CodexImageInput)[];
    /** Local evidence for comparison only. Never send as turn/start.toolOutput (no call ID). */
    readonly toolOutput?: Awaited<ReturnType<typeof codexDynamicToolResult>>['response'] & {
        readonly name: string;
        readonly arguments: unknown;
    };
}
export declare function removesOwnBundle(name: string, args: unknown): boolean;
/** Detach narrowly identified interruptions on fresh input. Never answer a pending RPC. */
export declare function verifyOrRebuildHistory(history: PreparedCodexHistory, thread: unknown, messages: readonly RequestMessage[], resolveImageUrl: CodexImageUrlResolver, names: ReadonlyMap<string, string>, provider?: string): Promise<PreparedCodexHistory>;
/** Compare a durable DSH receipt with the recovered App Server turn, never a live acknowledgement. */
export declare function assertRecordedToolResult(history: PreparedCodexHistory, thread: unknown): void;
/** Map completed DSH history to raw Responses items accepted by `thread/inject_items`. */
export declare function responseItems(messages: readonly RequestMessage[], resolveImageUrl: CodexImageUrlResolver, codexToolNames?: ReadonlyMap<string, string>): Promise<readonly Record<string, unknown>[]>;
/**
 * Split a DSH request into a pinned Codex checkpoint, completed history to import, and current user input.
 * @param messages - Exact DSH provider message sequence for this request.
 * @param provider - Registered Codex provider route.
 * @param ignoreCheckpoint - Rebuild from DSH history instead of reusing a persisted Codex thread.
 * @returns Work required to construct the matching App Server thread.
 */
export declare function prepareCodexHistory(messages: readonly RequestMessage[], provider: string, resolveImageUrl: CodexImageUrlResolver, ignoreCheckpoint?: boolean, codexToolNames?: ReadonlyMap<string, string>): Promise<PreparedCodexHistory>;
/**
 * Rebuild an App Server thread after DSH completed the dynamic-tool step that
 * changed its tool catalog. The old thread cannot accept new declarations, so
 * its pending call is abandoned and the completed DSH call/result pair is
 * imported into a fresh thread that starts with the current catalog.
 *
 * Developer tool-addition/removal messages describe a catalog change relative
 * to the old thread. The fresh thread declares the current catalog up front,
 * so those messages are omitted instead of being replayed as user content.
 * @param messages - Canonical DSH transcript after the matching tool result.
 * @param provider - Registered Codex provider route.
 * @param resolveImageUrl - Durable-image resolver for imported history.
 * @param codexToolNames - Wire aliases for the current and historical tools.
 * @returns Complete represented history to import, plus any trailing current
 *   user input. With no trailing input, the empty turn wakes the new thread on
 *   the already recorded function_call_output.
 */
export declare function prepareCodexToolStepRebuild(messages: readonly RequestMessage[], provider: string, resolveImageUrl: CodexImageUrlResolver, codexToolNames?: ReadonlyMap<string, string>): Promise<PreparedCodexHistory>;
