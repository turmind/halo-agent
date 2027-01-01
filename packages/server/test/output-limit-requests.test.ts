import { describe, it, expect, vi, afterEach } from 'vitest'
import { AnthropicAgent } from '../src/agents/anthropic-agent.js'
import { OpenAIAgent } from '../src/agents/openai-agent.js'
import { MantleAgent } from '../src/agents/mantle-agent.js'
import { OUTPUT_LIMIT_TEXT_NOTE, OUTPUT_LIMIT_THINKING_NOTE, type AgentEvent } from '../src/agents/agent-loop.js'
import { toChatMessages } from '../src/agents/openai-chat-format.js'
import { sseResponse } from './helpers/sse-response.js'

/**
 * The request each wire format sends when a reply cut off at the output token
 * limit is continued: the real runtimes over a stubbed `fetch`. What must hold
 * is that it is valid — no two messages of one role in a row (Anthropic), no
 * assistant message with neither content nor tool_calls (Chat Completions) —
 * and that it ends on the note.
 */

afterEach(() => { vi.unstubAllGlobals() })

interface Body { messages?: Array<Record<string, unknown>>; input?: Array<Record<string, unknown>> }

/** One response per call; returns the parsed request bodies. */
function stubFetch(responses: unknown[][]): Body[] {
  const bodies: Body[] = []
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
    bodies.push(JSON.parse(init.body) as Body)
    return sseResponse(responses[bodies.length - 1])
  }))
  return bodies
}

async function run(agent: { run: AnthropicAgent['run'] }): Promise<AgentEvent[]> {
  const events: AgentEvent[] = []
  for await (const e of agent.run('q', { outputLimit: { continues: 0, held: '' } })) events.push(e)
  return events
}

const base = { endpoint: 'https://example.invalid', apiKey: 'k', systemPrompt: 's', tools: [] }

const claude = (kind: 'text' | 'thinking', text: string, stop: string) => [
  { type: 'message_start', message: { usage: { input_tokens: 1, output_tokens: 0 } } },
  { type: 'content_block_start', index: 0, content_block: kind === 'text' ? { type: 'text', text: '' } : { type: 'thinking', thinking: '' } },
  { type: 'content_block_delta', index: 0, delta: kind === 'text' ? { type: 'text_delta', text } : { type: 'thinking_delta', thinking: text } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: 3 } },
  { type: 'message_stop' },
]
const chat = (delta: Record<string, unknown>, finish: string) => [
  { id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: null }] },
  { id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } },
]
const responsesApi = (output: unknown[], incomplete: boolean) => [{
  type: incomplete ? 'response.incomplete' : 'response.completed',
  response: { id: 'r', status: incomplete ? 'incomplete' : 'completed', incomplete_details: incomplete ? { reason: 'max_output_tokens' } : null, output, usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 } },
}]
const message = (text: string) => ({ type: 'message', id: 'm', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] })

describe('Anthropic Messages', () => {
  it.each([
    ['text' as const, 'user,assistant,user', OUTPUT_LIMIT_TEXT_NOTE],
    ['thinking' as const, 'user', OUTPUT_LIMIT_THINKING_NOTE],
  ])('cut off in %s: roles alternate, the note comes last', async (kind, roles, note) => {
    const bodies = stubFetch([claude(kind, 'half', 'max_tokens'), claude('text', ' done', 'end_turn')])
    await run(new AnthropicAgent({ ...base, modelId: 'claude-opus-4-8' }))
    const msgs = bodies[1].messages!
    expect(msgs.map((m) => m.role).join(',')).toBe(roles)
    expect((msgs.at(-1)!.content as Array<{ text: string }>).at(-1)!.text).toBe(note)
  })
})

describe('Chat Completions', () => {
  it.each([
    ['text', { content: 'half' }, 'system,user,assistant,user', OUTPUT_LIMIT_TEXT_NOTE],
    ['reasoning', { reasoning_content: 'hmm' }, 'system,user', OUTPUT_LIMIT_THINKING_NOTE],
  ])('cut off in %s: no empty assistant message, the note comes last', async (_kind, delta, roles, note) => {
    const bodies = stubFetch([chat(delta, 'length'), chat({ content: ' done' }, 'stop')])
    await run(new OpenAIAgent({ ...base, modelId: 'm' }))
    const msgs = bodies[1].messages!
    expect(msgs.map((m) => m.role).join(',')).toBe(roles)
    expect(msgs.every((m) => m.role !== 'assistant' || m.content || m.tool_calls)).toBe(true)
    expect(JSON.stringify(msgs.at(-1)!.content)).toContain(JSON.stringify(note).slice(1, -1))
  })

  it('a thinking-only assistant turn already in an old history is left out', () => {
    const msgs = toChatMessages('s', [
      { role: 'user', content: [{ type: 'text', text: 'q' }] },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' } as never] },
      { role: 'user', content: [{ type: 'text', text: 'again' }] },
    ], 'parts')
    expect(msgs.map((m) => m.role)).toEqual(['system', 'user', 'user'])
  })
})

describe('Responses API (Mantle)', () => {
  it.each([
    ['text', [message('half')], OUTPUT_LIMIT_TEXT_NOTE],
    ['nothing at all', [], OUTPUT_LIMIT_THINKING_NOTE],
  ])('cut off with %s: continued, the note comes last', async (_kind, output, note) => {
    const bodies = stubFetch([responsesApi(output, true), responsesApi([message(' done')], false)])
    const events = await run(new MantleAgent({ ...base, modelId: 'openai.gpt-5' }))
    expect(JSON.stringify(bodies[1].input!.at(-1))).toContain(JSON.stringify(note).slice(1, -1))
    expect(events.at(-1)).toEqual({ type: 'stop', stopReason: 'end_turn' })
  })
})
