import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { eq } from 'drizzle-orm'
import { createCronDb, setCronDb, cronJobs, cronRuns, type CronDb } from '../src/db/cron-db.js'
import { agentSessions } from '../src/db/schema.js'
import { readReplyTo, writeReplyTo, takeReplyTo, setRelayRegistry, type RelayRegistry, type RelayTarget } from '../src/agents/relay.js'
import * as workingDir from '../src/agents/working-dir.js'
import { registerCronDispatcher, type DispatchResult } from '../src/cron/dispatcher.js'
import { runJob, scheduleJob, _inflight, _runs } from '../src/cron/runner.js'
import { installCronHarness, teardownCronHarness, until, type CronHarness } from './helpers/cron-harness.js'

/**
 * In-process cron execution (plans/cron-in-process.md §4): a fire appends +
 * sends the prompt to the job's session on the server's own SessionManager,
 * stamps `reply_to = { cron: runId }`, and the run ends at relay's turn-end
 * hook (the cron door → finishRun) with the subtree quiet — or at its
 * timeout, or a local stop / delete / supersede. Real SessionManager, stub
 * agent (helpers/cron-harness.ts).
 */

let tmpHome: string
let ws: string
let db: CronDb
let h: CronHarness
const realHome = process.env.HOME
const sent: Array<{ accountId: string; text: string }> = []

registerCronDispatcher({
  channelType: 'test-ch',
  dispatch: async (accountId, text) => {
    sent.push({ accountId, text })
    return [{ channelType: 'test-ch', accountId, ok: accountId !== 'broken', ...(accountId === 'broken' ? { error: 'down' } : {}) } as DispatchResult]
  },
})

beforeEach(() => {
  tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'halo-cron-inproc-')))
  process.env.HOME = tmpHome
  ws = path.join(tmpHome, 'ws')
  fs.mkdirSync(path.join(ws, 'sub'), { recursive: true })
  db = createCronDb(path.join(tmpHome, 'global'))
  setCronDb(db)
  sent.length = 0
  h = installCronHarness(ws)
})

afterEach(() => {
  teardownCronHarness()
  vi.useRealTimers()
  process.env.HOME = realHome
  fs.rmSync(tmpHome, { recursive: true, force: true })
})

/** A push target: a timer / run-now fire waits for its reply only when it has
 *  one (and the session is free) — without, it is delivered. */
const TARGET = JSON.stringify([{ channelType: 'test-ch', accountId: 'acc1' }])

function insertJob(id: string, fields: Partial<typeof cronJobs.$inferInsert> = {}): void {
  const now = Date.now()
  db.insert(cronJobs).values({
    id, workspacePath: ws, agentId: 'default', userPrompt: 'daily report', schedule: '0 9 * * *',
    targets: TARGET, enabled: 1, createdAt: now, updatedAt: now, ...fields,
  }).run()
}
const getRun = (runId: string) => db.select().from(cronRuns).where(eq(cronRuns.id, runId)).get()!
const getJob = (id: string) => db.select().from(cronJobs).where(eq(cronJobs.id, id)).get()!
const settled = (runId: string) => until(() => getRun(runId).status !== 'running' && !_inflight.has(getRun(runId).jobId))

describe('in-process cron run — happy path', () => {
  it('creates the job session, sends prompt + preamble, records the final reply; no pid / log / exit code', async () => {
    insertJob('cron-a', { label: 'Daily', workingDir: 'sub' })
    const runId = await runJob('cron-a', 'manual')
    // runJob returns once the prompt is in; the run is in flight.
    expect(getRun(runId).status).toBe('running')
    expect(readReplyTo(h.sm.getDb(), 'cron-a')).toEqual({ cron: runId })
    expect(_runs.has(runId)).toBe(true)
    await settled(runId)
    const run = getRun(runId)
    expect(run).toMatchObject({ status: 'succeeded', output: 'ok: 1', exitCode: null, pid: null, logPath: null, sessionId: 'cron-a', workspacePath: ws })
    expect(h.created).toEqual([{ agentId: 'default', description: 'Cron: Daily', id: 'cron-a', workingDir: 'sub', accessLevel: null }])
    // sendUserMessage stamps the arrival time ahead of it.
    expect(h.inputs[0]).toMatch(/^\[[0-9TZ:.-]+\] \[Unattended cron run — nobody will answer questions\./)
    expect(h.inputs[0].endsWith('\n\ndaily report')).toBe(true)
    // The pointer is released, the job too; the job row carries the outcome.
    expect(readReplyTo(h.sm.getDb(), 'cron-a')).toBeNull()
    expect(_runs.size).toBe(0)
    expect(getJob('cron-a')).toMatchObject({ lastRunStatus: 'succeeded', lastRunId: runId })
  })

  it('resumes an existing session: no create, keeps its access level, re-points its folder', async () => {
    h.seedSession('chat-ro', { accessLevel: 'readonly', workingDir: 'sub' })
    insertJob('job-b', { sessionId: 'chat-ro' })
    const runId = await runJob('job-b', 'manual')
    await settled(runId)
    expect(getRun(runId).status).toBe('succeeded')
    expect(h.created).toEqual([])
    const row = h.sm.getDb().select().from(agentSessions).where(eq(agentSessions.id, 'chat-ro')).get()!
    expect(row.accessLevel).toBe('readonly')
    expect(row.workingDir).toBeNull()
  })

  it('stateless: a fresh per-run session each fire', async () => {
    insertJob('cron-sl', { stateless: 1 })
    const a = await runJob('cron-sl', 'manual')
    await settled(a)
    await new Promise((r) => setTimeout(r, 5))
    const b = await runJob('cron-sl', 'manual')
    await settled(b)
    expect(getRun(a).sessionId).toMatch(/^cron-sl-[0-9a-z]+$/)
    expect(getRun(a).sessionId).not.toBe(getRun(b).sessionId)
    expect(h.created.map((c) => c.id)).toEqual([getRun(a).sessionId, getRun(b).sessionId])
  })

  it('dispatches the reply to the targets; notices stay in the output with the ℹ️ prefix', async () => {
    h.turns.push({ reply: 'the report', truncated: true })
    insertJob('cron-d', { targets: JSON.stringify([{ channelType: 'test-ch', accountId: 'acc1' }]) })
    const runId = await runJob('cron-d', 'manual')
    await settled(runId)
    const run = getRun(runId)
    expect(run.status).toBe('succeeded')
    expect(run.output).toMatch(/^ℹ️ ⚠️ \[default\] Response truncated: output token limit reached again after 2 automatic continuations — the task is NOT finished\.\n\nthe report$/)
    expect(sent).toEqual([{ accountId: 'acc1', text: 'the report' }])
    expect(JSON.parse(run.dispatchResults!)).toEqual([expect.objectContaining({ accountId: 'acc1', ok: true })])
  })

  it('an out-of-band notice landing mid-run (evo auto-apply line) stays in chat, out of the output and the dispatch', async () => {
    let release!: () => void
    h.turns.push({ reply: 'the report', truncated: true, gate: new Promise<void>((r) => { release = r }) })
    insertJob('cron-n', { targets: JSON.stringify([{ channelType: 'test-ch', accountId: 'acc1' }]) })
    const seen: Array<{ text?: string; outOfBand?: boolean }> = []
    h.seedSession('cron-n')
    const off = h.sm.registerEventListener('cron-n', (e) => { if (e.type === 'system') seen.push({ text: e.text, outOfBand: e.outOfBand }) })
    const runId = await runJob('cron-n', 'manual')
    await until(() => h.inputs.length === 1)
    h.sm.notifySystem('cron-n', '✨ Self-evolution auto-applied a change')
    release()
    await settled(runId)
    off()
    const run = getRun(runId)
    expect(run.status).toBe('succeeded')
    expect(run.output).toMatch(/^ℹ️ ⚠️ \[default\] Response truncated: output token limit reached again after 2 automatic continuations — the task is NOT finished\.\n\nthe report$/)
    expect(sent).toEqual([{ accountId: 'acc1', text: 'the report' }])
    // Still a live system event for the admin / channel responders.
    expect(seen).toContainEqual({ text: '✨ Self-evolution auto-applied a change', outOfBand: true })
  })

  it('every target failing downgrades the run to failed', async () => {
    insertJob('cron-e', { targets: JSON.stringify([{ channelType: 'test-ch', accountId: 'broken' }]) })
    const runId = await runJob('cron-e', 'manual')
    await settled(runId)
    expect(getRun(runId)).toMatchObject({ status: 'failed', failureReason: 'all 1 target(s) failed: test-ch:down' })
  })

  it('a model error fails the run with turnError, nothing dispatched', async () => {
    h.turns.push({ error: 'ValidationException: bad request' })
    insertJob('cron-f', { targets: JSON.stringify([{ channelType: 'test-ch', accountId: 'acc1' }]) })
    const runId = await runJob('cron-f', 'manual')
    await settled(runId)
    expect(getRun(runId).status).toBe('failed')
    expect(getRun(runId).failureReason).toContain('bad request')
    expect(sent).toEqual([])
  })

  it('a model refusal fails the run, nothing dispatched; a stateful job says how to get a clean session', async () => {
    h.turns.push({ stream: 'partial narration', refusal: true })
    insertJob('cron-r', { targets: JSON.stringify([{ channelType: 'test-ch', accountId: 'acc1' }]) })
    const runId = await runJob('cron-r', 'manual')
    await settled(runId)
    const run = getRun(runId)
    expect(run.status).toBe('failed')
    expect(run.failureReason).toMatch(/^Model declined to respond \(harmful\): nope — .*delete session cron-r or turn on "new session every run"$/)
    expect(sent).toEqual([])
    expect(readReplyTo(h.sm.getDb(), 'cron-r')).toBeNull()
  })

  it('a refusal on a picked (user) session points at the job\'s session setting, not at deleting it', async () => {
    h.seedSession('chat-mine')
    h.turns.push({ refusal: true })
    insertJob('job-rp', { sessionId: 'chat-mine' })
    const runId = await runJob('job-rp', 'manual')
    await settled(runId)
    const run = getRun(runId)
    expect(run.status).toBe('failed')
    expect(run.failureReason).toMatch(/^Model declined to respond \(harmful\): nope — session chat-mine's history .*: pick another session or clear the job's picked session, or turn on "new session every run"$/)
    expect(run.failureReason).not.toContain('delete session')
  })

  it('a stateless job\'s refusal fails the run without the session hint (the next run starts clean)', async () => {
    h.turns.push({ refusal: true })
    insertJob('cron-rs', { stateless: 1 })
    const runId = await runJob('cron-rs', 'manual')
    await settled(runId)
    expect(getRun(runId)).toMatchObject({ status: 'failed', failureReason: 'Model declined to respond (harmful): nope' })
  })

  it('an empty reply fails the run: nothing to dispatch', async () => {
    h.turns.push({ reply: '' })
    insertJob('cron-g')
    const runId = await runJob('cron-g', 'manual')
    await settled(runId)
    expect(getRun(runId)).toMatchObject({ status: 'failed', failureReason: 'run produced no output (nothing to dispatch)', output: null })
  })

  it('a one-shot job is disabled once its run ends', async () => {
    // Its timer fired: runAt is now or past.
    insertJob('cron-once', { schedule: '', runAt: Date.now() })
    const runId = await runJob('cron-once', 'scheduled')
    await settled(runId)
    expect(getJob('cron-once').enabled).toBe(0)
  })

  it('a one-shot the run re-armed (runAt moved to the future) stays enabled, and fires then', async () => {
    let open!: () => void
    h.turns.push({ gate: new Promise<void>((r) => { open = r }) })
    insertJob('cron-relay', { schedule: '', runAt: Date.now() })
    const first = await runJob('cron-relay', 'scheduled')
    await until(() => h.inputs.length === 1)
    // The turn re-schedules its own job (manage-cron.py update --run-at, another connection).
    db.update(cronJobs).set({ runAt: Date.now() + 400 }).where(eq(cronJobs.id, 'cron-relay')).run()
    open()
    await settled(first)
    expect(getRun(first).status).toBe('succeeded')
    expect(getJob('cron-relay').enabled).toBe(1)
    // What reconcile does for the out-of-band write: re-arm from the row.
    scheduleJob('cron-relay')
    await until(() => db.select().from(cronRuns).all().length === 2)
    const second = db.select().from(cronRuns).all().find((r) => r.id !== first)!
    await settled(second.id)
    expect(second.triggerKind).toBe('scheduled')
    expect(getRun(second.id).status).toBe('succeeded')
    // The second run's runAt was not moved: now it is disabled.
    expect(getJob('cron-relay').enabled).toBe(0)
  })

  it('run-now of a one-shot whose runAt is still ahead: stays enabled, and its timer still fires at runAt', async () => {
    insertJob('cron-ahead', { schedule: '', runAt: Date.now() + 400 })
    scheduleJob('cron-ahead')
    const manual = await runJob('cron-ahead', 'manual')
    await settled(manual)
    expect(getRun(manual).status).toBe('succeeded')
    expect(getJob('cron-ahead').enabled).toBe(1)
    await until(() => db.select().from(cronRuns).all().length === 2)
    const fired = db.select().from(cronRuns).all().find((r) => r.id !== manual)!
    await settled(fired.id)
    expect(fired.triggerKind).toBe('scheduled')
    expect(getJob('cron-ahead').enabled).toBe(0)
  })
})

describe('in-process cron run — guards', () => {
  it('a timer fire while the job\'s awaited run waits for its reply → delivered into that run; both fires\' replies pushed by it, the job guard stays its', async () => {
    let open!: () => void
    h.turns.push({ reply: 'first reply', gate: new Promise<void>((r) => { open = r }) }, { reply: 'merged reply' })
    insertJob('cron-o')
    const first = await runJob('cron-o', 'manual')
    await until(() => h.inputs.length === 1)
    const second = getRun(await runJob('cron-o', 'scheduled'))
    expect(second).toMatchObject({ status: 'succeeded', failureReason: null, dispatchResults: '[]', output: `delivered into session cron-o (queued into its running turn; not awaited; reply goes to cron run ${first})` })
    // Not tracked, the guard not released: still the first run's.
    expect([..._runs.values()].map((r) => r.runId)).toEqual([first])
    expect(_inflight.has('cron-o')).toBe(true)
    expect(readReplyTo(h.sm.getDb(), 'cron-o')).toEqual({ cron: first })
    open()
    await settled(first)
    expect(h.inputs[1]).toContain('daily report')
    expect(getRun(first)).toMatchObject({ status: 'succeeded', output: 'first reply\n\nmerged reply' })
    expect(sent).toEqual([{ accountId: 'acc1', text: 'first reply\n\nmerged reply' }])
    expect(_inflight.has('cron-o')).toBe(false)
  })

  it('a timer fire while the awaited run\'s root is idle (waiting on a sub-agent): the reply it had given is pushed with the next', async () => {
    insertJob('cron-idle')
    h.seedSession('cron-idle')
    // A running child holds the run open after each turn (deliverRelayReport's quiet gate).
    h.sm.getDb().insert(agentSessions).values({ id: 'cron-idle>kid', parentId: 'cron-idle', agentId: 'default', agentName: 'kid', description: '', createdAt: 1000, updatedAt: 1000 }).run()
    h.turns.push({ reply: 'part one' }, { reply: 'part two' })
    const first = await runJob('cron-idle', 'manual')
    await until(() => h.inputs.length === 1 && !h.sm.hasActiveWorkInTree('cron-idle'))
    expect(getRun(first).status).toBe('running')
    h.sm.getDb().update(agentSessions).set({ stoppedAt: Date.now() }).where(eq(agentSessions.id, 'cron-idle>kid')).run()
    const second = getRun(await runJob('cron-idle', 'scheduled'))
    expect(second).toMatchObject({ status: 'succeeded', output: `delivered into session cron-idle (new turn; not awaited; reply goes to cron run ${first})` })
    await settled(first)
    expect(getRun(first)).toMatchObject({ status: 'succeeded', output: 'part one\n\npart two' })
    expect(sent).toEqual([{ accountId: 'acc1', text: 'part one\n\npart two' }])
  })

  it('a run-now click while the job\'s awaited run waits → skipped "previous run still in progress" (no double work)', async () => {
    let open!: () => void
    h.turns.push({ gate: new Promise<void>((r) => { open = r }) })
    insertJob('cron-click', { schedule: '', runAt: Date.now() })
    const first = await runJob('cron-click', 'scheduled')
    await until(() => h.inputs.length === 1)
    expect(getRun(await runJob('cron-click', 'manual'))).toMatchObject({ status: 'skipped', failureReason: 'previous run still in progress' })
    open()
    await settled(first)
    expect(h.inputs).toHaveLength(1)
  })

  it('a timer fire after the job was re-pointed to another session mid-run → skipped: the awaited run is not on the fire\'s session', async () => {
    let open!: () => void
    h.turns.push({ gate: new Promise<void>((r) => { open = r }) })
    h.seedSession('elsewhere')
    insertJob('cron-moved')
    const first = await runJob('cron-moved', 'manual')
    await until(() => h.inputs.length === 1)
    db.update(cronJobs).set({ sessionId: 'elsewhere' }).where(eq(cronJobs.id, 'cron-moved')).run()
    expect(getRun(await runJob('cron-moved', 'scheduled'))).toMatchObject({ status: 'skipped', failureReason: 'previous run still in progress' })
    open()
    await settled(first)
    expect(h.inputs).toHaveLength(1)
  })

  it('a stateless job\'s timer fire mid-run → still skipped "previous run still in progress" (its fresh session is not the run\'s)', async () => {
    let open!: () => void
    h.turns.push({ gate: new Promise<void>((r) => { open = r }) })
    insertJob('cron-sl', { stateless: 1 })
    const first = await runJob('cron-sl', 'manual')
    await until(() => h.inputs.length === 1)
    const second = getRun(await runJob('cron-sl', 'scheduled'))
    expect(second).toMatchObject({ status: 'skipped', failureReason: 'previous run still in progress', logPath: null })
    open()
    await settled(first)
    expect(getRun(first).status).toBe('succeeded')
  })

  it('a pushed one-shot that re-arms itself while awaited: the fire at the new runAt is delivered into the same turn, the job stays enabled', async () => {
    let open!: () => void
    h.turns.push({ reply: 'wrap-up', gate: new Promise<void>((r) => { open = r }) }, { reply: 'second fire done' })
    insertJob('cron-rearm', { schedule: '', runAt: Date.now() })
    const first = await runJob('cron-rearm', 'scheduled')
    await until(() => h.inputs.length === 1)
    // The turn moves its own job's runAt a little ahead (manage-cron.py update --run-at).
    db.update(cronJobs).set({ runAt: Date.now() + 300 }).where(eq(cronJobs.id, 'cron-rearm')).run()
    scheduleJob('cron-rearm')
    await until(() => db.select().from(cronRuns).all().length === 2)
    const fired = db.select().from(cronRuns).all().find((r) => r.id !== first)!
    expect(fired).toMatchObject({ triggerKind: 'scheduled', status: 'succeeded', output: `delivered into session cron-rearm (queued into its running turn; not awaited; reply goes to cron run ${first})` })
    // That fire was the one-shot's own: its finalize disabled the job.
    expect(getJob('cron-rearm').enabled).toBe(0)
    // The merged turn re-arms once more before wrapping up — as the REST PUT
    // does it (a future runAt re-enables the job).
    db.update(cronJobs).set({ runAt: Date.now() + 60_000, enabled: 1 }).where(eq(cronJobs.id, 'cron-rearm')).run()
    open()
    await settled(first)
    expect(getRun(first).status).toBe('succeeded')
    expect(sent).toEqual([{ accountId: 'acc1', text: 'wrap-up\n\nsecond fire done' }])
    expect(getJob('cron-rearm').enabled).toBe(1)
  })

  it('targets, session owed to someone else (relay / A2A) → delivered: no push, the owner\'s pointer untouched', async () => {
    h.seedSession('shared')
    writeReplyTo(h.sm.getDb(), 'shared', { a2a: 'task-1' })
    insertJob('job-s', { sessionId: 'shared' })
    const runId = await runJob('job-s', 'manual')
    expect(getRun(runId)).toMatchObject({
      status: 'succeeded', failureReason: null, dispatchResults: '[]',
      output: 'delivered into session shared (new turn; not awaited; reply goes to A2A task task-1)',
    })
    expect(_inflight.has('job-s')).toBe(false)
    expect(_runs.size).toBe(0)
    await until(() => h.inputs.length === 1 && !h.sm.hasActiveWorkInTree('shared'))
    expect(h.inputs[0]).toContain('daily report')
    expect(readReplyTo(h.sm.getDb(), 'shared')).toEqual({ a2a: 'task-1' })
    expect(sent).toEqual([])
  })

  it('two jobs on one picked session: the second is delivered into the first\'s turn, the first still pushes', async () => {
    let open!: () => void
    h.turns.push({ reply: 'first reply', gate: new Promise<void>((r) => { open = r }) }, { reply: 'merged reply' })
    h.seedSession('picked')
    insertJob('job-1', { sessionId: 'picked' })
    insertJob('job-2', { sessionId: 'picked' })
    const first = await runJob('job-1', 'manual')
    await until(() => h.inputs.length === 1)
    const second = getRun(await runJob('job-2', 'manual'))
    expect(second).toMatchObject({ status: 'succeeded', output: `delivered into session picked (queued into its running turn; not awaited; reply goes to cron run ${first})` })
    expect(readReplyTo(h.sm.getDb(), 'picked')).toEqual({ cron: first })
    open()
    await settled(first)
    // The second prompt joined the first run's session: its turn's reply is the first run's.
    expect(h.inputs[1]).toContain('daily report')
    expect(getRun(first)).toMatchObject({ status: 'succeeded', output: 'merged reply' })
    expect(sent).toEqual([{ accountId: 'acc1', text: 'merged reply' }])
  })

  it('targets, a turn running in the session (someone chatting) → queued into it, folder left as is, no pointer, no push', async () => {
    let open!: () => void
    h.turns.push({ gate: new Promise<void>((r) => { open = r }) })
    h.seedSession('chat')
    void h.sm.sendUserMessage('chat', 'hi')
    await until(() => h.inputs.length === 1)
    insertJob('job-c', { sessionId: 'chat', workingDir: 'sub' })
    const run = getRun(await runJob('job-c', 'scheduled'))
    expect(run).toMatchObject({ status: 'succeeded', output: 'delivered into session chat (queued into its running turn; not awaited; reply goes to the session)' })
    expect(_inflight.has('job-c')).toBe(false)
    expect(readReplyTo(h.sm.getDb(), 'chat')).toBeNull()
    open()
    await until(() => h.inputs.length === 2 && !h.sm.hasActiveWorkInTree('chat'))
    expect(h.inputs[1]).toContain('daily report')
    expect(h.sm.getDb().select().from(agentSessions).where(eq(agentSessions.id, 'chat')).get()!.workingDir).toBeNull()
    expect(sent).toEqual([])
  })

  it('a hand-edited agent mismatch fails the run before anything is sent', async () => {
    h.seedSession('cron-m', { agentId: 'coder' })
    insertJob('cron-m')
    const run = getRun(await runJob('cron-m', 'manual'))
    expect(run.status).toBe('failed')
    expect(run.failureReason).toContain('session cron-m runs agent coder')
    expect(h.inputs).toEqual([])
    expect(_inflight.has('cron-m')).toBe(false)
  })

  it('the folder vanished → failed, nothing sent', async () => {
    insertJob('cron-v', { workingDir: 'gone' })
    const run = getRun(await runJob('cron-v', 'manual'))
    expect(run.status).toBe('failed')
    expect(run.failureReason).toContain('folder not found')
    expect(h.created).toEqual([])
  })

  it('send throws → failed, own pointer cleared, job released', async () => {
    vi.spyOn(h.sm, 'sendUserMessage').mockRejectedValueOnce(new Error('model config broken'))
    insertJob('cron-t')
    const runId = await runJob('cron-t', 'manual')
    expect(getRun(runId)).toMatchObject({ status: 'failed', failureReason: 'model config broken' })
    expect(readReplyTo(h.sm.getDb(), 'cron-t')).toBeNull()
    expect(_inflight.has('cron-t')).toBe(false)
    expect(_runs.size).toBe(0)
  })
})

describe('in-process cron run — timeout / stop / supersede', () => {
  it('timeout: recorded `timeout` with nothing dispatched, then the session is stopped', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true })
    h.turns.push({ gate: new Promise<void>(() => {}) })
    insertJob('cron-to', { timeoutSec: 60, targets: JSON.stringify([{ channelType: 'test-ch', accountId: 'acc1' }]) })
    const runId = await runJob('cron-to', 'manual')
    await until(() => h.inputs.length === 1)
    await vi.advanceTimersByTimeAsync(60_000)
    await settled(runId)
    expect(getRun(runId)).toMatchObject({ status: 'timeout', failureReason: 'run exceeded 60s timeout', exitCode: null })
    expect(readReplyTo(h.sm.getDb(), 'cron-to')).toBeNull()
    expect(h.sm.hasActiveWorkInTree('cron-to')).toBe(false)
    expect(sent).toEqual([])
  })

  it('a local Stop ends the run failed, not succeeded with the partial output', async () => {
    h.turns.push({ stream: 'half way', gate: new Promise<void>(() => {}) })
    insertJob('cron-st', { targets: JSON.stringify([{ channelType: 'test-ch', accountId: 'acc1' }]) })
    const runId = await runJob('cron-st', 'manual')
    await until(() => h.inputs.length === 1)
    await h.sm.stopSession('cron-st')
    await settled(runId)
    expect(getRun(runId)).toMatchObject({ status: 'failed', failureReason: 'session stopped before the run finished' })
    expect(sent).toEqual([])
    expect(_runs.size).toBe(0)
  })

  it('deleting the session mid-run ends the run failed', async () => {
    h.turns.push({ gate: new Promise<void>(() => {}) })
    insertJob('cron-del')
    const runId = await runJob('cron-del', 'manual')
    await until(() => h.inputs.length === 1)
    await h.sm.deleteSession('cron-del')
    await settled(runId)
    expect(getRun(runId)).toMatchObject({ status: 'failed', failureReason: 'session deleted before the run finished' })
  })

  it('a new owner taking the pointer supersedes the run (failed), the new pointer stays', async () => {
    let open!: () => void
    h.turns.push({ gate: new Promise<void>((r) => { open = r }) })
    insertJob('cron-sup')
    const runId = await runJob('cron-sup', 'manual')
    takeReplyTo(h.sm.getDb(), 'cron-sup', { a2a: 'task-9' }, 'a2a:task-9')
    expect(getRun(runId)).toMatchObject({ status: 'failed', failureReason: 'superseded by a2a:task-9' })
    expect(readReplyTo(h.sm.getDb(), 'cron-sup')).toEqual({ a2a: 'task-9' })
    expect(_inflight.has('cron-sup')).toBe(false)
    open()
  })

  it('a pointer naming a run that is not in this cron.db is left for its owner', async () => {
    h.seedSession('prod-sess')
    writeReplyTo(h.sm.getDb(), 'prod-sess', { cron: 'run-of-another-server' })
    // Its turn end: no run row here → the pointer stays.
    await h.sm.sendUserMessage('prod-sess', 'hello')
    await until(() => !h.sm.hasActiveWorkInTree('prod-sess'))
    await new Promise((r) => setTimeout(r, 20))
    expect(readReplyTo(h.sm.getDb(), 'prod-sess')).toEqual({ cron: 'run-of-another-server' })
    // …and a local stop doesn't touch it either.
    await h.sm.stopSession('prod-sess')
    expect(readReplyTo(h.sm.getDb(), 'prod-sess')).toEqual({ cron: 'run-of-another-server' })
  })
})

describe('in-process cron run — no targets: delivered, not awaited', () => {
  it('idle session: a new turn, the run is `succeeded` at once; a sub-agent reporting for hours never times it out or stops it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true })
    const stop = vi.spyOn(h.sm, 'stopSession')
    insertJob('cron-wake', { targets: '[]', timeoutSec: 60, schedule: '', runAt: Date.now() })
    // A long-lived worker under the root: its tree never goes quiet.
    h.sm.getDb().insert(agentSessions).values({
      id: 'cron-wake>worker', parentId: 'cron-wake', agentId: 'default', agentName: 'default', description: '',
      createdAt: 1000, updatedAt: 1000, stoppedAt: null, archivedAt: null,
    }).run()
    h.seedSession('cron-wake')
    const runId = await runJob('cron-wake', 'scheduled')
    expect(getRun(runId)).toMatchObject({
      status: 'succeeded', failureReason: null, dispatchResults: '[]', sessionId: 'cron-wake',
      output: 'delivered into session cron-wake (new turn; not awaited; reply goes to the session)',
    })
    expect(readReplyTo(h.sm.getDb(), 'cron-wake')).toBeNull()
    expect(_inflight.has('cron-wake')).toBe(false)
    expect(_runs.size).toBe(0)
    // A one-shot whose runAt was not moved is disabled as before.
    expect(getJob('cron-wake')).toMatchObject({ enabled: 0, lastRunStatus: 'succeeded', lastRunId: runId })
    await until(() => h.inputs.length === 1 && !h.sm.hasActiveWorkInTree('cron-wake'))
    // The worker reports back, turn after turn, far past the job's timeout.
    for (let i = 0; i < 3; i++) {
      await h.sm.sendUserMessage('cron-wake', `(from: session cron-wake>worker) report ${i}`)
      await vi.advanceTimersByTimeAsync(3600_000)
    }
    await until(() => h.inputs.length === 4 && !h.sm.hasActiveWorkInTree('cron-wake'))
    expect(getRun(runId).status).toBe('succeeded')
    expect(stop).not.toHaveBeenCalled()
    expect(sent).toEqual([])
  })

  it('a turn running in the session: the prompt joins it (queued + soft interrupt), no pointer taken', async () => {
    let open!: () => void
    h.turns.push({ gate: new Promise<void>((r) => { open = r }) })
    h.seedSession('cron-busy')
    void h.sm.sendUserMessage('cron-busy', 'chatting')
    await until(() => h.inputs.length === 1)
    insertJob('cron-busy', { targets: '[]' })
    const runId = await runJob('cron-busy', 'scheduled')
    expect(getRun(runId)).toMatchObject({ status: 'succeeded', output: 'delivered into session cron-busy (queued into its running turn; not awaited; reply goes to the session)' })
    const live = (h.sm as unknown as { sessions: Map<string, { messageQueue: unknown[]; interruptRequested: boolean }> }).sessions.get('cron-busy')!
    expect(live.messageQueue).toHaveLength(1)
    expect(live.interruptRequested).toBe(true)
    expect(readReplyTo(h.sm.getDb(), 'cron-busy')).toBeNull()
    open()
    await until(() => h.inputs.length === 2 && !h.sm.hasActiveWorkInTree('cron-busy'))
    expect(h.inputs[1]).toContain('[Unattended cron run')
    expect(h.inputs[1]).toContain('daily report')
  })

  it('a relay owner keeps its pointer and gets the turn\'s reply; the job releases at once', async () => {
    // The caller's side of the relay: what deliverRelayReport sends it.
    const reports: Array<{ sid: string; text: string }> = []
    setRelayRegistry({ getOrCreate: () => ({
      workspaceRoot: '/caller', getDb: () => { throw new Error('not used') }, getSessionById: () => null,
      createSession: async () => { throw new Error('not used') }, appendUserMessage: () => '',
      sendUserMessage: async (sid: string, text: string) => { reports.push({ sid, text }); return 'running' as const },
      interruptSession: () => {}, stopSession: async () => {}, getSessionOutput: () => '{}', listSessions: () => ({ sessions: [] }),
    } satisfies RelayTarget) })
    try {
      h.turns.push({ reply: 'the wx digest' })
      h.seedSession('cron-wx')
      writeReplyTo(h.sm.getDb(), 'cron-wx', { workspace: '/caller', sessionId: 'wx-caller' })
      insertJob('cron-wx', { targets: '[]' })
      const runId = await runJob('cron-wx', 'scheduled')
      expect(getRun(runId).output).toBe('delivered into session cron-wx (new turn; not awaited; reply goes to relay from wx-caller)')
      expect(_inflight.has('cron-wx')).toBe(false)
      await until(() => reports.length === 1)
      expect(reports[0].sid).toBe('wx-caller')
      expect(reports[0].text).toContain('the wx digest')
      expect(sent).toEqual([])
    } finally {
      setRelayRegistry(null as unknown as RelayRegistry)
    }
  })

  it('run-now of a no-target job is delivered the same way; a second click right after is not "still in progress"', async () => {
    let open!: () => void
    h.turns.push({ gate: new Promise<void>((r) => { open = r }) })
    insertJob('cron-rn', { targets: '[]' })
    const a = getRun(await runJob('cron-rn', 'manual'))
    const b = getRun(await runJob('cron-rn', 'manual'))
    expect(a.output).toBe('delivered into session cron-rn (new turn; not awaited; reply goes to the session)')
    expect(b.output).toBe('delivered into session cron-rn (queued into its running turn; not awaited; reply goes to the session)')
    open()
    await until(() => h.inputs.length === 2 && !h.sm.hasActiveWorkInTree('cron-rn'))
  })

  it('stateless without targets still waits for its reply: the run record is its result', async () => {
    h.turns.push({ reply: 'the snapshot' })
    insertJob('cron-sln', { targets: '[]', stateless: 1 })
    const runId = await runJob('cron-sln', 'manual')
    expect(getRun(runId).status).toBe('running')
    expect(readReplyTo(h.sm.getDb(), getRun(runId).sessionId!)).toEqual({ cron: runId })
    await settled(runId)
    expect(getRun(runId)).toMatchObject({ status: 'succeeded', output: 'the snapshot' })
  })

  describe('taken while the fire awaited its setup (re-check past the awaits)', () => {
    /** Hold the run at resolveWorkingDir — the first await past the first
     *  busy check — and run `meanwhile` there. */
    function holdAtFolder(meanwhile: () => Promise<void>) {
      const real = workingDir.resolveWorkingDir
      vi.spyOn(workingDir, 'resolveWorkingDir').mockImplementation(async (root, input) => {
        await meanwhile()
        return real(root, input)
      })
    }
    const live = (id: string) => (h.sm as unknown as { sessions: Map<string, { messageQueue: unknown[] }> }).sessions.get(id)!

    it('an owner took it: delivered instead, its pointer untouched, the run not tracked', async () => {
      fs.mkdirSync(path.join(ws, 'sub'), { recursive: true })
      h.seedSession('cron-flip')
      insertJob('cron-flip', { workingDir: 'sub' })
      holdAtFolder(async () => { writeReplyTo(h.sm.getDb(), 'cron-flip', { workspace: ws, sessionId: 'wx-caller' }) })
      const runId = await runJob('cron-flip', 'scheduled')
      expect(getRun(runId)).toMatchObject({ status: 'succeeded', output: 'delivered into session cron-flip (new turn; not awaited; reply goes to relay from wx-caller)' })
      expect(readReplyTo(h.sm.getDb(), 'cron-flip')).toEqual({ workspace: ws, sessionId: 'wx-caller' })
      expect(_runs.size).toBe(0)
      expect(_inflight.has('cron-flip')).toBe(false)
      await until(() => h.inputs.length === 1 && !h.sm.hasActiveWorkInTree('cron-flip'))
      expect(sent).toEqual([])
    })

    it('a turn started in it: delivered into that turn (queued), no pointer, not tracked', async () => {
      fs.mkdirSync(path.join(ws, 'sub'), { recursive: true })
      let open!: () => void
      h.turns.push({ gate: new Promise<void>((r) => { open = r }) })
      h.seedSession('cron-flip2')
      insertJob('cron-flip2', { workingDir: 'sub' })
      holdAtFolder(async () => {
        void h.sm.sendUserMessage('cron-flip2', 'chatting')
        await until(() => h.inputs.length === 1)
      })
      const runId = await runJob('cron-flip2', 'scheduled')
      expect(getRun(runId)).toMatchObject({ status: 'succeeded', output: 'delivered into session cron-flip2 (queued into its running turn; not awaited; reply goes to the session)' })
      expect(live('cron-flip2').messageQueue).toHaveLength(1)
      expect(readReplyTo(h.sm.getDb(), 'cron-flip2')).toBeNull()
      expect(_runs.size).toBe(0)
      open()
      await until(() => h.inputs.length === 2 && !h.sm.hasActiveWorkInTree('cron-flip2'))
      expect(sent).toEqual([])
    })

    it('stateless: fails busy instead, nothing sent', async () => {
      fs.mkdirSync(path.join(ws, 'sub'), { recursive: true })
      insertJob('cron-flip3', { workingDir: 'sub', stateless: 1 })
      // The fresh session id is only known once the run row exists: take
      // whichever session the run row names, right before its creation.
      holdAtFolder(async () => {
        const run = db.select().from(cronRuns).all().find((r) => r.jobId === 'cron-flip3')!
        h.seedSession(run.sessionId!)
        writeReplyTo(h.sm.getDb(), run.sessionId!, { workspace: ws, sessionId: 'wx-caller' })
      })
      const runId = await runJob('cron-flip3', 'scheduled')
      expect(getRun(runId)).toMatchObject({ status: 'failed' })
      expect(getRun(runId).failureReason).toContain('busy: owed to relay from wx-caller')
      expect(_runs.size).toBe(0)
      expect(h.inputs).toEqual([])
    })
  })

  it('the agent-mismatch check still fails a delivered fire before anything is sent', async () => {
    h.seedSession('cron-mm', { agentId: 'coder' })
    insertJob('cron-mm', { targets: '[]' })
    const run = getRun(await runJob('cron-mm', 'scheduled'))
    expect(run.status).toBe('failed')
    expect(run.failureReason).toContain('session cron-mm runs agent coder')
    expect(h.inputs).toEqual([])
  })
})
