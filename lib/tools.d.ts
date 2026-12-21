/** Codex dynamic-tool registration and DSH tool-result mapping. */
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment';
import type { RequestMessage, ToolCallId, ToolSchema } from '@deepseek-ai/dsh-llm';
/** Namespace that keeps DSH-owned tools distinct from Codex built-in tools. */
export declare const DSH_TOOL_NAMESPACE = "dsh";
/** App Server dynamic-tool declaration assembled from one DSH request. */
export interface CodexDynamicToolNamespace {
    readonly type: 'namespace';
    readonly name: typeof DSH_TOOL_NAMESPACE;
    readonly description: string;
    readonly tools: readonly {
        readonly type: 'function';
        readonly name: string;
        readonly description: string;
        readonly inputSchema: Record<string, unknown>;
    }[];
}
/** Validated `item/tool/call` request retained while DSH executes the tool. */
export interface CodexDynamicToolCall {
    readonly threadId: string;
    readonly turnId: string;
    readonly callId: string;
    readonly namespace: typeof DSH_TOOL_NAMESPACE;
    readonly tool: string;
    readonly arguments: unknown;
}
/** App Server response to one completed dynamic-tool call. */
export interface CodexDynamicToolResult {
    readonly contentItems: readonly ({
        readonly type: 'inputText';
        readonly text: string;
    } | {
        readonly type: 'inputImage';
        readonly imageUrl: string;
    })[];
    readonly success: boolean;
}
/** Extra DSH messages deferred by tool execution and steered into the active Codex turn. */
export type CodexDynamicToolSteerInput = {
    readonly type: 'text';
    readonly text: string;
    readonly text_elements: readonly [];
} | {
    readonly type: 'image';
    readonly url: string;
};
/** Pending tool response plus any DSH next-step context that followed it. */
export interface CodexDynamicToolContinuation {
    readonly response: CodexDynamicToolResult;
    readonly steerInput: readonly CodexDynamicToolSteerInput[];
}
/** Resolve one durable DSH image reference to an App Server-safe inline URL. */
export type CodexToolImageUrlResolver = (attachment: ImageAttachmentRef) => Promise<string>;
/**
 * Give DSH tools Codex-safe identifiers while retaining their original identity.
 * Codex reserves `mcp` and `mcp__*` for its own MCP tool namespace.
 * @param toolNames - Exact DSH tool names for the current provider request.
 * @returns Map from Codex-visible names back to DSH-registered names.
 */
export declare function codexDynamicToolNameMap(toolNames: Iterable<string>): ReadonlyMap<string, string>;
/**
 * Map the exact DSH tool schemas assembled for a provider request to one Codex namespace.
 * @param tools - Tool schemas after DSH preset, scope, and policy assembly.
 * @returns Experimental App Server dynamic-tool declarations.
 */
export declare function codexDynamicTools(tools: readonly ToolSchema[] | undefined): readonly CodexDynamicToolNamespace[];
/** Build Codex declarations using the alias map that also applies to history and callbacks. */
export declare function codexDynamicToolsWithNames(tools: readonly ToolSchema[] | undefined, names?: ReadonlyMap<string, string>): readonly CodexDynamicToolNamespace[];
/**
 * Fingerprint the model-visible DSH tool catalog retained by an App Server thread.
 * @param tools - Exact DSH tool schemas for the provider request.
 * @returns Stable SHA-256 digest used to avoid redundant registrations.
 */
export declare function codexToolSignature(tools: readonly ToolSchema[] | undefined, names?: ReadonlyMap<string, string>): string;
/** Replace DSH tool identifiers in provider instructions with their Codex-safe aliases. */
export declare function codexToolInstructions(instructions: string | undefined, names: ReadonlyMap<string, string>): string | undefined;
/**
 * Validate one App Server dynamic-tool request before exposing it to the DSH loop.
 * @param params - Raw `item/tool/call` parameters.
 * @param availableTools - Exact DSH tool names registered for the active turn.
 * @returns Validated dynamic-tool call.
 */
export declare function codexDynamicToolCall(params: Record<string, unknown>, availableTools: ReadonlySet<string>, names?: ReadonlyMap<string, string>): CodexDynamicToolCall;
/**
 * Convert the DSH loop's logged tool result into the pending App Server response.
 * @param messages - Current DSH provider message sequence after tool execution.
 * @param callId - Pending App Server call identity.
 * @param resolveImageUrl - Durable-image resolver for nested tool output.
 * @returns Dynamic-tool response and later DSH context consumed by the still-running App Server turn.
 */
export declare function codexDynamicToolResult(messages: readonly RequestMessage[], callId: ToolCallId | string, resolveImageUrl: CodexToolImageUrlResolver): Promise<CodexDynamicToolContinuation>;
