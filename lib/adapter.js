/** Codex App Server implementation of the DeepSeek Harness LLM adapter API. */
import { extname } from 'node:path';
import { LlmAdapter, LlmError, ReasoningEffortId, ToolCallId, } from '@deepseek-ai/dsh-llm';
import { CodexAppServerConnection, } from "./app-server.js";
import { prepareCodexHistory } from "./history.js";
import { attachmentDataUrl, generatedImageBlock } from "./images.js";
import { codexDynamicToolCall, codexDynamicToolResult, codexDynamicToolsWithNames, codexDynamicToolNameMap, codexToolInstructions, codexToolSignature, } from "./tools.js";
import { object, string, thrown } from "./validation.js";
import { formatAccountUsage } from "./usage.js";
/** Provider route registered in the existing DSH model catalog. */
export const CODEX_APP_SERVER_PROVIDER = 'codex-app-server';
/** Provider instructions that separate DSH dynamic tools from Codex host capabilities. */
export const CODEX_APP_SERVER_DEVELOPER_INSTRUCTIONS = [
    'DeepSeek Harness owns tool selection, permission checks, execution, and durable tool logs.',
    'Use only tools in the dsh dynamic-tool namespace for shell, files, web, code changes, and other actions represented in the DSH tool catalog.',
    'Do not use built-in shell, apply_patch, web search, MCP, app, plugin, multi-agent, or view-image tools.',
    'The dsh skill tool loads only names listed in the DSH <available_skills> catalog included in the conversation; never use it to load Codex host skills or capabilities.',
    'For image creation or editing, use Codex host imagegen and native image generation directly; never call the dsh skill tool with the name imagegen.',
].join(' ');
const WINDOWS_EXECUTABLE_ENV = 'DSH_CODEX_APP_SERVER_EXECUTABLE';
function requestToolNames(options) {
    const names = new Set((options.tools ?? []).map(tool => tool.name));
    for (const message of options.messages) {
        if (message.role !== 'assistant')
            continue;
        for (const block of message.content) {
            if (block.type === 'tool-call')
                names.add(block.name);
        }
    }
    return codexDynamicToolNameMap(names);
}
function dshToCodexToolNames(names) {
    return new Map([...names].map(([codexName, dshName]) => [dshName, codexName]));
}
class ActiveTurnQueue {
    values = [];
    pending = new Set();
    request(call) {
        const response = Promise.withResolvers();
        const event = { kind: 'dynamic-tool', call, response };
        // Delivery to a waiting consumer and assignment to active.awaiting are separate microtasks.
        this.pending.add(event);
        this.push(event);
        return response.promise.finally(() => { this.pending.delete(event); });
    }
    waiters = [];
    terminal;
    push(event) {
        if (this.terminal !== undefined) {
            if (event.kind === 'dynamic-tool')
                event.response.reject(this.terminal);
            return;
        }
        const waiter = this.waiters.shift();
        if (waiter === undefined)
            this.values.push(event);
        else
            waiter.resolve(event);
    }
    fail(error) {
        if (this.terminal !== undefined)
            return;
        this.terminal = error;
        this.values.length = 0;
        for (const event of this.pending)
            event.response.reject(error);
        this.pending.clear();
        for (const waiter of this.waiters.splice(0))
            waiter.reject(error);
    }
    async next(signal) {
        signal.throwIfAborted();
        const value = this.values.shift();
        if (value !== undefined)
            return value;
        if (this.terminal !== undefined)
            throw this.terminal;
        const waiter = Promise.withResolvers();
        this.waiters.push(waiter);
        const onAbort = () => { waiter.reject(abortError(signal)); };
        signal.addEventListener('abort', onAbort, { once: true });
        try {
            return await waiter.promise;
        }
        finally {
            signal.removeEventListener('abort', onAbort);
            const index = this.waiters.indexOf(waiter);
            if (index >= 0)
                this.waiters.splice(index, 1);
        }
    }
}
const MCP_APPROVAL_KIND_KEY = 'codex_approval_kind';
const MCP_APPROVAL_KIND = 'mcp_tool_call';
const MCP_APPROVAL_QUESTION_ID_PREFIX = 'mcp_tool_call_approval_';
const MCP_APPROVAL_ALLOW = 'Allow';
const MCP_APPROVAL_CANCEL = 'Cancel';
/**
 * Build the fixed App Server command without allowing configured text into a Windows command tail.
 * @param executable - Absolute executable path resolved by the DSH subprocess provider.
 * @param env - Explicit child environment from plugin configuration.
 * @param platform - Host platform selecting the Windows batch-shim path.
 * @param commandInterpreter - Resolved Windows command interpreter.
 * @returns Child argv and environment for the managed subprocess.
 */
export function codexAppServerInvocation(executable, env, platform = process.platform, commandInterpreter = 'cmd.exe') {
    const extension = extname(executable).toLowerCase();
    if (platform !== 'win32' || (extension !== '.cmd' && extension !== '.bat')) {
        return { argv: [executable, 'app-server'], env };
    }
    return {
        argv: [
            commandInterpreter,
            '/d',
            '/v:off',
            '/s',
            '/c',
            `%${WINDOWS_EXECUTABLE_ENV}%`,
            'app-server',
        ],
        env: { ...env, [WINDOWS_EXECUTABLE_ENV]: `"${executable}"` },
    };
}
function combinedSignal(parent, timeoutMs) {
    const timeout = AbortSignal.timeout(timeoutMs);
    return parent === undefined ? timeout : AbortSignal.any([parent, timeout]);
}
function abortError(signal) {
    return signal.reason instanceof Error
        ? signal.reason
        : new Error(`codex-plugin-dsh: operation aborted: ${String(signal.reason)}`);
}
function phaseOf(value) {
    if (value === undefined || value === null)
        return null;
    if (value === 'commentary' || value === 'final_answer')
        return value;
    throw new Error(`codex-plugin-dsh: App Server returned unknown agent message phase ${JSON.stringify(value)}`);
}
function blockType(phase) {
    return phase === 'commentary' ? 'reasoning' : 'text';
}
function messageText(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
        return String(value);
    const message = value.message;
    return typeof message === 'string' ? message : JSON.stringify(value);
}
function recordValue(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value
        : {};
}
function auditLabel(value) {
    return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
}
function providerFailure(value, prefix = '') {
    const error = recordValue(value);
    const message = messageText(value) || 'Unknown App Server error';
    const refused = error.codexErrorInfo === 'contentPolicyViolation'
        || error.code === 'content_policy_violation'
        || /this content was flagged for possible cybersecurity risk/i.test(message);
    return new LlmError(prefix + message, refused ? 'CONTENT_REFUSED' : 'SERVER');
}
function turnFailure(turn) {
    const error = turn.error;
    const status = `Codex App Server turn ended with status ${String(turn.status)}`;
    return error == null ? new LlmError(status, 'SERVER') : providerFailure(error, status + ': ');
}
function contextWindowExceeded(turn) {
    if (turn.status !== 'failed' || turn.error === null || typeof turn.error !== 'object' || Array.isArray(turn.error))
        return false;
    return turn.error.codexErrorInfo === 'contextWindowExceeded';
}
function usageFrom(value) {
    const tokenUsage = object(value, 'token usage');
    const last = object(tokenUsage.last, 'last-turn token usage');
    const integer = (field) => {
        const count = last[field];
        if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
            throw new Error(`codex-plugin-dsh: App Server returned invalid ${field}`);
        }
        return count;
    };
    const input = integer('inputTokens');
    const cached = integer('cachedInputTokens');
    return {
        inputTokens: Math.max(0, input - cached),
        outputTokens: integer('outputTokens'),
        cacheReadTokens: cached,
        reasoningTokens: integer('reasoningOutputTokens'),
    };
}
function availableDecisions(params) {
    if (!Array.isArray(params.availableDecisions))
        return undefined;
    return new Set(params.availableDecisions.filter((value) => typeof value === 'string'));
}
function deniedDecision(params, cancelled) {
    const available = availableDecisions(params);
    if (cancelled && (available === undefined || available.has('cancel')))
        return 'cancel';
    if (available === undefined || available.has('decline'))
        return 'decline';
    if (available.has('cancel'))
        return 'cancel';
    throw new Error('codex-plugin-dsh: App Server offered no fail-closed approval decision');
}
function catalogModel(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
        return undefined;
    const raw = value;
    if (typeof raw.id !== 'string' || raw.id.length === 0 || raw.hidden === true)
        return undefined;
    const efforts = Array.isArray(raw.supportedReasoningEfforts)
        ? raw.supportedReasoningEfforts.flatMap((item) => {
            if (item === null || typeof item !== 'object' || Array.isArray(item))
                return [];
            const effort = item;
            if (typeof effort.reasoningEffort !== 'string' || effort.reasoningEffort.length === 0)
                return [];
            return [{
                    id: effort.reasoningEffort,
                    ...typeof effort.description === 'string' && effort.description.length > 0
                        ? { description: effort.description }
                        : {},
                }];
        })
        : [];
    const inputModalities = Array.isArray(raw.inputModalities)
        ? raw.inputModalities.filter((item) => item === 'text' || item === 'image')
        : ['text'];
    return {
        id: raw.id,
        name: typeof raw.displayName === 'string' && raw.displayName.length > 0 ? raw.displayName : raw.id,
        ...typeof raw.description === 'string' && raw.description.length > 0 ? { description: raw.description } : {},
        ...typeof raw.defaultReasoningEffort === 'string' && raw.defaultReasoningEffort.length > 0
            ? { defaultReasoningEffort: raw.defaultReasoningEffort }
            : {},
        supportedReasoningEfforts: efforts,
        inputModalities,
    };
}
/** Local Codex App Server route with session-aware history, permissions, and process ownership. */
export class CodexAppServerAdapter extends LlmAdapter {
    ctx;
    config;
    cachedModels;
    pendingModels;
    lifetime = new AbortController();
    starting = new Map();
    connections = new Set();
    activeTurns = new Map();
    constructor(ctx, config) {
        super();
        this.ctx = ctx;
        this.config = config;
    }
    providerInfo(provider) {
        return { id: provider, name: 'Codex App Server (local)' };
    }
    async listModels(provider) {
        return (await this.models()).map(model => ({
            provider,
            id: model.id,
            name: model.name,
            ...model.description === undefined ? {} : { description: model.description },
            inputModalities: model.inputModalities,
        }));
    }
    async resolveModel(provider, modelId, signal) {
        const model = (await this.models(signal)).find(candidate => candidate.id === modelId);
        if (model === undefined)
            return { provider, id: modelId, name: modelId, inputModalities: ['text'] };
        return {
            provider,
            id: model.id,
            name: model.name,
            ...model.description === undefined ? {} : { description: model.description },
            inputModalities: model.inputModalities,
            ...model.supportedReasoningEfforts.length === 0
                ? {}
                : {
                    reasoning: {
                        efforts: model.supportedReasoningEfforts.map(effort => ({
                            id: ReasoningEffortId(effort.id),
                            name: effort.id,
                            ...effort.description === undefined ? {} : { description: effort.description },
                        })),
                        ...model.defaultReasoningEffort === undefined
                            ? {}
                            : { defaultEffort: ReasoningEffortId(model.defaultReasoningEffort) },
                    },
                },
        };
    }
    /** Read the account's current Codex limits through the official App Server API. */
    async readUsage(signal) {
        const operationSignal = combinedSignal(signal, this.config.catalogTimeoutMs);
        const connection = await this.openConnection(process.cwd(), operationSignal, (method) => Promise.reject(new Error(`codex-plugin-dsh: unexpected App Server request during usage read: ${method}`)));
        try {
            await connection.initialize(operationSignal);
            const account = await connection.request('account/read', { refreshToken: false }, operationSignal);
            if (account.requiresOpenaiAuth === true && account.account == null) {
                throw new LlmError('Codex login is required; run `codex login` on the DSH host', 'AUTH');
            }
            const usage = await connection.request('account/rateLimits/read', {
                supportsLunaReserve: true,
                excludeResetCreditDetails: false,
            }, operationSignal);
            return formatAccountUsage(usage);
        }
        finally {
            await connection.close();
        }
    }
    async *stream(options) {
        if (options.provider !== CODEX_APP_SERVER_PROVIDER) {
            throw new Error(`codex-plugin-dsh: unexpected provider ${JSON.stringify(options.provider)}`);
        }
        if (options.sessionId === undefined) {
            throw new Error('codex-plugin-dsh: Codex App Server calls require a live DSH session');
        }
        const unsupported = [
            options.temperature === undefined ? undefined : 'temperature',
            options.maxTokens === undefined ? undefined : 'maxTokens',
            options.stop === undefined ? undefined : 'stop',
        ].filter((value) => value !== undefined);
        if (unsupported.length > 0) {
            throw new Error(`codex-plugin-dsh: App Server does not support DSH request field(s): ${unsupported.join(', ')}`);
        }
        const session = this.ctx.sessions.get(options.sessionId);
        if (session === undefined) {
            throw new Error(`codex-plugin-dsh: session ${JSON.stringify(options.sessionId)} is not live`);
        }
        const cwd = session.header.cwd;
        if (cwd === undefined) {
            throw new Error('codex-plugin-dsh: the selected DSH session has no working directory');
        }
        const sessionId = String(options.sessionId);
        const requestedToolSignature = codexToolSignature(options.tools, requestToolNames(options));
        let active = this.activeTurns.get(sessionId);
        if (active === undefined) {
            const agent = this.ctx.agents.get(options.sessionId);
            if (agent === undefined)
                throw new Error(`codex-plugin-dsh: live DSH agent for session ${JSON.stringify(sessionId)} is unavailable`);
            if (this.starting.has(sessionId))
                throw new Error('codex-plugin-dsh: session is already starting');
            const controller = new AbortController();
            this.starting.set(sessionId, controller);
            try {
                active = await this.startTurn(options, sessionId, cwd, agent, controller);
            }
            finally {
                this.starting.delete(sessionId);
            }
        }
        else {
            if (active.model !== options.model) {
                throw new Error('codex-plugin-dsh: the model changed while an App Server dynamic tool call was pending');
            }
            if (active.toolSignature !== requestedToolSignature) {
                throw new Error('codex-plugin-dsh: the DSH tool catalog changed while an App Server dynamic tool call was pending');
            }
            options.signal?.throwIfAborted();
            const pending = active.awaiting;
            if (pending === undefined) {
                throw new Error('codex-plugin-dsh: an App Server turn is already active for this DSH session');
            }
            const continuation = await codexDynamicToolResult(options.messages, pending.call.callId, active.resolveImageUrl);
            if (continuation.steerInput.length > 0) {
                await active.connection.request('turn/steer', {
                    threadId: active.threadId,
                    expectedTurnId: active.turnId,
                    input: continuation.steerInput,
                }, active.signal);
            }
            active.signal.throwIfAborted();
            options.signal?.throwIfAborted();
            pending.response.resolve(continuation.response);
            delete active.awaiting;
            active.blocks.clear();
            active.nextBlockIndex = 0;
            active.finalOutput = false;
        }
        let keepAlive = false;
        try {
            for (;;) {
                const event = await active.events.next(active.signal);
                active.signal.throwIfAborted();
                if (event.kind === 'dynamic-tool') {
                    const { call } = event;
                    if (call.threadId !== active.threadId || call.turnId !== active.turnId) {
                        event.response.reject(new Error('codex-plugin-dsh: tool call belongs to a different turn'));
                        continue;
                    }
                    if (active.awaiting !== undefined) {
                        const error = new Error('codex-plugin-dsh: App Server issued another dynamic tool call before DSH returned the first result');
                        event.response.reject(error);
                        throw error;
                    }
                    active.awaiting = event;
                    if ([...active.blocks.values()].some(block => !block.ended)) {
                        throw new Error('codex-plugin-dsh: App Server requested a dynamic tool with an open agent message');
                    }
                    const argumentsText = JSON.stringify(call.arguments);
                    if (argumentsText === undefined) {
                        throw new Error(`codex-plugin-dsh: App Server returned invalid arguments for DSH tool ${JSON.stringify(call.tool)}`);
                    }
                    const index = active.nextBlockIndex++;
                    const id = ToolCallId(call.callId);
                    yield { type: 'block-start', index, blockType: 'tool-call' };
                    yield { type: 'tool-call-delta', index, id, name: call.tool, argumentsDelta: argumentsText };
                    yield { type: 'block-end', index, block: { type: 'tool-call', id, name: call.tool, arguments: argumentsText } };
                    active.blocks.clear();
                    active.nextBlockIndex = 0;
                    active.finalOutput = false;
                    keepAlive = true;
                    yield { type: 'finish', reason: { kind: 'tool-calls' } };
                    return;
                }
                const { method, params } = event.notification;
                if (params.threadId !== active.threadId)
                    continue;
                const notificationTurnId = method === 'turn/completed'
                    ? object(params.turn, 'turn/completed turn').id
                    : params.turnId;
                if (notificationTurnId !== active.turnId)
                    continue;
                if (method === 'item/started') {
                    const item = object(params.item, 'started item');
                    if (item.type !== 'agentMessage')
                        continue;
                    const itemId = string(item.id, 'agent message item id');
                    if (active.blocks.has(itemId))
                        continue;
                    const phase = phaseOf(item.phase);
                    const block = {
                        index: active.nextBlockIndex++,
                        type: blockType(phase),
                        phase,
                        text: '',
                        ended: false,
                    };
                    active.blocks.set(itemId, block);
                    yield { type: 'block-start', index: block.index, blockType: block.type };
                    continue;
                }
                if (method === 'item/agentMessage/delta') {
                    const itemId = string(params.itemId, 'agent message delta item id');
                    let block = active.blocks.get(itemId);
                    if (block === undefined) {
                        block = { index: active.nextBlockIndex++, type: 'text', phase: null, text: '', ended: false };
                        active.blocks.set(itemId, block);
                        yield { type: 'block-start', index: block.index, blockType: block.type };
                    }
                    if (block.ended)
                        throw new Error('codex-plugin-dsh: App Server emitted a delta after item/completed');
                    const delta = typeof params.delta === 'string' ? params.delta : '';
                    block.text += delta;
                    if (block.type === 'reasoning')
                        yield { type: 'reasoning-delta', index: block.index, text: delta };
                    else
                        yield { type: 'text-delta', index: block.index, text: delta };
                    continue;
                }
                if (method === 'item/completed') {
                    const item = object(params.item, 'completed item');
                    if (item.type === 'imageGeneration') {
                        const itemId = string(item.id, 'image generation item id');
                        if (active.completedImages.has(itemId))
                            continue;
                        active.completedImages.add(itemId);
                        const image = await generatedImageBlock(this.ctx.attachments, item);
                        if (image === undefined)
                            continue;
                        const index = active.nextBlockIndex++;
                        yield { type: 'block-start', index, blockType: 'image' };
                        yield { type: 'block-end', index, block: image };
                        active.finalOutput = true;
                        continue;
                    }
                    if (item.type !== 'agentMessage')
                        continue;
                    const itemId = string(item.id, 'completed agent message item id');
                    const phase = phaseOf(item.phase);
                    let block = active.blocks.get(itemId);
                    if (block === undefined) {
                        block = { index: active.nextBlockIndex++, type: blockType(phase), phase, text: '', ended: false };
                        active.blocks.set(itemId, block);
                        yield { type: 'block-start', index: block.index, blockType: block.type };
                    }
                    const completedText = typeof item.text === 'string' ? item.text : '';
                    if (!completedText.startsWith(block.text)) {
                        throw new Error('codex-plugin-dsh: completed agent message did not match its streamed deltas');
                    }
                    const tail = completedText.slice(block.text.length);
                    if (tail.length > 0) {
                        if (block.type === 'reasoning')
                            yield { type: 'reasoning-delta', index: block.index, text: tail };
                        else
                            yield { type: 'text-delta', index: block.index, text: tail };
                        block.text = completedText;
                    }
                    block.ended = true;
                    if (block.type === 'reasoning') {
                        yield { type: 'block-end', index: block.index, block: { type: 'reasoning', text: block.text } };
                    }
                    else {
                        yield { type: 'block-end', index: block.index, block: { type: 'text', text: block.text } };
                        if (block.phase !== 'commentary' && block.text.trim().length > 0)
                            active.finalOutput = true;
                    }
                    continue;
                }
                if (method === 'thread/tokenUsage/updated') {
                    active.usage = usageFrom(params.tokenUsage);
                    continue;
                }
                if (method === 'error' && params.willRetry !== true) {
                    throw providerFailure(params.error);
                }
                if (method !== 'turn/completed')
                    continue;
                const completedTurn = object(params.turn, 'turn/completed turn');
                if (contextWindowExceeded(completedTurn)) {
                    if (active.usage !== undefined)
                        yield { type: 'usage', usage: active.usage };
                    yield { type: 'finish', reason: { kind: 'max-tokens' }, replayState: { response: active.replayState } };
                    return;
                }
                if (completedTurn.status !== 'completed')
                    throw turnFailure(completedTurn);
                if ([...active.blocks.values()].some(block => !block.ended)) {
                    throw new Error('codex-plugin-dsh: App Server completed with an open agent message');
                }
                if (!active.finalOutput)
                    throw new Error('codex-plugin-dsh: App Server completed without a final answer or image');
                if (active.usage !== undefined)
                    yield { type: 'usage', usage: active.usage };
                yield { type: 'finish', reason: { kind: 'stop' }, replayState: { response: active.replayState } };
                return;
            }
        }
        finally {
            if (!keepAlive)
                await this.closeTurn(active);
        }
    }
    async startTurn(options, sessionId, cwd, agent, controller) {
        const signal = AbortSignal.any([
            combinedSignal(options.signal, this.config.turnTimeoutMs),
            controller.signal,
            this.lifetime.signal,
        ]);
        signal.throwIfAborted();
        const imageUrls = new Map();
        const resolveImageUrl = (attachment) => {
            const key = String(attachment.attachmentId);
            const existing = imageUrls.get(key);
            if (existing !== undefined)
                return existing;
            const pending = attachmentDataUrl(this.ctx.attachments, attachment, signal);
            imageUrls.set(key, pending);
            return pending;
        };
        const names = requestToolNames(options);
        const historyToolNames = dshToCodexToolNames(names);
        let history = await prepareCodexHistory(options.messages, CODEX_APP_SERVER_PROVIDER, resolveImageUrl, false, historyToolNames);
        const toolSignature = codexToolSignature(options.tools, names);
        if (history.checkpoint !== undefined && history.checkpoint.toolSignature !== toolSignature) {
            history = await prepareCodexHistory(options.messages, CODEX_APP_SERVER_PROVIDER, resolveImageUrl, true, historyToolNames);
        }
        const availableTools = new Set((options.tools ?? []).map(tool => tool.name));
        const events = new ActiveTurnQueue();
        let threadId;
        let turnId;
        let connection;
        const observer = {
            notification: notification => { events.push({ kind: 'notification', notification }); },
            failure: error => {
                events.fail(error);
                controller.abort(error);
            },
        };
        try {
            connection = await this.openConnection(cwd, signal, (method, params) => {
                if (method !== 'item/tool/call')
                    return this.handleServerRequest(method, params, agent, signal);
                return events.request(codexDynamicToolCall(params, availableTools, names));
            }, observer);
            await connection.initialize(signal);
            const isolationConfig = await this.isolationConfig(connection, signal);
            const dynamicTools = history.checkpoint?.toolSignature === toolSignature
                ? undefined
                : codexDynamicToolsWithNames(options.tools, names);
            const threadResult = history.checkpoint === undefined
                ? await connection.request('thread/start', this.threadParams(options, cwd, isolationConfig, dynamicTools ?? [], names), signal)
                : await connection.request('thread/fork', {
                    ...this.threadParams(options, cwd, isolationConfig, undefined, names),
                    threadId: history.checkpoint.threadId,
                    lastTurnId: history.checkpoint.turnId,
                }, signal);
            const thread = object(threadResult.thread, 'thread result');
            threadId = string(thread.id, 'thread id');
            if (history.injectItems.length > 0) {
                await connection.request('thread/inject_items', {
                    threadId,
                    items: history.injectItems,
                }, signal);
            }
            const turnResult = await connection.request('turn/start', {
                threadId,
                input: history.turnInput,
                model: options.model,
                ...options.reasoningEffort === undefined ? {} : { effort: options.reasoningEffort },
            }, signal);
            const turn = object(turnResult.turn, 'turn/start turn');
            turnId = string(turn.id, 'turn id');
            let active;
            active = {
                sessionId,
                model: options.model,
                toolSignature,
                connection,
                events,
                controller,
                signal,
                threadId,
                turnId,
                replayState: {
                    kind: 'codex-app-server',
                    version: 1,
                    threadId,
                    turnId,
                    sessionId,
                    toolSignature,
                },
                resolveImageUrl,
                onAbort: () => {
                    connection?.interrupt(threadId, turnId);
                    this.closeInBackground(active);
                },
                blocks: new Map(),
                completedImages: new Set(),
                nextBlockIndex: 0,
                finalOutput: false,
            };
            signal.throwIfAborted();
            signal.addEventListener('abort', active.onAbort, { once: true });
            this.activeTurns.set(active.sessionId, active);
            return active;
        }
        catch (error) {
            controller.abort(error);
            events.fail(thrown(error));
            await connection?.close();
            throw error;
        }
    }
    async closeTurn(active) {
        if (active.closing !== undefined)
            return active.closing;
        const closing = this.finishCloseTurn(active);
        active.closing = closing;
        return closing;
    }
    async finishCloseTurn(active) {
        if (this.activeTurns.get(active.sessionId) === active)
            this.activeTurns.delete(active.sessionId);
        active.signal.removeEventListener('abort', active.onAbort);
        const closed = new Error('codex-plugin-dsh: App Server turn closed before a pending DSH tool result was returned');
        const closing = active.connection.close();
        active.controller.abort(closed);
        active.events.fail(closed);
        await closing;
    }
    /** Close an unfinished App Server turn after the owning DSH turn ends. */
    closeSession(sessionId) {
        this.starting.get(sessionId)?.abort();
        const active = this.activeTurns.get(sessionId);
        if (active !== undefined)
            this.closeInBackground(active);
    }
    closeInBackground(active) {
        void this.closeTurn(active).catch(error => console.error('codex-plugin-dsh: turn cleanup failed', error));
    }
    /** Dispose every App Server process retained across DSH tool execution. */
    async dispose() {
        this.lifetime.abort();
        const results = await Promise.allSettled([...this.connections].map(connection => connection.close()));
        const failed = results.filter(result => result.status === 'rejected');
        if (failed.length)
            throw new AggregateError(failed.map(result => result.reason), 'App Server cleanup failed');
    }
    threadParams(options, cwd, isolationConfig, dynamicTools, toolNames) {
        const baseInstructions = codexToolInstructions(options.system, toolNames ?? new Map());
        return {
            cwd,
            model: options.model,
            approvalPolicy: 'on-request',
            sandbox: 'read-only',
            config: isolationConfig,
            ephemeral: false,
            ...baseInstructions === undefined ? {} : { baseInstructions },
            developerInstructions: CODEX_APP_SERVER_DEVELOPER_INSTRUCTIONS,
            ...dynamicTools === undefined ? {} : { dynamicTools },
        };
    }
    async isolationConfig(connection, signal) {
        const result = await connection.request('config/read', { includeLayers: false }, signal);
        const current = recordValue(result.config);
        const disabledMcpServers = Object.fromEntries(Object.keys(recordValue(current.mcp_servers)).map(name => [name, { enabled: false }]));
        const disabledApps = Object.fromEntries(Object.keys(recordValue(current.apps))
            .filter(name => name !== '_default')
            .map(name => [name, { enabled: false }]));
        return {
            features: {
                shell_tool: false,
                unified_exec: false,
                multi_agent: false,
                plugins: false,
            },
            agents: { enabled: false },
            web_search: 'disabled',
            tools: { view_image: false },
            apps: { _default: { enabled: false }, ...disabledApps },
            mcp_servers: disabledMcpServers,
        };
    }
    async models(parentSignal) {
        if (this.cachedModels !== undefined && this.cachedModels.expiresAt > Date.now())
            return this.cachedModels.models;
        if (this.pendingModels !== undefined)
            return this.pendingModels;
        const signal = combinedSignal(parentSignal, this.config.catalogTimeoutMs);
        const pending = this.loadModels(signal);
        this.pendingModels = pending;
        try {
            const models = await pending;
            this.cachedModels = { expiresAt: Date.now() + this.config.modelCacheMs, models };
            return models;
        }
        finally {
            if (this.pendingModels === pending)
                this.pendingModels = undefined;
        }
    }
    async loadModels(signal) {
        const connection = await this.openConnection(process.cwd(), signal, (method) => Promise.reject(new Error(`codex-plugin-dsh: unexpected App Server request during model discovery: ${method}`)));
        try {
            await connection.initialize(signal);
            const accountResult = await connection.request('account/read', { refreshToken: false }, signal);
            if (accountResult.requiresOpenaiAuth === true && accountResult.account == null) {
                throw new LlmError('Codex login is required; run `codex login` on the DSH host', 'AUTH');
            }
            const models = [];
            let cursor = null;
            do {
                const result = await connection.request('model/list', {
                    cursor,
                    includeHidden: false,
                    limit: this.config.modelPageSize,
                }, signal);
                if (!Array.isArray(result.data))
                    throw new Error('codex-plugin-dsh: App Server returned invalid model list');
                models.push(...result.data.flatMap(value => {
                    const parsed = catalogModel(value);
                    return parsed === undefined ? [] : [parsed];
                }));
                cursor = typeof result.nextCursor === 'string' ? result.nextCursor : null;
            } while (cursor !== null);
            if (models.length === 0)
                throw new Error('codex-plugin-dsh: App Server returned no available models');
            return models;
        }
        finally {
            await connection.close();
        }
    }
    async openConnection(cwd, signal, requestHandler, observer) {
        const executable = await this.ctx.subprocess.resolveExecutable(this.config.executable, this.config.env, signal);
        const batchShim = process.platform === 'win32' && ['.cmd', '.bat'].includes(extname(executable).toLowerCase());
        const commandInterpreter = batchShim
            ? await this.ctx.subprocess.resolveExecutable('cmd.exe', this.config.env, signal)
            : undefined;
        const invocation = codexAppServerInvocation(executable, this.config.env, process.platform, commandInterpreter);
        this.lifetime.signal.throwIfAborted();
        signal.throwIfAborted();
        const child = this.ctx.subprocess.spawn({
            argv: [...invocation.argv],
            cwd,
            stdio: {
                stdin: 'pipe',
                stdout: 'pipe',
                stderr: { maxBytes: this.config.stderrMaxBytes },
            },
            graceMs: this.config.disposeGraceMs,
            env: invocation.env,
        });
        const connection = new CodexAppServerConnection(child, requestHandler, observer, () => {
            this.connections.delete(connection);
        });
        this.connections.add(connection);
        return connection;
    }
    async handleServerRequest(method, params, agent, signal) {
        switch (method) {
            case 'item/commandExecution/requestApproval':
            case 'item/fileChange/requestApproval':
                return { decision: deniedDecision(params, false) };
            case 'item/permissions/requestApproval':
                return { permissions: {}, scope: 'turn' };
            case 'mcpServer/elicitation/request':
                return this.handleMcpElicitation(params, agent, signal);
            case 'item/tool/requestUserInput':
                return this.handleMcpApprovalQuestion(params, agent, signal);
            default:
                throw new Error(`codex-plugin-dsh: unsupported App Server request ${JSON.stringify(method)}`);
        }
    }
    async handleMcpElicitation(params, agent, signal) {
        // Codex's McpServerElicitationRequestParams serializes the request enum with
        // `serde(flatten)`, so mode/_meta/message/requestedSchema normally sit beside
        // serverName at the top level. Keep accepting the nested form for protocol
        // implementations that wrap the elicitation payload.
        const nestedRequest = params.request;
        const request = nestedRequest !== null && typeof nestedRequest === 'object' && !Array.isArray(nestedRequest)
            ? recordValue(nestedRequest)
            : params;
        const meta = recordValue(request._meta);
        const schema = recordValue(request.requestedSchema);
        const schemaProperties = recordValue(schema.properties);
        if (request.mode !== 'form'
            || meta[MCP_APPROVAL_KIND_KEY] !== MCP_APPROVAL_KIND
            || Object.keys(schemaProperties).length !== 0
            || typeof meta.tool_name !== 'string') {
            return { action: 'decline', content: null, _meta: null };
        }
        const serverName = typeof params.serverName === 'string' ? params.serverName : 'MCP server';
        const tool = typeof meta.tool_title === 'string'
            ? meta.tool_title
            : typeof meta.tool_name === 'string' ? meta.tool_name : 'tool';
        const toolId = auditLabel(meta.tool_name);
        const prompt = {
            toolName: `Codex MCP: ${auditLabel(serverName)}.${auditLabel(tool)}`,
            reason: typeof request.message === 'string' ? request.message : `Allow ${serverName} to run ${tool}?`,
            auditReason: `Codex MCP approval requested: server=${auditLabel(serverName)} tool=${toolId}`,
        };
        const outcome = await this.requestDshApproval(agent, prompt, signal);
        if (outcome === 'allowed-once')
            return { action: 'accept', content: {}, _meta: null };
        return { action: outcome === 'cancelled' ? 'cancel' : 'decline', content: null, _meta: null };
    }
    async handleMcpApprovalQuestion(params, agent, signal) {
        const questions = Array.isArray(params.questions) ? params.questions : [];
        const candidates = questions.flatMap(value => {
            const question = recordValue(value);
            if (typeof question.id !== 'string' || !question.id.startsWith(MCP_APPROVAL_QUESTION_ID_PREFIX))
                return [];
            const options = Array.isArray(question.options) ? question.options : [];
            if (!options.some(option => recordValue(option).label === MCP_APPROVAL_ALLOW))
                return [];
            return [question];
        });
        if (candidates.length !== 1 || questions.length !== 1) {
            throw new Error('codex-plugin-dsh: unsupported App Server user-input request; only a single MCP approval prompt can be bridged');
        }
        const question = candidates[0];
        if (question === undefined || typeof question.id !== 'string') {
            throw new Error('codex-plugin-dsh: App Server MCP approval prompt has no question id');
        }
        const questionText = typeof question.question === 'string' ? question.question : '';
        const fallbackMatch = /^Allow (.+?) to run tool ["“](.+?)["”]\?$/i.exec(questionText);
        const serverName = fallbackMatch?.[1];
        const toolName = fallbackMatch?.[2];
        const prompt = {
            toolName: serverName === undefined || toolName === undefined
                ? 'Codex MCP tool call'
                : `Codex MCP: ${auditLabel(serverName)}.${auditLabel(toolName)}`,
            reason: questionText || 'Codex requested approval for an MCP tool call.',
            auditReason: serverName === undefined || toolName === undefined
                ? `Codex MCP approval requested: question=${auditLabel(question.id)}`
                : `Codex MCP approval requested: server=${auditLabel(serverName)} tool=${auditLabel(toolName)}`,
        };
        const outcome = await this.requestDshApproval(agent, prompt, signal);
        return {
            answers: {
                [question.id]: { answers: [outcome === 'allowed-once' ? MCP_APPROVAL_ALLOW : MCP_APPROVAL_CANCEL] },
            },
        };
    }
    requestDshApproval(agent, prompt, signal) {
        return this.ctx.approval.request({
            agent,
            toolName: prompt.toolName,
            reason: prompt.auditReason,
            displayReason: {
                en: `Codex requests approval: ${prompt.reason}`,
                zh: `Codex 请求审批：${prompt.reason}`,
            },
            signal,
        });
    }
}
