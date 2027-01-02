import { describe, it, expect, vi, afterEach } from 'vitest'
import { MiniMaxAgent } from '../src/agents/minimax-agent.js'
import type { MiniMaxAgentConfig } from '../src/agents/minimax-agent.js'
import { sseResponse } from './helpers/sse-response.js'

/** Pins adaptive thinking: a real level becomes output_config.effort, the `adaptive` label doesn't (the API 400s on it). */

async function body(cfg: Partial<MiniMaxAgentConfig>) {
  let sent: Record<string, unknown> = {}
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
    sent = JSON.parse(init.body) as Record<string, unknown>
    return sseResponse([
      { type: 'message_start', message: { usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ])
  }))
  const agent = new MiniMaxAgent({ modelId: 'MiniMax-M4', endpoint: 'https://example.test/anthropic', apiKey: 'k', systemPrompt: 'sys', tools: [], maxTokens: 20000, thinkingMode: 'adaptive', ...cfg })
  agent.messages = [{ role: 'user', content: 'hi' }]
  await (agent as unknown as { callModel(s: AbortSignal | undefined): Promise<unknown> }).callModel(undefined)
  return sent
}

afterEach(() => { vi.unstubAllGlobals() })

describe('MiniMaxAgent thinking', () => {
  it('adaptive: sends the picked level as output_config.effort', async () => {
    expect(await body({ thinking: { enabled: true, effort: 'low' } })).toMatchObject({ thinking: { type: 'adaptive' }, output_config: { effort: 'low' } })
  })

  it('adaptive: the `adaptive` label sends no effort', async () => {
    const sent = await body({ thinking: { enabled: true, effort: 'adaptive' } })
    expect(sent.thinking).toEqual({ type: 'adaptive' })
    expect(sent).not.toHaveProperty('output_config')
  })

  it('off sends neither; manual mode keeps budget_tokens', async () => {
    const off = await body({})
    expect(off).not.toHaveProperty('thinking')
    expect(off).not.toHaveProperty('output_config')
    const manual = await body({ thinking: { enabled: true, effort: 'high' }, thinkingMode: 'manual' })
    expect(manual.thinking).toMatchObject({ type: 'enabled' })
    expect(manual).not.toHaveProperty('output_config')
  })
})
