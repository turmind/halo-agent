/**
 * Relay — cross-workspace dispatch with auto-report.
 *
 * A "secretary" agent in workspace S dispatches a message to session T in
 * another workspace D on the same server (relay_send). When T's whole subtree
 * goes quiet, T's wrap-up is delivered back into the secretary's session as a
 * user-style `[Relay report · …]` message. The mechanism mirrors goal-mode:
 * one db back-pointer column (`agent_sessions.reply_to`, JSON
 * `{ workspace, sessionId }` on T's row) + one hook at runSession's finally
 * (`deliverRelayReport`) + a small tool set (`buildRelayTools`). Everything is
 * in-process via the server's SessionManagerRegistry — no HTTP, no tokens.
 *
 * Once reported, the column keeps the caller as `{ reported: … }`: nothing is
 * owed, but a `halo notify` that wakes T (a background job T left running)
 * turns it back into a debt, so the real result is reported too. A new owner
 * or a person writing in T ends that.
 * The same column and wake serve a cron run's targets (cron/runner.ts).
 */
import fs from 'node:fs'
import path from 'node:path'
import { and, eq, isNull } from 'drizzle-orm'
import { agentSessions } from '../db/schema.js'
import type { HaloDb } from '../db/index.js'
import type { ToolDef } from './bedrock-agent.js'
import type { ModelErrorKind } from './model-error.js'
import { config } from '../config.js'
import { resolveDefaultAgentId } from '../channels/shared/commands.js'
import { isSelfOrAncestor, selfOrAncestorRefusal } from './session-tools.js'
import { getA2ADb } from '../db/a2a-db.js'
import { completeTask, getTask, interim, transition } from '../a2a/tasks.js'
import { finishInvocation, getInvocation, supersedeInvocation } from '../a2a/invocations.js'

/** What relay needs from a SessionManager — its own or a foreign workspace's.
 *  Structural — the manager satisfies it with `this`; tests pass a stub. */
export interface RelayTarget {
  readonly workspaceRoot: string
  getDb(): HaloDb
  getSessionById(sessionId: string): object | null
  createSession(agentId: string, parentId: null, description: string, agentName?: undefined, explicitId?: string): Promise<string>
  appendUserMessage(sessionId: string, text: string): string
  sendUserMessage(sessionId: string, message: string, images?: undefined, accessLevel?: undefined, stamp?: string): Promise<'running' | 'queued'>
  interruptSession(sessionId: string): void
  stopSession(sessionId: string): Promise<void>
  getSessionOutput(sessionId: string): string
  listSessions(opts: { rootOnly: boolean; limit: number }): { sessions: Array<{ id: string; agentId: string; agentName: string; description: string; title: string | null; status: 'running' | 'idle' | 'stopped'; createdAt: number; updatedAt: number }> }
}
export interface RelayRegistry { getOrCreate(workspacePath: string): RelayTarget }
/** `reply_to` = who this root owes its wrap-up: a relay caller session on this
 *  server, an inbound A2A task (plans/a2a.md §2), an AgentCore `/invocations`
 *  job (a2a/invocations.ts), or a cron run (cron/runner.ts) — same quiet gate,
 *  same interim doors, one column. `followUp` = already reported once, owed
 *  again since a `halo notify` woke the session (oweFollowUp). */
export type ReplyTo = { workspace: string; sessionId: string; followUp?: true } | { a2a: string } | { invocation: string } | CronPointer
/** A follow-up's run has ended, and its row may be pruned: the job says whose
 *  it is and where it goes. */
export type CronPointer = { cron: string; followUp?: undefined } | CronFollowUp
export type CronFollowUp = { cron: string; jobId: string; followUp: true }
/** The same column after a relay report went out or a cron run finished: who
 *  got it is remembered, nothing is owed. Its own key, so no reader can take
 *  it for a live pointer. */
type ReportedTo = { reported: { workspace: string; sessionId: string } | { cron: string; jobId: string } }

/** The cron runner's end of a `{ cron: runId }` pointer. A door rather than an
 *  import: cron/runner.ts already imports this module (ReplyTo I/O). Set by the
 *  runner at module load, so any process that loaded the runner has it — that
 *  is not the same as owning the run: each call checks the run is in THIS
 *  process's cron.db (dev shares prod's workspace dbs, not its cron.db). */
export interface CronRunDoor {
  /** The run is a `running` row in this process's cron.db — for a follow-up,
   *  its job is a row there. */
  owns(to: CronPointer): boolean
  /** Turn end with the subtree quiet: record the outcome, dispatch. Settles the
   *  session's reply_to itself (remembered), in its synchronous part. */
  finish(to: CronPointer, db: HaloDb, session: { id: string; finalOutput: string; output: string; turnError: string | null; turnErrorKind: ModelErrorKind | null }): Promise<void>
  /** Local stop / delete / archive, or a new owner took the pointer: end the
   *  run failed with `reason`, nothing dispatched; clears the pointer. */
  cancel(runId: string, db: HaloDb, sessionId: string, reason: string): void
  /** The session's reply_to was cleared (any owner let go): webhook events
   *  waiting for it may start their run. */
  released(sessionId: string): void
}
let _cronDoor: CronRunDoor | null = null
export function setCronRunDoor(d: CronRunDoor | null): void { _cronDoor = d }
/** Prefix relay_send stamps on the model-bound text. SessionManager.drainQueue
 *  matches it to tell a relay message (owed an interim report) from local chat. */
export const RELAY_CHANNEL_PREFIX = '[channel: relay | from: '
/** Same role for inbound A2A messages (a2a/routes.ts stamps it). */
export const A2A_CHANNEL_PREFIX = '[channel: a2a | '

// ── Registry singleton ───────────────────────────────────────────────

let _registry: RelayRegistry | null = null
/** index.ts sets this once after building the server registry. CLI/TUI never
 *  do — relay is a server feature; without it delivery is a logged no-op. */
export function setRelayRegistry(r: RelayRegistry): void { _registry = r }
export function getRelayRegistry(): RelayRegistry | null { return _registry }

// ── Back-pointer I/O ─────────────────────────────────────────────────

function readColumn(db: HaloDb, sessionId: string): ReplyTo | ReportedTo | null {
  const row = db.select({ replyTo: agentSessions.replyTo })
    .from(agentSessions)
    .where(eq(agentSessions.id, sessionId))
    .get()
  if (!row?.replyTo) return null
  try { return JSON.parse(row.replyTo) as ReplyTo | ReportedTo } catch { return null }
}

/** Who the session owes its wrap-up — null too once it is only remembered. */
export function readReplyTo(db: HaloDb, sessionId: string): ReplyTo | null {
  const to = readColumn(db, sessionId)
  return to && !('reported' in to) ? to : null
}

export function writeReplyTo(db: HaloDb, sessionId: string, to: ReplyTo | ReportedTo): void {
  db.update(agentSessions)
    .set({ replyTo: JSON.stringify(to) })
    .where(eq(agentSessions.id, sessionId))
    .run()
}

/** writeReplyTo for a new owner of the session's wrap-up (an A2A task, a
 *  relay caller, a newer /invocations job). An `{invocation}` job still owed
 *  there is superseded first — its row reads `superseded` (`by` = who took
 *  over) and its waiters answer — rather than silently losing its pointer and
 *  staying `running` forever. Synchronous: callers keep it in one slice with
 *  their own reply_to checks. */
export function takeReplyTo(db: HaloDb, sessionId: string, to: ReplyTo, by: string): void {
  const cur = readReplyTo(db, sessionId)
  if (cur && 'invocation' in cur && getA2ADb()) supersedeInvocation(cur.invocation, by)
  // A cron run still owed here ends failed (no dispatch) instead of losing its
  // pointer and sitting `running` until the boot recovery. (A follow-up's run
  // has ended: it just loses the pointer.)
  if (cur && 'cron' in cur && !cur.followUp && _cronDoor?.owns(cur)) _cronDoor.cancel(cur.cron, db, sessionId, `superseded by ${by}`)
  writeReplyTo(db, sessionId, to)
}

export function clearReplyTo(db: HaloDb, sessionId: string): void {
  db.update(agentSessions)
    .set({ replyTo: null })
    .where(eq(agentSessions.id, sessionId))
    .run()
  _cronDoor?.released(sessionId)
}

/** `halo notify` woke this session (or a sub-session of its tree) and its root
 *  owes nobody: owe the relay caller / cron job last reported to again, so the
 *  woken turn's result reaches it. Call once the message is in (queued, or its
 *  turn started) — earlier, the end of a turn already running would spend it. */
export function oweFollowUp(db: HaloDb, sessionId: string): void {
  const rootId = sessionId.split('>')[0]
  const to = readColumn(db, rootId)
  if (!to || !('reported' in to)) return
  const owed = { ...to.reported, followUp: true as const }
  // Another server's job (dev / prod share workspace dbs), or deleted since:
  // nobody here would ever settle it.
  if ('cron' in owed && !_cronDoor?.owns(owed)) return
  writeReplyTo(db, rootId, owed)
}

/** A person wrote in the session's tree: what it does next is theirs, not the
 *  relay caller's / cron job's. Only the remembered one goes — a report still
 *  owed is sent as before. */
export function forgetReported(db: HaloDb, sessionId: string): void {
  const rootId = sessionId.split('>')[0]
  const to = readColumn(db, rootId)
  if (to && 'reported' in to) clearReplyTo(db, rootId)
}

/** A session's still-running (non-stopped, non-archived) children, from the db
 *  — the one "subtree not quiet" query shared by the end-of-run gates
 *  (deliverRelayReport, SessionManager's tryReportToParent / siblingStatusSuffix
 *  / sendDeferredInterim) and runSession's turn-start waiting check. Here rather
 *  than in session-manager so relay can use it without an import cycle. */
export function listActiveChildren(db: HaloDb, sessionId: string): Array<{ agentName: string; description: string; createdAt: number; updatedAt: number }> {
  return db.select({
      agentName: agentSessions.agentName,
      description: agentSessions.description,
      createdAt: agentSessions.createdAt,
      updatedAt: agentSessions.updatedAt,
    })
    .from(agentSessions)
    .where(and(
      eq(agentSessions.parentId, sessionId),
      isNull(agentSessions.stoppedAt),
      isNull(agentSessions.archivedAt),
    ))
    .all()
}

/** Cap a report body at `limits.autoReportMax`, pointing at the tool call
 *  that fetches the full text — shared by relay and A2A reports. */
export function capReport(report: string, fullTextCall: string): string {
  const cap = config.limits.autoReportMax
  return report.length > cap
    ? report.slice(0, cap) + `\n\n[Report truncated: ${report.length} chars total. Use ${fullTextCall} for the full text.]`
    : report
}

/** Local end of a session's work (stop / delete / archive) while it owes an
 *  inbound A2A task or a cron run: the task is CANCELED / the run failed, not
 *  completed — stopSession's abort path never sets turnError, so the turn-end
 *  hook alone would report the partial output as a success. A cron job owed a
 *  follow-up, or only remembered, is let go (its run has ended). Interrupts
 *  never come here (they resume). */
export function cancelOwedForSession(db: HaloDb, sessionId: string, kind: 'stop' | 'delete' | 'archive'): void {
  const to = readColumn(db, sessionId)
  if (!to) return
  if ('reported' in to) {
    if ('cron' in to.reported && _cronDoor?.owns({ ...to.reported, followUp: true })) clearReplyTo(db, sessionId)
    return
  }
  if ('cron' in to) {
    // Another process's run (dev / prod share workspace dbs): leave it intact.
    if (!_cronDoor?.owns(to)) return
    if (to.followUp) clearReplyTo(db, sessionId)
    else _cronDoor.cancel(to.cron, db, sessionId, CRON_CANCEL_REASON[kind])
    return
  }
  if (!('a2a' in to) || !getA2ADb()) return
  // The pointer may name a task in ANOTHER server's a2a.db (dev shares prod's
  // workspace sqlite but not its a2a.db): not ours to end — leave it intact.
  if (!getTask(to.a2a)) return
  transition(to.a2a, 'canceled', { statusText: A2A_CANCEL_REASON[kind] })
  clearReplyTo(db, sessionId)
}
const A2A_CANCEL_REASON = { stop: 'Stopped on the remote side.', delete: 'Session deleted on the remote side.', archive: 'Session archived on the remote side.' } as const
const CRON_CANCEL_REASON = { stop: 'session stopped before the run finished', delete: 'session deleted before the run finished', archive: 'session archived before the run finished' } as const

// ── Delivery point ───────────────────────────────────────────────────

/**
 * Called from runSession's finally for EVERY session turn end. If the session
 * is a root carrying a `reply_to` back-pointer and its subtree is genuinely
 * quiet (no active children + empty queue), deliver the wrap-up to the caller
 * session in the other workspace — append-then-send, like a user message.
 */
export async function deliverRelayReport(
  host: RelayTarget,
  session: { id: string; parentId: string | null; messageQueue: { length: number }; finalOutput: string; output: string; turnError: string | null; turnErrorKind: ModelErrorKind | null; accessLevel?: 'readonly' | 'workspace' | null },
): Promise<void> {
  if (session.parentId !== null) return
  const db = host.getDb()
  // Cheap field check first — this runs at EVERY root session's turn end.
  const to = readReplyTo(db, session.id)
  if (!to) return
  // Subtree-quiet gate (same as tryReportToParent / deliverGoalRound): active
  // children or a queued message mean another turn follows — not the end.
  if (listActiveChildren(db, session.id).length > 0 || session.messageQueue.length > 0) return

  if ('a2a' in to) {
    // Inbound A2A task: the terminal row (+ its push) first, then the
    // back-pointer — a crash in between re-fires here and the guarded
    // transition is a no-op. No a2a db = CLI / TUI: leave it for the server.
    if (!getA2ADb()) { console.warn(`[A2A] no a2a db — cannot complete task ${to.a2a} for ${session.id}`); return }
    // Unknown here = owned by another server sharing this workspace (dev vs
    // prod): clearing would strand that server's task WORKING forever.
    if (!getTask(to.a2a)) { console.warn(`[A2A] task ${to.a2a} for ${session.id} is not in this server's a2a.db — left for its owner`); return }
    completeTask(to.a2a, session)
    clearReplyTo(db, session.id)
    return
  }

  if ('cron' in to) {
    // Cron run: the door records the outcome, settles the pointer and
    // dispatches. Not this process's run (dev vs prod, or a CLI that never
    // loaded the runner): leave the pointer for its owner.
    if (!_cronDoor?.owns(to)) { console.warn(`[Cron] ${to.followUp ? `job ${to.jobId}` : `run ${to.cron}`} for ${session.id} is not ${to.followUp ? '' : 'running '}in this server's cron.db — left for its owner`); return }
    await _cronDoor.finish(to, db, session)
    return
  }

  if ('invocation' in to) {
    // AgentCore /invocations job: record the outcome (+ start the notify hook)
    // first, then the back-pointer — the same crash-safe order as the A2A branch.
    if (!getA2ADb()) { console.warn(`[AgentCore] no a2a db — cannot finish invocation ${to.invocation} for ${session.id}`); return }
    // Unknown here = another server's job (a plain server opening an
    // AgentCore workspace): clearing would strand it `running` forever.
    if (!getInvocation(to.invocation)) { console.warn(`[AgentCore] invocation ${to.invocation} for ${session.id} is not in this server's a2a.db — left for its owner`); return }
    finishInvocation(to.invocation, session, host.workspaceRoot)
    clearReplyTo(db, session.id)
    return
  }

  const registry = getRelayRegistry()
  if (!registry) { console.warn(`[Relay] no registry — cannot deliver report for ${session.id} to ${to.workspace}`); return }

  let report = session.finalOutput || session.output || '(no output)'
  // Abnormal termination: the turn died mid-flight, so what accumulated is a
  // partial trace, not a wrap-up. Prefix, don't suppress (mirrors
  // deliverGoalRound) — and BEFORE the truncation cap so the marker survives.
  if (session.turnError) {
    // An account error fails identically on every attempt — steer the caller
    // to the target's model config, not a re-send (mirrors tryReportToParent).
    // A refusal sticks to the target's history — steer to a fresh session id.
    const next = session.turnErrorKind === 'account'
      ? 'This is a model account / credential / balance / permission problem in the target workspace: retrying or re-sending will fail the same way. Fix its model configuration first (or tell the user to fix it), and do not resume it with relay_send until then.'
      : session.turnErrorKind === 'refusal'
        ? 'The target session\'s conversation history tripped the provider\'s safety / content filter: re-sending to it with relay_send will be declined the same way. Do not resume it — relay_send to a NEW session id with a clean brief instead, rewording the part that tripped the filter.'
      : session.turnErrorKind === 'output_limit'
        ? 'The target ran out of output tokens and was cut off, so the task is NOT finished: do not re-send the same request. Split the work into smaller steps and relay_send the first one, telling it to write content to files first and keep each reply short.'
        : 'Re-send with relay_send to let it resume.'
    report = `[RELAY TARGET ABORTED: the last turn was terminated by an unrecoverable error, NOT completed. Error: ${session.turnError}. The text below is a partial trace — do not treat it as a finished result. ${next}]\n\n${report}`
  }
  const body = capReport(report, `relay_read("${host.workspaceRoot}", "${session.id}")`)
  const header = `[Relay report · workspace ${host.workspaceRoot} · session ${session.id} · status: ${session.turnError ? 'aborted' : 'completed'}${to.followUp ? ' · follow-up: woken by halo notify after its last report' : ''}]`
  const text = `${header}\n\n${body}`

  // Settle BEFORE sending so a failure can't double-deliver on the next turn end;
  // the secretary can always re-send. The caller stays remembered for a notify.
  writeReplyTo(db, session.id, { reported: { workspace: to.workspace, sessionId: to.sessionId } })
  _cronDoor?.released(session.id)
  let caller: RelayTarget
  try { caller = registry.getOrCreate(to.workspace) }
  catch (err) { console.error(`[Relay] caller workspace ${to.workspace} unreachable: ${err instanceof Error ? err.message : String(err)}`); return }
  // Append-then-send, same as the run-ledger nudge: sendUserMessage alone
  // never writes to the UI transcript.
  const stamp = caller.appendUserMessage(to.sessionId, text)
  await caller.sendUserMessage(to.sessionId, text, undefined, undefined, stamp)
  console.debug(`[Relay] ${host.workspaceRoot}/${session.id} → ${to.workspace}/${to.sessionId}: ${body.slice(0, 120)}`)
}

/**
 * Interim report — called from SessionManager (deliverInterim) when a relay-
 * dispatched root finished a turn that answered the caller and ANOTHER turn
 * follows (continue_task kick, or a message already queued), or the run ended
 * on it while a child still holds back the final report (sendDeferredInterim).
 * The next turn resets the per-turn output, so without this the answer never
 * reaches the caller: deliverRelayReport only reads the LAST turn. Unlike the final report:
 * no quiet gate (the session is by definition not done) and reply_to is KEPT,
 * so the final report still fires exactly once when the task ends. `body` is
 * the caller-built snapshot.
 */
export async function deliverRelayInterim(host: RelayTarget, sessionId: string, body: string): Promise<void> {
  const to = readReplyTo(host.getDb(), sessionId)
  if (!to) return
  if ('a2a' in to) {
    if (getA2ADb()) interim(to.a2a, body)
    return
  }
  // An /invocations job notifies its final reply only (what `halo cli` prints);
  // so does a cron run (its targets get one message per run).
  if ('invocation' in to || 'cron' in to) return
  const registry = getRelayRegistry()
  if (!registry) { console.warn(`[Relay] no registry — cannot deliver interim report for ${sessionId} to ${to.workspace}`); return }
  let caller: RelayTarget
  try { caller = registry.getOrCreate(to.workspace) }
  catch (err) { console.error(`[Relay] caller workspace ${to.workspace} unreachable: ${err instanceof Error ? err.message : String(err)}`); return }
  const header = `[Relay interim report · workspace ${host.workspaceRoot} · session ${sessionId} · status: still running] This is an interim reply — the session is still working; its final [Relay report] follows when done. Do not treat this as the result.`
  const text = `${header}\n\n${body}`
  const stamp = caller.appendUserMessage(to.sessionId, text)
  await caller.sendUserMessage(to.sessionId, text, undefined, undefined, stamp)
  console.debug(`[Relay] interim ${host.workspaceRoot}/${sessionId} → ${to.workspace}/${to.sessionId}: ${body.slice(0, 120)}`)
}

// ── Tools ────────────────────────────────────────────────────────────

function jsonErr(error: string): string { return JSON.stringify({ code: 1, error }) }

/** No registry = CLI / TUI. Worded so the model
 *  relays it as permanent + actionable — the bare "server only" string got
 *  paraphrased to users as a transient outage. */
const RELAY_UNAVAILABLE = 'relay is not available in the CLI / TUI — it only runs inside `halo server`. This is permanent for this runtime, not a temporary outage: do not retry. Tell the user to send this request from the admin UI or an IM / Web channel connected to the server, or to open the target workspace directly with `halo tui -w <workspace path>`.'

/** Resolve + validate the `workspace` param and fetch its SessionManager.
 *  Returns a jsonErr string when the relay can't reach that workspace
 *  (including no registry at all — CLI / TUI). */
function resolveTarget(workspace: string): { wsPath: string; target: RelayTarget } | string {
  const registry = getRelayRegistry()
  if (!registry) return jsonErr(RELAY_UNAVAILABLE)
  let wsPath: string
  try { wsPath = fs.realpathSync(workspace) } catch { return jsonErr(`workspace not found: ${workspace}`) }
  if (!fs.existsSync(path.join(wsPath, '.halo'))) return jsonErr(`not a halo workspace (no .halo/): ${workspace}`)
  return { wsPath, target: registry.getOrCreate(wsPath) }
}

const WORKSPACE_SESSION_PROPS = {
  workspace: { type: 'string' as const, description: 'Absolute path of the target workspace on this server.' },
  session_id: { type: 'string' as const, description: 'Session id inside that workspace.' },
}

/**
 * Relay tool set — opt-in via agent.yaml `tools:` (relay_send) for
 * full-access agents only (session-agent-builder gates on accessLevel).
 * `callerSessionId` is the secretary's own session; it is stamped into the
 * target's `reply_to` so the report routes back without scanning.
 */
export function buildRelayTools(host: RelayTarget, callerSessionId: string): ToolDef[] {
  const relaySend: ToolDef = {
    name: 'relay_send',
    description: 'Dispatch a message to a root session on this server — in another workspace, or outside your own tree in this workspace. For sessions in your own tree, use query_session. Creates the session if `session_id` does not exist there (with `agent_id`, or the workspace\'s default agent). If the session is busy the message is queued and the current step is softly interrupted (finishes its current batch of tool calls, then reads your message) — use this for follow-ups and corrections too. Returns immediately; when the target\'s whole subtree finishes, its wrap-up is delivered to you as a `[Relay report · …]` message. If a busy target answers your message and then resumes the task it interrupted, that answer arrives first as a `[Relay interim report · …]` — the final report still follows. If the target ends its turn with a background job still running, its report comes then; when the job wakes it with `halo notify` and it finishes, you get another `[Relay report · …]` marked `follow-up`. Do not poll — the report arrives on its own. Returns JSON with code 0 on success.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        ...WORKSPACE_SESSION_PROPS,
        message: { type: 'string' as const, description: 'The message to deliver.' },
        agent_id: { type: 'string' as const, description: 'Agent to create the session with when it does not exist yet. Defaults to the workspace\'s default agent.' },
      },
      required: ['workspace', 'session_id', 'message'],
    },
    callback: async (input: unknown) => {
      const params = input as { workspace: string; session_id: string; message: string; agent_id?: string }
      try {
        return await dispatch(params, false)
      } catch (err) {
        return jsonErr(err instanceof Error ? err.message : String(err))
      }
    },
  }

  const relayInterrupt: ToolDef = {
    name: 'relay_interrupt',
    description: 'Interrupt a running session in another workspace HARD — aborts whatever it is doing right now (including a command mid-execution) and re-runs it with your message. Use when the target is heading the wrong way and waiting for its current step is not acceptable; for ordinary follow-ups prefer relay_send, which lets the current step finish. Returns JSON with code 0 on success.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        ...WORKSPACE_SESSION_PROPS,
        message: { type: 'string' as const, description: 'The message the target runs after the abort.' },
      },
      required: ['workspace', 'session_id', 'message'],
    },
    callback: async (input: unknown) => {
      const params = input as { workspace: string; session_id: string; message: string }
      try {
        return await dispatch(params, true)
      } catch (err) {
        return jsonErr(err instanceof Error ? err.message : String(err))
      }
    },
  }

  /** Shared body of relay_send / relay_interrupt. `hard` = abort the in-flight
   *  turn before the message lands (interrupt_session semantics); otherwise
   *  sendUserMessage's busy branch queues + soft-interrupts on its own. */
  async function dispatch(params: { workspace: string; session_id: string; message: string; agent_id?: string }, hard: boolean): Promise<string> {
    const resolved = resolveTarget(params.workspace)
    if (typeof resolved === 'string') return resolved
    const { wsPath, target } = resolved
    // Own workspace + self / an ancestor: reply_to would point the target's
    // report back into the tree that is running this call — a self-report, or
    // an ancestor whose reply_to names its own descendant and never clears
    // cleanly. Other sessions in the same workspace stay allowed.
    if (target === host && isSelfOrAncestor(callerSessionId, params.session_id)) {
      return jsonErr(`cannot relay to session ${params.session_id}: it is your own session or one of its ancestors, so its report would come back to you. Talk to your parent through your final reply, or use the session tools.`)
    }
    if (!target.getSessionById(params.session_id)) {
      if (hard) return jsonErr('session not found')
      // resolveDefaultAgentId only touches getDb() + the workspace path,
      // which RelayTarget carries — the cast bridges its SessionManager type.
      const agentId = params.agent_id ?? await resolveDefaultAgentId(target as never, wsPath)
      await target.createSession(agentId, null, `Relay: ${params.message.slice(0, 60)}`, undefined, params.session_id)
    }
    takeReplyTo(target.getDb(), params.session_id, { workspace: host.workspaceRoot, sessionId: callerSessionId }, `relay:${callerSessionId}`)
    const prefixed = `${RELAY_CHANNEL_PREFIX}${host.workspaceRoot}]\n\n${params.message}`
    const stamp = target.appendUserMessage(params.session_id, params.message)
    const state = await target.sendUserMessage(params.session_id, prefixed, undefined, undefined, stamp)
    // Hard interrupt: `queued` means the target was busy and the message is
    // already in its queue — abort the in-flight turn now so runSession's
    // drain picks it up immediately instead of after the current step. Same
    // order as querySession(interrupt=true): enqueue first, then abort, so
    // the finally never sees an empty queue and fires a spurious report.
    const interrupted = hard && state === 'queued'
    if (interrupted) target.interruptSession(params.session_id)
    return JSON.stringify({ code: 0, workspace: wsPath, session_id: params.session_id, state, ...(hard ? { interrupted } : {}) })
  }

  const relayStop: ToolDef = {
    name: 'relay_stop',
    description: 'Stop a session in another workspace (and its sub-agents). If it was mid-turn you will still receive a relay report describing where it was cut off. Returns JSON with code 0 on success.',
    inputSchema: {
      type: 'object' as const,
      properties: { ...WORKSPACE_SESSION_PROPS },
      required: ['workspace', 'session_id'],
    },
    callback: async (input: unknown) => {
      const params = input as { workspace: string; session_id: string }
      try {
        const resolved = resolveTarget(params.workspace)
        if (typeof resolved === 'string') return resolved
        const { target } = resolved
        if (!target.getSessionById(params.session_id)) return jsonErr('session not found')
        // Same workspace = the registry hands back this very manager, whose
        // session map holds the caller's running turn — the one case where the
        // stop can end up awaiting that turn (see isSelfOrAncestor).
        if (target === host && isSelfOrAncestor(callerSessionId, params.session_id)) {
          return jsonErr(selfOrAncestorRefusal('stop', params.session_id))
        }
        await target.stopSession(params.session_id)
        return JSON.stringify({ code: 0, message: `Session ${params.session_id} stopped.` })
      } catch (err) {
        return jsonErr(err instanceof Error ? err.message : String(err))
      }
    },
  }

  const relayRead: ToolDef = {
    name: 'relay_read',
    description: 'Read a session in another workspace: `{ status, output, last_activity_at }` — same shape as get_session_output. Use to check on progress or to fetch the full text after a truncated relay report.',
    inputSchema: {
      type: 'object' as const,
      properties: { ...WORKSPACE_SESSION_PROPS },
      required: ['workspace', 'session_id'],
    },
    callback: async (input: unknown) => {
      const params = input as { workspace: string; session_id: string }
      try {
        const resolved = resolveTarget(params.workspace)
        if (typeof resolved === 'string') return resolved
        return resolved.target.getSessionOutput(params.session_id)
      } catch (err) {
        return jsonErr(err instanceof Error ? err.message : String(err))
      }
    },
  }

  const relayList: ToolDef = {
    name: 'relay_list',
    description: 'List the root sessions of a workspace on this server (most recently active first, up to 100) with id / agent / title / status — to find an existing session to relay_send into, or to see what a department is working on. `workspace` defaults to your own.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        workspace: { type: 'string' as const, description: 'Absolute path of the workspace. Omit for the current workspace.' },
      },
      required: [] as string[],
    },
    callback: async (input: unknown) => {
      const params = input as { workspace?: string }
      try {
        const resolved = resolveTarget(params.workspace ?? host.workspaceRoot)
        if (typeof resolved === 'string') return resolved
        const { sessions } = resolved.target.listSessions({ rootOnly: true, limit: 100 })
        // `title` falls back to `description` like session_list does, so the
        // caller always has the name the admin sidebar shows.
        const rows = sessions.map((s) => ({
          id: s.id, agentId: s.agentId, agentName: s.agentName, title: s.title || s.description,
          status: s.status, createdAt: s.createdAt, updatedAt: s.updatedAt,
        }))
        return JSON.stringify({ code: 0, workspace: resolved.wsPath, sessions: rows, count: rows.length })
      } catch (err) {
        return jsonErr(err instanceof Error ? err.message : String(err))
      }
    },
  }

  return [relaySend, relayInterrupt, relayStop, relayRead, relayList]
}
