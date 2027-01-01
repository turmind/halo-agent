import { describe, it, expect, vi, afterEach } from 'vitest'
import { AnthropicAgent } from '../src/agents/anthropic-agent.js'
import { OpenAIAgent } from '../src/agents/openai-agent.js'
import { MantleAgent } from '../src/agents/mantle-agent.js'
import type { AgentEvent } from '../src/agents/agent-loop.js'
import { toChatMessages } from '../src/agents/openai-chat-format.js'
import { sseResponse } from './helpers/sse-response.js'

/**
 * The request each wire format sends after a response cut off at the output
 * token limit: the real runtimes over a stubbed `fetch`. Nothing is sent until
 * the next user message, and that request must be valid — no two messages of
 * one role in a row (Anthropic), no assistant message with neither content nor
 * tool_calls (Chat Completions).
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

async function run(agent: { run: AnthropicAgent['run'] }, input = 'q'): Promise<AgentEvent[]> {
  const events: AgentEvent[] = []
  for await (const e of agent.run(input)) events.push(e)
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
  it('cut off in text: one request; the next message follows the text written', async () => {
    const bodies = stubFetch([claude('text', 'half', 'max_tokens'), claude('text', ' done', 'end_turn')])
    const agent = new AnthropicAgent({ ...base, modelId: 'claude-opus-4-8' })
    expect((await run(agent)).at(-1)).toEqual({ type: 'stop', stopReason: 'max_tokens' })
    expect(bodies).toHaveLength(1)
    await run(agent, 'go on')
    const msgs = bodies[1].messages!
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
    expect(JSON.stringify(msgs[1].content)).toContain('half')
    expect(JSON.stringify(msgs[2].content)).toContain('go on')
  })

  it('all thinking: one request; the next message makes one user message of two blocks', async () => {
    const bodies = stubFetch([claude('thinking', 'hmm', 'max_tokens'), claude('text', 'ok', 'end_turn')])
    const agent = new AnthropicAgent({ ...base, modelId: 'claude-opus-4-8' })
    expect((await run(agent)).at(-1)).toEqual({ type: 'stop', stopReason: 'max_tokens', thinkingOnly: true })
    expect(bodies).toHaveLength(1)
    await run(agent, 'again')
    expect(bodies[1].messages!.map((m) => m.role)).toEqual(['user'])
    expect((bodies[1].messages![0].content as Array<{ text: string }>).map((b) => b.text)).toEqual(['q', 'again'])
  })
})

describe('Chat Completions', () => {
  it('cut off in text: one request; the next message follows the text written', async () => {
    const bodies = stubFetch([chat({ content: 'half' }, 'length'), chat({ content: ' done' }, 'stop')])
    const agent = new OpenAIAgent({ ...base, modelId: 'm' })
    expect((await run(agent)).at(-1)).toEqual({ type: 'stop', stopReason: 'max_tokens' })
    expect(bodies).toHaveLength(1)
    await run(agent, 'go on')
    const msgs = bodies[1].messages!
    expect(msgs.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(JSON.stringify(msgs[2].content)).toContain('half')
    expect(JSON.stringify(msgs[3].content)).toContain('go on')
  })

  it('all reasoning: one request; no empty assistant message in the next one', async () => {
    const bodies = stubFetch([chat({ reasoning_content: 'hmm' }, 'length'), chat({ content: 'ok' }, 'stop')])
    const agent = new OpenAIAgent({ ...base, modelId: 'm' })
    expect((await run(agent)).at(-1)).toMatchObject({ type: 'stop', thinkingOnly: true })
    expect(bodies).toHaveLength(1)
    await run(agent, 'again')
    expect(bodies[1].messages!.map((m) => m.role)).toEqual(['system', 'user'])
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
  it('cut off in text: one request; the next message follows the text written', async () => {
    const bodies = stubFetch([responsesApi([message('half')], true), responsesApi([message(' done')], false)])
    const agent = new MantleAgent({ ...base, modelId: 'openai.gpt-5' })
    expect((await run(agent)).at(-1)).toEqual({ type: 'stop', stopReason: 'max_tokens' })
    expect(bodies).toHaveLength(1)
    await run(agent, 'go on')
    expect(JSON.stringify(bodies[1].input!.at(-2))).toContain('half')
    expect(JSON.stringify(bodies[1].input!.at(-1))).toContain('go on')
  })

  it('cut off with nothing at all: one request', async () => {
    const bodies = stubFetch([responsesApi([], true)])
    const events = await run(new MantleAgent({ ...base, modelId: 'openai.gpt-5' }))
    expect(bodies).toHaveLength(1)
    expect(events.at(-1)).toEqual({ type: 'stop', stopReason: 'max_tokens', thinkingOnly: true })
  })
})
