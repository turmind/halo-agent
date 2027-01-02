import { describe, it, expect, vi, afterEach } from 'vitest'
import { KimiAgent } from '../src/agents/kimi-agent.js'
import type { KimiAgentConfig } from '../src/agents/kimi-agent.js'
import { sseResponse } from './helpers/sse-response.js'

/** Pins K3 `reasoning_effort`: the picked level goes out, an undocumented one is dropped. */

async function body(modelId: string, thinking: KimiAgentConfig['thinking']) {
  let sent: Record<string, unknown> = {}
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
    sent = JSON.parse(init.body) as Record<string, unknown>
    return sseResponse([{ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }])
  }))
  const agent = new KimiAgent({ modelId, endpoint: 'https://example.test/v1', apiKey: 'k', systemPrompt: 'sys', tools: [], maxTokens: 1000, thinking })
  agent.messages = [{ role: 'user', content: 'hi' }]
  await (agent as unknown as { callModel(s: AbortSignal | undefined): Promise<unknown> }).callModel(undefined)
  return sent
}

afterEach(() => { vi.unstubAllGlobals() })

describe('KimiAgent reasoning_effort', () => {
  it.each<[string, string, KimiAgentConfig['thinking'], string | undefined]>([
    ['K3.1 Pro high', 'kimi-k3.1-pro', { enabled: true, effort: 'high' }, 'high'],
    ['K3 max', 'kimi-k3', { enabled: true, effort: 'max' }, 'max'],
    ['K3 medium (builder fallback, undocumented)', 'kimi-k3', { enabled: true, effort: 'medium' }, undefined],
    ['K3.2 Flash medium', 'kimi-k3.2-flash', { enabled: true, effort: 'medium' }, 'medium'],
    ['thinking off', 'kimi-k3.1-pro', undefined, undefined],
  ])('%s', async (_label, modelId, thinking, effort) => {
    const sent = await body(modelId, thinking)
    expect(sent.reasoning_effort).toBe(effort)
    expect(sent).not.toHaveProperty('thinking')
  })
})
