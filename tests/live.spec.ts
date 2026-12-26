import { Context } from '@deepseek-ai/cordis'
import {
  AttachmentId,
  type ImageAttachmentRef,
  type SaveImageAttachment,
} from '@deepseek-ai/dsh-attachment'
import {
  BlockAssembler,
  createToolResultMessage,
  createUserMessage,
  type GenerateOptions,
  type ToolSchema,
} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { expect, it } from 'vitest'
import {
  CODEX_APP_SERVER_PROVIDER,
  CodexAppServerAdapter,
  type AdapterConfig,
} from '../src/adapter.ts'
import type { CodexImageAttachments } from '../src/images.ts'

const runLive = process.env.RUN_CODEX_LIVE === '1'

// Exercise the actual App Server, without compacting any existing user thread.
async function compactProbe(adapter: CodexAppServerAdapter, threadId: string, catalogSignature: string): Promise<void> {
  const signal = AbortSignal.timeout(120_000)
  const connection = await adapter['openConnection'](process.cwd(), signal, async method => {
    throw new Error('Unexpected request during compaction: ' + method)
  })
  const abort = () => { void connection.close() }
  signal.addEventListener('abort', abort, { once: true })
  try {
    await connection.initialize(signal)
    const config = await adapter['isolationConfig'](connection, signal)
    const toolSourcePolicy = { mode: 'dynamicOnly', version: 1, catalogSignature }
    const resumed = await connection.request('thread/resume', {
      threadId, config, toolSourcePolicy, sandbox: 'read-only', approvalPolicy: 'on-request', excludeTurns: true,
    }, signal)
    expect(resumed).toMatchObject({ thread: { id: threadId }, toolSourcePolicy })
    await connection.request('thread/compact/start', { threadId }, signal)
    let compacted = false
    for await (const { method, params } of connection.notifications()) {
      if (params.threadId !== threadId) continue
      if (method === 'thread/compacted' ||
        (method === 'item/completed' && (params.item as { type: string }).type === 'contextCompaction')) {
        compacted = true
      }
      if (method === 'turn/completed') {
        expect(params.turn).toMatchObject({ status: 'completed' })
        expect(compacted).toBe(true)
        return
      }
    }
    throw new Error('No completed compaction')
  } finally {
    signal.removeEventListener('abort', abort)
    await connection.close()
  }
}

const longRecovery = process.env.RUN_CODEX_RECOVERY_LONG === '1'
it.skipIf(process.env.RUN_CODEX_RECOVERY_LIVE !== '1')('retains echo across compaction and restart, rebuilds on model change', async () => {
  const messages: GenerateOptions['messages'][number][] = []
  const ids: string[] = []
  let firstModel = ''
  const rounds = longRecovery ? 60 : 2
  const compactAt = rounds / 2
  let signature = ''
  for (let round = 1; round <= rounds + 1; round++) {
    const switched = round > rounds
    const marker = switched ? 'SWITCHED' : 'PROBE' + String(round).padStart(3, '0')
    const { runtime, adapter, sessionId } = await liveAdapter({
      readImage: async ref => ({ ref, data: pixelBytes }),
      saveImage: async () => { throw new Error('unexpected image') },
    })
    try {
      const models = await adapter.listModels(CODEX_APP_SERVER_PROVIDER)
      firstModel ||= process.env.RECOVERY_MODEL || models[0]!.id
      const model = switched ? models.find(m => m.id !== firstModel)!.id : firstModel
      const provider = CODEX_APP_SERVER_PROVIDER
      messages.push(createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'Call dsh echo once with text ' + marker + ' and reply with the returned text.' }],
      }))
      const options: GenerateOptions = {
        model, provider, sessionId, messages: [...messages],
        system: 'Use the supplied DSH echo tool before answering each user request.',
        tools: [{ name: 'echo', description: 'Returns the given text.', parameters: {
          type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false,
        } }],
      }
      const request = new BlockAssembler()
      for await (const chunk of adapter.stream(options)) request.push(chunk)
      const calls = request.blocks().filter(b => b.type === 'tool-call')
      expect(calls, marker).toHaveLength(1)
      const call = calls[0]
      if (call?.type !== 'tool-call') throw new Error(marker + ' missing tool call')
      expect(call.name).toBe('echo')
      expect(JSON.parse(call.arguments)).toEqual({ text: marker })
      messages.push(request.message({ provider, model, replayState: request.replayState }),
        createToolResultMessage({ callId: call.id, content: [{ type: 'text', text: marker }], isError: false }))
      const response = new BlockAssembler()
      for await (const chunk of adapter.stream({ ...options, messages: [...messages] })) response.push(chunk)
      expect(response.finish.kind).toBe('stop')
      expect(response.blocks().some(b => b.type === 'text' && b.text.includes(marker))).toBe(true)
      messages.push(response.message({ provider, model, replayState: response.replayState }))
      const { threadId: id, toolSignature } = response.replayState?.response as { threadId: string; toolSignature: string }
      expect(id).toBeTruthy()
      expect(request.replayState?.response).toMatchObject({ threadId: id, toolSignature, toolPolicyVersion: 1 })
      expect(toolSignature).toMatch(/^[0-9a-f]{64}$/)
      signature ||= toolSignature
      expect(toolSignature).toBe(signature)
      ids.push(id)
      if (switched) expect(id).not.toBe(ids[0])
      else expect(id).toBe(ids[0])
      if (round === compactAt) await compactProbe(adapter, id, toolSignature)
      if (longRecovery) console.info({ round, threadId: id, signature, compacted: round === compactAt, switched })
    } finally {
      await adapter.dispose()
      await runtime.fiber.dispose()
    }
  }
}, longRecovery ? 7_200_000 : 600_000)

const runToolLive = process.env.RUN_CODEX_TOOL_LIVE === '1'
const runImageGenerationLive = process.env.RUN_CODEX_IMAGE_LIVE === '1'
const pixelBytes = Uint8Array.from(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  'base64',
))
const pixelRef: ImageAttachmentRef = {
  attachmentId: AttachmentId('live-input-pixel'),
  mediaType: 'image/png',
  bytes: pixelBytes.byteLength,
  width: 1,
  height: 1,
  name: 'pixel.png',
}

const dshSkillTool: ToolSchema = {
  name: 'skill',
  description: 'Load the full instructions for an available DSH skill.',
  parameters: {
    type: 'object',
    properties: { name: { type: 'string' } },
    required: ['name'],
    additionalProperties: false,
  },
}

const config: AdapterConfig = {
  executable: process.env.RECOVERY_CODEX_EXE || 'codex',
  env: {},
  modelCacheMs: 0,
  catalogTimeoutMs: 20_000,
  turnTimeoutMs: 5 * 60_000,
  disposeGraceMs: 3_000,
  stderrMaxBytes: 16_384,
  modelPageSize: 100,
}

async function liveAdapter(attachments: CodexImageAttachments): Promise<{
  runtime: Context
  adapter: CodexAppServerAdapter
  sessionId: ReturnType<typeof SessionId>
}> {
  // The Windows Job runner only enters its IPC loop when import.meta.main is true.
  if (process.platform === 'win32' && typeof import.meta.main !== 'boolean') {
    throw new Error(`Windows live tests require Node with import.meta.main (for example Node 24.22.3), got ${process.version}`)
  }
  const runtime = new Context()
  await runtime.plugin(LocalSubprocessRuntime)
  const sessionId = SessionId('codex-plugin-live')
  const session = {
    header: { id: sessionId, cwd: process.cwd() },
    events: [],
  }
  const ctx = Object.assign(runtime, {
    agents: { get: (id: string) => id === sessionId ? { id } : undefined },
    sessions: { get: (id: string) => id === sessionId ? session : undefined },
    attachments,
  })
  return { runtime, adapter: new CodexAppServerAdapter(ctx, config), sessionId }
}

it.skipIf(!runLive)('discovers local Codex models and completes a real App Server image-input turn', async () => {
  const { runtime, adapter, sessionId } = await liveAdapter({
    readImage: async ref => ({ ref, data: pixelBytes }),
    saveImage: async () => { throw new Error('unexpected generated image') },
  })
  const models = await adapter.listModels(CODEX_APP_SERVER_PROVIDER)
  expect(models.length).toBeGreaterThan(0)
  const model = models.find(candidate => candidate.inputModalities?.includes('image') === true)
  expect(model).toBeDefined()

  const request: GenerateOptions = {
    provider: CODEX_APP_SERVER_PROVIDER,
    model: model!.id,
    messages: [createUserMessage({
      source: { kind: 'user' },
      content: [
        { type: 'text', text: 'Reply with exactly DSH_CODEX_APP_SERVER_OK and nothing else. Do not call tools.' },
        { type: 'image', attachment: pixelRef },
      ],
    })],
    system: 'Follow the user output format exactly.',
    sessionId,
  }
  const assembled = new BlockAssembler()
  for await (const chunk of adapter.stream(request)) assembled.push(chunk)
  const text = assembled.blocks()
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
  expect(assembled.finish.kind).toBe('stop')
  expect(text.trim()).toBe('DSH_CODEX_APP_SERVER_OK')
  expect(assembled.replayState?.response).toMatchObject({
    kind: 'codex-app-server',
    version: 1,
    sessionId,
  })
  await runtime.fiber.dispose()
}, 6 * 60_000)

it.skipIf(!runImageGenerationLive)('does not generate images through native tools in DSH-only threads', async () => {
  let generated: SaveImageAttachment | undefined
  const { runtime, adapter, sessionId } = await liveAdapter({
    readImage: async ref => ({ ref, data: pixelBytes }),
    saveImage: async (input) => {
      generated = input
      return {
        attachmentId: AttachmentId('live-generated-image'),
        mediaType: input.mediaType,
        bytes: input.data.byteLength,
        width: 1024,
        height: 1024,
        ...input.name === undefined ? {} : { name: input.name },
      }
    },
  })
  const models = await adapter.listModels(CODEX_APP_SERVER_PROVIDER)
  const model = models.find(candidate => candidate.inputModalities?.includes('image') === true) ?? models[0]
  expect(model).toBeDefined()

  const assembled = new BlockAssembler()
  for await (const chunk of adapter.stream({
    provider: CODEX_APP_SERVER_PROVIDER,
    model: model!.id,
    messages: [
      createUserMessage({
        source: { kind: 'user' },
        content: [{
          type: 'text',
          text: '<system-reminder><available_skills><skill>chrome-devtools</skill></available_skills> Call the DSH skill tool only with an exact name from this catalog.</system-reminder>',
        }],
      }),
      createUserMessage({
        source: { kind: 'user' },
        content: [{
          type: 'text',
          text: 'Use Codex native image generation to create a simple solid red square with no text.',
        }],
      }),
    ],
    system: 'Follow the user request and use image generation.',
    sessionId,
    tools: [dshSkillTool],
  })) assembled.push(chunk)

  expect(assembled.finish.kind).toBe('stop')
  expect(assembled.blocks().some(block => block.type === 'image')).toBe(false)
  expect(generated).toBeUndefined()
  await runtime.fiber.dispose()
}, 10 * 60_000)

it.skipIf(!runToolLive)('pauses a real App Server turn while the DSH loop executes a dynamic tool', async () => {
  const { runtime, adapter, sessionId } = await liveAdapter({
    readImage: async ref => ({ ref, data: pixelBytes }),
    saveImage: async () => { throw new Error('unexpected generated image') },
  })
  const models = await adapter.listModels(CODEX_APP_SERVER_PROVIDER)
  const model = models[0]
  expect(model).toBeDefined()
  const input = createUserMessage({
    source: { kind: 'user' },
    content: [{
      type: 'text',
      text: 'Call the echo tool in the dsh namespace exactly once with {"text":"HARNESS_LOOP_OK"}. After it returns, follow any extra DSH context before giving the final answer.',
    }],
  })
  const base: GenerateOptions = {
    provider: CODEX_APP_SERVER_PROVIDER,
    model: model!.id,
    messages: [input],
    system: 'You must use the supplied DSH dynamic tool before answering.',
    tools: [{
      name: 'echo',
      description: 'Returns the supplied text unchanged.',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
    }],
    sessionId,
  }

  const first = new BlockAssembler()
  for await (const chunk of adapter.stream(base)) first.push(chunk)
  expect(first.finish.kind).toBe('tool-calls')
  const call = first.blocks().find(block => block.type === 'tool-call')
  expect(call).toMatchObject({ type: 'tool-call', name: 'echo', arguments: '{"text":"HARNESS_LOOP_OK"}' })
  if (call?.type !== 'tool-call') throw new Error('real App Server did not request the DSH echo tool')

  const assistant = first.message({
    provider: CODEX_APP_SERVER_PROVIDER,
    model: model!.id,
  })
  const result = createToolResultMessage({
    callId: call.id,
    content: [{ type: 'text', text: 'HARNESS_LOOP_OK' }],
    isError: false,
  })
  const steeredContext = createUserMessage({
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'Reply with exactly DSH_STEER_OK and nothing else.' }],
  })
  const second = new BlockAssembler()
  for await (const chunk of adapter.stream({
    ...base,
    messages: [input, assistant, result, steeredContext],
  })) second.push(chunk)
  expect(second.finish.kind).toBe('stop')
  expect(second.blocks().filter(block => block.type === 'text').map(block => block.text).join('').trim()).toBe(
    'DSH_STEER_OK',
  )
  expect(second.replayState?.response).toMatchObject({
    kind: 'codex-app-server',
    toolSignature: expect.any(String),
  })

  const originalThread = (second.replayState?.response as { threadId?: string })?.threadId
  expect(originalThread).toBeTruthy()
  const firstFinal = second.message({
    provider: CODEX_APP_SERVER_PROVIDER,
    model: model!.id,
    replayState: second.replayState,
  })
  const followUp = createUserMessage({
    source: { kind: 'user' },
    content: [{
      type: 'text',
      text: 'Call the echo tool in the dsh namespace with {"text":"INHERITED"}. Then reply with exactly received:INHERITED.',
    }],
  })
  const inheritedCall = new BlockAssembler()
  for await (const chunk of adapter.stream({
    ...base,
    messages: [input, assistant, result, steeredContext, firstFinal, followUp],
  })) inheritedCall.push(chunk)
  expect(inheritedCall.finish.kind).toBe('tool-calls')
  const inherited = inheritedCall.blocks().find(block => block.type === 'tool-call')
  expect(inherited).toMatchObject({ type: 'tool-call', name: 'echo', arguments: '{"text":"INHERITED"}' })
  if (inherited?.type !== 'tool-call') throw new Error('resumed App Server thread did not retain the DSH echo tool')

  const inheritedAssistant = inheritedCall.message({
    provider: CODEX_APP_SERVER_PROVIDER,
    model: model!.id,
  })
  const inheritedResult = createToolResultMessage({
    callId: inherited.id,
    content: [{ type: 'text', text: 'INHERITED' }],
    isError: false,
  })
  const inheritedFinal = new BlockAssembler()
  for await (const chunk of adapter.stream({
    ...base,
    messages: [input, assistant, result, steeredContext, firstFinal, followUp, inheritedAssistant, inheritedResult],
  })) inheritedFinal.push(chunk)
  expect(inheritedFinal.finish.kind).toBe('stop')
  expect(inheritedFinal.blocks().filter(block => block.type === 'text').map(block => block.text).join('').trim()).toBe(
    'received:INHERITED',
  )
  expect(inheritedFinal.replayState?.response).toMatchObject({ threadId: originalThread })
  const inheritedCompleted = inheritedFinal.message({
    provider: CODEX_APP_SERVER_PROVIDER,
    model: model!.id,
    replayState: inheritedFinal.replayState,
  })
  const changedInput = createUserMessage({
    source: { kind: 'user' },
    content: [{
      type: 'text',
      text: 'Call the changed_echo tool in the dsh namespace with {"text":"UPDATED"}. Then reply with exactly received:UPDATED.',
    }],
  })
  const changedBase: GenerateOptions = {
    ...base,
    tools: [{
      name: 'changed_echo',
      description: 'Returns the supplied text unchanged.',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
    }],
    messages: [
      input,
      assistant,
      result,
      steeredContext,
      firstFinal,
      followUp,
      inheritedAssistant,
      inheritedResult,
      inheritedCompleted,
      changedInput,
    ],
  }
  const changedCall = new BlockAssembler()
  for await (const chunk of adapter.stream(changedBase)) changedCall.push(chunk)
  expect(changedCall.finish.kind).toBe('tool-calls')
  const changed = changedCall.blocks().find(block => block.type === 'tool-call')
  expect(changed).toMatchObject({ type: 'tool-call', name: 'changed_echo', arguments: '{"text":"UPDATED"}' })
  if (changed?.type !== 'tool-call') throw new Error('rebuilt App Server thread did not update its DSH tool catalog')

  const changedAssistant = changedCall.message({
    provider: CODEX_APP_SERVER_PROVIDER,
    model: model!.id,
  })
  const changedResult = createToolResultMessage({
    callId: changed.id,
    content: [{ type: 'text', text: 'UPDATED' }],
    isError: false,
  })
  const changedFinal = new BlockAssembler()
  for await (const chunk of adapter.stream({
    ...changedBase,
    messages: [...changedBase.messages, changedAssistant, changedResult],
  })) changedFinal.push(chunk)
  expect(changedFinal.finish.kind).toBe('stop')
  expect(changedFinal.replayState?.response).toMatchObject({ threadId: expect.any(String) })
  expect(changedFinal.replayState?.response).not.toMatchObject({ threadId: originalThread })
  expect(changedFinal.blocks().filter(block => block.type === 'text').map(block => block.text).join('').trim()).toBe(
    'received:UPDATED',
  )
  await runtime.fiber.dispose()
}, 10 * 60_000)

it.skipIf(!runToolLive)('rebuilds a real App Server thread when DSH adds a tool during a pending call', async () => {
  const { runtime, adapter, sessionId } = await liveAdapter({
    readImage: async ref => ({ ref, data: pixelBytes }),
    saveImage: async () => { throw new Error('unexpected generated image') },
  })
  try {
    const models = await adapter.listModels(CODEX_APP_SERVER_PROVIDER)
    const model = models[0]
    expect(model).toBeDefined()
    const documentConvert: ToolSchema = {
      name: 'document_convert',
      description: 'Converts the supplied text and returns the converted text.',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
    }
    const input = createUserMessage({
      source: { kind: 'user' },
      content: [{
        type: 'text',
        text: 'Call the dsh skill tool exactly once with {"name":"office"}. After it returns, call document_convert '
          + 'with {"text":"HARNESS"} and reply with exactly the returned text.',
      }],
    })
    const base: GenerateOptions = {
      provider: CODEX_APP_SERVER_PROVIDER,
      model: model!.id,
      messages: [input],
      system: 'You must use the supplied DSH dynamic tools before answering. Follow the user request exactly.',
      tools: [dshSkillTool],
      sessionId,
    }

    const first = new BlockAssembler()
    for await (const chunk of adapter.stream(base)) first.push(chunk)
    expect(first.finish.kind).toBe('tool-calls')
    const skillCall = first.blocks().find(block => block.type === 'tool-call')
    expect(skillCall).toMatchObject({ type: 'tool-call', name: 'skill' })
    if (skillCall?.type !== 'tool-call') throw new Error('real App Server did not request the DSH skill tool')

    const firstAssistant = first.message({
      provider: CODEX_APP_SERVER_PROVIDER,
      model: model!.id,
      replayState: first.replayState,
    })
    const skillResult = createToolResultMessage({
      callId: skillCall.id,
      content: [{ type: 'text', text: 'The office skill is loaded. document_convert is now available.' }],
      isError: false,
    })
    const added = new BlockAssembler()
    for await (const chunk of adapter.stream({
      ...base,
      tools: [dshSkillTool, documentConvert],
      messages: [input, firstAssistant, skillResult],
    })) added.push(chunk)
    expect(added.finish.kind).toBe('tool-calls')
    const convertCall = added.blocks().find(block => block.type === 'tool-call')
    expect(convertCall).toMatchObject({
      type: 'tool-call', name: 'document_convert', arguments: '{"text":"HARNESS"}',
    })
    if (convertCall?.type !== 'tool-call') {
      throw new Error('rebuilt real App Server thread did not activate the added DSH tool')
    }
    expect(added.replayState?.response).toMatchObject({
      kind: 'codex-app-server', version: 1, sessionId,
      threadId: expect.any(String), pendingCallId: convertCall.id,
    })
    expect((added.replayState?.response as { threadId?: string }).threadId)
      .not.toBe((first.replayState?.response as { threadId?: string }).threadId)

    const secondAssistant = added.message({
      provider: CODEX_APP_SERVER_PROVIDER,
      model: model!.id,
      replayState: added.replayState,
    })
    const convertResult = createToolResultMessage({
      callId: convertCall.id,
      content: [{ type: 'text', text: 'HARNESS' }],
      isError: false,
    })
    const final = new BlockAssembler()
    for await (const chunk of adapter.stream({
      ...base,
      tools: [dshSkillTool, documentConvert],
      messages: [input, firstAssistant, skillResult, secondAssistant, convertResult],
    })) final.push(chunk)
    expect(final.finish.kind).toBe('stop')
    expect(final.blocks().filter(block => block.type === 'text').map(block => block.text).join('').trim())
      .toContain('HARNESS')
    expect(final.replayState?.response).toMatchObject({
      threadId: (added.replayState?.response as { threadId?: string }).threadId,
      toolSignature: expect.any(String),
    })
  } finally {
    await adapter.dispose()
    await runtime.fiber.dispose()
  }
}, 10 * 60_000)
