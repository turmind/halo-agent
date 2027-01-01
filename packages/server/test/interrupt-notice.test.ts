import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createServer, type Server } from 'node:http'
import { WebSocketServer, WebSocket } from 'ws'
import { setupWebSocketHandler } from '../src/ws/handler.js'
import { SessionManagerRegistry } from '../src/agents/session-manager-registry.js'
import type { SessionManager } from '../src/agents/session-manager.js'
import { AgentLoop, type ModelCallResult, type ModelDelta, type ToolDef } from '../src/agents/agent-loop.js'
import type { AgentSessionEvent } from '../src/agents/agent-events.js'
import { execInterrupt } from '../src/channels/shared/commands.js'
import { t } from '../src/channels/shared/i18n.js'
import { agentSessions } from '../src/db/schema.js'
import { createRunsDb, setRunsDb } from '../src/db/runs-db.js'
import { loadRawMessages, loadSessionMessages } from '../src/sessions/session-store.js'

/**
 * Admin esc before the model call shows any text leaves one notice.
 *
 * Prod: a message queued while busy had just been drained into a new turn when
 * the user pressed esc. No text streamed, no tool pending, queue empty — the
 * session went idle with nothing in the UI or the log, and looked stuck.
 *
 * A cut reply or a marked tool block already tells the user, so neither gets
 * the notice; with a message queued it says that one runs next. The other
 * callers of interruptSession (IM /interrupt answers by itself, relay, a2a,
 * the interrupt_session tool) never ask for it.
 *
 * Real SessionManager + real WS handler; esc is a real `chat:interrupt` frame.
 */

const NOTICE = t('interrupt.no_reply', 'en')
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
const endTurn = (text: string): ModelCallResult => ({
  assistantBlocks: [{ type: 'text', text }], stopReason: 'end_turn', text, thinking: '', toolCalls: [], usage,
})
const toolTurn = (text: string): ModelCallResult => ({
  assistantBlocks: [{ type: 'text', text }, { type: 'tool_use', id: 'tu1', name: 'step', input: {} }],
  stopReason: 'tool_use', text, thinking: '', toolCalls: [{ id: 'tu1', name: 'step', input: {} }], usage,
})

/** A result, or a call that streams `thinking` / `hang` (if any) and waits for the abort. */
type Step = ModelCallResult | { hang: string; thinking?: string }
class ScriptedLoop extends AgentLoop {
  calls = 0
  constructor(private readonly steps: Step[], tools: ToolDef[] = []) { super(tools) }
  protected callModel(signal: AbortSignal | undefined, onDelta?: (d: ModelDelta) => void): Promise<ModelCallResult> {
    const step = this.steps[this.calls++] ?? endTurn('done')
    if (!('hang' in step)) return Promise.resolve(step)
    if (step.thinking) onDelta?.({ type: 'thinking_delta', text: step.thinking })
    if (step.hang) onDelta?.({ type: 'text_delta', text: step.hang })
    return new Promise((_, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('Model call aborted', 'AbortError')), { once: true })
    })
  }
}
const stepTool = (callback: ToolDef['callback']): ToolDef => ({ name: 'step', description: '', inputSchema: {}, callback })

let ws: string
let registry: SessionManagerRegistry
let sm: SessionManager
let http: Server
let wss: WebSocketServer
let sock: WebSocket
let frames: Array<{ type?: string; text?: string; agentName?: string; taskId?: string }>

beforeEach(async () => {
  ws = fs.mkdtempSync(path.join(os.tmpdir(), 'halo-int-notice-'))
  setRunsDb(createRunsDb(path.join(ws, 'global')))
  registry = new SessionManagerRegistry()
  sm = registry.getOrCreate(ws)
  http = createServer()
  wss = new WebSocketServer({ server: http, path: '/ws' })
  setupWebSocketHandler({ wss, registry })
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  sock = new WebSocket(`ws://127.0.0.1:${(http.address() as { port: number }).port}/ws`)
  frames = []
  sock.on('message', (raw: Buffer) => { frames.push(JSON.parse(raw.toString('utf-8'))) })
  await new Promise((resolve) => sock.once('open', resolve))
})
afterEach(async () => {
  sock.terminate()
  wss.close()
  await new Promise<void>((resolve) => { http.close(() => resolve()) })
  setRunsDb(null)
  fs.rmSync(ws, { recursive: true, force: true })
})

/** A session in memory with a scripted agent, its events captured. */
function session(id: string, agent: AgentLoop, parentId: string | null = null): AgentSessionEvent[] {
  sm.getDb().insert(agentSessions).values({
    id, parentId, agentId: 'default', agentName: 'Default', description: id, workingDir: null,
    accessLevel: null, createdAt: 1000, updatedAt: 1000, stoppedAt: null, archivedAt: null,
  }).run()
  ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, {
    id, parentId, agentId: 'default', agentName: 'Default', agent,
    description: '', output: '', lastActivityAt: null, finalOutput: '',
    turnError: null, turnErrorKind: null, promise: null, abortController: null, messageQueue: [],
    contextConfig: { maxTokens: 100000, compressAt: 0.8 }, currentModelId: 'test-model',
    toolCallLog: [], warnedToolHashes: new Set<string>(), turnStartTime: 0,
    interruptRequested: false, selfKick: false, resumedAfterInterrupt: false,
    isCompacting: false, compactAbortController: null, compactedThisTurn: false, foldAfterCompact: null,
    systemPrompt: '', thinkingEffort: 'off', workingDir: null, accessLevel: null, supportsImage: false,
    lastContextTokens: 0, meta: { toolNames: [], skillNames: [], mdFiles: [] },
    streamedThisCall: false, callStreamText: '',
  })
  const events: AgentSessionEvent[] = []
  sm.registerEventListener(id, (e) => { events.push(e) })
  return events
}

async function subscribe(id: string): Promise<void> {
  sock.send(JSON.stringify({ type: 'subscribe', sessionId: id, projectId: ws }))
  await vi.waitFor(() => expect(frames.some((f) => f.type === 'state:snapshot')).toBe(true))
}
const esc = (sessionId: string, lang?: string): void => sock.send(JSON.stringify({ type: 'chat:interrupt', sessionId, lang }))
const notices = (events: AgentSessionEvent[]): AgentSessionEvent[] => events.filter((e) => e.type === 'system' && e.text === NOTICE)
const uiRows = (id: string): string[] => loadSessionMessages(id, ws, 'default')
  .filter((m) => ['user', 'assistant', 'notification'].includes(m.type)).map((m) => `${m.role}:${m.content}`)

describe('admin esc before the call shows any text', () => {
  it('a turn cut before its first token: one notice, on the WS and in the UI log, never in the history', async () => {
    const loop = new ScriptedLoop([{ hang: '' }])
    const events = session('r1', loop)
    await subscribe('r1')
    const run = sm.runSession('r1', 'go')
    await vi.waitFor(() => expect(loop.calls).toBe(1))
    esc('r1')
    await run

    expect(notices(events)).toEqual([expect.objectContaining({ agentName: 'Default', taskId: undefined })])
    await vi.waitFor(() => expect(frames.filter((f) => f.type === 'chat:system' && f.text === NOTICE)).toHaveLength(1))
    expect(uiRows('r1')).toEqual([`system:${NOTICE}`])           // from disk: survives a refresh
    expect(JSON.stringify(loop.messages)).not.toContain(NOTICE)
    expect(JSON.stringify(loadRawMessages('r1', 'default', ws))).not.toContain(NOTICE)
  })

  it('cut while the model is still thinking: thinking on screen is not a reply, so the notice shows', async () => {
    const loop = new ScriptedLoop([{ hang: '', thinking: 'let me look at slide 38' }])
    const events = session('r1', loop)
    await subscribe('r1')
    const run = sm.runSession('r1', 'go')
    await vi.waitFor(() => expect(events.some((e) => e.type === 'thinking_delta')).toBe(true))
    esc('r1')
    await run

    expect(notices(events)).toHaveLength(1)
    expect(uiRows('r1').at(-1)).toBe(`system:${NOTICE}`)
    expect(JSON.stringify(loop.messages)).not.toContain(NOTICE)
  })

  it('the prod case — the queued message was just drained into a new turn: the notice lands after what the turn before showed', async () => {
    const loop = new ScriptedLoop([toolTurn('Looking.'), { hang: '' }], [stepTool(async () => {
      expect(await sm.sendUserMessage('r1', 'that metaphor')).toBe('queued')
      return 'page 38'
    })])
    const events = session('r1', loop)
    await subscribe('r1')
    const run = sm.runSession('r1', 'go')
    await vi.waitFor(() => expect(loop.calls).toBe(2))
    expect(events.some((e) => e.type === 'queued_message')).toBe(true)
    esc('r1')
    await run

    expect(notices(events)).toHaveLength(1)
    expect(uiRows('r1')).toEqual(['assistant:Looking.', `system:${NOTICE}`])
    expect(JSON.stringify(loop.messages)).toContain('that metaphor')   // still there for the next message
  })

  it('a turn that already spoke and ran tools, cut in a later call with no text yet: notice', async () => {
    const loop = new ScriptedLoop([toolTurn('Looking.'), { hang: '' }], [stepTool(() => 'ok')])
    const events = session('r1', loop)
    await subscribe('r1')
    const run = sm.runSession('r1', 'go')
    await vi.waitFor(() => expect(loop.calls).toBe(2))
    esc('r1')
    await run
    expect(notices(events)).toHaveLength(1)
    expect(uiRows('r1')).toEqual(['assistant:Looking.', `system:${NOTICE}`])
  })

  it('a message is queued: the notice says it runs next, and it gets its answer', async () => {
    const loop = new ScriptedLoop([{ hang: '' }, endTurn('answer')])
    const events = session('r1', loop)
    await subscribe('r1')
    const run = sm.runSession('r1', 'go')
    await vi.waitFor(() => expect(loop.calls).toBe(1))
    expect(await sm.sendUserMessage('r1', 'one more thing')).toBe('queued')
    esc('r1')
    await run
    expect(loop.calls).toBe(2)
    expect(events.filter((e) => e.type === 'system').map((e) => e.text)).toEqual([t('interrupt.done', 'en')])
    expect(uiRows('r1').at(-1)).toBe('assistant:answer')
    expect(JSON.stringify(loop.messages)).not.toContain(t('interrupt.done', 'en'))
  })

  // No `lang` on the frame (an older page) is every other test here: English.
  for (const [lang, want] of [['zh', 'zh'], ['en', 'en'], ['fr', 'en']] as const) {
    it(`lang '${lang}' on the frame: both notices in ${want}`, async () => {
      const loop = new ScriptedLoop([{ hang: '' }, { hang: '' }])
      const events = session('r1', loop)
      await subscribe('r1')
      const run = sm.runSession('r1', 'go')
      await vi.waitFor(() => expect(loop.calls).toBe(1))
      expect(await sm.sendUserMessage('r1', 'one more thing')).toBe('queued')
      esc('r1', lang)                                                  // queued → it runs next
      await vi.waitFor(() => expect(loop.calls).toBe(2))
      esc('r1', lang)                                                  // nothing queued
      await run
      expect(events.filter((e) => e.type === 'system').map((e) => e.text))
        .toEqual([t('interrupt.done', want), t('interrupt.no_reply', want)])
    })
  }

  it('a sub-session: the notice carries its taskId and lands in its own log', async () => {
    session('r1', new ScriptedLoop([]))
    const loop = new ScriptedLoop([{ hang: '' }])
    session('r1>c1', loop, 'r1')
    const events: AgentSessionEvent[] = []
    sm.registerEventListener('r1', (e) => { events.push(e) })
    await subscribe('r1')
    const run = sm.runSession('r1>c1', 'brief')
    await vi.waitFor(() => expect(loop.calls).toBe(1))
    esc('r1>c1')
    await run
    expect(notices(events)).toEqual([expect.objectContaining({ taskId: 'r1>c1' })])
    await vi.waitFor(() => expect(uiRows('r1>c1')).toContain(`system:${NOTICE}`))
    await vi.waitFor(() => expect(sm.isSessionRunning('r1')).toBe(false))
    expect(uiRows('r1')).not.toContain(`system:${NOTICE}`)
  })
})

describe('no notice when something else already tells the user', () => {
  it('text already streamed: the cut reply is on screen', async () => {
    const loop = new ScriptedLoop([{ hang: 'Once upon' }])
    const events = session('r1', loop)
    await subscribe('r1')
    const run = sm.runSession('r1', 'go')
    await vi.waitFor(() => expect(events.some((e) => e.type === 'stream_delta')).toBe(true))
    esc('r1')
    await run
    expect(notices(events)).toEqual([])
    expect(uiRows('r1')).toEqual(['assistant:Once upon'])
  })

  it('a tool is running: its block is marked instead', async () => {
    let running = false
    const loop = new ScriptedLoop([toolTurn('Looking.')], [stepTool((_input, signal) => new Promise<string>((resolve) => {
      running = true
      signal?.addEventListener('abort', () => resolve('aborted'), { once: true })
    }))])
    const events = session('r1', loop)
    await subscribe('r1')
    const run = sm.runSession('r1', 'go')
    await vi.waitFor(() => expect(running).toBe(true))
    esc('r1')
    await run
    expect(events.filter((e) => e.type === 'tool_result').map((e) => e.toolResult)).toEqual(['[interrupted by user]'])
    expect(notices(events)).toEqual([])
  })

  it('IM /interrupt: its own reply is the only line', async () => {
    const loop = new ScriptedLoop([{ hang: '' }])
    const events = session('r1', loop)
    const run = sm.runSession('r1', 'go')
    await vi.waitFor(() => expect(loop.calls).toBe(1))
    const reply = execInterrupt({
      sm, userId: 'u', sessionPrefix: 'x-', accessLevel: 'full', channelLabel: 'test',
      activeOverrides: new Map([['u', 'r1']]), workspacePath: ws, lang: 'en',
    })
    await run
    expect(reply.text).toBe(t('interrupt.done', 'en'))
    expect(events.filter((e) => e.type === 'system')).toEqual([])
  })
})
