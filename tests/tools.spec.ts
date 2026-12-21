import { AttachmentId, type ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { ToolCallId, createToolResultMessage, createUserMessage, type ToolSchema } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import {
  codexDynamicToolCall,
  codexDynamicToolNameMap,
  codexToolInstructions,
  codexDynamicToolResult,
  codexDynamicTools,
  codexToolSignature,
} from '../src/tools.ts'

const echo: ToolSchema = {
  name: 'echo',
  description: 'Return the supplied text.',
  parameters: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  },
}

describe('Codex dynamic DSH tools', () => {
  it('round-trips reserved, long and non-ASCII names without stealing existing identifiers', () => {
    const names = ['mcp', 'mcp__read', 'dsh_mcp__read', 'x'.repeat(129), 'repo.read', 'repo/read', '查找']
    const map = codexDynamicToolNameMap([...names, 'mcp'])
    expect(map.size).toBe(names.length)
    expect(map.get('dsh_mcp__read')).toBe('dsh_mcp__read')
    expect(map).toEqual(codexDynamicToolNameMap([...names].reverse()))
    const tools = codexDynamicTools(names.map(name => ({ ...echo, name })))[0]!.tools
    expect(new Set(tools.map(tool => tool.name)).size).toBe(names.length)
    for (const [i, tool] of tools.entries()) {
      expect(tool.name).toMatch(/^[a-zA-Z0-9_-]{1,128}$/)
      expect(tool.name).not.toMatch(/^mcp(?:__|$)/)
      expect(codexDynamicToolCall({
        threadId: 't', turnId: 'u', callId: 'c', namespace: 'dsh', tool: tool.name, arguments: {},
      }, new Set(names), map).tool).toBe(names[i])
    }
  })

  it('rewrites exact identifiers once and leaves embedded names and literal punctuation intact', () => {
    const map = codexDynamicToolNameMap(['mcp', 'mcp__read', 'mcp__read_more', 'dsh_mcp__read', 'repo.read'])
    const aliases = new Map([...map].map(([key, name]) => [name, key]))
    expect(codexToolInstructions('mcp mcp__read mcp__read_more dsh_mcp__read mcp__reader (repo.read) repoXread', map))
      .toBe(['dsh_mcp', aliases.get('mcp__read'), 'dsh_mcp__read_more', 'dsh_mcp__read',
        'mcp__reader', '(' + aliases.get('repo.read') + ')', 'repoXread'].join(' '))
  })

  it('rejects empty names and duplicate declarations before starting a thread', () => {
    expect(() => codexDynamicTools([{ ...echo, name: '' }])).toThrow(/empty/)
    expect(() => codexDynamicTools([echo, echo])).toThrow(/duplicate/)
  })

  it('registers the exact assembled schemas under the DSH namespace', () => {
    expect(codexDynamicTools([echo])).toEqual([{
      type: 'namespace',
      name: 'dsh',
      description: 'Tools assembled and executed by DeepSeek Harness for this session.',
      tools: [{
        type: 'function',
        name: 'echo',
        description: 'Return the supplied text.',
        inputSchema: echo.parameters,
      }],
    }])
    expect(codexDynamicTools([])).toEqual([])
    expect(codexToolSignature([echo])).toBe(codexToolSignature([echo]))
    expect(codexToolSignature([echo])).not.toBe(codexToolSignature([]))
  })

  it('matches the Rust dynamicOnly v1 vectors regardless of schema key order', () => {
    expect(codexToolSignature([])).toBe('4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945')
    const signature = 'c1f35c9733e6d2ae90360a3764ddf3cab0e083d4316a27a4cbafb86c6e7921b9'
    const properties = { '2': { type: 'string' }, '10': { minimum: 0.000001 } }
    const required = ['2', '10']
    const tool: ToolSchema = {
      name: 'echo',
      description: '回声',
      parameters: { type: 'object', properties, required },
    }
    expect(codexToolSignature([tool])).toBe(signature)
    expect(codexToolSignature([{ ...tool, parameters: { required, properties, type: 'object' } }])).toBe(signature)
    expect(codexToolSignature([{ ...tool, parameters: { ...tool.parameters, required: ['10', '2'] } }]))
      .not.toBe(signature)
  })

  it('accepts only calls from the registered DSH namespace and catalog', () => {
    const call = codexDynamicToolCall({
      threadId: 'thread-1',
      turnId: 'turn-1',
      callId: 'call-1',
      namespace: 'dsh',
      tool: 'echo',
      arguments: { text: 'hello' },
    }, new Set(['echo']))
    expect(call).toMatchObject({ namespace: 'dsh', tool: 'echo', arguments: { text: 'hello' } })

    expect(() => codexDynamicToolCall({
      threadId: 'thread-1',
      turnId: 'turn-1',
      callId: 'call-1',
      namespace: 'codex',
      tool: 'echo',
      arguments: {},
    }, new Set(['echo']))).toThrow('unsupported dynamic tool namespace')
    expect(() => codexDynamicToolCall({
      threadId: 'thread-1',
      turnId: 'turn-1',
      callId: 'call-1',
      namespace: 'dsh',
      tool: 'missing',
      arguments: {},
    }, new Set(['echo']))).toThrow('unregistered DSH tool')
  })

  it('returns DSH text and image tool output to the pending App Server call', async () => {
    const callId = ToolCallId('call-1')
    const image: ImageAttachmentRef = {
      attachmentId: AttachmentId('image-1'),
      mediaType: 'image/png',
      bytes: 4,
      width: 1,
      height: 1,
    }
    const message = createToolResultMessage({
      callId,
      content: [
        { type: 'text', text: 'done' },
        { type: 'image', attachment: image },
      ],
      isError: false,
    })
    const context = createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'next-step context' }, { type: 'image', attachment: image }],
    })
    await expect(codexDynamicToolResult([message, context], callId, async attachment => (
      `data:${attachment.mediaType};base64,AAAA`
    ))).resolves.toEqual({
      response: {
        success: true,
        contentItems: [
          { type: 'inputText', text: 'done' },
          { type: 'inputImage', imageUrl: 'data:image/png;base64,AAAA' },
        ],
      },
      steerInput: [
        { type: 'text', text: 'next-step context', text_elements: [] },
        { type: 'image', url: 'data:image/png;base64,AAAA' },
      ],
    })
  })

  it('preserves DSH tool failure and rejects missing correlation', async () => {
    const callId = ToolCallId('call-error')
    const message = createToolResultMessage({
      callId,
      content: [{ type: 'text', text: 'failed' }],
      isError: true,
    })
    await expect(codexDynamicToolResult([message], callId, async () => 'unused')).resolves.toEqual({
      response: {
        success: false,
        contentItems: [{ type: 'inputText', text: 'failed' }],
      },
      steerInput: [],
    })
    await expect(codexDynamicToolResult([], callId, async () => 'unused')).rejects.toThrow(
      'DSH did not return tool result',
    )
  })
})
