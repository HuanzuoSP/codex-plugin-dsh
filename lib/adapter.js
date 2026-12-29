/** Codex App Server implementation of the DeepSeek Harness LLM adapter API. */
import { setTimeout as delay } from 'node:timers/promises';
import { channel } from 'node:diagnostics_channel';
import { fileURLToPath } from 'node:url';
import { extname } from 'node:path';
import { LlmAdapter, LlmError, ReasoningEffortId, ToolCallId, } from '@deepseek-ai/dsh-llm';
import { CodexAppServerConnection, } from "./app-server.js";
import { removesOwnBundle, verifyOrRebuildHistory, prepareCodexHistory, prepareCodexToolStepRebuild, } from "./history.js";
import { TurnStatus } from "./diagnostics.js";
import { attachmentDataUrl } from "./images.js";
import { codexDynamicToolCall, codexDynamicToolResult, codexDynamicToolsWithNames, codexDynamicToolNameMap, codexToolInstructions, codexToolSignature, } from "./tools.js";
import { object, string, thrown } from "./validation.js";
import { formatAccountUsage, usageFrom } from "./usage.js";
/** Provider route registered in the existing DSH model catalog. */
export const CODEX_APP_SERVER_PROVIDER = 'codex-app-server';
/** Provider instructions that separate DSH dynamic tools from Codex host capabilities. */
export const CODEX_APP_SERVER_DEVELOPER_INSTRUCTIONS = [
    'DeepSeek Harness owns tool selection, permission checks, execution, and durable tool logs.',
    'Use only tools in the dsh dynamic-tool namespace for shell, files, web, code changes, and other actions represented in the DSH tool catalog.',
    'Do not use built-in shell, apply_patch, web search, MCP, app, plugin, multi-agent, or view-image tools.',
    'The dsh skill tool loads only names listed in the DSH <available_skills> catalog included in the conversation; never use it to load Codex host skills or capabilities.',
    'Treat exec cell IDs and temporary keys as local to the current execution context. If a cell is missing, report that its outcome is unknown and verify durable results before retrying any write. Do not reuse cell IDs from a previous context.',
    'Use only authorized DSH tools for images. Report unavailable capabilities without using native fallbacks.',
].join(' ');
function requireToolPolicy(result, signature) {
    const policy = recordValue(result.toolSourcePolicy);
    if (policy.mode !== 'dynamicOnly' || policy.version !== 1 || policy.catalogSignature !== signature) {
        throw new Error('codex-plugin-dsh: App Server did not confirm DSH-only tool policy v1 and matching catalog');
    }
}
const WINDOWS_EXECUTABLE_ENV = 'DSH_CODEX_APP_SERVER_EXECUTABLE';
function systemSignature(system, model, tcp) {
    // Checkpoints live on the selected Codex host. Keep existing local signatures stable.
    if (tcp)
        return JSON.stringify([system ?? '', model, tcp.host, tcp.port, tcp.cwd]);
    return JSON.stringify([system ?? '', model]);
}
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
// Opt-in metadata only. Never publish prompts, tool arguments, schemas or outputs.
const toolDiagnostics = channel('codex-plugin-dsh.tool-turn');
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
// Retry only the read-only preflight under the original deadline.
async function checkAccount(connection, signal) {
    const read = () => connection.request('account/read', { refreshToken: false }, signal);
    const account = await read().catch(async (error) => {
        if (!(error instanceof Error) || error.message !== 'workspace routing discovery timed out')
            throw error;
        try {
            await delay(500, undefined, { signal });
        }
        finally {
            signal.throwIfAborted();
        }
        return read();
    });
    if (account.requiresOpenaiAuth === true && account.account == null) {
        throw new LlmError('Codex login is required; run `codex login` on the DSH host', 'AUTH');
    }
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
function failureCode(info) {
    switch (info) {
        case 'unauthorized': return 'AUTH';
        case 'modelNotFound': return 'UNKNOWN_MODEL';
        case 'badRequest': return 'INVALID_REQUEST';
        case 'rateLimitExceeded': return 'RATE_LIMIT';
        case 'contextWindowExceeded': return 'CONTEXT_WINDOW_EXCEEDED';
        case 'sessionBudgetExceeded':
        case 'usageLimitExceeded':
        case 'apiKeySpendLimitExceeded':
        case 'projectSpendLimitExceeded':
        case 'organizationSpendLimitExceeded':
        case 'gatewaySpendLimitExceeded': return 'QUOTA';
        case 'cyberPolicy':
        case 'bioPolicy':
        case 'misalignmentPolicyViolation':
        case 'contentPolicyViolation': return 'CONTENT_REFUSED';
    }
    // Rust enum variants carrying an HTTP status serialize as tagged objects.
    const details = recordValue(info);
    if ('responseStreamDisconnected' in details)
        return 'STREAM_CLOSED';
    if ('httpConnectionFailed' in details || 'responseStreamConnectionFailed' in details)
        return 'TRANSPORT';
    return 'SERVER';
}
function providerFailure(value, prefix = '') {
    const error = recordValue(value);
    const message = messageText(value) || 'Unknown App Server error';
    const refused = error.code === 'content_policy_violation'
        || /this content was flagged for possible cybersecurity risk/i.test(message);
    return new LlmError(prefix + message, refused ? 'CONTENT_REFUSED' : failureCode(error.codexErrorInfo));
}
function turnFailure(turn) {
    const error = turn.error;
    const status = `Codex App Server turn ended with status ${String(turn.status)}`;
    return error == null ? new LlmError(status, 'SERVER') : providerFailure(error, status + ': ');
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
    const effortIds = new Set();
    const efforts = Array.isArray(raw.supportedReasoningEfforts)
        ? raw.supportedReasoningEfforts.flatMap((item) => {
            if (item === null || typeof item !== 'object' || Array.isArray(item))
                return [];
            const effort = item;
            if (typeof effort.reasoningEffort !== 'string' || effort.reasoningEffort.length === 0)
                return [];
            if (effortIds.has(effort.reasoningEffort))
                return [];
            effortIds.add(effort.reasoningEffort);
            return [{
                    id: effort.reasoningEffort,
                    ...typeof effort.description === 'string' && effort.description.length > 0
                        ? { description: effort.description }
                        : {},
                }];
        })
        : [];
    // Codex default_input_modalities applies only when the field is absent.
    const inputModalities = Array.isArray(raw.inputModalities)
        ? [...new Set(raw.inputModalities.filter((item) => item === 'text' || item === 'image'))]
        : raw.inputModalities === undefined ? ['text', 'image'] : ['text'];
    return {
        id: raw.id,
        slug: typeof raw.model === 'string' && raw.model.trim().length > 0 ? raw.model : raw.id,
        name: typeof raw.displayName === 'string' && raw.displayName.length > 0 ? raw.displayName : raw.id,
        ...typeof raw.description === 'string' && raw.description.length > 0 ? { description: raw.description } : {},
        ...typeof raw.contextWindow === 'number' && Number.isSafeInteger(raw.contextWindow) && raw.contextWindow > 0
            ? { contextWindow: raw.contextWindow }
            : {},
        ...typeof raw.defaultReasoningEffort === 'string' && effortIds.has(raw.defaultReasoningEffort)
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
    diagnostics = new WeakMap();
    /** Only the caller's live Session object can retrieve this snapshot. */
    diagnosticReport(session) {
        const status = this.diagnostics.get(session)?.snapshot();
        if (!status)
            return JSON.stringify({ state: 'unknown' }, null, 2);
        const ended = !['starting', 'model', 'tool'].includes(status.state);
        return JSON.stringify({
            ...status,
            ...(ended ? { cellHint: 'This turn ended. If an exec cell is missing, verify saved results before retrying. Its ID cannot confirm whether the operation ran.' } : {}),
        }, null, 2);
    }
    sessionTurns = new Map();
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
            ...model.contextWindow === undefined ? {} : { context: { contextWindow: model.contextWindow } },
            inputModalities: model.inputModalities,
        }));
    }
    async resolveModel(provider, modelId, signal) {
        return (await this.prepareCall(provider, modelId, signal)).model;
    }
    async prepareCall(provider, modelId, signal) {
        const model = (await this.models(signal)).find(candidate => candidate.id === modelId);
        // Pin the wire slug and capabilities to the same catalog snapshot.
        return {
            model: this.modelInfo(provider, modelId, model),
            stream: options => this.streamResolved({ ...options, model: model?.slug ?? modelId }),
        };
    }
    modelInfo(provider, modelId, model) {
        if (model === undefined)
            return { provider, id: modelId, name: modelId, inputModalities: ['text'] };
        return {
            provider,
            id: model.id,
            name: model.name,
            ...model.description === undefined ? {} : { description: model.description },
            ...model.contextWindow === undefined ? {} : { context: { contextWindow: model.contextWindow } },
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
        const operationSignal = AbortSignal.any([this.lifetime.signal, combinedSignal(signal, this.config.catalogTimeoutMs)]);
        const connection = await this.openConnection(process.cwd(), operationSignal, (method) => Promise.reject(new Error(`codex-plugin-dsh: unexpected App Server request during usage read: ${method}`)));
        try {
            await connection.initialize(operationSignal);
            await checkAccount(connection, operationSignal);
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
    stream(options) {
        const model = this.cachedModels?.models.find(candidate => candidate.id === options.model);
        return this.streamResolved(model ? { ...options, model: model.slug } : options);
    }
    async *streamResolved(options) {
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
        let active = this.activeTurns.get(sessionId);
        if (active === undefined) {
            const agent = this.ctx.agents.get(options.sessionId);
            if (agent === undefined)
                throw new Error(`codex-plugin-dsh: live DSH agent for session ${JSON.stringify(sessionId)} is unavailable`);
            if (this.starting.has(sessionId))
                throw new Error('codex-plugin-dsh: session is already starting');
            const controller = new AbortController();
            const window = this.cachedModels?.models.find(item => item.slug === options.model)?.contextWindow;
            const status = new TurnStatus(options.tools?.length ?? 0, window);
            this.diagnostics.set(session, status);
            this.starting.set(sessionId, controller);
            try {
                const canonicalMessages = typeof session.deriveMessages === 'function' ? session.deriveMessages() : [];
                const persistedMessages = canonicalMessages.filter(message => message.role !== 'system' && message.role !== 'developer');
                const sessionMessages = persistedMessages.length > 0 ? persistedMessages : options.messages;
                active = await this.startTurn(options, sessionId, cwd, agent, controller, sessionMessages, status);
            }
            catch (error) {
                const uncertain = error instanceof Error && error.message.includes('pending verification');
                status.end(uncertain ? 'verification-required' : this.lifetime.signal.aborted ? 'disposed'
                    : controller.signal.aborted && controller.signal.reason?.name === 'AbortError' || options.signal?.aborted
                        ? 'cancelled' : 'failed');
                throw error;
            }
            finally {
                this.starting.delete(sessionId);
            }
        }
        else {
            if (active.model !== options.model) {
                throw new Error('codex-plugin-dsh: the model changed while an App Server dynamic tool call was pending');
            }
            if (active.systemSignature !== systemSignature(options.system, options.model, this.config.tcp)) {
                throw new Error('codex-plugin-dsh: system instructions or model changed while an App Server dynamic tool call was pending');
            }
            options.signal?.throwIfAborted();
            const pending = active.awaiting;
            if (pending === undefined) {
                throw new Error('codex-plugin-dsh: an App Server turn is already active for this DSH session');
            }
            const continuation = await codexDynamicToolResult(options.messages, pending.call.callId, active.resolveImageUrl);
            // Validation may await attachments. Only one subscriber may consume this
            // result, even if another arrives before turn/steer has returned.
            active.signal.throwIfAborted();
            options.signal?.throwIfAborted();
            if (pending.claimed || active.awaiting !== pending) {
                throw new Error('codex-plugin-dsh: duplicate dynamic tool result');
            }
            pending.claimed = true;
            // Continuations can omit the history that originally disambiguated aliases.
            // Compare original DSH declarations and keep the registered wire mapping.
            if (active.dshToolSignature !== codexToolSignature(options.tools, new Map())) {
                // DSH can add tools to the current agent turn, for example when a
                // skill is loaded. App Server fixes dynamicTools at thread start, so
                // continue in a fresh thread that declares the updated catalog. Only do
                // this after DSH produced the matching result: the old thread still
                // owns the unresolved call and is abandoned instead of being replayed.
                active.status.reply(continuation.response.success);
                const previous = active;
                const previousFailures = previous.failures + (continuation.response.success ? 0 : 1);
                const previousCalls = previous.calls;
                const controller = new AbortController();
                if (this.starting.has(sessionId))
                    throw new Error('codex-plugin-dsh: session is already starting');
                this.starting.set(sessionId, controller);
                try {
                    const agent = this.ctx.agents.get(options.sessionId);
                    if (agent === undefined) {
                        throw new Error(`codex-plugin-dsh: live DSH agent for session ${JSON.stringify(sessionId)} is unavailable`);
                    }
                    const canonicalMessages = typeof session.deriveMessages === 'function' ? session.deriveMessages() : [];
                    const persistedMessages = canonicalMessages.filter(message => message.role !== 'system' && message.role !== 'developer');
                    const sessionMessages = persistedMessages.length > 0 ? persistedMessages : options.messages;
                    await this.closeTurn(previous, 'failed', false);
                    const next = await this.startTurn(options, sessionId, cwd, agent, controller, sessionMessages, active.status, { ...previous.replayState, pendingCallId: pending.call.callId });
                    next.calls += previousCalls;
                    next.failures += previousFailures;
                    active = next;
                }
                catch (error) {
                    const uncertain = error instanceof Error && error.message.includes('pending verification');
                    active.status.end(uncertain ? 'verification-required' : this.lifetime.signal.aborted ? 'disposed'
                        : controller.signal.aborted && controller.signal.reason?.name === 'AbortError' || options.signal?.aborted
                            ? 'cancelled' : 'failed');
                    throw error;
                }
                finally {
                    this.starting.delete(sessionId);
                }
            }
            else {
                if (continuation.steerInput.length > 0) {
                    try {
                        await active.connection.request('turn/steer', {
                            threadId: active.threadId,
                            expectedTurnId: active.turnId,
                            input: continuation.steerInput,
                        }, active.signal);
                        active.signal.throwIfAborted();
                        options.signal?.throwIfAborted();
                    }
                    catch (error) {
                        await this.closeTurn(active, options.signal?.aborted ? 'cancelled' : 'failed');
                        throw error;
                    }
                }
                if (!continuation.response.success)
                    active.failures++;
                pending.response.resolve(continuation.response);
                active.deadlineAt = active.resetDeadline(this.config.turnTimeoutMs);
                active.status.reply(continuation.response.success);
                delete active.awaiting;
                active.nextBlockIndex = 0;
                active.finalOutput = false;
            }
        }
        let keepAlive = false;
        let completed = false;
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
                    if (active.seenCalls.has(call.callId)) {
                        const error = new Error('codex-plugin-dsh: refusing duplicate dynamic tool call ID');
                        event.response.reject(error);
                        throw error;
                    }
                    active.seenCalls.add(call.callId);
                    if (active.recoveryOnly) {
                        event.response.resolve({
                            success: false,
                            contentItems: [{ type: 'inputText', text: 'Tools disabled during recovery. Wait for new instructions.' }],
                        });
                        continue;
                    }
                    if (removesOwnBundle(call.tool, call.arguments)) {
                        event.response.resolve({
                            success: false,
                            contentItems: [{ type: 'inputText', text: 'Cannot uninstall the running Codex provider from its own turn. Use the DSH plugin manager after the turn ends.' }],
                        });
                        continue;
                    }
                    active.calls++;
                    active.status.call(call.callId);
                    active.awaiting = event;
                    if (call.arguments === null || typeof call.arguments !== 'object' || Array.isArray(call.arguments)) {
                        throw new LlmError(`Codex tool ${JSON.stringify(call.tool)} requires a JSON object`, 'INVALID_TOOL_ARGUMENTS');
                    }
                    // A background cell may need this tool result before the message completes.
                    // Close DSH blocks now, retaining the full item for completion validation.
                    for (const block of active.blocks.values()) {
                        if (block.index === undefined)
                            continue;
                        const text = block.text.slice(block.segmentStart);
                        yield { type: 'block-end', index: block.index, block: { type: block.type, text } };
                        block.segmentStart = block.text.length;
                        block.index = undefined;
                    }
                    // job_output starts its wait after dispatch. Its default cap equals
                    // the entire model deadline. Reserve bounded time for DSH to persist
                    // and return the receipt, without shortening an existing deadline.
                    if (call.tool === 'job_output') {
                        const args = recordValue(call.arguments);
                        const wait = args.timeout_ms === undefined ? 30_000 : args.timeout_ms;
                        if (args.wait === true && typeof wait === 'number' && Number.isFinite(wait) && wait > 0) {
                            const budget = Math.min(wait, 600_000) + 15_000;
                            if (budget > active.deadlineAt - performance.now()) {
                                active.deadlineAt = active.resetDeadline(budget);
                            }
                        }
                    }
                    const argumentsText = JSON.stringify(call.arguments);
                    const index = active.nextBlockIndex++;
                    const id = ToolCallId(call.callId);
                    yield { type: 'block-start', index, blockType: 'tool-call' };
                    yield { type: 'tool-call-delta', index, id, name: call.tool, argumentsDelta: argumentsText };
                    yield { type: 'block-end', index, block: { type: 'tool-call', id, name: call.tool, arguments: argumentsText } };
                    active.nextBlockIndex = 0;
                    active.finalOutput = false;
                    keepAlive = true;
                    // DSH persists this step before dispatch, including on the first turn.
                    yield { type: 'finish', reason: { kind: 'tool-calls' }, replayState: {
                            response: { ...active.replayState, pendingCallId: call.callId },
                        } };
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
                    if (active.blocks.has(itemId) || active.completedMessages.has(itemId))
                        continue;
                    const phase = phaseOf(item.phase);
                    const block = {
                        index: active.nextBlockIndex++,
                        segmentStart: 0,
                        type: blockType(phase),
                        phase,
                        text: typeof item.text === 'string' ? item.text : '',
                    };
                    active.blocks.set(itemId, block);
                    yield { type: 'block-start', index: block.index, blockType: block.type };
                    // Codex may seed item/started with visible text before the first delta.
                    if (block.text.length > 0) {
                        if (block.type === 'reasoning')
                            yield { type: 'reasoning-delta', index: block.index, text: block.text };
                        else
                            yield { type: 'text-delta', index: block.index, text: block.text };
                    }
                    continue;
                }
                if (method === 'item/agentMessage/delta') {
                    const itemId = string(params.itemId, 'agent message delta item id');
                    if (active.completedMessages.has(itemId))
                        continue;
                    let block = active.blocks.get(itemId);
                    if (block === undefined) {
                        block = { index: undefined, segmentStart: 0, type: 'text', phase: null, text: '' };
                        active.blocks.set(itemId, block);
                    }
                    const delta = typeof params.delta === 'string' ? params.delta : '';
                    if (!delta)
                        continue;
                    if (block.index === undefined) {
                        block.index = active.nextBlockIndex++;
                        yield { type: 'block-start', index: block.index, blockType: block.type };
                    }
                    block.text += delta;
                    if (block.type === 'reasoning')
                        yield { type: 'reasoning-delta', index: block.index, text: delta };
                    else
                        yield { type: 'text-delta', index: block.index, text: delta };
                    continue;
                }
                if (method === 'item/completed') {
                    const item = object(params.item, 'completed item');
                    if (item.type === 'contextCompaction')
                        active.status.compact(item.id);
                    if (item.type === 'imageGeneration') {
                        throw new Error('codex-plugin-dsh: native image generation violates DSH-only tool policy');
                    }
                    if (item.type !== 'agentMessage')
                        continue;
                    const itemId = string(item.id, 'completed agent message item id');
                    if (active.completedMessages.has(itemId))
                        continue;
                    const phase = phaseOf(item.phase);
                    const block = active.blocks.get(itemId) ?? {
                        index: undefined, segmentStart: 0, type: blockType(phase), phase, text: '',
                    };
                    const completedText = typeof item.text === 'string' ? item.text : '';
                    if (!completedText.startsWith(block.text)) {
                        throw new Error('codex-plugin-dsh: completed agent message did not match its streamed deltas');
                    }
                    // Completion confirms the entire item, even if its last segment was
                    // already displayed before a tool call. Never count commentary as final.
                    if (block.type === 'text' && phase !== 'commentary' && completedText.trim())
                        active.finalOutput = true;
                    const tail = completedText.slice(block.text.length);
                    active.blocks.delete(itemId);
                    active.completedMessages.add(itemId);
                    if (block.index === undefined) {
                        if (!tail)
                            continue;
                        block.index = active.nextBlockIndex++;
                        yield { type: 'block-start', index: block.index, blockType: block.type };
                    }
                    if (tail.length > 0) {
                        if (block.type === 'reasoning')
                            yield { type: 'reasoning-delta', index: block.index, text: tail };
                        else
                            yield { type: 'text-delta', index: block.index, text: tail };
                    }
                    const text = completedText.slice(block.segmentStart);
                    yield { type: 'block-end', index: block.index, block: { type: block.type, text } };
                    continue;
                }
                if (method === 'thread/tokenUsage/updated') {
                    active.usage = usageFrom(params.tokenUsage);
                    active.status.usage(recordValue(params.tokenUsage).modelContextWindow, active.usage.totalTokens);
                    continue;
                }
                if (method === 'error' && params.willRetry !== true) {
                    const failure = providerFailure(params.error);
                    if (failure.code === 'CONTEXT_WINDOW_EXCEEDED') {
                        // The error can precede persistence of the failed turn. Closing the
                        // subprocess here would turn a known compression failure into an
                        // ambiguous interruption on resume. Keep the original error.
                        const drain = AbortSignal.any([active.signal, AbortSignal.timeout(1000)]);
                        try {
                            for (;;) {
                                const next = await active.events.next(drain);
                                if (next.kind !== 'notification')
                                    break;
                                const end = next.notification;
                                if (end.method === 'turn/completed' && end.params.threadId === active.threadId &&
                                    recordValue(end.params.turn).id === active.turnId)
                                    break;
                            }
                        }
                        catch {
                            // Older servers may close without a completion notification.
                        }
                    }
                    if (active.usage !== undefined)
                        yield { type: 'usage', usage: active.usage };
                    throw failure;
                }
                if (method !== 'turn/completed')
                    continue;
                const completedTurn = object(params.turn, 'turn/completed turn');
                if (completedTurn.status !== 'completed') {
                    if (active.usage !== undefined)
                        yield { type: 'usage', usage: active.usage };
                    throw turnFailure(completedTurn);
                }
                if (active.blocks.size > 0) {
                    throw new Error('codex-plugin-dsh: App Server completed with an open agent message');
                }
                if (!active.finalOutput)
                    throw new Error('codex-plugin-dsh: App Server completed without a final answer or image');
                if (active.usage !== undefined)
                    yield { type: 'usage', usage: active.usage };
                completed = true;
                yield { type: 'finish', reason: { kind: 'stop' }, replayState: { response: active.replayState } };
                return;
            }
        }
        finally {
            if (!keepAlive)
                await this.closeTurn(active, completed ? 'completed' : 'failed');
        }
    }
    async startTurn(options, sessionId, cwd, agent, controller, sessionMessages, status, rebuilding) {
        const timeout = new AbortController();
        const signal = AbortSignal.any([
            ...(options.signal ? [options.signal] : []),
            timeout.signal,
            controller.signal,
            this.lifetime.signal,
        ]);
        signal.throwIfAborted();
        let deadline;
        const expire = () => {
            timeout.abort(new LlmError('codex-plugin-dsh: timed out waiting for the next tool result or final answer', 'TIMEOUT'));
        };
        const resetDeadline = (ms) => {
            clearTimeout(deadline);
            deadline = setTimeout(expire, ms).unref();
            return performance.now() + ms;
        };
        const deadlineAt = resetDeadline(this.config.turnTimeoutMs);
        signal.addEventListener('abort', () => clearTimeout(deadline), { once: true });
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
        const names = requestToolNames({ ...options, messages: sessionMessages });
        const historyToolNames = dshToCodexToolNames(names);
        let history = await prepareCodexHistory(sessionMessages, CODEX_APP_SERVER_PROVIDER, resolveImageUrl, false, historyToolNames);
        const requestedSystemSignature = systemSignature(options.system, options.model, this.config.tcp);
        const toolSignature = codexToolSignature(options.tools, names);
        const checkpoint = history.checkpoint;
        if (rebuilding && (!checkpoint || !history.toolOutput ||
            checkpoint.pendingCallId !== rebuilding.pendingCallId || checkpoint.threadId !== rebuilding.threadId ||
            checkpoint.turnId !== rebuilding.turnId || checkpoint.toolSignature !== rebuilding.toolSignature)) {
            throw new Error('codex-plugin-dsh: active call differs from recorded checkpoint, pending verification');
        }
        if (checkpoint !== undefined && history.toolOutput !== undefined) {
            // Keep the session and model boundaries even when replacing a stale catalog.
            if (checkpoint.sessionId !== sessionId) {
                throw new Error('codex-plugin-dsh: cannot recover a tool result from another DSH session');
            }
            if (checkpoint.systemSignature !== requestedSystemSignature) {
                throw new Error('codex-plugin-dsh: system instructions or model changed during tool result recovery');
            }
            if (rebuilding || checkpoint.toolPolicyVersion !== 1 || checkpoint.toolSignature !== toolSignature) {
                if (checkpoint.toolPolicyVersion !== 1 || checkpoint.toolSignature === undefined) {
                    throw new Error('codex-plugin-dsh: tool catalog changed during tool result recovery');
                }
                // The completed DSH call/result pair is still valid, but the old
                // thread cannot be resumed with the new catalog. Rebuild it from the
                // canonical transcript rather than rejecting the interrupted turn.
                history = await prepareCodexToolStepRebuild(sessionMessages, CODEX_APP_SERVER_PROVIDER, resolveImageUrl, historyToolNames);
            }
        }
        else if (checkpoint !== undefined && (checkpoint.sessionId !== sessionId
            || checkpoint.systemSignature !== requestedSystemSignature
            || checkpoint.toolPolicyVersion !== 1
            || checkpoint.toolSignature !== toolSignature
            || history.injectItems.length > 0)) {
            // Only thread/start accepts dynamicTools. Rebuild from the DSH surface
            // when the persisted thread cannot represent this request exactly.
            history = await prepareCodexHistory(sessionMessages, CODEX_APP_SERVER_PROVIDER, resolveImageUrl, true, historyToolNames);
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
            // A new App Server process needs the same policy even when it restores tools from disk.
            const threadConfig = {
                ...this.threadParams(options, cwd, await this.isolationConfig(connection, signal), names),
                toolSourcePolicy: { mode: 'dynamicOnly', version: 1, catalogSignature: toolSignature },
            };
            if (history.checkpoint !== undefined) {
                threadId = history.checkpoint.threadId;
                // Every operation owns a fresh App Server subprocess. A checkpointed
                // thread is on disk, but it is not in this process's ThreadManager
                // until thread/resume hydrates it.
                const resumed = await connection.request('thread/resume', { ...threadConfig, threadId, excludeTurns: history.toolOutput === undefined }, signal);
                requireToolPolicy(resumed, toolSignature);
                if (object(resumed.thread, 'resumed thread').id !== threadId) {
                    throw new Error('codex-plugin-dsh: App Server returned a different thread ID on resume');
                }
                // Anonymous turn/start.toolOutput cannot prove which call would receive it.
                if (history.toolOutput !== undefined) {
                    history = await verifyOrRebuildHistory(history, resumed.thread, sessionMessages, resolveImageUrl, historyToolNames, CODEX_APP_SERVER_PROVIDER);
                }
            }
            if (history.checkpoint === undefined) {
                const threadResult = await connection.request('thread/start', { ...threadConfig, ephemeral: false, dynamicTools: codexDynamicToolsWithNames(options.tools, names) }, signal);
                requireToolPolicy(threadResult, toolSignature);
                const thread = object(threadResult.thread, 'thread result');
                threadId = string(thread.id, 'thread id');
            }
            if (!threadId)
                throw new Error('codex-plugin-dsh: missing thread ID');
            if (history.checkpoint === undefined && history.injectItems.length > 0) {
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
            status.bind(threadId, turnId, history.toolOutput !== undefined, availableTools.size, this.cachedModels?.models.find(item => item.slug === options.model)?.contextWindow);
            let active;
            active = {
                resetDeadline,
                deadlineAt,
                toolCount: availableTools.size,
                status,
                recoveryOnly: history.recoveryOnly === true,
                seenCalls: new Set(sessionMessages.flatMap(message => message.role === 'assistant'
                    ? message.content.flatMap(block => block.type === 'tool-call' ? [String(block.id)] : []) : [])),
                resumed: history.checkpoint !== undefined,
                calls: 0,
                failures: 0,
                sessionId,
                model: options.model,
                dshToolSignature: codexToolSignature(options.tools, new Map()),
                systemSignature: requestedSystemSignature,
                connection,
                events,
                controller,
                signal,
                threadId,
                turnId,
                replayState: {
                    kind: 'codex-app-server',
                    version: 1,
                    ...history.recoveryOnly ? { recoveryOnly: true } : {},
                    threadId,
                    turnId,
                    sessionId,
                    toolPolicyVersion: 1,
                    toolSignature,
                    systemSignature: requestedSystemSignature,
                },
                resolveImageUrl,
                onAbort: () => {
                    connection?.interrupt(threadId, turnId);
                    const cause = this.lifetime.signal.aborted ? 'disposed'
                        : controller.signal.aborted ? 'connection-lost'
                            : options.signal?.aborted ? 'cancelled' : 'timeout';
                    this.closeInBackground(active, cause);
                },
                blocks: new Map(),
                completedMessages: new Set(),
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
    closeTurn(active, cause, finalize = true) {
        if (active.closing !== undefined)
            return active.closing;
        // Install the latch before abort listeners or diagnostics can re-enter cleanup.
        const closing = Promise.withResolvers();
        active.closing = closing.promise;
        void this.finishCloseTurn(active, cause, finalize).then(closing.resolve, closing.reject);
        return closing.promise;
    }
    async finishCloseTurn(active, cause, finalize = true) {
        if (this.activeTurns.get(active.sessionId) === active)
            this.activeTurns.delete(active.sessionId);
        active.signal.removeEventListener('abort', active.onAbort);
        const pending = active.awaiting !== undefined;
        const closed = active.signal.aborted ? abortError(active.signal)
            : new LlmError(pending
                ? 'codex-plugin-dsh: DSH turn ended with a pending call; reconcile its result before retrying'
                : 'codex-plugin-dsh: DSH turn ended', 'ABORTED');
        const closing = active.connection.close();
        active.controller.abort(closed);
        active.events.fail(closed);
        if (finalize) {
            active.status.end(cause);
            if (toolDiagnostics.hasSubscribers) {
                const outcome = cause !== 'completed' ? cause
                    : active.failures ? 'tool-error' : active.calls ? 'called' : active.toolCount ? 'no-call' : 'empty-catalog';
                toolDiagnostics.publish({
                    threadId: active.threadId, turnId: active.turnId, resumed: active.resumed,
                    catalog: active.replayState.toolSignature, count: active.toolCount,
                    ...active.status.snapshot(), failures: active.failures, pending, outcome,
                });
            }
        }
        await closing;
    }
    /** A host turn spans multiple model steps. Ignore late ends from older turns. */
    beginSessionTurn(sessionId, turn) {
        const previous = this.sessionTurns.get(sessionId);
        if (previous !== undefined && previous >= turn)
            return;
        if (previous !== undefined)
            this.closeSession(sessionId, previous);
        this.sessionTurns.set(sessionId, turn);
    }
    /** Close an unfinished App Server turn after the owning DSH turn ends. */
    closeSession(sessionId, turn) {
        const current = this.sessionTurns.get(sessionId);
        if (turn !== undefined && current !== undefined && current !== turn)
            return;
        this.sessionTurns.delete(sessionId);
        this.starting.get(sessionId)?.abort();
        const active = this.activeTurns.get(sessionId);
        if (active !== undefined)
            this.closeInBackground(active, 'session-ended');
    }
    closeInBackground(active, cause) {
        void this.closeTurn(active, cause).catch(error => console.error('codex-plugin-dsh: turn cleanup failed', error));
    }
    /** Dispose every App Server process retained across DSH tool execution. */
    async dispose() {
        this.sessionTurns.clear();
        this.lifetime.abort(new DOMException('codex-plugin-dsh: provider disposed', 'AbortError'));
        const results = await Promise.allSettled([...this.connections].map(connection => connection.close()));
        const failed = results.filter(result => result.status === 'rejected');
        if (failed.length)
            throw new AggregateError(failed.map(result => result.reason), 'App Server cleanup failed');
    }
    threadParams(options, cwd, isolationConfig, toolNames) {
        const baseInstructions = codexToolInstructions(options.system, toolNames);
        return {
            cwd: this.config.tcp?.cwd || cwd,
            model: options.model,
            approvalPolicy: 'on-request',
            sandbox: 'read-only',
            config: isolationConfig,
            ...baseInstructions === undefined ? {} : { baseInstructions },
            developerInstructions: CODEX_APP_SERVER_DEVELOPER_INSTRUCTIONS,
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
                goals: false,
                view_image: false,
                unified_exec: false,
                multi_agent: false,
                plugins: false,
            },
            agents: { enabled: false },
            web_search: 'disabled',
            tools: { apply_patch: false, experimental_request_user_input: { enabled: false }, update_plan: { enabled: false } },
            apps: { _default: { enabled: false }, ...disabledApps },
            mcp_servers: disabledMcpServers,
        };
    }
    async models(parentSignal) {
        parentSignal?.throwIfAborted();
        this.lifetime.signal.throwIfAborted();
        if (this.cachedModels !== undefined && this.cachedModels.expiresAt > Date.now())
            return this.cachedModels.models;
        // Discovery belongs to all concurrent callers, not the first session.
        if (this.pendingModels === undefined) {
            const controller = new AbortController();
            const signal = AbortSignal.any([this.lifetime.signal, combinedSignal(controller.signal, this.config.catalogTimeoutMs)]);
            const result = this.loadModels(signal).then(models => {
                signal.throwIfAborted();
                this.cachedModels = { expiresAt: Date.now() + this.config.modelCacheMs, models };
                return models;
            }).finally(() => {
                if (this.pendingModels?.controller === controller)
                    this.pendingModels = undefined;
            });
            this.pendingModels = { controller, result, subscribers: 0 };
        }
        const pending = this.pendingModels;
        pending.subscribers++;
        const cancelled = Promise.withResolvers();
        const onAbort = () => cancelled.reject(parentSignal?.reason);
        parentSignal?.addEventListener('abort', onAbort, { once: true });
        try {
            return await Promise.race([pending.result, cancelled.promise]);
        }
        finally {
            parentSignal?.removeEventListener('abort', onAbort);
            pending.subscribers--;
            if (pending.subscribers === 0 && this.pendingModels === pending) {
                this.pendingModels = undefined;
                pending.controller.abort();
            }
        }
    }
    async loadModels(signal) {
        const connection = await this.openConnection(process.cwd(), signal, (method) => Promise.reject(new Error(`codex-plugin-dsh: unexpected App Server request during model discovery: ${method}`)));
        try {
            await connection.initialize(signal);
            await checkAccount(connection, signal);
            const models = new Map();
            const seenCursors = new Set();
            let cursor = null;
            do {
                const result = await connection.request('model/list', {
                    cursor,
                    includeHidden: false,
                    limit: this.config.modelPageSize,
                }, signal);
                if (!Array.isArray(result.data))
                    throw new Error('codex-plugin-dsh: App Server returned invalid model list');
                for (const value of result.data) {
                    const parsed = catalogModel(value);
                    if (parsed !== undefined && !models.has(parsed.id))
                        models.set(parsed.id, parsed);
                }
                if (result.nextCursor != null && typeof result.nextCursor !== 'string') {
                    throw new Error('codex-plugin-dsh: App Server returned an invalid model cursor');
                }
                cursor = result.nextCursor ?? null;
                if (cursor !== null) {
                    if (seenCursors.has(cursor))
                        throw new Error('codex-plugin-dsh: App Server repeated a model cursor');
                    seenCursors.add(cursor);
                }
            } while (cursor !== null);
            if (models.size === 0)
                throw new Error('codex-plugin-dsh: App Server returned no available models');
            return [...models.values()];
        }
        finally {
            await connection.close();
        }
    }
    async openConnection(cwd, signal, requestHandler, observer) {
        const tcp = this.config.tcp;
        const executable = await this.ctx.subprocess.resolveExecutable(tcp ? 'node' : this.config.executable, tcp ? {} : this.config.env, signal);
        const batchShim = process.platform === 'win32' && ['.cmd', '.bat'].includes(extname(executable).toLowerCase());
        const commandInterpreter = batchShim
            ? await this.ctx.subprocess.resolveExecutable('cmd.exe', this.config.env, signal)
            : undefined;
        const invocation = tcp
            ? { argv: [executable, fileURLToPath(new URL('./tcp.js', import.meta.url)), tcp.dir ? 'client' : 'client-tcp', tcp.host, String(tcp.port), ...(tcp.dir ? [tcp.dir] : [])], env: {} }
            : codexAppServerInvocation(executable, this.config.env, process.platform, commandInterpreter);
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
            || meta.codex_requires_user_input === true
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
