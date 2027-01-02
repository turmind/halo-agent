import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { DoubaoAgentConfig } from '../src/agents/doubao-agent.js'
import { sseResponse } from './helpers/sse-response.js'

/**
 * Doubao vision (2026-10-10 live probe): Seed 2.1 Pro takes user images as
 * Chat Completions `image_url` content parts. The 2.0 models stay
 * image:false in the registry, so session-manager drops their images before
 * they reach the agent.
 *
 * The registry resolves from os.homedir() → temp HOME seeded with the bundled
 * doubao.yaml, set before the dynamic imports.
 */

const PNG = 'iVBORw0KGgo='
let tmpHome: string
let realHome: string | undefined
let DoubaoAgent: typeof import('../src/agents/doubao-agent.js')['DoubaoAgent']
let config: typeof import('../src/config.js')

beforeAll(async () => {
  realHome = process.env.HOME
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'halo-doubao-'))
  process.env.HOME = tmpHome
  const modelsDir = path.join(tmpHome, '.halo', 'global', 'models')
  fs.mkdirSync(modelsDir, { recursive: true })
  fs.copyFileSync(path.resolve(import.meta.dirname, '..', 'templates', 'models', 'doubao.yaml'), path.join(modelsDir, 'doubao.yaml'))
  config = await import('../src/config.js')
  DoubaoAgent = (await import('../src/agents/doubao-agent.js')).DoubaoAgent
})

afterAll(() => {
  process.env.HOME = realHome
  fs.rmSync(tmpHome, { recursive: true, force: true })
})

afterEach(() => { vi.unstubAllGlobals() })

describe('DoubaoAgent images', () => {
  it('sends a user image as an image_url content part', async () => {
    let body: { messages: Array<{ role: string; content: unknown }> } = { messages: [] }
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
      body = JSON.parse(init.body) as typeof body
      return sseResponse([{ choices: [{ index: 0, delta: { content: 'red' }, finish_reason: 'stop' }] }])
    }))
    const cfg: DoubaoAgentConfig = { modelId: 'doubao-seed-2-1-pro-260628', endpoint: 'https://example.test/v3', apiKey: 'k', systemPrompt: 'sys', tools: [], maxTokens: 1000 }
    const agent = new DoubaoAgent(cfg)
    agent.messages = [{ role: 'user', content: [
      { type: 'text', text: 'colour?' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
    ] }]
    await (agent as unknown as { callModel(s: AbortSignal | undefined): Promise<unknown> }).callModel(undefined)
    expect(body.messages[1]).toEqual({ role: 'user', content: [
      { type: 'text', text: 'colour?' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG}` } },
    ] })
  })

  it('registry: Seed 2.2 / 2.1 / 2.0 are vision-capable', () => {
    for (const id of ['doubao-seed-2-2-turbo-261215', 'doubao-seed-2-1-pro-260628', 'doubao-seed-2-0-lite-260428', 'doubao-seed-2-0-mini-260428', 'doubao-seed-2-0-pro-260215']) {
      expect(config.modelSupportsImage(id), id).toBe(true)
    }
  })
})

describe('DoubaoAgent reasoning_effort', () => {
  async function body(modelId: string, thinking: DoubaoAgentConfig['thinking']) {
    let sent: Record<string, unknown> = {}
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
      sent = JSON.parse(init.body) as Record<string, unknown>
      return sseResponse([{ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }])
    }))
    const agent = new DoubaoAgent({ modelId, endpoint: 'https://example.test/v3', apiKey: 'k', systemPrompt: 'sys', tools: [], maxTokens: 1000, thinking })
    agent.messages = [{ role: 'user', content: 'hi' }]
    await (agent as unknown as { callModel(s: AbortSignal | undefined): Promise<unknown> }).callModel(undefined)
    return sent
  }

  it('is sent on Seed 2.2 only, and never with thinking off', async () => {
    expect(await body('doubao-seed-2-2-turbo-261215', { enabled: true, effort: 'low' })).toMatchObject({ thinking: { type: 'enabled' }, reasoning_effort: 'low' })
    expect(await body('doubao-seed-2-2-turbo-261215', { enabled: false, effort: 'low' })).not.toHaveProperty('reasoning_effort')
    // 2.1 / 2.0 agents store the On/Off label `medium`; sending it would lower 2.1 from its default high.
    expect(await body('doubao-seed-2-1-pro-260915', { enabled: true, effort: 'medium' })).not.toHaveProperty('reasoning_effort')
  })
})
