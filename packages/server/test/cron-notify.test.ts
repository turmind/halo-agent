import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Hono } from 'hono'
import { eq } from 'drizzle-orm'
import { createCronDb, setCronDb, cronEvents, cronJobs, cronRuns, type CronDb } from '../src/db/cron-db.js'
import { agentSessions } from '../src/db/schema.js'
import { SessionManager } from '../src/agents/session-manager.js'
import { readReplyTo, takeReplyTo, clearReplyTo, type ReplyTo } from '../src/agents/relay.js'
import { registerCronDispatcher, type DispatchResult } from '../src/cron/dispatcher.js'
import { runJob, startOrInject, deleteJobRuns, deleteOrphanRuns, _inflight } from '../src/cron/runner.js'
import { createNotifyRoutes } from '../src/routes/notify.js'
import { _setLocalNotifyToken } from '../src/local-notify.js'
import { installCronHarness, teardownCronHarness, until, type CronHarness } from './helpers/cron-harness.js'

/**
 * Cron + `halo notify`: an awaited run whose turn leaves a background job
 * running ends with "it's running"; the job's notify wakes the session, and
 * what it then replies must reach the job's targets too — until someone else
 * takes the session over (a person's message, a new owner, a stop).
 * Real SessionManager + stub agent, real notify route, fake dispatchers.
 * Restarts mid-follow-up: cron-recover.test.ts.
 */

const TOKEN = 'test-notify-token'
let tmpHome: string
let ws: string
let db: CronDb
let h: CronHarness
let app: Hono
const realHome = process.env.HOME
const sent: string[] = []
const media: Array<{ paths: string[]; workspacePath: string } | undefined> = []
/** Accounts whose dispatch fails / waits. */
let down: Set<string>
let slow: Promise<void> | null

registerCronDispatcher({
  channelType: 'ntf-ch',
  supportsMedia: true,
  dispatch: async (accountId: string, text: string, _chatId?: string, m?: { paths: string[]; workspacePath: string }) => {
    if (slow) { const gate = slow; slow = null; await gate }
    sent.push(text)
    media.push(m)
    return [{ channelType: 'ntf-ch', accountId, ok: !down.has(accountId), ...(down.has(accountId) ? { error: 'down' } : {}) } as DispatchResult]
  },
} as Parameters<typeof registerCronDispatcher>[0])

beforeEach(() => {
  tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'halo-cron-notify-')))
  process.env.HOME = tmpHome
  ws = path.join(tmpHome, 'ws')
  db = createCronDb(path.join(tmpHome, 'global'))
  setCronDb(db)
  sent.length = 0
  media.length = 0
  down = new Set()
  slow = null
  h = installCronHarness(ws)
  _setLocalNotifyToken(TOKEN, 'http://127.0.0.1:1')
  app = new Hono().route('/api', createNotifyRoutes({ registry: { getOrCreate: () => h.sm } }))
})

afterEach(() => {
  _setLocalNotifyToken(null)
  teardownCronHarness()
  vi.useRealTimers()
  process.env.HOME = realHome
  fs.rmSync(tmpHome, { recursive: true, force: true })
})

function insertJob(id: string, fields: Partial<typeof cronJobs.$inferInsert> = {}): void {
  const now = Date.now()
  db.insert(cronJobs).values({
    id, workspacePath: ws, agentId: 'default', userPrompt: 'daily report', schedule: '0 9 * * *',
    targets: JSON.stringify([{ channelType: 'ntf-ch', accountId: 'acc1' }]), enabled: 1, createdAt: now, updatedAt: now, ...fields,
  }).run()
}
const getRun = (runId: string) => db.select().from(cronRuns).where(eq(cronRuns.id, runId)).get()!
const getJob = (id: string) => db.select().from(cronJobs).where(eq(cronJobs.id, id)).get()!
const results = (runId: string) => (JSON.parse(getRun(runId).dispatchResults!) as DispatchResult[]).map((r) => r.ok)
const settled = (runId: string) => until(() => getRun(runId).status !== 'running' && !_inflight.has(getRun(runId).jobId))
const column = (sid: string) => {
  const r = h.sm.getDb().select({ r: agentSessions.replyTo }).from(agentSessions).where(eq(agentSessions.id, sid)).get()?.r
  return r ? JSON.parse(r) as Record<string, unknown> : null
}
/** All model inputs consumed and nothing running. */
const idle = (sid: string, n: number) => until(() => h.inputs.length === n && !h.sm.hasActiveWorkInTree(sid))
/** Let a wrongly sent push surface before asserting that none was. */
const settle = () => new Promise((r) => setTimeout(r, 50))

async function notify(session: string, text = 'job done'): Promise<void> {
  const res = await app.request('/api/notify', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ workspace: ws, session, text }),
  }, { incoming: { socket: { remoteAddress: '127.0.0.1' } } })
  expect(res.status).toBe(200)
}
function gated(): { gate: Promise<void>; release: () => void } {
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  return { gate, release }
}

/** Fire the job; its turn ends with the background job still running. */
async function firstRun(id = 'cron-a', fields: Partial<typeof cronJobs.$inferInsert> = {}): Promise<string> {
  insertJob(id, fields)
  h.turns.push({ reply: 'it is running' })
  const runId = await runJob(id, 'manual')
  await settled(runId)
  expect(sent).toEqual(['it is running'])
  return runId
}

describe('a halo notify wake after an awaited cron run', () => {
  it('pushes the woken turn\'s reply as is, every time, and adds it to the same run row', async () => {
    const runId = await firstRun()
    // Remembered, owed to nobody: the session is free in between.
    expect(readReplyTo(h.sm.getDb(), 'cron-a')).toBeNull()
    expect(column('cron-a')).toEqual({ reported: { cron: runId, jobId: 'cron-a' } })
    h.turns.push({ reply: 'result 1\nMEDIA:/x/chart.png' }, { reply: 'result 2' })
    await notify('cron-a')
    await until(() => sent.length === 2)
    await idle('cron-a', 2)
    await notify('cron-a')
    await until(() => sent.length === 3)
    await settle()
    expect(sent.map((s) => s.trim())).toEqual(['it is running', 'result 1', 'result 2'])
    expect(media[1]).toEqual({ paths: ['/x/chart.png'], workspacePath: ws })
    expect(getRun(runId)).toMatchObject({ status: 'succeeded', failureReason: null, output: 'it is running\n\nresult 1\nMEDIA:/x/chart.png\n\nresult 2' })
    expect(results(runId)).toEqual([true, true, true])
    expect(db.select().from(cronRuns).all()).toHaveLength(1)
  })

  it('a first turn that said nothing: the follow-up turns the failed run into a succeeded one', async () => {
    insertJob('cron-a')
    h.turns.push({ reply: '' }, { reply: 'the result' })
    const runId = await runJob('cron-a', 'manual')
    await settled(runId)
    expect(getRun(runId)).toMatchObject({ status: 'failed', failureReason: 'run produced no output (nothing to dispatch)' })
    expect(getJob('cron-a').lastRunStatus).toBe('failed')
    await notify('cron-a')
    await until(() => getRun(runId).status === 'succeeded')
    expect(sent).toEqual(['the result'])
    expect(getRun(runId)).toMatchObject({ failureReason: null, output: 'the result' })
    expect(getJob('cron-a')).toMatchObject({ lastRunStatus: 'succeeded', lastRunId: runId })
  })

  it('… but the job\'s last status stays when a newer run wrote it, and the run stays failed when the push fails', async () => {
    insertJob('cron-a')
    h.turns.push({ reply: '' }, { reply: 'r1' }, { reply: 'r2' })
    const runId = await runJob('cron-a', 'manual')
    await settled(runId)
    down.add('acc1')
    await notify('cron-a')
    await until(() => getRun(runId).output === 'r1')
    expect(getRun(runId).status).toBe('failed')
    down.clear()
    db.update(cronJobs).set({ lastRunId: 'newer', lastRunStatus: 'timeout' }).where(eq(cronJobs.id, 'cron-a')).run()
    await idle('cron-a', 2)
    await notify('cron-a')
    await until(() => getRun(runId).status === 'succeeded')
    expect(results(runId)).toEqual([false, true])
    expect(getJob('cron-a')).toMatchObject({ lastRunId: 'newer', lastRunStatus: 'timeout' })
  })

  it('a run that failed on a model error: the follow-up is pushed, the run stays failed', async () => {
    insertJob('cron-a')
    h.turns.push({ error: 'boom' }, { reply: 'the result' })
    const runId = await runJob('cron-a', 'manual')
    await settled(runId)
    const reason = getRun(runId).failureReason
    await notify('cron-a')
    await until(() => sent.length === 1)
    await until(() => getRun(runId).output?.includes('the result') ?? false)
    expect(getRun(runId)).toMatchObject({ status: 'failed', failureReason: reason })
  })

  it('a follow-up cut off at the output limit: what it wrote is pushed; with nothing written, nothing is', async () => {
    const runId = await firstRun()
    h.turns.push({ truncated: true, reply: 'half a result' }, { truncated: true, reply: '' })
    await notify('cron-a')
    await until(() => sent.length === 2)
    expect(sent[1]).toBe('half a result')
    await until(() => getRun(runId).output === 'it is running\n\nhalf a result')
    expect(getRun(runId)).toMatchObject({ status: 'succeeded', failureReason: null })
    await idle('cron-a', 2)
    await notify('cron-a')
    await idle('cron-a', 3)
    await settle()
    expect(sent).toHaveLength(2)
  })

  it('a failed push of the follow-up leaves a succeeded run succeeded, and is recorded', async () => {
    const runId = await firstRun()
    down.add('acc1')
    await notify('cron-a')
    await until(() => results(runId).length === 2)
    expect(getRun(runId)).toMatchObject({ status: 'succeeded', failureReason: null })
    expect(results(runId)).toEqual([true, false])
  })

  it.each([{ reply: '' }, { stream: 'partial', error: 'boom' }])('a follow-up turn ending on %o pushes nothing and is still remembered', async (turn) => {
    const runId = await firstRun()
    h.turns.push(turn, { reply: 'the result' })
    await notify('cron-a')
    await idle('cron-a', 2)
    await settle()
    expect(sent).toHaveLength(1)
    expect(getRun(runId)).toMatchObject({ status: 'succeeded', output: 'it is running' })
    await notify('cron-a')
    await until(() => sent.length === 2)
    expect(sent[1]).toBe('the result')
  })

  it('a job started by a sub-session: one push, of the root\'s wrap-up', async () => {
    await firstRun()
    h.seedSession('cron-a>c1')
    h.sm.getDb().update(agentSessions).set({ parentId: 'cron-a', stoppedAt: 2000 }).where(eq(agentSessions.id, 'cron-a>c1')).run()
    ;(h.sm as unknown as { sessions: Map<string, { parentId: string | null }> }).sessions.get('cron-a>c1')!.parentId = 'cron-a'
    h.turns.push({ reply: 'sub result' }, { reply: 'summary' })
    await notify('cron-a>c1')
    await until(() => sent.length === 2)
    await idle('cron-a', 3)
    await settle()
    expect(sent).toEqual(['it is running', 'summary'])
  })

  it('a notify landing while the first reply is still being pushed: pushed after it, both on the row', async () => {
    insertJob('cron-a')
    const g = gated()
    slow = g.gate
    h.turns.push({ reply: 'it is running' }, { reply: 'the result' })
    const runId = await runJob('cron-a', 'manual')
    await idle('cron-a', 1)
    expect(getRun(runId).status).toBe('running')
    await notify('cron-a')
    await idle('cron-a', 2)
    await settle()
    expect(sent).toEqual([])
    g.release()
    await until(() => sent.length === 2)
    await until(() => results(runId).length === 2)
    expect(sent).toEqual(['it is running', 'the result'])
    expect(getRun(runId)).toMatchObject({ status: 'succeeded', output: 'it is running\n\nthe result' })
  })

  it('remembered across a restart', async () => {
    await firstRun()
    h.sm = new SessionManager(ws)
    h.turns.push({ reply: 'the result' })
    await notify('cron-a')
    await until(() => sent.length === 2)
    expect(sent[1]).toBe('the result')
  })

  it('the run row pruned meanwhile: still pushed', async () => {
    const runId = await firstRun()
    db.delete(cronRuns).where(eq(cronRuns.id, runId)).run()
    h.turns.push({ reply: 'the result' })
    await notify('cron-a')
    await until(() => sent.length === 2)
    await settle()
    expect(db.select().from(cronRuns).all()).toHaveLength(0)
  })

  it('a stateless job: its run\'s own session, while the job\'s next run is in flight; the session still goes with its row', async () => {
    const runId = await firstRun('cron-sl', { stateless: 1 })
    const sid = getRun(runId).sessionId!
    const g = gated()
    h.turns.push({ gate: g.gate, reply: 'second run' }, { reply: 'the result' })
    const second = await runJob('cron-sl', 'manual')
    await until(() => h.inputs.length === 2)
    await notify(sid)
    await until(() => sent.length === 2)
    expect(sent[1]).toBe('the result')
    expect(getRun(runId).output).toBe('it is running\n\nthe result')
    // The follow-up didn't release the job its second run holds.
    expect(_inflight.has('cron-sl')).toBe(true)
    g.release()
    await settled(second)
    // Nobody but the job used the session: retention deletes it with the row.
    await until(() => !h.sm.hasActiveWorkInTree(sid))
    await deleteJobRuns('cron-sl')
    expect(h.sm.getSessionById(sid)).toBeNull()
  })
})

describe('what ends the follow-ups', () => {
  /** notify → its turn runs, nothing more is pushed. */
  async function expectNoPush(sid = 'cron-a'): Promise<void> {
    const before = [...sent]
    const n = h.inputs.length
    await notify(sid)
    await idle(sid, n + 1)
    await settle()
    expect(sent).toEqual(before)
  }

  it('a person writing in the session', async () => {
    const runId = await firstRun()
    const stamp = h.sm.appendUserMessage('cron-a', 'never mind', { human: true })
    await h.sm.sendUserMessage('cron-a', 'never mind', undefined, undefined, stamp)
    await idle('cron-a', 2)
    await expectNoPush()
    expect(getRun(runId).output).toBe('it is running')
  })

  it.each<ReplyTo>([{ workspace: '/s', sessionId: 'sec' }, { a2a: 'task-1' }, { invocation: 'job-1' }])('a later owner %o', async (owner) => {
    await firstRun()
    takeReplyTo(h.sm.getDb(), 'cron-a', owner, 'test')
    clearReplyTo(h.sm.getDb(), 'cron-a')
    await expectNoPush()
  })

  it('the job\'s next awaited fire: later wakes belong to that run', async () => {
    const first = await firstRun()
    h.turns.push({ reply: 'second is running' }, { reply: 'second result' })
    const second = await runJob('cron-a', 'manual')
    await settled(second)
    await notify('cron-a')
    await until(() => sent.length === 3)
    await until(() => results(second).length === 2)
    expect(getRun(first).output).toBe('it is running')
    expect(getRun(second).output).toBe('second is running\n\nsecond result')
  })

  it('stopping the session', async () => {
    const runId = await firstRun()
    await h.sm.stopSession('cron-a')
    expect(column('cron-a')).toBeNull()
    await expectNoPush()
    expect(getRun(runId).status).toBe('succeeded')
  })

  it.each(['stop', 'take over'])('%s mid-follow-up: nothing pushed, the finished run is not touched', async (how) => {
    const runId = await firstRun()
    const before = getRun(runId)
    const g = gated()
    h.turns.push({ stream: 'partial', gate: g.gate, reply: 'the result' })
    await notify('cron-a')
    await until(() => h.inputs.length === 2)
    expect(readReplyTo(h.sm.getDb(), 'cron-a')).toEqual({ cron: runId, jobId: 'cron-a', followUp: true })
    if (how === 'stop') await h.sm.stopSession('cron-a')
    else takeReplyTo(h.sm.getDb(), 'cron-a', { a2a: 'task-1' }, 'a2a:task-1')
    g.release()
    await idle('cron-a', 2)
    await settle()
    expect(sent).toEqual(['it is running'])
    expect(getRun(runId)).toEqual(before)
    expect(getJob('cron-a').lastRunStatus).toBe('succeeded')
  })

  it.each(['stop', 'take over'])('%s mid-follow-up of a stateless run: the job\'s next run keeps its guard', async (how) => {
    const sid = getRun(await firstRun('cron-sl', { stateless: 1 })).sessionId!
    const next = gated()
    const followUp = gated()
    h.turns.push({ gate: next.gate, reply: 'second run' }, { gate: followUp.gate, reply: 'the result' })
    const second = await runJob('cron-sl', 'manual')
    await until(() => h.inputs.length === 2)
    await notify(sid)
    await until(() => h.inputs.length === 3)
    if (how === 'stop') await h.sm.stopSession(sid)
    else takeReplyTo(h.sm.getDb(), sid, { a2a: 'task-1' }, 'a2a:task-1')
    expect(_inflight.has('cron-sl')).toBe(true)
    followUp.release()
    next.release()
    await settled(second)
    expect(sent).toEqual(['it is running', 'second run'])
  })

  it.each(['timeout', 'stop'])('a run ended by %s is not remembered', async (how) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true })
    insertJob('cron-a', { timeoutSec: 60 })
    h.turns.push({ gate: new Promise<void>(() => {}) })
    const runId = await runJob('cron-a', 'manual')
    await until(() => h.inputs.length === 1)
    if (how === 'timeout') await vi.advanceTimersByTimeAsync(61_000)
    else await h.sm.stopSession('cron-a')
    await settled(runId)
    vi.useRealTimers()
    expect(column('cron-a')).toBeNull()
    await expectNoPush()
    expect(getRun(runId).status).toBe(how === 'timeout' ? 'timeout' : 'failed')
  })
})

describe('whose job it is', () => {
  it('a job of another server\'s cron.db: a notify and a turn end here neither push nor clear it', async () => {
    h.seedSession('s1')
    const set = (v: unknown) => h.sm.getDb().update(agentSessions).set({ replyTo: JSON.stringify(v) }).where(eq(agentSessions.id, 's1')).run()
    const remembered = { reported: { cron: 'run-x', jobId: 'job-x' } }
    set(remembered)
    await notify('s1')
    await idle('s1', 1)
    await settle()
    expect(column('s1')).toEqual(remembered)
    await h.sm.stopSession('s1')
    expect(column('s1')).toEqual(remembered)
    const owed = { cron: 'run-x', jobId: 'job-x', followUp: true }
    set(owed)
    await notify('s1')
    await idle('s1', 2)
    await settle()
    expect(column('s1')).toEqual(owed)
    expect(sent).toEqual([])
  })

  it('a job deleted since: nothing pushed', async () => {
    await firstRun()
    await deleteJobRuns('cron-a')
    db.delete(cronJobs).where(eq(cronJobs.id, 'cron-a')).run()
    await notify('cron-a')
    await idle('cron-a', 2)
    await settle()
    expect(sent).toEqual(['it is running'])
    expect(readReplyTo(h.sm.getDb(), 'cron-a')).toBeNull()
  })

  it.each(['the admin', 'the skill'])('a job deleted by %s during the follow-up: nothing pushed, the session is not left owed', async (by) => {
    await firstRun()
    const g = gated()
    h.turns.push({ gate: g.gate, reply: 'the result' })
    await notify('cron-a')
    await until(() => h.inputs.length === 2)
    if (by === 'the admin') await deleteJobRuns('cron-a')
    db.delete(cronJobs).where(eq(cronJobs.id, 'cron-a')).run()
    if (by === 'the skill') await deleteOrphanRuns()
    g.release()
    await idle('cron-a', 2)
    await settle()
    expect(sent).toEqual(['it is running'])
    expect(readReplyTo(h.sm.getDb(), 'cron-a')).toBeNull()
  })
})

describe('fires while a follow-up turn runs', () => {
  it('run-now is delivered into it, as into any busy session', async () => {
    const runId = await firstRun()
    const g = gated()
    h.turns.push({ gate: g.gate, reply: 'the result' }, { reply: 'both' })
    await notify('cron-a')
    await until(() => h.inputs.length === 2)
    const second = await runJob('cron-a', 'manual')
    expect(getRun(second)).toMatchObject({ status: 'succeeded' })
    expect(getRun(second).output).toContain(`reply goes to cron run ${runId}`)
    g.release()
    await until(() => sent.length === 2)
    expect(sent[1]).toBe('both')
  })

  it('a webhook event waits for its end, then gets its own run; the first run\'s event is not settled again', async () => {
    const event = (id: string) => db.insert(cronEvents).values({ id, jobId: 'cron-w', deliveryId: id, payload: '{}', state: 'pending', receivedAt: Date.now() } as typeof cronEvents.$inferInsert).run()
    const state = (id: string) => db.select().from(cronEvents).where(eq(cronEvents.id, id)).get()!
    insertJob('cron-w', { schedule: '', webhookSecret: 's' })
    event('e1')
    h.turns.push({ reply: 'it is running' })
    await startOrInject('cron-w')
    await until(() => sent.length === 1 && !_inflight.has('cron-w'))
    const e1 = state('e1')
    expect(e1.state).toBe('done')
    const g = gated()
    h.turns.push({ gate: g.gate, reply: 'the result' }, { reply: 'event 2 handled' })
    await notify('cron-w')
    await until(() => h.inputs.length === 2)
    event('e2')
    await startOrInject('cron-w')
    expect(state('e2').state).toBe('pending')
    g.release()
    await until(() => sent.length === 3)
    await until(() => state('e2').state === 'done')
    expect(sent).toEqual(['it is running', 'the result', 'event 2 handled'])
    expect(state('e1')).toEqual(e1)
  })
})
