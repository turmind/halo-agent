import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import {
  AgentLoop, MAX_OUTPUT_CONTINUES, OUTPUT_LIMIT_TEXT_NOTE,
  type AnthropicMessage, type ContentBlock, type ModelCallResult, type ModelDelta, type ToolDef,
} from '../src/agents/agent-loop.js'
import { SessionManager } from '../src/agents/session-manager.js'
import type { AgentSessionEvent } from '../src/agents/agent-events.js'
import type { ModelErrorKind } from '../src/agents/model-error.js'
import { compactCut } from '../src/agents/compact.js'
import { config } from '../src/config.js'
import { repairConversationMessages } from '../src/agents/conversation-repair.js'
import { setRelayRegistry, writeReplyTo, type RelayRegistry, type RelayTarget } from '../src/agents/relay.js'
import { agentSessions } from '../src/db/schema.js'
import { loadRawMessages, saveUILog } from '../src/sessions/session-store.js'
import { rawLogPath, replaceUILog, uiLogPath, writeRawLog } from '../src/sessions/session-log.js'
import { createSessionRoutes } from '../src/routes/sessions.js'
import type { SessionManagerRegistry } from '../src/agents/session-manager-registry.js'
import { TelegramResponder } from '../src/channels/telegram/event-adapter.js'

/**
 * A response cut off at the output token limit (`max_tokens`) is continued in
 * the same turn, at most MAX_OUTPUT_CONTINUES times in a row, and a turn that
 * still can't finish reports "not finished" instead of a normal wrap-up. One
 * that was all thinking is not continued: the limit is too small for it.
 *
 * Before: the turn ended there, turnError stayed null, and a parent whose
 * sub-agent spent the whole budget thinking got `completed / (no output)` and
 * re-sent the same request.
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
const toolTurn = (name: string, text = '', stopReason = 'tool_use', inputError?: string): ModelCallResult => {
  const id = `tu_${Math.random().toString(36).slice(2, 8)}`
  return {
    assistantBlocks: [...(text ? [{ type: 'text' as const, text }] : []), { type: 'tool_use' as const, id, name, input: {} }],
    stopReason, text, thinking: '', toolCalls: [{ id, name, input: {}, ...(inputError ? { inputError } : {}) }], usage,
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
const notice = (n: number) => `⚠️ [Default] Output token limit reached — continuing automatically (${n}/${MAX_OUTPUT_CONTINUES}).`
const GAVE_UP = 'Response truncated: output token limit reached again after 2 automatic continuations'
const ALL_THINKING = 'Output token limit used up by thinking'
const thinkingNotice = (outcome: string) => `⚠️ [Default] Thinking used up the output token limit — ${outcome}. Raise maxTokens in the agent's model settings; if it is already at the model's maximum, lower the thinking effort or switch models.`

describe('the two ways to continue', () => {
  it('cut off mid-text: the text stays, a note follows, the reply is the pieces joined as they are', async () => {
    const agent = new ScriptedLoop([cut('The ans'), cut('wer is '), reply('42.')])
    const s = session('s1', agent)
    await sm.runSession('s1', 'q')

    expect(agent.calls).toBe(3)
    expect(agent.seen[1].slice(-2)).toEqual([
      { role: 'assistant', content: [text('The ans')] },
      { role: 'user', content: [text(OUTPUT_LIMIT_TEXT_NOTE)] },
    ])
    expect(roles(agent.messages)).toBe('user,assistant,user,assistant,user,assistant')
    expect(s.finalOutput).toBe('The answer is 42.')
    expect(s.output).toBe('The answer is 42.')
    expect(s.turnError).toBeNull()
    expect(notices()).toEqual([notice(1), notice(2)])
    // Budget accounting: every call's usage is still reported.
    expect(events.filter((e) => e.type === 'usage')).toHaveLength(3)
  })

  it('cut off in a tool call: answered "not run", nothing added, the filler is not part of the reply', async () => {
    const work = vi.fn(() => 'ok')
    const agent = new ScriptedLoop([toolTurn('work', 'Writing it.', 'max_tokens'), reply('Done.')], [okTool(work)])
    const s = session('s1', agent)
    await sm.runSession('s1', 'q')

    expect(work).not.toHaveBeenCalled()
    const last = agent.seen[1].at(-1)!
    expect(last.role).toBe('user')
    expect((last.content as ContentBlock[]).map((b) => b.type)).toEqual(['tool_result'])
    expect(s.finalOutput).toBe('Done.')
    expect(notices()).toEqual([notice(1)])
  })

  it('a cut-off reply whose continuation calls a tool was filler', async () => {
    const agent = new ScriptedLoop([cut('I will '), toolTurn('work', 'check.'), reply('All good.')], [okTool()])
    const s = session('s1', agent)
    await sm.runSession('s1', 'q')
    expect(s.finalOutput).toBe('All good.')
    expect(s.output).toBe('I will check.All good.')
  })

  it('the last piece adds nothing: the reply is still delivered, and no empty text lands in the chat log', async () => {
    const agent = new ScriptedLoop([cut('The answer.'), reply('')])
    const s = session('s1', agent)
    await sm.runSession('s1', 'q')
    expect(s.finalOutput).toBe('The answer.')
    const assistant = sm.getUIState('s1')!.messageLog.filter((m) => m.role === 'assistant')
    expect(assistant.map((m) => m.content)).toEqual(['The answer.'])
    // `streamed` keeps the empty piece from being pushed to the admin as a chat frame.
    expect(events.filter((e) => e.type === 'stream').at(-1)).toMatchObject({ text: '', final: true, finalText: 'The answer.', streamed: true })
  })
})

describe('all thinking: not continued', () => {
  it.each([
    ['not in the blocks (Claude)', thinkingOnly()],
    ['a thinking block (Chat Completions)', { ...thinkingOnly(), assistantBlocks: [{ type: 'thinking', thinking: 'planning…' } as unknown as ContentBlock] }],
    ['with blank text', { ...thinkingOnly(), text: '\n\n', assistantBlocks: [text('\n\n')] }],
  ])('%s: one model call, the turn says so, the model is told nothing', async (_name, first) => {
    const agent = new ScriptedLoop([first, reply('never')])
    const s = session('s1', agent)
    await sm.runSession('s1', 'q')

    expect(agent.calls).toBe(1)
    expect(s.turnError).toBe(`${ALL_THINKING}, no reply was written`)
    expect(s.turnErrorKind).toBe('output_limit')
    expect(s.output).toBe('')
    expect(notices()).toEqual([thinkingNotice('no reply was written')])
    expect(agent.messages).toHaveLength(1)
    expect(JSON.stringify(agent.messages)).not.toContain('output token limit')
  })

  it.each([
    ['the first continuation', [cut('half')], 'half'],
    ['the last one', [cut('a'), cut('b')], 'ab'],
  ])('%s is all thinking: stopped, what was written is still the reply', async (_name, before, written) => {
    const agent = new ScriptedLoop([...before, thinkingOnly(), reply('never')])
    const s = session('s1', agent)
    const sent: string[] = []
    const im = new TelegramResponder({ sendText: async (t: string) => { sent.push(t) }, sendMedia: async () => {} } as never)
    sm.registerEventListener('s1', (e) => im.handle(e))
    await sm.runSession('s1', 'q')
    await im.close()

    expect(agent.calls).toBe(before.length + 1)
    expect(s.turnError).toBe(`${ALL_THINKING}, the reply is incomplete`)
    expect(s.turnErrorKind).toBe('output_limit')
    expect(s.finalOutput).toBe(written)
    expect(notices().at(-1)).toBe(thinkingNotice('the reply is incomplete'))
    expect(sent).toContain(written)
  })

  it('after a tool ran: stopped, the text before the tool is no reply', async () => {
    const agent = new ScriptedLoop([toolTurn('work', 'Looking.'), thinkingOnly(), reply('never')], [okTool()])
    const s = session('s1', agent)
    await sm.runSession('s1', 'q')
    expect(agent.calls).toBe(2)
    expect(s.turnError).toBe(`${ALL_THINKING}, no reply was written`)
    expect(s.finalOutput).toBe('')
  })
})

describe('the count', () => {
  it('gives up after 2 in a row: turnError set, the notice says so, the text written is the reply', async () => {
    const agent = new ScriptedLoop([cut('a'), cut('b'), cut('c'), reply('never')])
    const s = session('s1', agent)
    await sm.runSession('s1', 'q')
    expect(agent.calls).toBe(3)
    expect(s.turnError).toBe(GAVE_UP)
    expect(s.turnErrorKind).toBe('output_limit')
    expect(s.finalOutput).toBe('abc')
    expect(notices()).toEqual([notice(1), notice(2), `⚠️ [Default] ${GAVE_UP} — the task is NOT finished.`])
    expect(alternates(agent.messages)).toBe(true)
  })

  it('gives up on a cut-off tool call: its filler is no reply, text cut off before it is', async () => {
    const writing = () => toolTurn('work', 'Writing…', 'max_tokens')
    const a = session('s1', new ScriptedLoop([writing(), writing(), writing()], [okTool()]))
    await sm.runSession('s1', 'q')
    expect(a.turnErrorKind).toBe('output_limit')
    expect(a.finalOutput).toBe('')
    expect(a.output).toBe('Writing…Writing…Writing…')

    const b = session('s2', new ScriptedLoop([cut('a'), cut('b'), writing()], [okTool()]))
    await sm.runSession('s2', 'q')
    expect(b.turnErrorKind).toBe('output_limit')
    expect(b.finalOutput).toBe('ab')
  })

  it('continuation ends in an error: what was written is still the reply', async () => {
    const s = session('s1', new ScriptedLoop([cut('half'), new Error('API error 401: Unauthorized')]))
    await sm.runSession('s1', 'q')
    expect(s.turnErrorKind).toBe('account')
    expect(s.finalOutput).toBe('half')
  })

  it('a tool that ran starts it over', async () => {
    const agent = new ScriptedLoop([cut('a'), cut('b'), toolTurn('work'), cut('c'), cut('d'), reply('e')], [okTool()])
    const s = session('s1', agent)
    await sm.runSession('s1', 'q')
    expect(agent.calls).toBe(6)
    expect(s.turnError).toBeNull()
    expect(s.finalOutput).toBe('cde')
  })

  it.each([
    ['cut off', () => toolTurn('work', '', 'max_tokens')],
    ['unparsable arguments', () => toolTurn('work', '', 'tool_use', 'bad json')],
    ['an unknown tool', () => toolTurn('nope')],
  ])('a call that did not run (%s) does not', async (name, turn) => {
    const agent = new ScriptedLoop([cut('a'), turn(), ...(name === 'cut off' ? [] : [cut('b')]), cut('c'), reply('never')], [okTool()])
    const s = session('s1', agent)
    await sm.runSession('s1', 'q')
    expect(s.turnErrorKind).toBe('output_limit')
    expect(agent.calls).toBe(agent.script.length - 1)
  })

  it('a retried call neither restarts the count nor loses the pieces', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    try {
      const agent = new ScriptedLoop([cut('a'), new Error('fetch failed'), cut('b'), cut('c'), reply('never')])
      const s = session('s1', agent)
      const run = sm.runSession('s1', 'q')
      await vi.advanceTimersByTimeAsync(10_000)
      await run
      expect(agent.calls).toBe(4)
      expect(s.turnErrorKind).toBe('output_limit')
      expect(s.finalOutput).toBe('abc')
    } finally { vi.useRealTimers() }
  })

  it('without the option (self-compact) the loop stops at the first one', async () => {
    const agent = new ScriptedLoop([cut('partial'), reply('never')])
    const got = []
    for await (const e of agent.run('summarize')) got.push(e)
    expect(agent.calls).toBe(1)
    expect(got.at(-1)).toEqual({ type: 'stop', stopReason: 'max_tokens' })
    expect(got.find((e) => e.type === 'text')).toMatchObject({ text: 'partial', final: true })
  })
})

describe('stop, interrupt, queue', () => {
  it('Stop during the cut-off call: not continued', async () => {
    const agent = new ScriptedLoop([() => { void sm.stopUserSession('s1'); return cut('a') }, reply('never')])
    session('s1', agent)
    await sm.runSession('s1', 'q')
    expect(agent.calls).toBe(1)
    expect(alternates(agent.messages)).toBe(true)
  })

  it('Stop right at the continuation: not continued', async () => {
    const agent = new ScriptedLoop([cut('a'), reply('never')])
    session('s1', agent)
    sm.registerEventListener('s1', (e) => { if (e.type === 'system' && e.text === notice(1)) void sm.stopUserSession('s1') })
    await sm.runSession('s1', 'q')
    expect(agent.calls).toBe(1)
  })

  it('a message queued meanwhile is taken before the continuation, after the note; the cut-off text is kept', async () => {
    const agent = new ScriptedLoop([
      async () => { await sm.enqueueUserMessage('s1', 'new request'); return cut('half an ans') },
      reply('On the new request.'),
    ])
    session('s1', agent)
    const sent: string[] = []
    const im = new TelegramResponder({ sendText: async (t: string) => { sent.push(t) }, sendMedia: async () => {} } as never)
    sm.registerEventListener('s1', (e) => im.handle(e))
    await sm.runSession('s1', 'q')
    await im.close()

    expect(agent.calls).toBe(2)
    const last = agent.seen[1].at(-1)!.content as ContentBlock[]
    expect(last[0]).toEqual(text(OUTPUT_LIMIT_TEXT_NOTE))
    expect((last.at(-1) as { text: string }).text).toContain('new request')
    expect(sent.at(-1)).toBe('half an ans\n\nOn the new request.')
  })
})

describe('who gets the reply', () => {
  it('a chat channel: the notices, then the whole reply as one message', async () => {
    session('s1', new ScriptedLoop([cut('The ans'), cut('wer is '), reply('42.')]))
    const sent: string[] = []
    const im = new TelegramResponder({ sendText: async (t: string) => { sent.push(t) }, sendMedia: async () => {} } as never)
    sm.registerEventListener('s1', (e) => im.handle(e))
    await sm.runSession('s1', 'q')
    await im.close()
    expect(sent).toEqual([`ℹ️ ${notice(1)}`, `ℹ️ ${notice(2)}`, 'The answer is 42.'])
  })

  it('the parent: the joined reply, no abort marker', async () => {
    const reports = captureReports()
    session('p', new ScriptedLoop([]))
    session('p>c', new ScriptedLoop([cut('The ans'), reply('wer.')]), 'p')
    await sm.runSession('p>c', 'q')
    expect(reports).toHaveLength(1)
    expect(reports[0].text).toContain('The answer.')
    expect(reports[0].text).not.toContain('ABORTED')
  })

  it('the parent, nothing written (all thinking): told it ran out of output, not "re-dispatch"', async () => {
    const reports = captureReports()
    session('p', new ScriptedLoop([]))
    session('p>c', new ScriptedLoop([thinkingOnly()]), 'p')
    await sm.runSession('p>c', 'q')
    const t = reports[0].text
    expect(t).toContain('[SUB-AGENT ABORTED')
    expect(t).toContain(`Error: ${ALL_THINKING}, no reply was written.`)
    expect(t).not.toContain('maxTokens')
    expect(t).not.toContain('continuations')
    expect(t).toContain('do not re-send the same request')
    expect(t).toContain('write content to files first')
    expect(t).not.toContain('to let it resume')
    expect(t).toContain('(no output)')
  })

  it('a relay caller: aborted, same advice, the text written attached', async () => {
    const sent: string[] = []
    const caller = {
      getSessionById: () => ({ id: 'sec', agentId: 'default' }), appendUserMessage: () => '2027-01-01T00:00:00.000Z',
      sendUserMessage: async (_id: string, t: unknown) => { sent.push(String(t)) },
    } as unknown as RelayTarget
    setRelayRegistry({ getOrCreate: () => caller, peek: () => caller } as unknown as RelayRegistry)
    session('s1', new ScriptedLoop([cut('a'), cut('b'), cut('c')]))
    writeReplyTo(sm.getDb(), 's1', { workspace: '/caller', sessionId: 'sec' })
    await sm.runSession('s1', 'q')
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]).toContain('status: aborted')
    expect(sent[0]).toContain('do not re-send the same request')
    expect(sent[0]).toContain('abc')
  })
})

describe('interim reports and continue_task', () => {
  it('an answer cut off for good still reaches the parent when another turn follows, marked incomplete', async () => {
    const reports = captureReports()
    session('p', new ScriptedLoop([]))
    const child = session('p>c', new ScriptedLoop([
      cut('a'), cut('b'),
      () => { child.messageQueue.push({ text: 'next', sourceSessionId: 'p' }); return cut('c') },
      reply('second'),
    ]), 'p')
    await sm.runSession('p>c', 'q')
    expect(reports).toHaveLength(2)
    expect(reports[0].text).toContain('Interim report')
    expect(reports[0].text).toContain('NOT complete')
    expect(reports[0].text).toContain('abc')
    expect(reports[1].text).toContain('second')
  })

  it('a reply interrupted between its pieces is no answer: no interim', async () => {
    const reports = captureReports()
    session('p', new ScriptedLoop([]))
    const child = session('p>c', new ScriptedLoop([
      () => { child.messageQueue.push({ text: 'next', sourceSessionId: 'p' }); child.interruptRequested = true; return cut('half') },
      reply('second'),
    ]), 'p')
    await sm.runSession('p>c', 'q')
    expect(reports).toHaveLength(1)
    expect(reports[0].text).toContain('second')
  })

  it('no kick after giving up', async () => {
    const agent = new ScriptedLoop([() => { sm.requestSelfKick('s1'); return cut('a') }, cut('b'), cut('c'), reply('never')])
    const s = session('s1', agent)
    s.interruptRequested = true
    s.messageQueue.push({ text: 'q' })
    await sm.runSession('s1', '')
    expect(agent.calls).toBe(3)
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

  it('note and text are on disk before the continuation call, and a reload leaves them as they are', async () => {
    let onDisk: AnthropicMessage[] = []
    const agent = new ScriptedLoop([cut('half'), reply(' done')])
    session('s1', agent)
    sm.registerEventListener('s1', (e) => { if (e.type === 'system' && e.text === notice(1)) onDisk = structuredClone(raw()) })
    await send('q')
    expect(onDisk.slice(-2)).toEqual([{ role: 'assistant', content: [text('half')] }, { role: 'user', content: [text(OUTPUT_LIMIT_TEXT_NOTE)] }])
    const reloaded = raw()
    expect(repairConversationMessages(structuredClone(reloaded))).toEqual(reloaded)
    expect(alternates(reloaded)).toBe(true)
  })

  it.each([
    ['all thinking', () => [thinkingOnly()], 'user', ['first', 'second']],
    ['cut-off text, then all thinking', () => [cut('half'), thinkingOnly()], 'user,assistant,user', [OUTPUT_LIMIT_TEXT_NOTE, 'second']],
  ])('the message after a turn that stopped (%s) is answered on a valid history', async (_name, script, shape, last) => {
    session('s1', new ScriptedLoop(script()))
    await send('first')
    const agent = new ScriptedLoop([reply('On it.')])
    const s = reseat(agent)
    await send('second')
    expect(roles(agent.seen[0])).toBe(shape)
    expect((agent.seen[0].at(-1)!.content as Array<{ text: string }>).map((b) => b.text)).toEqual(last.map((t) => expect.stringContaining(t)))
    expect(s.turnError).toBeNull()
    expect(s.finalOutput).toBe('On it.')
  })

  it.each([
    ['cut-off text', () => [cut('half'), reply(' done')]],
    ['all thinking', () => [thinkingOnly()]],
    ['cut-off text, then all thinking', () => [cut('half'), thinkingOnly()]],
  ])('deleting a continued turn (%s) takes all of it, and only it', async (_name, script) => {
    session('s1', new ScriptedLoop([reply('r0')]))
    await send('first')
    reseat(new ScriptedLoop(script()))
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
    expect(flat).not.toContain('[System] Your last response hit')
    expect(roles(left)).toBe('user,assistant,user,assistant')
  })

  it.each([
    ['all thinking', () => [thinkingOnly()]],
    ['cut-off text, then all thinking', () => [cut('half'), thinkingOnly()]],
  ])('deleting the turn after one that stopped (%s) keeps the earlier one', async (_name, script) => {
    session('s1', new ScriptedLoop(script()))
    await send('first')
    reseat(new ScriptedLoop([reply('r1')]))
    await send('second')
    expect(await sm.deleteExchange('s1', 1, 0)).toBe('deleted')
    const flat = JSON.stringify(raw())
    expect(flat).toContain('first')
    expect(flat).not.toContain('second')
    expect(flat).not.toContain('r1')
  })

  it('a row without a stamp is still found by its text', async () => {
    session('s1', new ScriptedLoop([]))
    saveUILog('s1', 'default', ws, [
      { id: 'u1', type: 'user', role: 'user', content: 'q', timestamp: 1, agentName: 'user' },
      { id: 'a1', type: 'assistant', role: 'assistant', content: 'done', timestamp: 2, agentName: 'Default' },
    ] as never)
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.delete('s1')
    writeRawLog(rawLogPath((sm as unknown as { sessionDir(a: string): string }).sessionDir('default'), 's1'), [
      { role: 'user', content: [text('q')] },
      { role: 'assistant', content: [text('half')] },
      { role: 'user', content: [text(OUTPUT_LIMIT_TEXT_NOTE)] },
      { role: 'assistant', content: [text('done')] },
    ])
    expect(await sm.deleteExchange('s1', 0, 0)).toBe('deleted')
    expect(raw()).toEqual([])
  })

  it('a log view built from the raw history (empty UI log) leaves the notes out', async () => {
    session('s1', new ScriptedLoop([]))
    replaceUILog(uiLogPath((sm as unknown as { sessionDir(a: string): string }).sessionDir('default'), 's1'), [])
    writeRawLog(rawLogPath((sm as unknown as { sessionDir(a: string): string }).sessionDir('default'), 's1'), [
      { role: 'user', content: [text('q')] },
      { role: 'assistant', content: [text('half')] },
      { role: 'user', content: [text(OUTPUT_LIMIT_TEXT_NOTE)] },
      { role: 'assistant', content: [text(' done')] },
    ])
    const app = createSessionRoutes({ peek: () => sm, getOrCreate: () => sm } as unknown as SessionManagerRegistry)
    const body = await (await app.request(`/sessions/logs/s1?projectId=${encodeURIComponent(ws)}`)).json() as { messages: Array<{ role: string }> }
    expect(body.messages.filter((m) => m.role === 'user')).toHaveLength(1)
    expect(JSON.stringify(body.messages)).not.toContain('output token limit')
  })

  it('compaction never keeps a note without the reply it refers to', () => {
    const keep = config.compact.keep_messages
    const pair = (i: number): AnthropicMessage[] => [{ role: 'user', content: [text(`q${i}`)] }, { role: 'assistant', content: [text(`r${i}`)] }]
    const tail: AnthropicMessage[] = [{ role: 'user', content: [text(OUTPUT_LIMIT_TEXT_NOTE)] }, { role: 'assistant', content: [text('rest')] }]
    while (tail.length < keep) tail.push({ role: tail.length % 2 ? 'assistant' : 'user', content: [text('later')] })
    const head = [...pair(1), ...pair(2)]
    expect(compactCut([...head, ...tail])).toBe(head.length + 1)
  })
})
