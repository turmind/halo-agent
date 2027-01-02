import { describe, it, expect, vi, afterEach } from 'vitest'
import { HunyuanAgent } from '../src/agents/hunyuan-agent.js'
import type { HunyuanAgentConfig } from '../src/agents/hunyuan-agent.js'
import { sseResponse } from './helpers/sse-response.js'

/**
 * Pins the TokenHub thinking quirk found by the 2026-10-10 live probe: an
 * omitted `reasoning_effort` thinks by default, so "off" must send 'none'.
 */

const base: HunyuanAgentConfig = { modelId: 'hy3', endpoint: 'https://example.test/v1', apiKey: 'k', systemPrompt: 'sys', tools: [], maxTokens: 1000 }

async function body(thinking: HunyuanAgentConfig['thinking'], messages: HunyuanAgent['messages'] = [{ role: 'user', content: 'hi' }]) {
  let sent: Record<string, unknown> = {}
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
    sent = JSON.parse(init.body) as Record<string, unknown>
    return sseResponse([{ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }])
  }))
  const agent = new HunyuanAgent({ ...base, thinking })
  agent.messages = messages
  await (agent as unknown as { callModel(s: AbortSignal | undefined): Promise<unknown> }).callModel(undefined)
  return sent
}

afterEach(() => { vi.unstubAllGlobals() })

describe('HunyuanAgent reasoning_effort', () => {
  it.each<[string, HunyuanAgentConfig['thinking'], string]>([
    ['no thinking config', undefined, 'none'],
    ['thinking disabled', { enabled: false }, 'none'],
    ['thinking low', { enabled: true, effort: 'low' }, 'low'],
    ['thinking high', { enabled: true, effort: 'high' }, 'high'],
  ])('%s → %s', async (_label, thinking, effort) => {
    expect((await body(thinking)).reasoning_effort).toBe(effort)
  })
})

describe('HunyuanAgent images', () => {
  it('sends a user image as an image_url part, and plain text as a string', async () => {
    const sent = await body(undefined, [
      { role: 'user', content: [{ type: 'text', text: 'colour?' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] },
      { role: 'assistant', content: 'red' },
      { role: 'user', content: [{ type: 'text', text: 'sure?' }] },
    ])
    const messages = sent.messages as Array<{ content: unknown }>
    expect(messages[1].content).toEqual([{ type: 'text', text: 'colour?' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }])
    expect(messages[3].content).toBe('sure?')
  })
})
