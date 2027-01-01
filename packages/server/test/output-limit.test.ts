import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import {
  AgentLoop,
  type AnthropicMessage, type ContentBlock, type ModelCallResult, type ModelDelta, type ToolDef,
} from '../src/agents/agent-loop.js'
import { SessionManager } from '../src/agents/session-manager.js'
import type { AgentSessionEvent } from '../src/agents/agent-events.js'
import type { ModelErrorKind } from '../src/agents/model-error.js'
import { repairConversationMessages } from '../src/agents/conversation-repair.js'
import { setRelayRegistry, writeReplyTo, type RelayRegistry, type RelayTarget } from '../src/agents/relay.js'
import { agentSessions } from '../src/db/schema.js'
import { loadRawMessages } from '../src/sessions/session-store.js'
import { TelegramResponder } from '../src/channels/telegram/event-adapter.js'

/**
 * A response cut off at the output token limit (`max_tokens`) — in text, in a
 * tool call or while thinking — ends the turn: no further model call, a notice
 * in the session, and a report that says "not finished" instead of a normal
 * wrap-up. What was written stays in the history and is delivered.
 *
 * Before: turnError stayed null, and a parent whose sub-agent spent the whole
 * budget thinking got `completed / (no output)` and re-sent the same request.
 *
 * Real SessionManager + the real AgentLoop over a scripted callModel (no model
 * runtime); each call records the history it was given.
 */

type Turn = ModelCallResult | Error | ((signal: AbortSignal | undefined, onDelta?: (d: ModelDelta) => void) => Promise<ModelCallResult> | ModelCallResult)

class ScriptedLoop extends AgentLoop {
  calls = 0
  /** The history each model call was given (deep copies). */
  seen: AnthropicMessage[][] = []
  constructor(readonly script: Turn[], tools: ToolDef[] = []) { super(tools) }
  protected async callModel(signal: AbortSignal | undefined, onDelta?: (d: ModelDelta) => void): Promise<ModelCallResult> {
    this.seen.push(structuredClone(this.messages))
    const turn = this.script[this.calls++]
    if (!turn) throw new Error(`script exhausted at model call ${this.calls}`)
    if (turn instanceof Error) throw turn
    return typeof turn === 'function' ? turn(signal, onDelta) : turn
  }
}

const usage = { inputTokens: 1, outputTokens: 2, totalTokens: 3 }
const reply = (text: string, stopReason = 'end_turn'): ModelCallResult =>
  ({ assistantBlocks: text ? [{ type: 'text', text }] : [], stopReason, text, thinking: '', toolCalls: [], usage })
const cut = (text: string): ModelCallResult => reply(text, 'max_tokens')
/** Claude's shape: the thinking isn't in assistantBlocks. */
const thinkingOnly = (): ModelCallResult => ({ ...cut(''), thinking: 'planning…' })
const toolTurn = (name: string, text = '', stopReason = 'tool_use'): ModelCallResult => {
  const id = `tu_${Math.random().toString(36).slice(2, 8)}`
  return {
    assistantBlocks: [...(text ? [{ type: 'text' as const, text }] : []), { type: 'tool_use' as const, id, name, input: {} }],
    stopReason, text, thinking: '', toolCalls: [{ id, name, input: {} }], usage,
  }
}
const okTool = (callback: ToolDef['callback'] = () => 'ok'): ToolDef => ({ name: 'work', description: '', inputSchema: {}, callback })
const text = (t: string): ContentBlock => ({ type: 'text', text: t })

let ws: string
let sm: SessionManager
let events: AgentSessionEvent[]

beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), 'halo-output-limit-'))
  sm = new SessionManager(ws)
  events = []
})
afterEach(() => {
  setRelayRegistry(null as unknown as RelayRegistry)
  vi.restoreAllMocks()
  rmSync(ws, { recursive: true, force: true })
})

function session(id: string, agent: ScriptedLoop, parentId: string | null = null) {
  sm.getDb().insert(agentSessions).values({
    id, parentId, agentId: 'default', agentName: 'Default', description: '', workingDir: null, accessLevel: null,
    createdAt: 1000, updatedAt: 1000, stoppedAt: null, archivedAt: null,
  }).run()
  const s = {
    id, parentId, agentId: 'default', agentName: 'Default', agent, description: '',
    output: '', lastActivityAt: null as string | null, finalOutput: '', turnError: null as string | null, turnErrorKind: null as ModelErrorKind | null,
    promise: null as Promise<string> | null, abortController: null as AbortController | null,
    messageQueue: [] as Array<{ text: string; sourceSessionId?: string; stamp?: string }>,
    contextConfig: { maxTokens: 100000, compressAt: 0.8 }, currentModelId: 'test-model',
    toolCallLog: [] as unknown[], warnedToolHashes: new Set<string>(), turnStartTime: 0,
    interruptRequested: false, selfKick: false, resumedAfterInterrupt: false,
    isCompacting: false, compactAbortController: null, compactedThisTurn: false,
    systemPrompt: '', thinkingEffort: 'off', workingDir: null, accessLevel: null,
    supportsImage: false, lastContextTokens: 0, meta: { toolNames: [], skillNames: [], mdFiles: [] },
  }
  ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, s)
  if (!parentId) sm.registerEventListener(id, (e) => { events.push(e) })
  return s
}

/** Messages sent through querySession (reports / interims). */
function captureReports(): Array<{ to: string; text: string }> {
  const out: Array<{ to: string; text: string }> = []
  vi.spyOn(sm, 'querySession').mockImplementation(async (to, _from, t) => { out.push({ to, text: t }); return 'ok' })
  return out
}

const notices = () => events.filter((e) => e.type === 'system').map((e) => e.text)
const roles = (m: AnthropicMessage[]) => m.map((x) => x.role).join(',')
const alternates = (m: AnthropicMessage[]) => m.every((x, i) => i === 0 || x.role !== m[i - 1].role)
const CUT_OFF = 'Output token limit reached, the response was cut off'
const CUT_OFF_NOTICE = "⚠️ [Default] Output token limit reached — the response was cut off. Send a message to continue, or raise maxTokens in the agent's model settings."
const ALL_THINKING = 'Output token limit used up by thinking, no reply was written'
const ALL_THINKING_NOTICE = "⚠️ [Default] Thinking used up the output token limit — no reply was written. Raise maxTokens in the agent's model settings; if it is already at the model's maximum, lower the thinking effort or switch models."

describe('the turn stops after one model call', () => {
  it('cut off in text: the text is the reply and stays in the history', async () => {
    const agent = new ScriptedLoop([cut('The ans'), reply('never')])
    const s = session('s1', agent)
    await sm.runSession('s1', 'q')
    expect(agent.calls).toBe(1)
    expect(s.turnError).toBe(CUT_OFF)
    expect(s.turnErrorKind).toBe('output_limit')
    expect(s.finalOutput).toBe('The ans')
    expect(notices()).toEqual([CUT_OFF_NOTICE])
    expect(roles(agent.messages)).toBe('user,assistant')
    expect(agent.messages.at(-1)!.content).toEqual([text('The ans')])
  })

  it('cut off in a tool call: not run, answered "not run", the text before it is the reply', async () => {
    const ran = vi.fn(() => 'ok')
    const agent = new ScriptedLoop([toolTurn('work', 'Writing it.', 'max_tokens'), reply('never')], [okTool(ran)])
    const s = session('s1', agent)
    await sm.runSession('s1', 'q')
    expect(agent.calls).toBe(1)
    expect(ran).not.toHaveBeenCalled()
    expect(s.turnError).toBe(CUT_OFF)
    expect(s.turnErrorKind).toBe('output_limit')
    expect(s.finalOutput).toBe('Writing it.')
    expect(notices()).toEqual([CUT_OFF_NOTICE])
    expect(roles(agent.messages)).toBe('user,assistant,user')
    expect(agent.messages.at(-1)!.content).toEqual([expect.objectContaining({ type: 'tool_result' })])
  })

  it.each([
    ['not in the blocks (Claude)', thinkingOnly()],
    ['a thinking block (Chat Completions)', { ...thinkingOnly(), assistantBlocks: [{ type: 'thinking', thinking: 'planning…' } as unknown as ContentBlock] }],
    ['with blank text', { ...thinkingOnly(), text: '\n\n', assistantBlocks: [text('\n\n')] }],
  ])('all thinking, %s: no reply, not in the history', async (_name, first) => {
    const agent = new ScriptedLoop([first, reply('never')])
    const s = session('s1', agent)
    await sm.runSession('s1', 'q')
    expect(agent.calls).toBe(1)
    expect(s.turnError).toBe(ALL_THINKING)
    expect(s.turnErrorKind).toBe('output_limit')
    expect(s.output).toBe('')
    expect(notices()).toEqual([ALL_THINKING_NOTICE])
    expect(roles(agent.messages)).toBe('user')
  })

  it('all thinking after a tool ran: the text before the tool is no reply', async () => {
    const agent = new ScriptedLoop([toolTurn('work', 'Looking.'), thinkingOnly(), reply('never')], [okTool()])
    const s = session('s1', agent)
    await sm.runSession('s1', 'q')
    expect(agent.calls).toBe(2)
    expect(s.turnError).toBe(ALL_THINKING)
    expect(s.finalOutput).toBe('')
    expect(alternates(agent.messages)).toBe(true)
  })
})

describe('who gets the reply', () => {
  it.each([
    ['cut-off text', () => cut('The ans'), ['The ans', `ℹ️ ${CUT_OFF_NOTICE}`]],
    ['all thinking', () => thinkingOnly(), [`ℹ️ ${ALL_THINKING_NOTICE}`]],
  ])('a chat channel (%s): the text if any, then the notice', async (_name, turn, expected) => {
    session('s1', new ScriptedLoop([turn()]))
    const sent: string[] = []
    const im = new TelegramResponder({ sendText: async (t: string) => { sent.push(t) }, sendMedia: async () => {} } as never)
    sm.registerEventListener('s1', (e) => im.handle(e))
    await sm.runSession('s1', 'q')
    await im.close()
    expect(sent).toEqual(expected)
  })

  it.each([
    ['cut-off text', () => cut('half a plan'), CUT_OFF, 'half a plan'],
    ['all thinking', () => thinkingOnly(), ALL_THINKING, '(no output)'],
  ])('the parent (%s): told it ran out of output, not "re-dispatch"', async (_name, turn, error, body) => {
    const reports = captureReports()
    session('p', new ScriptedLoop([]))
    session('p>c', new ScriptedLoop([turn()]), 'p')
    await sm.runSession('p>c', 'q')
    expect(reports).toHaveLength(1)
    const t = reports[0].text
    expect(t).toContain('[SUB-AGENT ABORTED')
    expect(t).toContain(`Error: ${error}.`)
    expect(t).not.toContain('maxTokens')
    expect(t).toContain('do not re-send the same request')
    expect(t).toContain('write content to files first')
    expect(t).not.toContain('to let it resume')
    expect(t).toContain(body)
  })

  it('a relay caller: aborted, same advice, the text written attached', async () => {
    const sent: string[] = []
    const caller = {
      getSessionById: () => ({ id: 'sec', agentId: 'default' }), appendUserMessage: () => '2027-01-01T00:00:00.000Z',
      sendUserMessage: async (_id: string, t: unknown) => { sent.push(String(t)) },
    } as unknown as RelayTarget
    setRelayRegistry({ getOrCreate: () => caller, peek: () => caller } as unknown as RelayRegistry)
    session('s1', new ScriptedLoop([cut('half a plan')]))
    writeReplyTo(sm.getDb(), 's1', { workspace: '/caller', sessionId: 'sec' })
    await sm.runSession('s1', 'q')
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]).toContain('status: aborted')
    expect(sent[0]).toContain('do not re-send the same request')
    expect(sent[0]).toContain('half a plan')
  })
})

describe('interim reports and continue_task', () => {
  it.each([
    ['cut-off text', () => cut('half a plan'), 2],
    ['all thinking', () => thinkingOnly(), 1],
  ])('another turn follows (%s): what was written goes to the parent, marked incomplete', async (_name, turn, count) => {
    const reports = captureReports()
    session('p', new ScriptedLoop([]))
    const child = session('p>c', new ScriptedLoop([
      () => { child.messageQueue.push({ text: 'next', sourceSessionId: 'p' }); return turn() },
      reply('second'),
    ]), 'p')
    await sm.runSession('p>c', 'q')
    expect(reports).toHaveLength(count)
    if (count === 2) {
      expect(reports[0].text).toContain('Interim report')
      expect(reports[0].text).toContain('NOT complete')
      expect(reports[0].text).toContain('half a plan')
    }
    expect(reports.at(-1)!.text).toContain('second')
    expect(reports.at(-1)!.text).not.toContain('ABORTED')
  })

  it('no kick after it', async () => {
    const agent = new ScriptedLoop([() => { sm.requestSelfKick('s1'); return cut('a') }, reply('never')])
    const s = session('s1', agent)
    s.interruptRequested = true
    s.messageQueue.push({ text: 'q' })
    await sm.runSession('s1', '')
    expect(agent.calls).toBe(1)
    expect(s.turnErrorKind).toBe('output_limit')
  })
})

describe('the history afterwards', () => {
  const raw = () => loadRawMessages('s1', 'default', ws) as AnthropicMessage[]
  const reseat = (agent: ScriptedLoop) => {
    agent.messages = loadRawMessages('s1', 'default', ws, { prime: true }) as AnthropicMessage[]
    sm.getDb().delete(agentSessions).where(eq(agentSessions.id, 's1')).run()
    return session('s1', agent)
  }
  const send = async (t: string) => {
    const stamp = sm.appendUserMessage('s1', t)
    await sm.runSession('s1', t, stamp)
  }

  it.each([
    ['cut-off text', () => cut('half'), 'user,assistant,user'],
    ['a cut-off tool call', () => toolTurn('work', 'half', 'max_tokens'), 'user,assistant,user'],
    ['all thinking', () => thinkingOnly(), 'user'],
  ])('the next message (after %s, reloaded from disk) is answered on a valid history', async (name, turn, shape) => {
    session('s1', new ScriptedLoop([turn()], [okTool()]))
    await send('first')
    const agent = new ScriptedLoop([reply('On it.')])
    const s = reseat(agent)
    await send('go on')
    const given = agent.seen[0]
    expect(repairConversationMessages(structuredClone(given))).toEqual(given)
    expect(roles(given)).toBe(shape)
    if (name !== 'all thinking') expect(given[1].content).toContainEqual(text('half'))
    expect(JSON.stringify(given.at(-1)!.content)).toContain('go on')
    expect(s.turnError).toBeNull()
    expect(s.finalOutput).toBe('On it.')
  })

  it.each([
    ['cut-off text', () => cut('half')],
    ['a cut-off tool call', () => toolTurn('work', 'half', 'max_tokens')],
    ['all thinking', () => thinkingOnly()],
  ])('deleting that turn (%s) takes all of it, and only it', async (_name, turn) => {
    session('s1', new ScriptedLoop([reply('r0')]))
    await send('first')
    reseat(new ScriptedLoop([turn()], [okTool()]))
    await send('second')
    reseat(new ScriptedLoop([reply('r2')]))
    await send('third')

    expect(await sm.deleteExchange('s1', 1, 0)).toBe('deleted')
    const left = raw()
    const flat = JSON.stringify(left)
    expect(flat).toContain('first')
    expect(flat).toContain('third')
    expect(flat).toContain('r2')
    expect(flat).not.toContain('second')
    expect(flat).not.toContain('half')
    expect(roles(left)).toBe('user,assistant,user,assistant')
  })

  it('deleting the turn after an all-thinking one keeps the earlier message', async () => {
    session('s1', new ScriptedLoop([thinkingOnly()]))
    await send('first')
    reseat(new ScriptedLoop([reply('r1')]))
    await send('second')
    expect(await sm.deleteExchange('s1', 1, 0)).toBe('deleted')
    const flat = JSON.stringify(raw())
    expect(flat).toContain('first')
    expect(flat).not.toContain('second')
    expect(flat).not.toContain('r1')
  })
})
