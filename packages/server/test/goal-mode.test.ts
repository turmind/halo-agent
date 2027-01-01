import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from '../src/agents/session-manager.js'
import { agentSessions } from '../src/db/schema.js'
import { eq } from 'drizzle-orm'
import {
  initialGoalState, writeGoalState, readGoalState, setWorkerBackptr, findLatestGoal,
  resolveGoalRoute, deliverGoalRound, buildGoalTools, goalDir, goalSpecPath,
  NEED_INPUT_MARKER, DELEGATED_DECISION_CAP, NO_PROGRESS_LIMIT,
  type GoalHost, type GoalState,
} from '../src/agents/goal-mode.js'
import { dispatchCommand, type CommandContext } from '../src/channels/shared/commands.js'
import type { ModelErrorKind } from '../src/agents/model-error.js'

// Keep the full enabled-mode contract; default-off entry coverage lives separately.
vi.mock('../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/config.js')>()
  return { ...actual, config: { ...actual.config, goalModeEnabled: true } }
})

/**
 * Goal mode v3 (docs/plans/loop-mode.md) — deterministic core:
 *   - binding state I/O + the routing overlay (divert intake/running, lift on paused)
 *   - the delivery point: subtree-quiet gate, round counting, question-stop,
 *     spec-tamper halt, guardrail breaches + lateral-edge revocation
 *   - G-only tools: attach hinge, decision cap, worker-only lateral edge
 *   - /goal verbs: create/status/pause/resume/clear + access gates
 */
let ws: string
let sm: SessionManager

function seedSession(id: string, agentId = 'default', parentId: string | null = null): void {
  sm.getDb().insert(agentSessions).values({
    id, parentId, agentId, agentName: agentId,
    description: '', workingDir: null, accessLevel: null,
    createdAt: Date.now(), updatedAt: Date.now(), stoppedAt: null, archivedAt: null,
  }).run()
}

/** Seed a full G↔W binding, returns the goal state as written. */
function seedGoal(gId: string, wId: string, mutate?: (s: GoalState) => void): GoalState {
  seedSession(wId)
  seedSession(gId, 'goal')
  const s = initialGoalState(gId, wId)
  mutate?.(s)
  // findLatestGoal orders by the row's createdAt; keep it equal to the state's
  // so a test-set createdAt decides order (Date.now() ties within one ms on fast CI).
  sm.getDb().update(agentSessions).set({ createdAt: s.createdAt }).where(eq(agentSessions.id, gId)).run()
  writeGoalState(sm.getDb(), gId, s)
  setWorkerBackptr(sm.getDb(), wId, gId)
  return s
}

function writeSpec(gId: string, content = '# Goal\n- do the thing\n'): string {
  mkdirSync(goalDir(ws, gId), { recursive: true })
  writeFileSync(goalSpecPath(ws, gId), content)
  return createHash('sha256').update(Buffer.from(content)).digest('hex')
}

/** Stub host recording querySession deliveries. */
function stubHost(): GoalHost & { deliveries: Array<{ target: string; from: string; text: string }> } {
  const deliveries: Array<{ target: string; from: string; text: string }> = []
  return {
    workspaceRoot: ws,
    deliveries,
    getDb: () => sm.getDb(),
    querySession: async (target, from, text) => { deliveries.push({ target, from, text }); return 'ok' },
    getSessionOutput: () => JSON.stringify({ code: 0, status: 'idle', output: 'full output', last_activity_at: null }),
  }
}

function workerShape(id: string, over?: Partial<{ parentId: string | null; queueLen: number; finalOutput: string; output: string; turnError: string | null; turnErrorKind: ModelErrorKind | null }>) {
  return {
    id,
    parentId: over?.parentId ?? null,
    messageQueue: { length: over?.queueLen ?? 0 },
    finalOutput: over?.finalOutput ?? 'round report',
    output: over?.output ?? '',
    turnError: over?.turnError ?? null,
    turnErrorKind: over?.turnErrorKind ?? null,
  }
}

function writeAgent(agentId: string): void {
  const dir = join(ws, '.halo', 'agents', agentId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'agent.yaml'), [
    `name: ${agentId}`,
    'model:', '  provider: anthropic', '  id: claude-opus-4-8', '  endpoint: https://api.anthropic.com',
    'tools: [file_read]',
    'skills: []',
  ].join('\n'))
}

function ctxFor(accessLevel: 'full' | 'workspace' | 'readonly', activeOverrides = new Map<string, string>()): CommandContext {
  return {
    sm, userId: 'u1', sessionPrefix: 'web_', accessLevel,
    channelLabel: 'test', activeOverrides, workspacePath: ws, lang: 'en',
  }
}

beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), 'halo-goal-'))
  sm = new SessionManager(ws)
  writeAgent('default')
})
afterEach(() => { rmSync(ws, { recursive: true, force: true }) })

// ── State + overlay ──────────────────────────────────────────────────

describe('goal state + routing overlay', () => {
  it('roundtrips goal state through the db', () => {
    seedGoal('goal_a', 'w1')
    const s = readGoalState(sm.getDb(), 'goal_a')!
    expect(s.status).toBe('intake')
    expect(s.workerSessionId).toBe('w1')
    expect(s.caps.maxRounds).toBe(10)
  })

  it('findLatestGoal activeOnly skips terminal goals', () => {
    seedGoal('goal_a', 'w1', (s) => { s.status = 'done'; s.createdAt = 1 })
    seedGoal('goal_b', 'w2', (s) => { s.createdAt = 2 })
    expect(findLatestGoal(sm.getDb(), { activeOnly: true })?.goalSessionId).toBe('goal_b')
    // Without the filter, latest by createdAt wins regardless of status.
    seedGoal('goal_c', 'w3', (s) => { s.status = 'halted'; s.createdAt = 3 })
    expect(findLatestGoal(sm.getDb())?.goalSessionId).toBe('goal_c')
  })

  it('exposes the worker back-pointer on SessionInfo (admin 🎯 badge)', () => {
    seedGoal('goal_a', 'w1')
    expect(sm.getSessionById('w1')?.goalSessionId).toBe('goal_a')
    expect(sm.getSessionById('goal_a')?.goalSessionId).toBeNull()
    const page = sm.listSessions({ rootOnly: true, limit: 10 })
    expect(page.sessions.find((s) => s.id === 'w1')?.goalSessionId).toBe('goal_a')
  })

  it('diverts W → G while intake/running, lifts on paused, no-op unbound', () => {
    seedGoal('goal_a', 'w1')
    expect(resolveGoalRoute(sm.getDb(), 'w1')).toBe('goal_a') // intake
    const s = readGoalState(sm.getDb(), 'goal_a')!
    s.status = 'running'
    writeGoalState(sm.getDb(), 'goal_a', s)
    expect(resolveGoalRoute(sm.getDb(), 'w1')).toBe('goal_a') // running
    s.status = 'paused'
    writeGoalState(sm.getDb(), 'goal_a', s)
    expect(resolveGoalRoute(sm.getDb(), 'w1')).toBe('w1') // manual-takeover escape hatch
    seedSession('plain')
    expect(resolveGoalRoute(sm.getDb(), 'plain')).toBe('plain')
    expect(resolveGoalRoute(sm.getDb(), 'goal_a')).toBe('goal_a') // G itself never diverts
  })
})

// ── Delivery point ───────────────────────────────────────────────────

describe('deliverGoalRound', () => {
  it('ignores unbound roots and sub-agent sessions', async () => {
    const host = stubHost()
    seedSession('plain')
    await deliverGoalRound(host, workerShape('plain'))
    await deliverGoalRound(host, workerShape('w>child', { parentId: 'w' }))
    expect(host.deliveries).toHaveLength(0)
  })

  it('delivers the round report to G with header and increments the counter', async () => {
    seedGoal('goal_a', 'w1', (s) => { s.status = 'running'; s.startedAt = Date.now() })
    const s0 = readGoalState(sm.getDb(), 'goal_a')!
    s0.specHash = writeSpec('goal_a')
    writeGoalState(sm.getDb(), 'goal_a', s0)

    const host = stubHost()
    await deliverGoalRound(host, workerShape('w1', { finalOutput: 'did stuff' }))
    expect(host.deliveries).toHaveLength(1)
    expect(host.deliveries[0].target).toBe('goal_a')
    expect(host.deliveries[0].from).toBe('w1')
    expect(host.deliveries[0].text).toMatch(/^\[Goal round 1\/10/)
    expect(host.deliveries[0].text).toContain('did stuff')
    expect(readGoalState(sm.getDb(), 'goal_a')!.round).toBe(1)
  })

  it('subtree-quiet gate: active children or queued messages defer the round', async () => {
    seedGoal('goal_a', 'w1', (s) => { s.status = 'running'; s.startedAt = Date.now() })
    const s0 = readGoalState(sm.getDb(), 'goal_a')!
    s0.specHash = writeSpec('goal_a')
    writeGoalState(sm.getDb(), 'goal_a', s0)
    seedSession('w1>sub', 'executor', 'w1') // active child (stoppedAt null)

    const host = stubHost()
    await deliverGoalRound(host, workerShape('w1'))
    expect(host.deliveries).toHaveLength(0)

    sm.getDb().update(agentSessions).set({ stoppedAt: Date.now() }).where(eq(agentSessions.id, 'w1>sub')).run()
    await deliverGoalRound(host, workerShape('w1', { queueLen: 1 }))
    expect(host.deliveries).toHaveLength(0)

    await deliverGoalRound(host, workerShape('w1'))
    expect(host.deliveries).toHaveLength(1)
  })

  it('requires running status — intake/paused rounds are not delivered', async () => {
    seedGoal('goal_a', 'w1') // intake
    const host = stubHost()
    await deliverGoalRound(host, workerShape('w1'))
    expect(host.deliveries).toHaveLength(0)
  })

  it('spec tamper → halt, back-pointer cleared, halt header delivered', async () => {
    seedGoal('goal_a', 'w1', (s) => { s.status = 'running'; s.startedAt = Date.now() })
    const s0 = readGoalState(sm.getDb(), 'goal_a')!
    s0.specHash = writeSpec('goal_a')
    writeGoalState(sm.getDb(), 'goal_a', s0)
    writeFileSync(goalSpecPath(ws, 'goal_a'), '# tampered')

    const host = stubHost()
    await deliverGoalRound(host, workerShape('w1'))
    const after = readGoalState(sm.getDb(), 'goal_a')!
    expect(after.status).toBe('halted')
    expect(after.haltReason).toBe('spec-tampered')
    expect(host.deliveries[0].text).toMatch(/^\[Goal HALTED: GOAL_SPEC\.md was modified/)
    const wRow = sm.getDb().select().from(agentSessions).where(eq(agentSessions.id, 'w1')).get()!
    expect(wRow.goalSessionId).toBeNull()
  })

  it('question-stop: NEED_INPUT rides delivery without consuming a round', async () => {
    seedGoal('goal_a', 'w1', (s) => { s.status = 'running'; s.startedAt = Date.now(); s.round = 3 })
    const s0 = readGoalState(sm.getDb(), 'goal_a')!
    s0.specHash = writeSpec('goal_a')
    writeGoalState(sm.getDb(), 'goal_a', s0)

    const host = stubHost()
    await deliverGoalRound(host, workerShape('w1', { finalOutput: `blocked on a fork ${NEED_INPUT_MARKER} which db?` }))
    expect(host.deliveries[0].text).toMatch(/^\[Goal question-stop · round 3\/10/)
    expect(readGoalState(sm.getDb(), 'goal_a')!.round).toBe(3) // unchanged
  })

  it('round cap breach → halt + revocation', async () => {
    seedGoal('goal_a', 'w1', (s) => {
      s.status = 'running'; s.startedAt = Date.now(); s.caps.maxRounds = 2; s.round = 1
    })
    const s0 = readGoalState(sm.getDb(), 'goal_a')!
    s0.specHash = writeSpec('goal_a')
    writeGoalState(sm.getDb(), 'goal_a', s0)

    const host = stubHost()
    await deliverGoalRound(host, workerShape('w1'))
    const after = readGoalState(sm.getDb(), 'goal_a')!
    expect(after.status).toBe('halted')
    expect(after.haltReason).toMatch(/round cap/)
    expect(host.deliveries[0].text).toMatch(/^\[Goal HALTED: round cap/)
    const wRow = sm.getDb().select().from(agentSessions).where(eq(agentSessions.id, 'w1')).get()!
    expect(wRow.goalSessionId).toBeNull()
  })

  it('no-progress breaker: identical reports trip after the limit', async () => {
    seedGoal('goal_a', 'w1', (s) => { s.status = 'running'; s.startedAt = Date.now() })
    const s0 = readGoalState(sm.getDb(), 'goal_a')!
    s0.specHash = writeSpec('goal_a')
    writeGoalState(sm.getDb(), 'goal_a', s0)

    const host = stubHost()
    for (let i = 0; i <= NO_PROGRESS_LIMIT; i++) {
      await deliverGoalRound(host, workerShape('w1', { finalOutput: 'same text' }))
    }
    const after = readGoalState(sm.getDb(), 'goal_a')!
    expect(after.status).toBe('halted')
    expect(after.haltReason).toMatch(/no-progress/)
  })

  it('wall-time breach → halt', async () => {
    seedGoal('goal_a', 'w1', (s) => {
      s.status = 'running'; s.startedAt = Date.now() - 10_000; s.caps.maxWallMs = 1
    })
    const s0 = readGoalState(sm.getDb(), 'goal_a')!
    s0.specHash = writeSpec('goal_a')
    writeGoalState(sm.getDb(), 'goal_a', s0)

    const host = stubHost()
    await deliverGoalRound(host, workerShape('w1'))
    expect(readGoalState(sm.getDb(), 'goal_a')!.haltReason).toMatch(/wall-time/)
  })

  // Aborted-round marker (same shape as tryReportToParent's SUB-AGENT ABORTED
  // fix): a turn terminated by an unrecoverable error must not reach G looking
  // like a normal wrap-up — G would misjudge progress or accept a fragment.
  it('prefixes a WORKER ABORTED marker (with the error) when turnError is set', async () => {
    seedGoal('goal_a', 'w1', (s) => { s.status = 'running'; s.startedAt = Date.now() })
    const s0 = readGoalState(sm.getDb(), 'goal_a')!
    s0.specHash = writeSpec('goal_a')
    writeGoalState(sm.getDb(), 'goal_a', s0)

    const host = stubHost()
    await deliverGoalRound(host, workerShape('w1', {
      finalOutput: '',
      output: 'Now let me check persistSessionFile…',   // mid-turn fragment, no wrap-up
      turnError: 'TimeoutError: Unexpected error: http2 request did not get a response',
    }))
    expect(host.deliveries).toHaveLength(1)
    const text = host.deliveries[0].text
    expect(text).toMatch(/^\[Goal round 1\/10/)          // header still leads
    expect(text).toContain('[WORKER ABORTED')
    expect(text).toContain('TimeoutError: Unexpected error: http2 request did not get a response')
    expect(text).toContain('Now let me check persistSessionFile…') // partial trace still delivered
    expect(readGoalState(sm.getDb(), 'goal_a')!.round).toBe(1)     // aborted round still counts
    expect(text).toContain('do not score it as a completed result. Re-dispatch with query_session to let the worker resume.]')
  })

  it('account error: same marker + error text, but "fix the model config" instead of the re-dispatch hint', async () => {
    seedGoal('goal_a', 'w1', (s) => { s.status = 'running'; s.startedAt = Date.now() })
    const s0 = readGoalState(sm.getDb(), 'goal_a')!
    s0.specHash = writeSpec('goal_a')
    writeGoalState(sm.getDb(), 'goal_a', s0)

    const host = stubHost()
    await deliverGoalRound(host, workerShape('w1', {
      finalOutput: '',
      output: 'Checking the logs…',
      turnError: '[kimi] API error 403: Forbidden',
      turnErrorKind: 'account',
    }))
    expect(host.deliveries).toHaveLength(1)
    const text = host.deliveries[0].text
    expect(text).toMatch(/^\[Goal round 1\/10/)
    expect(text).toContain('[WORKER ABORTED: this round was terminated by an unrecoverable error, NOT a normal wrap-up.')
    expect(text).toContain('Error: [kimi] API error 403: Forbidden.')
    expect(text).toContain('model account / credential / balance / permission problem')
    expect(text).toContain('do not resume the worker with query_session until then.]')
    expect(text).not.toContain('Re-dispatch with query_session to let the worker resume.')
    expect(text).toContain('Checking the logs…')   // partial trace still delivered
  })

  it('refusal: same marker + error text, but "new worker session" instead of the re-dispatch hint', async () => {
    seedGoal('goal_a', 'w1', (s) => { s.status = 'running'; s.startedAt = Date.now() })
    const s0 = readGoalState(sm.getDb(), 'goal_a')!
    s0.specHash = writeSpec('goal_a')
    writeGoalState(sm.getDb(), 'goal_a', s0)

    const host = stubHost()
    await deliverGoalRound(host, workerShape('w1', {
      finalOutput: '',
      turnError: 'Model declined to respond (harmful): nope',
      turnErrorKind: 'refusal',
    }))
    expect(host.deliveries).toHaveLength(1)
    const text = host.deliveries[0].text
    expect(text).toContain('[WORKER ABORTED')
    expect(text).toContain('Error: Model declined to respond (harmful): nope.')
    expect(text).toContain('tripped the provider\'s safety / content filter')
    expect(text).toContain('1) /goal clear, 2) /session new, 3) /goal create in that new session (intake runs again)')
    expect(text).not.toContain('Re-dispatch with query_session to let the worker resume.')
  })

  it('cut off at the output limit: "split the work", not "re-dispatch"', async () => {
    seedGoal('goal_a', 'w1', (s) => { s.status = 'running'; s.startedAt = Date.now() })
    const s0 = readGoalState(sm.getDb(), 'goal_a')!
    s0.specHash = writeSpec('goal_a')
    writeGoalState(sm.getDb(), 'goal_a', s0)

    const host = stubHost()
    await deliverGoalRound(host, workerShape('w1', { finalOutput: 'half a plan', turnError: 'Output token limit reached, the response was cut off', turnErrorKind: 'output_limit' }))
    const text = host.deliveries[0].text
    expect(text).toContain('[WORKER ABORTED')
    expect(text).toContain('do not re-send the same request')
    expect(text).toContain('write content to files first')
    expect(text).not.toContain('Re-dispatch with query_session to let the worker resume.')
    expect(text).toContain('half a plan')
  })

  it('marks the empty-output shape too (the literal "(no output)" sample)', async () => {
    seedGoal('goal_a', 'w1', (s) => { s.status = 'running'; s.startedAt = Date.now() })
    const s0 = readGoalState(sm.getDb(), 'goal_a')!
    s0.specHash = writeSpec('goal_a')
    writeGoalState(sm.getDb(), 'goal_a', s0)

    const host = stubHost()
    await deliverGoalRound(host, workerShape('w1', { finalOutput: '', turnError: 'Error: boom' }))
    expect(host.deliveries[0].text).toContain('[WORKER ABORTED')
    expect(host.deliveries[0].text).toContain('(no output)')
  })

  it('marker survives the truncation cap (prepended before the slice)', async () => {
    seedGoal('goal_a', 'w1', (s) => { s.status = 'running'; s.startedAt = Date.now() })
    const s0 = readGoalState(sm.getDb(), 'goal_a')!
    s0.specHash = writeSpec('goal_a')
    writeGoalState(sm.getDb(), 'goal_a', s0)

    const host = stubHost()
    await deliverGoalRound(host, workerShape('w1', {
      finalOutput: '',
      output: 'x'.repeat(20_000),                        // well past autoReportMax (8192)
      turnError: 'Error: boom',
    }))
    const text = host.deliveries[0].text
    expect(text).toContain('[WORKER ABORTED')
    expect(text).toContain('[Report truncated:')
  })

  it('leaves a normal completed round unmarked', async () => {
    seedGoal('goal_a', 'w1', (s) => { s.status = 'running'; s.startedAt = Date.now() })
    const s0 = readGoalState(sm.getDb(), 'goal_a')!
    s0.specHash = writeSpec('goal_a')
    writeGoalState(sm.getDb(), 'goal_a', s0)

    const host = stubHost()
    await deliverGoalRound(host, workerShape('w1', { finalOutput: 'All done, 3 files changed.' }))
    expect(host.deliveries[0].text).not.toContain('ABORTED')
  })
})

// ── G-only tools ─────────────────────────────────────────────────────

describe('buildGoalTools', () => {
  function tool(host: GoalHost, gId: string, name: string) {
    const t = buildGoalTools(host, gId).find((t) => t.name === name)
    if (!t) throw new Error(`tool ${name} missing`)
    return t
  }

  it('exposes exactly the six goal tools', () => {
    const names = buildGoalTools(stubHost(), 'goal_a').map((t) => t.name).sort()
    expect(names).toEqual(['get_session_output', 'goal_attach', 'goal_context', 'goal_decide', 'goal_finish', 'query_session'].sort())
  })

  it('goal_attach flips intake → running, stamps the spec hash, dispatches kickoff', async () => {
    seedGoal('goal_a', 'w1')
    const expectedHash = writeSpec('goal_a')
    const host = stubHost()
    const res = JSON.parse(await tool(host, 'goal_a', 'goal_attach').callback({ kickoff: 'start with tests', caps: { max_rounds: 5 } }) as string)
    expect(res.code).toBe(0)
    const s = readGoalState(sm.getDb(), 'goal_a')!
    expect(s.status).toBe('running')
    expect(s.specHash).toBe(expectedHash)
    expect(s.caps.maxRounds).toBe(5)
    expect(s.startedAt).toBeTruthy()
    expect(host.deliveries[0].target).toBe('w1')
    expect(host.deliveries[0].text).toMatch(/^\[Goal work order · round 1\/5\]\nstart with tests/)
  })

  it('goal_attach refuses without spec / outside intake', async () => {
    seedGoal('goal_a', 'w1')
    const host = stubHost()
    const noSpec = JSON.parse(await tool(host, 'goal_a', 'goal_attach').callback({ kickoff: 'go' }) as string)
    expect(noSpec.code).toBe(1)
    expect(noSpec.error).toMatch(/GOAL_SPEC\.md not found/)
    writeSpec('goal_a')
    await tool(host, 'goal_a', 'goal_attach').callback({ kickoff: 'go' })
    const twice = JSON.parse(await tool(host, 'goal_a', 'goal_attach').callback({ kickoff: 'again' }) as string)
    expect(twice.error).toMatch(/attach only from intake/)
  })

  it('goal_decide records decisions and enforces the cap', async () => {
    seedGoal('goal_a', 'w1', (s) => { s.status = 'running'; s.delegatedCount = DELEGATED_DECISION_CAP - 1 })
    const host = stubHost()
    const ok = JSON.parse(await tool(host, 'goal_a', 'goal_decide').callback({ question: 'which db?', decision: 'sqlite' }) as string)
    expect(ok.code).toBe(0)
    expect(readGoalState(sm.getDb(), 'goal_a')!.delegatedCount).toBe(DELEGATED_DECISION_CAP)
    const capped = JSON.parse(await tool(host, 'goal_a', 'goal_decide').callback({ question: 'q', decision: 'd' }) as string)
    expect(capped.error).toMatch(/cap/)
  })

  it('query_session: worker-only lateral edge, revoked outside running', async () => {
    seedGoal('goal_a', 'w1', (s) => { s.status = 'running'; s.round = 2 })
    const host = stubHost()
    const wrong = JSON.parse(await tool(host, 'goal_a', 'query_session').callback({ session_id: 'other', message: 'hi' }) as string)
    expect(wrong.error).toMatch(/only your bound worker/)
    await tool(host, 'goal_a', 'query_session').callback({ session_id: 'w1', message: 'next order' })
    expect(host.deliveries[0].text).toMatch(/^\[Goal work order · round 3\/10\]\nnext order/)
    // Halt → revoked, state re-read from db on every call.
    const s = readGoalState(sm.getDb(), 'goal_a')!
    s.status = 'halted'
    writeGoalState(sm.getDb(), 'goal_a', s)
    const revoked = JSON.parse(await tool(host, 'goal_a', 'query_session').callback({ session_id: 'w1', message: 'more' }) as string)
    expect(revoked.error).toMatch(/lateral edge revoked/)
  })

  it('goal_finish: running → done, binding dissolved', async () => {
    seedGoal('goal_a', 'w1', (s) => { s.status = 'running'; s.round = 4 })
    const host = stubHost()
    const res = JSON.parse(await tool(host, 'goal_a', 'goal_finish').callback({ summary: 'all criteria pass' }) as string)
    expect(res.code).toBe(0)
    expect(readGoalState(sm.getDb(), 'goal_a')!.status).toBe('done')
    const wRow = sm.getDb().select().from(agentSessions).where(eq(agentSessions.id, 'w1')).get()!
    expect(wRow.goalSessionId).toBeNull()
  })

  it('goal_context embeds workerRecent during intake only, filtering transcript noise', async () => {
    seedGoal('goal_a', 'w1') // intake
    // Write W's transcript: system noise (prompt/usage/tool) must be skipped,
    // empty-content entries too; only real user/assistant dialogue survives.
    const dir = join(ws, '.halo', 'sessions', 'default')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'w1.json'), JSON.stringify({
      messages: [
        { id: 'm1', role: 'system', type: 'context', content: '[System Prompt]', timestamp: 1 },
        { id: 'm2', role: 'user', type: 'user', content: 'please fix the tests', timestamp: 2 },
        { id: 'm3', role: 'system', type: 'tool_call', content: 'x → shell_exec: pnpm test', timestamp: 3 },
        { id: 'm4', role: 'assistant', type: 'assistant', content: '', timestamp: 4 },
        { id: 'm5', role: 'assistant', type: 'assistant', content: 'a'.repeat(500), timestamp: 5 },
      ],
    }))
    const host = stubHost()
    const res = JSON.parse(await tool(host, 'goal_a', 'goal_context').callback({}) as string)
    expect(res.workerRecent).toHaveLength(2)
    expect(res.workerRecent[0]).toEqual({ role: 'user', text: 'please fix the tests' })
    expect(res.workerRecent[1].role).toBe('assistant')
    expect(res.workerRecent[1].text.length).toBe(401) // 400 chars + ellipsis
    expect(res.workerMessageCount).toBe(2)
    expect(res.workerTranscriptPath).toBeUndefined()

    // Running goal → no digest (G works off round reports).
    const s = readGoalState(sm.getDb(), 'goal_a')!
    s.status = 'running'
    writeGoalState(sm.getDb(), 'goal_a', s)
    const running = JSON.parse(await tool(host, 'goal_a', 'goal_context').callback({}) as string)
    expect(running.workerRecent).toBeUndefined()
  })

  it("get_session_output is scoped to the worker's tree but works regardless of status", async () => {
    seedGoal('goal_a', 'w1', (s) => { s.status = 'halted' })
    const host = stubHost()
    const out = JSON.parse(await tool(host, 'goal_a', 'get_session_output').callback({ session_id: 'w1>sub' }) as string)
    expect(out.output).toBe('full output')
    const foreign = JSON.parse(await tool(host, 'goal_a', 'get_session_output').callback({ session_id: 'other>x' }) as string)
    expect(foreign.error).toMatch(/worker session's tree/)
  })
})

// ── /goal verbs ──────────────────────────────────────────────────────

describe('/goal verbs', () => {
  beforeEach(() => {
    writeAgent('goal')
    // The intake kick would hit a fake LLM endpoint — stub it out (house
    // style: poke the instance). Command handlers only await createSession.
    ;(sm as unknown as { sendUserMessage: () => Promise<string> }).sendUserMessage = async () => 'queued'
  })

  it('create requires full access', async () => {
    const res = await dispatchCommand(ctxFor('workspace'), '/goal', 'create')
    expect(res?.text).toMatch(/requires full/)
  })

  it('create refuses without an active root session', async () => {
    const res = await dispatchCommand(ctxFor('full'), '/goal', 'create')
    expect(res?.text).toMatch(/No active root session/)
  })

  it('create appends the intake kick (with hint) to G\'s UI transcript before dispatch', async () => {
    seedSession('web_w1')
    const appended: Array<{ sid: string; text: string }> = []
    const sent: Array<{ sid: string; text: string }> = []
    ;(sm as unknown as { appendUserMessage: (sid: string, text: string) => void }).appendUserMessage
      = (sid: string, text: string) => { appended.push({ sid, text }) }
    ;(sm as unknown as { sendUserMessage: (sid: string, text: string) => Promise<string> }).sendUserMessage
      = async (sid: string, text: string) => { sent.push({ sid, text }); return 'queued' }
    const res = await dispatchCommand(ctxFor('full', new Map([['u1', 'web_w1']])), '/goal', 'create ship the tests')
    const gId = res!.switchTo!
    // The kick must land in the UI log (appendUserMessage) — sendUserMessage
    // alone only feeds the LLM context; the hint was invisible after reload.
    expect(appended).toHaveLength(1)
    expect(appended[0].sid).toBe(gId)
    expect(appended[0].text).toContain('ship the tests')
    // And the exact same text goes to the model.
    expect(sent).toHaveLength(1)
    expect(sent[0].text).toBe(appended[0].text)
  })

  it('resume appends the nudge to G\'s UI transcript', async () => {
    seedGoal('goal_x', 'web_w1', (s) => { s.status = 'paused' })
    const appended: string[] = []
    ;(sm as unknown as { appendUserMessage: (sid: string, text: string) => void }).appendUserMessage
      = (_sid: string, text: string) => { appended.push(text) }
    await dispatchCommand(ctxFor('full'), '/goal', 'resume')
    expect(appended).toHaveLength(1)
    expect(appended[0]).toContain('resumed the goal')
  })

  it('create mints G, writes both binding halves, switches the surface', async () => {
    seedSession('web_w1')
    const res = await dispatchCommand(ctxFor('full', new Map([['u1', 'web_w1']])), '/goal', 'create ship the tests')
    expect(res?.switchTo).toMatch(/^goal_/)
    const gId = res!.switchTo!
    const s = readGoalState(sm.getDb(), gId)!
    expect(s.status).toBe('intake')
    expect(s.workerSessionId).toBe('web_w1')
    const wRow = sm.getDb().select().from(agentSessions).where(eq(agentSessions.id, 'web_w1')).get()!
    expect(wRow.goalSessionId).toBe(gId)
    // Overlay engages immediately: chat aimed at W now routes to G.
    expect(resolveGoalRoute(sm.getDb(), 'web_w1')).toBe(gId)
  })

  it('goals are serialized per workspace: second create prints the active status', async () => {
    seedGoal('goal_x', 'web_w1')
    seedSession('web_w2')
    const res = await dispatchCommand(ctxFor('full', new Map([['u1', 'web_w2']])), '/goal', 'create')
    expect(res?.text).toMatch(/already active/)
    expect(res?.switchTo).toBeUndefined()
  })

  it('status prints round / caps / state from the db', async () => {
    seedGoal('goal_x', 'web_w1', (s) => { s.status = 'running'; s.round = 7; s.startedAt = Date.now() })
    const res = await dispatchCommand(ctxFor('full'), '/goal', 'status')
    expect(res?.text).toContain('status: running · round 7/10')
    expect(res?.text).toContain('worker: web_w1')
  })

  it('pause → paused (overlay lifts), resume → running + switch back to G', async () => {
    seedGoal('goal_x', 'web_w1', (s) => { s.status = 'running'; s.startedAt = Date.now() })
    const paused = await dispatchCommand(ctxFor('full'), '/goal', 'pause')
    expect(paused?.text).toMatch(/paused/i)
    expect(readGoalState(sm.getDb(), 'goal_x')!.status).toBe('paused')
    expect(resolveGoalRoute(sm.getDb(), 'web_w1')).toBe('web_w1')

    const resumed = await dispatchCommand(ctxFor('full'), '/goal', 'resume')
    expect(resumed?.switchTo).toBe('goal_x')
    expect(readGoalState(sm.getDb(), 'goal_x')!.status).toBe('running')
    expect(resolveGoalRoute(sm.getDb(), 'web_w1')).toBe('goal_x')
  })

  it('clear tears down the binding from any active state', async () => {
    seedGoal('goal_x', 'web_w1') // intake
    const res = await dispatchCommand(ctxFor('full'), '/goal', 'clear')
    expect(res?.text).toContain('web_w1')
    expect(readGoalState(sm.getDb(), 'goal_x')!.status).toBe('cleared')
    const wRow = sm.getDb().select().from(agentSessions).where(eq(agentSessions.id, 'web_w1')).get()!
    expect(wRow.goalSessionId).toBeNull()
  })

  it('bare /goal lists the verbs the caller can run', async () => {
    const full = await dispatchCommand(ctxFor('full'), '/goal', '')
    for (const v of ['create', 'status', 'pause', 'resume', 'clear']) {
      expect(full?.text).toContain(`/goal ${v}`)
    }
    // All verbs (status included) are full-only — workspace callers get nothing.
    const ws = await dispatchCommand(ctxFor('workspace'), '/goal', '')
    expect(ws?.text).toContain('No actions available')
  })
})

// ── Delete cascade ───────────────────────────────────────────────────

describe('deleteSession dissolves active goal bindings', () => {
  it("deleting G clears W's dangling back-pointer", async () => {
    seedGoal('goal_a', 'w1') // intake (active)
    await sm.deleteSession('goal_a')
    const wRow = sm.getDb().select().from(agentSessions).where(eq(agentSessions.id, 'w1')).get()!
    expect(wRow.goalSessionId).toBeNull()
    // Overlay no longer diverts; banner seed finds nothing.
    expect(resolveGoalRoute(sm.getDb(), 'w1')).toBe('w1')
    expect(findLatestGoal(sm.getDb(), { activeOnly: true })).toBeNull()
  })

  it("deleting W marks G's goal cleared", async () => {
    seedGoal('goal_a', 'w1', (s) => { s.status = 'running'; s.startedAt = Date.now() })
    await sm.deleteSession('w1')
    expect(readGoalState(sm.getDb(), 'goal_a')!.status).toBe('cleared')
    expect(findLatestGoal(sm.getDb(), { activeOnly: true })).toBeNull()
  })

  it('terminal goals are left untouched', async () => {
    seedGoal('goal_a', 'w1', (s) => { s.status = 'done' })
    // done already cleared the back-pointer in real flow; simulate that.
    sm.getDb().update(agentSessions).set({ goalSessionId: null }).where(eq(agentSessions.id, 'w1')).run()
    await sm.deleteSession('goal_a')
    // No crash, w1 survives unbound.
    const wRow = sm.getDb().select().from(agentSessions).where(eq(agentSessions.id, 'w1')).get()!
    expect(wRow.goalSessionId).toBeNull()
  })
})

// ── Admin seed endpoint ──────────────────────────────────────────────

describe('GET /sessions/goal (banner refresh seed)', () => {
  const get = async () => {
    const { createSessionRoutes } = await import('../src/routes/sessions.js')
    const app = createSessionRoutes()
    const res = await app.request(`/sessions/goal?projectId=${encodeURIComponent(ws)}`)
    return res.json() as Promise<{ goal: { goalSessionId: string; status: string; round: number; maxRounds: number } | null }>
  }

  it('returns the latest goal with round caps; null for none or cleared', async () => {
    expect((await get()).goal).toBeNull()

    seedGoal('goal_a', 'w1', (s) => { s.status = 'running'; s.round = 7 })
    const running = (await get()).goal!
    expect(running.goalSessionId).toBe('goal_a')
    expect(running.status).toBe('running')
    expect(running.round).toBe(7)
    expect(running.maxRounds).toBe(10)

    // Terminal-but-displayable states still seed the banner…
    const s = readGoalState(sm.getDb(), 'goal_a')!
    s.status = 'halted'
    writeGoalState(sm.getDb(), 'goal_a', s)
    expect((await get()).goal!.status).toBe('halted')

    // …cleared is a dismissed record: nothing to show.
    s.status = 'cleared'
    writeGoalState(sm.getDb(), 'goal_a', s)
    expect((await get()).goal).toBeNull()
  })
})
