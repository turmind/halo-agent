import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentLoop, type AnthropicMessage, type ModelCallResult } from '../src/agents/agent-loop.js'
import type { AgentSessionEvent } from '../src/agents/agent-events.js'
import { SessionManager } from '../src/agents/session-manager.js'
import { resolveWorkingDir } from '../src/agents/working-dir.js'
import { t } from '../src/channels/shared/i18n.js'
import { waitLogin } from '../src/channels/wechat/login.js'
import { config } from '../src/config.js'
import { agentSessions } from '../src/db/schema.js'
import { loadSessionMessages } from '../src/sessions/session-store.js'

/**
 * System notices in a session's chat follow `general.language`
 * (`config.language`); everything a model reads stays as it was, whatever the
 * language: the history, a sub-agent's report, turnError, a tool's error.
 *
 * Real SessionManager + the real AgentLoop over a scripted callModel.
 */

const usage = { inputTokens: 1, outputTokens: 2, totalTokens: 3 }
const reply = (text: string, stopReason = 'end_turn'): ModelCallResult =>
  ({ assistantBlocks: text ? [{ type: 'text', text }] : [], stopReason, text, thinking: '', toolCalls: [], usage })

class ScriptedLoop extends AgentLoop {
  seen: AnthropicMessage[][] = []
  constructor(readonly script: ModelCallResult[]) { super([]) }
  protected async callModel(): Promise<ModelCallResult> {
    this.seen.push(structuredClone(this.messages))
    return this.script.shift() ?? reply('ok')
  }
}

let ws: string
let sm: SessionManager
let events: AgentSessionEvent[]

beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), 'halo-notice-lang-'))
  sm = new SessionManager(ws)
  events = []
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(ws, { recursive: true, force: true })
})

const setLang = (lang: 'en' | 'zh') => { vi.spyOn(config, 'language', 'get').mockReturnValue(lang) }

function session(id: string, agent: ScriptedLoop, parentId: string | null = null, extra: Record<string, unknown> = {}) {
  sm.getDb().insert(agentSessions).values({
    id, parentId, agentId: 'default', agentName: 'Default', description: 'look things up', workingDir: null, accessLevel: null,
    createdAt: 1000, updatedAt: 1000, stoppedAt: null, archivedAt: null,
  }).run()
  const s = {
    id, parentId, agentId: 'default', agentName: 'Default', agent, description: '',
    output: '', lastActivityAt: null, finalOutput: '', turnError: null as string | null, turnErrorKind: null,
    promise: null, abortController: null, messageQueue: [] as Array<{ text: string; sourceSessionId?: string }>,
    contextConfig: { maxTokens: 1000, compressAt: 0.8 }, currentModelId: 'test-model',
    toolCallLog: [], warnedToolHashes: new Set<string>(), turnStartTime: 0,
    interruptRequested: false, selfKick: false, resumedAfterInterrupt: false,
    isCompacting: false, compactAbortController: null, compactedThisTurn: false,
    systemPrompt: '', thinkingEffort: 'off', workingDir: null, accessLevel: null,
    supportsImage: false, lastContextTokens: 0, meta: { toolNames: [], skillNames: [], mdFiles: [] },
    ...extra,
  }
  ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, s)
  if (!parentId) sm.registerEventListener(id, (e) => { events.push(e) })
  return s
}

const history = (): AnthropicMessage[] => Array.from({ length: config.compact.keep_messages + 6 }, (_, i) => (
  { role: i % 2 === 0 ? 'user' : 'assistant', content: [{ type: 'text', text: `m${i}` }] } as AnthropicMessage
))
const systemEvents = () => events.filter((e) => e.type === 'system')
const notices = () => systemEvents().map((e) => e.text)

describe('notices follow general.language', () => {
  it.each([
    ['en', "⚠️ [Default] Output token limit reached — the response was cut off. Send a message to continue, or raise maxTokens in the agent's model settings."],
    ['zh', '⚠️ [Default] 达到输出上限，回复被截断。发条消息可以继续，或在 Agent 的模型设置里调大 maxTokens。'],
  ] as const)('%s: output limit — turnError and the history are the same in both', async (lang, notice) => {
    setLang(lang)
    const agent = new ScriptedLoop([reply('half', 'max_tokens')])
    const s = session('s1', agent)
    await sm.runSession('s1', 'q')
    expect(notices()).toEqual([notice])
    expect(s.turnError).toBe('Output token limit reached, the response was cut off')
    expect(JSON.stringify(agent.messages)).not.toMatch(/上限|token limit/)
  })

  it.each([
    ['en', /^Compacting context \(10K tokens\)…$/, /^Context compacted: 6 older messages summarized$/],
    ['zh', /^正在压缩上下文（10K tokens）…$/, /^上下文已压缩：6 条较早的消息已整理成摘要$/],
  ] as const)('%s: compact — marked on the event and in the log; the summary row keeps its English header', async (lang, start, done) => {
    setLang(lang)
    const agent = new ScriptedLoop([reply('SUMMARY')])
    agent.messages = history()
    session('s1', agent, null, { lastContextTokens: 10_000 })
    expect(await sm.compactSession('s1')).toBe('compacted')
    const [first, second] = systemEvents()
    expect(first.text).toMatch(start)
    expect(first.compactStart).toBe(true)
    expect(second.text).toMatch(done)
    expect(second.compactStart).toBeUndefined()
    expect(events.find((e) => e.compactSummary)?.text).toMatch(/^\[Conversation Summary — 6 messages compacted\]\n/)
    expect(JSON.stringify(agent.messages)).not.toContain('压缩')

    sm.persistUIState('s1')
    const rows = loadSessionMessages('s1', ws, 'default').filter((m) => m.type === 'notification')
    expect(rows.map((m) => m.compactStart)).toEqual([true, undefined])
    expect(rows[0].content).toMatch(start)
  })

  it.each([
    ['en', '[System] Do NOT wrap up yet — 1 sub-agent(s) still running, 0 report(s) still queued.'],
    ['zh', '[系统] 先别收尾：还有 1 个子 Agent 在运行，0 份报告在排队。'],
  ] as const)('%s: sub-agent status — the model always gets the English line', (lang, head) => {
    setLang(lang)
    const root = session('r', new ScriptedLoop([]))
    session('r>c', new ScriptedLoop([]), 'r')
    const { llm, ui } = (sm as unknown as { siblingStatusSuffix(s: unknown): { llm: string; ui: string } }).siblingStatusSuffix(root)
    expect(ui.split('\n')[0]).toBe(head)
    expect(ui).toContain('look things up')
    expect(llm).toContain('Do NOT wrap up yet — 1 sub-agent(s) still running, 0 report(s) still queued.\nStill running:\n  - Default (created ')
    expect(llm).not.toMatch(/[\u4e00-\u9fff]/)
  })

  it('zh: a sub-agent that ran out of output reports to its parent in English', async () => {
    setLang('zh')
    const reports: string[] = []
    vi.spyOn(sm, 'querySession').mockImplementation(async (_to, _from, text) => { reports.push(text); return 'ok' })
    session('p', new ScriptedLoop([]))
    session('p>c', new ScriptedLoop([reply('half a plan', 'max_tokens')]), 'p')
    await sm.runSession('p>c', 'q')
    expect(reports).toHaveLength(1)
    expect(reports[0]).toContain('[SUB-AGENT ABORTED')
    expect(reports[0]).toContain('Error: Output token limit reached, the response was cut off.')
    expect(reports[0]).not.toMatch(/[\u4e00-\u9fff]/)
  })

  it.each([
    ['en', ['⚠ working_dir "nope" does not exist', '⚠ working_dir "/" is outside the workspace', '⚠ @scope "empty": no INSTRUCTIONS.md found along that path']],
    ['zh', ['⚠ @scope “nope”：目录不存在', '⚠ @scope “/”：目录不在工作区内', '⚠ @scope “empty”：这个路径上没有 INSTRUCTIONS.md']],
  ] as const)('%s: @scope warnings; the error tools and the API return stays English', async (lang, expected) => {
    setLang(lang)
    mkdirSync(join(ws, 'empty'))
    const agent = new ScriptedLoop([])
    session('s1', agent)
    await sm.sendUserMessage('s1', '@scope nope @scope / @scope empty fix it')
    expect(notices()).toEqual(expected)
    await vi.waitFor(() => expect(agent.seen).toHaveLength(1))
    expect(JSON.stringify(agent.seen[0])).not.toMatch(/INSTRUCTIONS|目录/)
    await expect(resolveWorkingDir(ws, 'nope')).rejects.toThrow('working_dir "nope" does not exist')
  })

  it('WeChat login messages', async () => {
    setLang('en')
    expect((await waitLogin({ sessionKey: 'none' })).message).toBe('No login in progress — generate a QR code first')
    setLang('zh')
    expect((await waitLogin({ sessionKey: 'none' })).message).toBe('没有进行中的登录，请先生成二维码')
  })
})

describe('t', () => {
  it('inserts raw error text as-is, `$&` included', () => {
    expect(t('ws.compact_failed', 'en', { error: 'bad $& $1' })).toBe('Compact failed: bad $& $1')
  })
})
