import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { Hono } from 'hono'
import { eq } from 'drizzle-orm'
import { WebSocketServer, WebSocket } from 'ws'
import { createNotifyRoutes } from '../src/routes/notify.js'
import { _setLocalNotifyToken } from '../src/local-notify.js'
import { SessionManager } from '../src/agents/session-manager.js'
import { agentSessions } from '../src/db/schema.js'
import { buildRelayTools, clearReplyTo, readReplyTo, setRelayRegistry, takeReplyTo, type RelayTarget, type ReplyTo } from '../src/agents/relay.js'
import type { SessionManagerRegistry } from '../src/agents/session-manager-registry.js'
import { setupWebSocketHandler } from '../src/ws/handler.js'
import { createChannelDb, setChannelDb } from '../src/db/channel-db.js'
import { InboundBridge, deliverInbound } from '../src/channels/shared/inbound.js'
import { insertAccount } from '../src/channels/shared/accounts.js'
import { createWebChannel } from '../src/channels/web/handler.js'
import { execSkillCommand } from '../src/commands/skill-command.js'
import { installCronHarness, teardownCronHarness, until, type CronHarness } from './helpers/cron-harness.js'

/**
 * Relay + `halo notify`: a dispatched session that starts a background job and
 * ends its turn reports "running" to the secretary; the job's notify wakes it,
 * and the real result must reach the secretary too — until someone else takes
 * the session over (a person's message, a new dispatcher).
 * Real SessionManager + the cron harness's stub agent for the target, the real
 * notify route, stub RelayTargets for the secretaries.
 */

const TOKEN = 'test-notify-token'
type Secretary = RelayTarget & { got: Array<{ sid: string; text: string }> }
let root: string
let ws: string
let h: CronHarness
let sec: Secretary
let sec2: Secretary
let app: Hono

function secretary(workspaceRoot: string): Secretary {
  fs.mkdirSync(path.join(workspaceRoot, '.halo'), { recursive: true })
  const got: Secretary['got'] = []
  return {
    workspaceRoot, got,
    getDb: () => { throw new Error('secretary stub has no db') },
    getSessionById: () => null,
    createSession: async () => { throw new Error('not used') },
    appendUserMessage: () => '2027-01-01T00:00:00.000Z',
    sendUserMessage: async (sid, text) => { got.push({ sid, text }); return 'running' },
    interruptSession: () => {},
    stopSession: async () => {},
    getSessionOutput: () => '{}',
    listSessions: () => ({ sessions: [] }),
  }
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'halo-relay-notify-')))
  ws = path.join(root, 'dept')
  h = installCronHarness(ws)
  sec = secretary(path.join(root, 'sec'))
  sec2 = secretary(path.join(root, 'sec2'))
  setRelayRegistry({ getOrCreate: (p) => p === ws ? h.sm : p === sec.workspaceRoot ? sec : sec2 })
  _setLocalNotifyToken(TOKEN, 'http://127.0.0.1:1')
  app = new Hono().route('/api', createNotifyRoutes({ registry: { getOrCreate: () => h.sm } }))
  h.seedSession('T')
})

afterEach(() => {
  _setLocalNotifyToken(null)
  teardownCronHarness()
  fs.rmSync(root, { recursive: true, force: true })
})

async function relaySend(from: Secretary, message: string, sid = 'sec-1'): Promise<void> {
  const tool = buildRelayTools(from, sid).find((t) => t.name === 'relay_send')!
  expect(JSON.parse(await tool.callback({ workspace: ws, session_id: 'T', message }) as string)).toMatchObject({ code: 0 })
}
async function notify(session: string, text: string): Promise<{ state: string }> {
  const res = await app.request('/api/notify', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ workspace: ws, session, text }),
  }, { incoming: { socket: { remoteAddress: '127.0.0.1' } } })
  expect(res.status).toBe(200)
  return await res.json() as { state: string }
}
/** A person's message, as the WS / IM / Web entry points append it. */
async function personSays(text: string, session = 'T'): Promise<void> {
  const stamp = h.sm.appendUserMessage(session, text, { human: true })
  await h.sm.sendUserMessage(session, text, undefined, undefined, stamp)
}
const idle = (n: number) => until(() => h.inputs.length === n && !h.sm.isSessionRunning('T'))
/** Let a wrongly sent report surface before asserting that none was. */
const settle = () => new Promise((r) => setTimeout(r, 50))
const replyToColumn = () => h.sm.getDb().select({ r: agentSessions.replyTo }).from(agentSessions).where(eq(agentSessions.id, 'T')).get()!.r

/** Dispatch, and T ends its turn with the job still running. */
async function dispatchAndFirstReport(): Promise<void> {
  h.turns.push({ reply: 'job is running' })
  await relaySend(sec, 'run the benchmark')
  await until(() => sec.got.length === 1)
  await idle(1)
  expect(sec.got[0].text).toBe(`[Relay report · workspace ${ws} · session T · status: completed]\n\njob is running`)
}

describe('relay report after a halo notify wake', () => {
  it('the turn the notify woke reports to the secretary, marked as a follow-up', async () => {
    await dispatchAndFirstReport()
    h.turns.push({ reply: 'benchmark: 42 req/s' })
    await notify('T', 'bench done')
    await idle(2)
    await settle()
    expect(sec.got).toHaveLength(2)
    expect(sec.got[1].sid).toBe('sec-1')
    expect(sec.got[1].text).toMatch(/^\[Relay report · .* · status: completed · follow-up: [^\]]*halo notify[^\]]*\]\n\nbenchmark: 42 req\/s$/)
  })

  it('every later notify reports again', async () => {
    await dispatchAndFirstReport()
    h.turns.push({ reply: 'part 1' }, { reply: 'part 2' })
    await notify('T', 'one')
    await until(() => sec.got.length === 2)
    await idle(2)
    await notify('T', 'two')
    await until(() => sec.got.length === 3)
    expect(sec.got.map((g) => g.text.split('\n\n')[1])).toEqual(['job is running', 'part 1', 'part 2'])
  })

  it('a reported session owes nothing between the two', async () => {
    await dispatchAndFirstReport()
    expect(readReplyTo(h.sm.getDb(), 'T')).toBeNull()
  })

  it('a notify while the session is still busy merges: one report', async () => {
    let release!: () => void
    h.turns.push({ gate: new Promise<void>((r) => { release = r }), reply: 'first half' }, { reply: 'all done' })
    await relaySend(sec, 'run the benchmark')
    await until(() => h.inputs.length === 1)
    expect((await notify('T', 'bench done')).state).toBe('queued')
    release()
    await idle(2)
    await settle()
    const finals = sec.got.filter((g) => g.text.startsWith('[Relay report ·'))
    expect(finals).toHaveLength(1)
    expect(finals[0].text).toBe(`[Relay report · workspace ${ws} · session T · status: completed]\n\nall done`)
  })

  it('a person talking in the session takes it over: later notifies stay there', async () => {
    await dispatchAndFirstReport()
    await personSays('forget it, do something else')
    await idle(2)
    await notify('T', 'bench done')
    await idle(3)
    await settle()
    expect(sec.got).toHaveLength(1)
    expect(replyToColumn()).toBeNull()
  })

  it('a person talking while a report is still owed changes nothing: that report and the follow-up both go out', async () => {
    let release!: () => void
    h.turns.push({ gate: new Promise<void>((r) => { release = r }) }, { reply: 'job is running' }, { reply: 'result' })
    await relaySend(sec, 'run the benchmark')
    await until(() => h.inputs.length === 1)
    await personSays('use the small dataset')
    release()
    await until(() => sec.got.some((g) => g.text.includes('job is running')))
    await idle(2)
    await notify('T', 'bench done')
    await until(() => sec.got.some((g) => g.text.endsWith('\n\nresult')))
  })

  it('a new dispatcher takes over: only it hears about the notify', async () => {
    await dispatchAndFirstReport()
    h.turns.push({ reply: 'second job is running' }, { reply: 'second result' })
    await relaySend(sec2, 'another task', 'sec-9')
    await until(() => sec2.got.length === 1)
    await idle(2)
    await notify('T', 'done')
    await until(() => sec2.got.length === 2)
    await settle()
    expect(sec2.got[1]).toMatchObject({ sid: 'sec-9' })
    expect(sec2.got[1].text).toContain('second result')
    expect(sec.got).toHaveLength(1)
  })

  it.each<ReplyTo>([{ a2a: 'task-1' }, { invocation: 'job-1' }, { cron: 'run-1' }])('a later %o owner ends it for good: nothing comes back once that one is settled', async (owner) => {
    await dispatchAndFirstReport()
    takeReplyTo(h.sm.getDb(), 'T', owner, 'test')
    expect(readReplyTo(h.sm.getDb(), 'T')).toEqual(owner)
    clearReplyTo(h.sm.getDb(), 'T')
    await notify('T', 'bench done')
    await idle(2)
    await settle()
    expect(sec.got).toHaveLength(1)
  })

  it('survives a restart: the dispatcher is read back from the db', async () => {
    await dispatchAndFirstReport()
    h.sm = new SessionManager(ws)
    h.turns.push({ reply: 'benchmark: 42 req/s' })
    await notify('T', 'bench done')
    await until(() => sec.got.length === 2)
    expect(sec.got[1].text).toContain('benchmark: 42 req/s')
  })

  it('only a notify restores it: another message nobody typed (a cron delivery, the restart nudge) does not', async () => {
    await dispatchAndFirstReport()
    await h.sm.deliverMessage('T', 'nightly check', 'nightly check')
    await idle(2)
    const stamp = h.sm.appendUserMessage('T', 'server restarted')
    await h.sm.sendUserMessage('T', 'server restarted', undefined, undefined, stamp)
    await idle(3)
    await settle()
    expect(sec.got).toHaveLength(1)
    // … and neither makes it forget.
    await notify('T', 'bench done')
    await until(() => sec.got.length === 2)
  })

  it('a job started by a sub-session: its wake reports up, then to the secretary once', async () => {
    await dispatchAndFirstReport()
    h.seedSession('T>c1')
    h.sm.getDb().update(agentSessions).set({ parentId: 'T', stoppedAt: 2000 }).where(eq(agentSessions.id, 'T>c1')).run()
    ;(h.sm as unknown as { sessions: Map<string, { parentId: string | null }> }).sessions.get('T>c1')!.parentId = 'T'
    h.turns.push({ reply: 'sub result' }, { reply: 'summary of the sub result' })
    await notify('T>c1', 'job done')
    await until(() => sec.got.length === 2)
    await idle(3)
    await settle()
    expect(sec.got).toHaveLength(2)
    expect(sec.got[1].text).toContain('summary of the sub result')
  })

  it('a session no relay dispatched is woken as before, nothing written', async () => {
    await notify('T', 'job done')
    await idle(1)
    await settle()
    expect(h.inputs[0]).toContain('[Script notice] job done')
    expect(sec.got).toHaveLength(0)
    expect(replyToColumn()).toBeNull()
  })
})

describe('every way a person writes in the session ends the follow-ups', () => {
  const registry = () => ({ getOrCreate: () => h.sm }) as unknown as SessionManagerRegistry
  async function expectForgotten(say: () => Promise<unknown>): Promise<void> {
    await dispatchAndFirstReport()
    expect(replyToColumn()).not.toBeNull()
    await say()
    await idle(2)
    expect(replyToColumn()).toBeNull()
  }

  it('admin chat (WS)', async () => {
    const http = createServer()
    const wss = new WebSocketServer({ server: http, path: '/ws' })
    setupWebSocketHandler({ wss, registry: registry() })
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r))
    const client = new WebSocket(`ws://127.0.0.1:${(http.address() as { port: number }).port}/ws`)
    try {
      await new Promise((resolve, reject) => { client.once('open', resolve); client.once('error', reject) })
      await expectForgotten(async () => { client.send(JSON.stringify({ type: 'chat', sessionId: 'T', projectId: ws, message: 'hi' })) })
    } finally {
      client.terminate()
      wss.close()
      await new Promise((r) => http.close(r))
    }
  })

  it('an IM message', async () => {
    const db = createChannelDb(path.join(root, 'secrets'))
    await expectForgotten(() => deliverInbound({
      sm: h.sm, db, accountId: 'acc', chatKey: 'u1', tagKey: 'u1', sessionPrefix: 'wecom_u1_',
      bridge: new InboundBridge<{ chatId: string }>({ channel: 'wecom', makeResponder: () => ({ handle() {}, close: async () => {} }) as never }),
      activeOverrides: new Map([['u1', 'T']]), accountAccessLevel: 'full', workspacePath: ws, sessionLabel: 'WeCom: u1',
      route: { chatId: 'u1' }, lang: 'en', sendHint: async () => {}, uiText: 'hi', agentText: 'hi', userTag: 'u1',
    }))
  })

  it('the Web channel', async () => {
    const db = createChannelDb(path.join(root, 'secrets'))
    setChannelDb(db)
    insertAccount(db, { accountId: 'web1', channelType: 'web', workspacePath: ws, accessLevel: 'full', enabled: 1, config: { token: 'tok' } })
    const web = createWebChannel({ registry: registry(), db })
    await expectForgotten(async () => { for await (const _ of web.handleMessage('tok', 'hi', undefined, { sessionId: 'T' })) { /* drain */ } })
  })

  it('a skill slash command', async () => {
    const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text) }
    write(path.join(ws, '.halo/agents/default/agent.yaml'), 'name: default\nskills: [cap]\n')
    write(path.join(ws, '.halo/skills/cap/SKILL.md'), '---\nname: cap\ndescription: test\ncommand: /cap\n---\nbody\n')
    await expectForgotten(async () => { expect(await execSkillCommand('/cap', '', h.sm, 'T', ws)).toBe('ok') })
  })
})
