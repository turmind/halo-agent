import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs, { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { SessionManager } from '../src/agents/session-manager.js'
import { agentSessions } from '../src/db/schema.js'
import { toggleDisabled } from '../src/db/index.js'
import { loadRawMessages, findAndDeleteSessionFile } from '../src/sessions/session-store.js'
import { addTodo } from '../src/agents/todo-store.js'
import { replaceUILog, replaceRawLog, uiLogPath, rawLogPath, forgetRawLogCache } from '../src/sessions/session-log.js'

/**
 * `halo todo` reminder: a turn that WAKES a qualifying session (a root whose
 * agent has the `halo` skill, not a stateless cron fire) ends with the list
 * of due items — once per wake, a one-liner while unchanged, the full list
 * again once a compaction / exchange delete may have taken it out of view.
 * Messages merged into a running run get nothing. Harness: turn-timestamp.test.ts
 * (real SessionManager, fake session in the private map, coalescing FakeAgent).
 */

interface Block { type: string; text?: string }
interface Msg { role: 'user' | 'assistant'; content: Block[] }

class FakeAgent {
  messages: Msg[] = []
  inputs: Array<string | Block[]> = []
  async *run(input: string | Block[]): AsyncGenerator<{ type: string; text?: string; final?: boolean }> {
    this.inputs.push(input)
    const userContent: Block[] = typeof input === 'string' ? [{ type: 'text', text: input }] : input
    const last = this.messages[this.messages.length - 1]
    if (last?.role === 'user') last.content.push(...userContent)
    else this.messages.push({ role: 'user', content: userContent })
    this.messages.push({ role: 'assistant', content: [{ type: 'text', text: 'ok' }] })
    yield { type: 'text', text: 'ok', final: true }
  }
}

const HEADER = "[Todo: 1 item in this session's list — `halo todo list` for notes, `halo todo done <id>` once done]"
const FULL = `\n\n${HEADER}\n- #1 check the build — when: next wake`

let ws: string
let sm: SessionManager

function seedRow(id: string, parentId: string | null = null, createdAt = 1000): void {
  sm.getDb().insert(agentSessions).values({
    id, parentId, agentId: 'default', agentName: 'Default',
    description: '', workingDir: null, accessLevel: null,
    createdAt, updatedAt: createdAt, stoppedAt: null, archivedAt: null,
  }).run()
}

function fakeSession(id: string, agent: FakeAgent, todoReminder = true) {
  const session = {
    id, parentId: null, agentId: 'default', agentName: 'Default', agent,
    description: '', output: '', lastActivityAt: null as string | null, finalOutput: '', turnError: null as string | null,
    promise: null as Promise<string> | null, abortController: null,
    messageQueue: [] as Array<{ text: string; sourceSessionId?: string; stamp?: string }>,
    contextConfig: { maxTokens: 100000, compressAt: 0.8 },
    currentModelId: 'test-model', toolCallLog: [] as unknown[], warnedToolHashes: new Set<string>(),
    turnStartTime: 0, interruptRequested: false, isCompacting: false, compactAbortController: null,
    compactedThisTurn: false, systemPrompt: '', thinkingEffort: 'off', workingDir: null, accessLevel: null,
    supportsImage: false, lastContextTokens: 0,
    meta: { toolNames: [], skillNames: [], mdFiles: [] },
    todoReminder,
  }
  ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, session)
  return session
}

/** The text of the last user turn the model got. */
function lastUserText(agent: FakeAgent): string {
  const users = agent.messages.filter((m) => m.role === 'user')
  return users[users.length - 1].content.map((b) => b.text ?? '').join('')
}

beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), 'halo-todo-reminder-'))
  sm = new SessionManager(ws)
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(ws, { recursive: true, force: true })
})

describe('todo reminder at the turn that wakes a session', () => {
  it('a new turn ends with the list; nothing due → no note at all', async () => {
    seedRow('r1')
    const agent = new FakeAgent()
    fakeSession('r1', agent)
    await sm.runSession('r1', 'hello')
    expect(String(agent.inputs[0])).not.toContain('[Todo:')  // empty list: no note

    addTodo(ws, 'r1', { when: 'next wake', title: 'check the build' })
    addTodo(ws, 'r1', { when: 'tomorrow', title: 'later', due: '2999-01-01' })
    fakeSession('r1', agent)
    await sm.runSession('r1', 'again')
    expect(lastUserText(agent)).toMatch(/\] again\n\n\[Todo: 1 item /)
    expect(lastUserText(agent).endsWith(FULL)).toBe(true)
    expect(lastUserText(agent)).not.toContain('later')
  })

  it('unchanged on the next wake → one line; a changed list → full again', async () => {
    seedRow('r2')
    addTodo(ws, 'r2', { when: 'next wake', title: 'check the build' })
    const agent = new FakeAgent()
    fakeSession('r2', agent)
    await sm.runSession('r2', 'one')
    expect(lastUserText(agent).endsWith(FULL)).toBe(true)

    fakeSession('r2', agent)
    await sm.runSession('r2', 'two')
    expect(lastUserText(agent)).toMatch(/\] two\n\n\[Todo: 1 item, unchanged\]$/)

    addTodo(ws, 'r2', { when: 'w', title: 'second' })
    fakeSession('r2', agent)
    await sm.runSession('r2', 'three')
    expect(lastUserText(agent)).toContain('[Todo: 2 items in this session')
    expect(lastUserText(agent)).toContain('- #2 second — when: w')
  })

  it('messages merged into the running run get no note', async () => {
    seedRow('r3')
    addTodo(ws, 'r3', { when: 'next wake', title: 'check the build' })
    const agent = new FakeAgent()
    const session = fakeSession('r3', agent)
    // Already queued when the run starts: the drain after the opening turn merges it.
    session.messageQueue.push({ text: 'follow-up', stamp: sm.appendUserMessage('r3', 'follow-up') })
    await sm.runSession('r3', 'opening')
    expect(agent.inputs).toHaveLength(2)
    expect(JSON.stringify(agent.inputs[0])).toContain('[Todo: 1 item in')
    expect(JSON.stringify(agent.inputs[1])).not.toContain('[Todo:')
  })

  it('a report waking an idle root (drain without an opening turn) carries the note on its batch', async () => {
    seedRow('r4')
    addTodo(ws, 'r4', { when: 'next wake', title: 'check the build' })
    const agent = new FakeAgent()
    const session = fakeSession('r4', agent)
    await sm.querySession('r4', 'r4>kid', 'report body')
    await new Promise((r) => setTimeout(r, 0))
    while (session.promise) await session.promise
    expect(agent.inputs).toHaveLength(1)
    expect(lastUserText(agent).endsWith(FULL)).toBe(true)
    // After the sibling-status suffix, not before it.
    expect(lastUserText(agent).indexOf('[System @ ')).toBeLessThan(lastUserText(agent).indexOf('[Todo:'))
  })

  it('after a compaction the full list is sent again', async () => {
    seedRow('r5')
    addTodo(ws, 'r5', { when: 'next wake', title: 'check the build' })
    const agent = new FakeAgent()
    for (let i = 0; i < 6; i++) {
      agent.messages.push({ role: 'user', content: [{ type: 'text', text: `u${i}` }] })
      agent.messages.push({ role: 'assistant', content: [{ type: 'text', text: `a${i}` }] })
    }
    fakeSession('r5', agent)
    await sm.runSession('r5', 'one')
    fakeSession('r5', agent)
    expect(await sm.selfCompactSession('r5')).not.toBeNull()
    await sm.runSession('r5', 'two')
    expect(lastUserText(agent).endsWith(FULL)).toBe(true)
  })

  it('todoReminder false → the folder is never read', async () => {
    seedRow('r6')
    addTodo(ws, 'r6', { when: 'next wake', title: 'check the build' })
    const readdir = vi.spyOn(fs, 'readdirSync')
    const agent = new FakeAgent()
    fakeSession('r6', agent, false)
    await sm.runSession('r6', 'hello')
    expect(lastUserText(agent)).not.toContain('[Todo:')
    expect(readdir.mock.calls.some(([p]) => String(p).includes(`${sep}todo${sep}`))).toBe(false)
  })

  it('deleteExchange still matches a turn that carried the note', async () => {
    seedRow('r7')
    addTodo(ws, 'r7', { when: 'next wake', title: 'check the build' })
    const agent = new FakeAgent()
    fakeSession('r7', agent)
    const stamp = sm.appendUserMessage('r7', 'first')
    await sm.runSession('r7', 'first', stamp)
    agent.messages = loadRawMessages('r7', 'default', ws, { prime: true }) as typeof agent.messages
    fakeSession('r7', agent)
    expect(agent.messages[0].content[0].text).toBe(`[${stamp}] first${FULL}`)
    expect(await sm.deleteExchange('r7', 0, 0)).toBe('deleted')
    expect(agent.messages).toHaveLength(0)
    // The deleted turn held the list: the next wake gets it in full.
    fakeSession('r7', agent)
    await sm.runSession('r7', 'second')
    expect(lastUserText(agent).endsWith(FULL)).toBe(true)
  })

  it('deleteExchange’s text fallback (an unstamped UI row) matches past the note', async () => {
    seedRow('r8')
    const dir = join(ws, '.halo', 'sessions', 'default')
    replaceUILog(uiLogPath(dir, 'r8'), [
      { id: 'u1', role: 'user', type: 'user', content: 'first', timestamp: 1000 },
      { id: 'a1', role: 'assistant', type: 'assistant', content: 'ok', timestamp: 1000 },
    ])
    replaceRawLog(rawLogPath(dir, 'r8'), [
      { role: 'user', content: [{ type: 'text', text: `[2026-01-01T00:00:00.000Z] first${FULL}` }] },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    ])
    expect(await sm.deleteExchange('r8', 0, 0)).toBe('deleted')
    expect(loadRawMessages('r8', 'default', ws)).toHaveLength(0)
  })

  it('the text fallback strips only the reminder — a turn quoting `[Todo: …` is not taken for a shorter row', async () => {
    seedRow('r9')
    const dir = join(ws, '.halo', 'sessions', 'default')
    replaceUILog(uiLogPath(dir, 'r9'), [
      { id: 'u1', role: 'user', type: 'user', content: 'see this', timestamp: 1000 },
      { id: 'a1', role: 'assistant', type: 'assistant', content: 'ok', timestamp: 1000 },
    ])
    // A different message: its text goes on past the quote, not a reminder header.
    replaceRawLog(rawLogPath(dir, 'r9'), [
      { role: 'user', content: [{ type: 'text', text: 'see this\n\n[Todo: rename it]' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    ])
    expect(await sm.deleteExchange('r9', 0, 0)).toBe('raw_unmatched')
    expect(loadRawMessages('r9', 'default', ws)).toHaveLength(2)
  })

  it('history re-read after another process wrote it → the full list again; a plain release → restore keeps the one-liner', async () => {
    seedRow('r10')
    addTodo(ws, 'r10', { when: 'next wake', title: 'check the build' })
    const agent = new FakeAgent()
    fakeSession('r10', agent)
    await sm.runSession('r10', 'one')
    fakeSession('r10', agent)
    await sm.runSession('r10', 'two')
    expect(lastUserText(agent)).toMatch(/\[Todo: 1 item, unchanged\]$/)

    // Another process's write: the cached copies are dropped and re-read.
    fakeSession('r10', agent)
    expect(sm.forgetExternalWrite('r10')).toBe(true)
    fakeSession('r10', agent)
    await sm.runSession('r10', 'three')
    expect(lastUserText(agent).endsWith(FULL)).toBe(true)

    // In-place reload (refreshStaleHistory) when the raw log has no baseline.
    fakeSession('r10', agent)
    await sm.runSession('r10', 'four')
    expect(lastUserText(agent)).toMatch(/unchanged\]$/)
    fakeSession('r10', agent)
    forgetRawLogCache(rawLogPath(join(ws, '.halo', 'sessions', 'default'), 'r10'))  // no baseline = written elsewhere
    sm.refreshStaleHistory('r10')
    await sm.runSession('r10', 'five')
    expect(lastUserText(agent).endsWith(FULL)).toBe(true)
  })
})

describe('which sessions qualify (built from agent.yaml)', () => {
  const ANTHROPIC_MODEL = ['model:', '  provider: anthropic', '  id: claude-opus-4-8', '  endpoint: https://api.anthropic.com']

  beforeEach(() => {
    const agentDir = join(ws, '.halo', 'agents', 'helper')
    mkdirSync(agentDir, { recursive: true })
    writeFileSync(join(agentDir, 'agent.yaml'), ['name: Helper', ...ANTHROPIC_MODEL, 'tools: [shell_exec]', 'skills: [halo]'].join('\n'))
    const skillDir = join(ws, '.halo', 'skills', 'halo')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: halo\ndescription: halo cli\n---\nbody')
  })

  function seed(id: string, parentId: string | null, createdAt: number): void {
    sm.getDb().insert(agentSessions).values({
      id, parentId, agentId: 'helper', agentName: 'Helper',
      description: '', workingDir: null, accessLevel: null,
      createdAt, updatedAt: createdAt, stoppedAt: null, archivedAt: null,
    }).run()
  }
  const flag = (id: string) => (sm.sessions.get(id) as unknown as { todoReminder: boolean }).todoReminder

  it('root with the halo skill → yes; its sub-session → no', async () => {
    seed('root', null, 1000)
    seed('root>sub', 'root', 1000)
    expect(await sm.getSessionContext('root')).not.toBeNull()
    expect(await sm.getSessionContext('root>sub')).not.toBeNull()
    expect(flag('root')).toBe(true)
    expect(flag('root>sub')).toBe(false)
  })

  it('halo skill disabled in the workspace → no', async () => {
    toggleDisabled(sm.getDb(), 'skill', 'halo', 'workspace')
    seed('root', null, 1000)
    expect(await sm.getSessionContext('root')).not.toBeNull()
    expect(flag('root')).toBe(false)
  })

  it('a stateless cron fire’s per-run session → no; a stateful job’s session → yes', async () => {
    const fired = Date.parse('2026-05-01T00:00:00Z')
    seed(`cron-job1-${fired.toString(36)}`, null, fired + 50)
    seed('cron-job1', null, fired)
    expect(await sm.getSessionContext(`cron-job1-${fired.toString(36)}`)).not.toBeNull()
    expect(await sm.getSessionContext('cron-job1')).not.toBeNull()
    expect(flag(`cron-job1-${fired.toString(36)}`)).toBe(false)
    expect(flag('cron-job1')).toBe(true)
  })
})

describe('the list goes with its root', () => {
  const dir = (id: string) => join(ws, '.halo', 'todo', id)

  it('deleting the root removes the folder (by path); a sub-session delete keeps it', async () => {
    addTodo(ws, 'd1', { when: 'w', title: 't' })
    await findAndDeleteSessionFile('d1>sub', ws)
    expect(existsSync(dir('d1'))).toBe(true)
    await findAndDeleteSessionFile('d1', ws)
    expect(existsSync(dir('d1'))).toBe(false)
  })

  it('archiving the root tree removes it; archiving a sub-tree leaves the root’s', async () => {
    seedRow('a1')
    seedRow('a1>sub', 'a1')
    addTodo(ws, 'a1>sub', { when: 'w', title: 't' })
    await sm.archiveSessionTree('a1>sub')
    expect(existsSync(dir('a1'))).toBe(true)
    await sm.archiveSessionTree('a1')
    expect(existsSync(dir('a1'))).toBe(false)
  })
})
