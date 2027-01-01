/**
 * SessionManager — unified agent session lifecycle manager.
 *
 * Phase 2: Extended to absorb Orchestrator capabilities.
 * All agents (including default) can be managed through this class.
 * Sessions are tracked in SQLite (metadata) + disk (agent messages).
 * Agent instances are created on-demand and released after each run.
 * Per-session locks prevent concurrent initialization.
 */
import { createHash } from 'node:crypto'
import path from 'node:path'
import type { AgentEvent, AnthropicMessage, ContentBlock, ToolDef } from './bedrock-agent.js'
import type { ModelRuntime } from './model-runtime.js'
import { loadScopeInstructions } from '../prompts/md-loader.js'
import { config, evoLevelFor, evoLevelRank, modelSupportsImage, resolveEffectiveContext } from '../config.js'
import { repairConversationMessages } from './conversation-repair.js'
import { classifyModelError, type ModelErrorKind } from './model-error.js'
import { compactCut, localCompactMessages } from './compact.js'
import { microCompactMessages } from './micro-compact.js'
import { replaceImageBlocks, trimHistoryImages } from './history-images.js'
import { ERROR_REPLY_MARKER, SHUTDOWN_REPLY_MARKER, MAX_OUTPUT_CONTINUES, isOutputLimitNote, type OutputLimitState } from './agent-loop.js'
import { loadAgentYaml } from './agent-loader.js'
import type { AgentSessionEvent } from './agent-events.js'
import { broadcast } from '../ws/broadcast.js'
import { createDb, internalSessionsDb, updateSessionMeta, type HaloDb } from '../db/index.js'
import { agentSessions } from '../db/schema.js'
import { eq, and, isNull, isNotNull } from 'drizzle-orm'
import { buildSessionTools, buildContinueTaskTool } from './session-tools.js'
import { GOAL_AGENT_ID, deliverGoalRound, sweepActiveGoals, buildGoalTools, dissolveGoalBindingsFor } from './goal-mode.js'
import { deliverRelayReport, deliverRelayInterim, readReplyTo, forgetReported, listActiveChildren, buildRelayTools, RELAY_CHANNEL_PREFIX, A2A_CHANNEL_PREFIX, cancelOwedForSession } from './relay.js'
import { sweepInterruptedRuns } from './run-ledger.js'
import { resolveWorkingDir as resolveWorkingDirIn } from './working-dir.js'
import { insertRunning, deleteRunning, setRunningNoEvo } from '../db/runs-db.js'
import { isShuttingDown } from '../shutdown.js'
import { extensionSessionAccess } from '../extensions/session-access.js'
import { claimWorkspaceRuntime } from './workspace-runtime-lock.js'
import type { CommandDescriptor } from '../commands/types.js'
import { enqueueEvoRun } from '../evolution/enqueue.js'
import { saveUILog, deriveSessionTitle, isInternalAgent, sessionMetaDb, fileSegment, stripTurnStamp, nextTurnStamp } from '../sessions/session-store.js'
import { countArchiveSegments } from '../sessions/session-archive.js'
import { rawLogPath, readRawLog, writeRawLog, forgetRawLogCache, logWrittenElsewhere, uiLogExists, uiLogPath } from '../sessions/session-log.js'
import { VISION_IMAGE_MIME_TYPES } from '../channels/shared/media-store.js'
import type { SessionMessage } from '../sessions/session-types.js'
import {
  createSaveSnapshot,
  type UIState,
} from '../sessions/ui-log-builder.js'
import { SessionUIStore, type UILogMeta } from './session-ui-store.js'
import { SessionQueryStore } from './session-query-store.js'
import { SessionAgentBuilder, type AgentMeta, type BuiltAgent } from './session-agent-builder.js'
import { SessionSkillCommands } from './session-skill-commands.js'
import { SessionStateStore } from './session-state-store.js'
import { readTodos, renderTodoReminder, removeTodoDir } from './todo-store.js'
import { listPlaybooks, renderPlaybookIndex } from './playbook-store.js'
import { isPerRunSessionId } from '../cron/session-ids.js'
import { beginTurn, onAgentEvent, endTurn, recordRetry } from '../observability/genai-spans.js'

// ── Helpers ──────────────────────────────────────────────────────────

/** Simple hash for loop detection — fast, not cryptographic */
function simpleHash(str: string): string {
  let h = 0
  for (let i = 0; i < str.length; i++) {
    h = ((h << 5) - h + str.charCodeAt(i)) | 0
  }
  return h.toString(36)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Compact age for the UI copy of the sibling-status line: `42s` / `17m` / `1h05m`. */
export function formatAge(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`
}

/** Wrap an interrupt/stop reason in a real AbortError. Node 22 gotcha: fetch
 *  rejects with the abort reason AS-IS, so `abort('interrupt')` surfaced the
 *  bare STRING 'interrupt' (not an Error, errName '') in runAgentTurn's catch,
 *  which missed the AbortError branch and logged a fake "Unrecoverable" error. */
function abortReason(reason: string): DOMException {
  return new DOMException(reason, 'AbortError')
}

/** Shutdown park for a turn: settles only once the turn's `signal` aborts
 *  (at once if it already has). The agent loop returns on that abort, so a
 *  Stop / interrupt / delete still ends the parked turn — a promise that
 *  never settled left stopSession's `await session.promise` (and the channel
 *  shutdown behind it) hanging. Otherwise it waits for the exit. */
function parkUntilAborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
}

/** Synthetic user turn pushed by drainQueue when the model called continue_task. */
const CONTINUE_TASK_KICK = '[System] You called continue_task: the task interrupted earlier is not finished. Resume it now from where it stopped. Any tool call marked "[tool execution interrupted — no result]" was cut off mid-run and its result is lost, and any marked "was not run" never started — re-issue either if you still need the result (this overrides the interrupted marker\'s do-not-retry note — you explicitly asked to continue).'

/** Rough token estimate from message content — ~3.5 chars per token for mixed CJK/English; images count a flat 1500 each (no dimension decode). */
function estimateMessageTokens(messages: AnthropicMessage[]): number {
  let chars = 0
  let images = 0
  for (const m of messages) {
    if (typeof m.content === 'string') { chars += m.content.length; continue }
    for (const b of m.content) {
      switch (b.type) {
        case 'text': chars += b.text.length; break
        case 'image': images++; break
        case 'tool_use': chars += b.name.length + JSON.stringify(b.input ?? {}).length; break
        case 'tool_result':
          if (typeof b.content === 'string') { chars += b.content.length; break }
          for (const c of b.content) {
            if (c.type === 'text') chars += c.text.length
            else images++
          }
          break
      }
    }
  }
  return Math.ceil(chars / 3.5) + images * 1500
}

/** Concatenate a raw message's text-block content (the opening turn's text for
 *  the run's lastTurn batch). */
function rawMessageText(msg: AnthropicMessage): string {
  if (typeof msg.content === 'string') return msg.content
  return msg.content
    .filter((b): b is { type: 'text'; text: string } => (b as { type?: string }).type === 'text')
    .map((b) => b.text)
    .join('\n')
}

/** A raw user message starts a new conversation turn when it carries user text.
 *  Pure tool_result user messages are protocol continuations of the preceding
 *  assistant turn, not turn boundaries — so deleting a turn must not split them.
 *  Nor is the note an auto-continued reply gets at the output limit. */
function isRawTurnStart(msg: AnthropicMessage): boolean {
  if (msg.role !== 'user') return false
  if (typeof msg.content === 'string') return msg.content.length > 0
  return msg.content.some((b) => b.type === 'text' && !isOutputLimitNote(b.text))
}

/** A turn start without the output-limit notes ahead of its own text: they
 *  belong to the turn before it — dropped when that turn is deleted. */
function withoutLeadingNotes(msg: AnthropicMessage): AnthropicMessage {
  if (!Array.isArray(msg.content)) return msg
  const own = msg.content.findIndex((b) => b.type === 'text' && !isOutputLimitNote(b.text))
  const content = msg.content.filter((b, i) => i >= own || b.type !== 'text')
  return content.length === msg.content.length ? msg : { ...msg, content }
}

/** Strip the server-added `[图片已保存: /path]` marker lines so a UI user-message
 *  content compares equal to its raw text block: on image sends the UI log
 *  prepends the marker while the raw side stores the image as a separate block
 *  (see handler.ts handleChat). */
function stripImageMarkers(s: string): string {
  return s.replace(/\[图片已保存: [^\]]*\]\n?/g, '').trim()
}

const KICK_RESET_NOTE = '\n\n[System] The continue_task flag you set last turn was reset by this interrupt. If the interrupted task is still unfinished after you answer, call continue_task again.'

/** A user turn's text with every known rewrite between the UI row and its raw
 *  copy undone, so deleteExchange can compare the two. Applied to both sides
 *  (a rewrite one side lacks is a no-op on it): runAgentTurn's arrival stamp;
 *  the channel tag (`[channel: …]` + newline(s) — IM inbound, web, relay, a2a);
 *  the `(from: session X)` prefix of an agent message; buildInput's
 *  `[注意：…]` image notes; drainQueue's continue_task reset note and its
 *  `[System @ …]` sibling-status suffix (always last); the UI's
 *  `[图片已保存: …]` markers. `@scope` expansion and skill bodies are not
 *  undone — those turns stay unmatched and their delete is refused. */
function normalizeTurnText(s: string): string {
  s = stripTurnStamp(s)
    .replace(/^\[channel: [^\]\n]*\]\n+/, '')
    .replace(/^\(from: session [^)\n]*\)\n/, '')
    .replace(/\n\n\[注意：[^\]]*\]/g, '')
    .split(KICK_RESET_NOTE).join('')
    // The to-do reminder (todoNote, renderTodoReminder's header) closes a turn that woke the session,
    // after the playbook list (playbookNote, renderPlaybookIndex's header) when a turn carries both.
    .replace(/\n\n\[Todo: \d+ items?[ ,][\s\S]*$/, '')
    .replace(/\n\n\[Playbooks: \d+ in this workspace, [\s\S]*$/, '')
    .replace(/\n\n\[System @ \d{4}-\d{2}-\d{2}T[^\]]*\] [\s\S]*$/, '')
  return stripImageMarkers(s)
}

/** Remind a session of its `halo todo` list at each turn that wakes it: a
 *  root whose agent has the `halo` skill (which teaches the command) — in the
 *  build's activate_skill list, so a disabled / access-gated one is out — and
 *  not a stateless cron fire's one-off session. */
function todoReminderFor(sessionId: string, parentId: string | null, createdAt: number, skillIds: string[]): boolean {
  return parentId === null && skillIds.includes('halo') && !isPerRunSessionId(sessionId, createdAt)
}

/** The to-do reminder's longest-untouched items: at most once a day per session. */
const TODO_STALE_INTERVAL_MS = 24 * 60 * 60 * 1000

/** Attach the workspace's playbook list to a session that can run `halo
 *  playbook show` — root or sub, whatever its skills; not an internal agent. */
function playbookNoteFor(agentId: string, toolNames: string[]): boolean {
  return !isInternalAgent(agentId) && toolNames.includes('shell_exec')
}

/** The user text a raw turn-start message carries for deleteExchange, or null
 *  when it holds more than one text block — UI rows merged into one raw turn
 *  (run()'s merge into a dangling user turn, a Stop's queue fold), so no
 *  single UI row is all of it. Tool results (a soft interrupt merges the new
 *  input into the batch's results message), image placeholders (trim / 4xx
 *  degrade) and output-limit notes are not user text. */
function rawTurnText(msg: AnthropicMessage): string | null {
  if (typeof msg.content === 'string') return normalizeTurnText(msg.content)
  let text: string | null = null
  for (const b of msg.content) {
    if (b.type !== 'text' || b.text.startsWith('[image removed: ') || isOutputLimitNote(b.text)) continue
    if (text !== null) return null
    text = b.text
  }
  return text === null ? null : normalizeTurnText(text)
}

/** A UI user row carrying a compaction summary (same test as
 *  session-archive.ts isCompactSummary). */
function isCompactSummaryRow(m: SessionMessage): boolean {
  return m.compactSummary === true || m.content.startsWith('[Conversation Summary — ')
}

// ── Types ────────────────────────────────────────────────────────────

interface QueuedMessage {
  text: string
  /** Set for agent→agent messages (query_session / interrupt_session / auto-report):
   *  drives the `(from: session X)` prefix and the siblingStatusSuffix. Absent for
   *  user messages (channel sends), which carry no source and no sibling status. */
  sourceSessionId?: string
  /** User multimodal payload; agent→agent messages have none. */
  images?: Array<{ data: string; mimeType: string }>
  /** Arrival stamp (ISO) — the turn key its UI row carries (SessionMessage.stamp).
   *  Absent: stamped when the message reaches the model. */
  stamp?: string
  /** A message no person sent (a cron fire's prompt): the turn it rides skips
   *  the pre-compact evo hook — see AgentSession.noEvoTurn. */
  noEvo?: boolean
}

/** The latest turn of one runSession run, refreshed before every turn (opening +
 *  each drained batch) — read by sendDeferredInterim in runSession's finally. */
interface RunLastTurn {
  /** What the turn answered (the opening message is wrapped as a source-less entry). */
  batch: QueuedMessage[]
  /** The turn answered a party this session owes a report (interimDoor) while a
   *  child was ALREADY running at turn start — asked while waiting on its
   *  subtree. Turn start, not end: the dispatch turn starts its child mid-turn
   *  and owes the final report, not an interim. The child lookup runs only past
   *  the door, so local chat, child reports, goal rounds and continue_task kicks
   *  — nearly every turn — never touch the db for it. */
  waitingOnChildren: boolean
}

interface AgentSession {
  id: string
  parentId: string | null
  agentId: string
  /** Display name (agent.yaml `name`, e.g. "Producer") — distinct from
   *  `agentId` which is the folder/slot id (e.g. "default"). Used wherever
   *  agentName is persisted so it reflects the real agent, not the slot. */
  agentName: string
  agent: ModelRuntime
  description: string
  /** All assistant text from the latest turn (mid-turn filler + wrap-up),
   *  reset per turn. Fed to get_session_output and persisted to disk. */
  output: string
  /** ISO time of the latest text / tool_call / tool_result event of the current turn — "when did this session last do anything". Reset per turn alongside output; null until the turn's first event. Surfaced by get_session_output as last_activity_at. */
  lastActivityAt: string | null
  /** True once the current model call delivered a text/thinking delta — the
   *  whole `text` / `thinking` events that follow are stamped `streamed` so UI
   *  consumers don't render the reply twice. Reset on `usage` (end of call)
   *  and on a failed call (the retry re-streams). */
  streamedThisCall: boolean
  /** The text the current model call streamed so far (its `text_delta`s) —
   *  agent-loop's copy is a local, out of reach here. Reset the moment the
   *  call's assistant turn lands in the history (run()'s onAssistantLanded),
   *  and with streamedThisCall. Read when the call is lost without an assistant turn:
   *  an error that ends the turn (landed + ERROR_REPLY_MARKER) and a server
   *  shutdown mid-stream (landForShutdown). */
  callStreamText: string
  /** Only the wrap-up reply (event.final) from the latest turn — the text the
   *  model produced when it was done and stopped calling tools. Fed to the
   *  auto-report to the parent so the parent gets the summary, not the
   *  mid-turn "let me check X" filler. Reset per turn alongside output. */
  finalOutput: string
  /** Set when the latest turn was terminated by an unrecoverable error (retry
   *  budget exhausted, account-level failure, or a model refusal stop) — holds the error text. Reset
   *  per turn alongside output. tryReportToParent reads it to mark the
   *  auto-report as an abnormal termination, so the parent LLM can tell
   *  partial/empty output from a completed wrap-up. */
  turnError: string | null
  /** classifyModelError kind of `turnError`, set / reset alongside it (null
   *  exactly when turnError is). `'account'` (401/402/403, bad key, no
   *  balance) swaps the parent / relay report's "resume it" hint for "fix the
   *  model config first" — a re-dispatch would fail the same way. `'refusal'`
   *  (set by the `stop` handler, not classifyModelError) swaps it for "start a
   *  new session with a clean brief". */
  turnErrorKind: ModelErrorKind | null
  promise: Promise<string> | null
  abortController: AbortController | null
  messageQueue: QueuedMessage[]
  /** Per-agent context limits from agent.yaml (fallback to global config) */
  contextConfig: { maxTokens: number; compressAt: number }
  // ── Phase 2 additions ──
  /** Model ID resolved at agent creation */
  currentModelId: string
  /** Loop detection: recent tool calls with input hash */
  toolCallLog: Array<{ name: string; inputHash: string }>
  /** Loop detection: input hashes already warned about this turn — warn once, not on every repeat */
  warnedToolHashes: Set<string>
  /** Turn start timestamp — used for AbortSignal timing */
  turnStartTime: number
  /** Soft-interrupt flag — the turn unwinds at the next batch boundary (beforeCallModel) */
  interruptRequested: boolean
  /** Set by the built-in continue_task tool: after this turn ends, drainQueue
   *  pushes a synthetic resume message and runs one more turn. One-turn lifetime
   *  — reset at the top of every drained batch (see drainQueue). */
  selfKick: boolean
  /** True iff the current turn was started by drainQueue after an interrupt
   *  (snapshot of interruptRequested before the per-batch reset). continue_task
   *  is a no-op unless this is set — so kicks ≤ interrupts. */
  resumedAfterInterrupt: boolean
  /** Compact lifecycle */
  isCompacting: boolean
  compactAbortController: AbortController | null
  /** True when a compact (auto or manual) ran during the current turn. The
   *  pre-compact evo hook used to fire from inside `selfCompactSession()`,
   *  but that meant a single turn that compacted multiple times (mid-turn
   *  auto-compact) would enqueue multiple evo runs. We now defer the
   *  enqueue: each compact just sets this flag, and `runSession`'s finally
   *  block enqueues exactly one evo run per turn that compacted at least
   *  once. Manual `/compact` enqueues directly (no surrounding turn).
   *  THIS FLAG IS PER-SESSION — never share / hoist to module scope. */
  compactedThisTurn: boolean
  /** The current turn carries a `noEvo` message (opening or any message of
   *  its drained batch, whoever else sent the rest; also set the moment one
   *  queues into the live turn): its compaction enqueues no evo run. Set per
   *  turn start (setTurnNoEvo, mirrored into the run ledger so the turn a
   *  restart resumes keeps it), cleared when the run ends — a manual
   *  /compact between runs is the user's. */
  noEvoTurn: boolean
  /** Queue entries a Stop folded while a compact was in flight. selfCompactSession
   *  resets agent.messages (rollback / rebuild) when it unwinds, which would
   *  erase a fold landed mid-run — it lands these right after instead. */
  foldAfterCompact: QueuedMessage[] | null
  /** Full system prompt (for context event) */
  systemPrompt: string
  /** Thinking effort level (off/low/medium/high/xhigh/max) */
  thinkingEffort: string
  meta: AgentMeta
  /** Absolute working directory at runtime (null = project root). Stored as relative path in DB. */
  workingDir: string | null
  /** Access level for this session — 'readonly' drops write/shell/web tools and confines reads to workspace. `null` = full. */
  accessLevel: 'readonly' | 'workspace' | null
  /** Whether the model supports vision (image input) */
  supportsImage: boolean
  /** Last reported context token count (totalTokens + cacheRead + cacheWrite), used for auto-compact threshold */
  lastContextTokens: number
  /** todoReminderFor at build time: a turn that wakes this session reads its
   *  `.halo/todo/` folder (todoNote). False = the folder is never read. */
  todoReminder: boolean
  /** playbookNoteFor at build time: a message to this session may carry the
   *  workspace's playbook list (playbookNote). */
  playbookIndex: boolean
}

export interface SessionInfo {
  id: string
  parentId: string | null
  agentId: string
  agentName: string
  description: string
  status: 'running' | 'idle' | 'stopped'
  /** Persisted access level for this session — used by skill-command's
   *  permission gate. `null` means "no gate" (CLI / pre-channel sessions). */
  accessLevel: 'readonly' | 'workspace' | 'full' | null
  /** Persisted working dir, workspace-relative (null = the workspace root). */
  workingDir: string | null
  /** Goal-mode back-pointer: non-null while this session is the bound worker
   *  of an active goal (see goal-mode.ts). Surfaced so session lists can
   *  badge goal-bound sessions. */
  goalSessionId: string | null
  createdAt: number
  updatedAt: number
  stoppedAt: number | null
  archivedAt: number | null
  /** List-visible metadata — the row is its only home (session files carry
   *  none), so listing never opens a file. `exchangeCount === null` means a
   *  row from before 2.0 — the list route then probes the UI log once, which
   *  migrates a 1.x session and back-fills the row (see routes/sessions.ts). */
  title: string | null
  exchangeCount: number | null
  contextTokens: number | null
  totalOutputTokens: number | null
}

/** Hierarchical view of a session and its descendants. */
export interface SessionTreeNode {
  id: string
  agentName: string
  description: string
  status: 'running' | 'idle' | 'stopped'
  /** Archived is orthogonal to status (an archived session is usually also
   *  stopped) — kept as a separate flag so the navigator can show both. */
  archived: boolean
  createdAt: number
  children: SessionTreeNode[]
}

/** Unified per-session snapshot exposed to frontend clients. */
export interface SessionView {
  messages: SessionMessage[]
  contextTokens: number
  outputTokens: number
  isRunning: boolean
  maxContextTokens: number
}

/**
 * Surface that `session-tools.ts` needs from SessionManager. Splitting this
 * out as a structural type lets the tools sit in their own file without
 * importing the SessionManager class type directly (avoids tightening the
 * coupling further). Anything new the tools need from the manager goes here
 * first — keeps the contract explicit.
 */
export interface SessionManagerInternals {
  workspaceRoot: string
  /** In-memory active sessions, keyed by hierarchical session id. */
  sessions: { get(id: string): { agentId: string; accessLevel: 'readonly' | 'workspace' | null } | undefined }
  getDb(): HaloDb
  getSessionById(sessionId: string): SessionInfo | null
  listSessions(opts?: {
    parentId?: string | null
    prefix?: string
    /** When true, exclude sub-agent sessions (parent_id IS NULL). Used by
     *  channel `/list` / `/switch` to show only the user's own root
     *  conversations. */
    rootOnly?: boolean
    includeArchived?: boolean
    descriptions?: readonly string[]
    limit?: number
    cursor?: number
  }): { sessions: SessionInfo[]; nextCursor: number | null }
  listDescendants(rootIds: string[], opts?: { includeArchived?: boolean }): SessionInfo[]
  listDescendantIds(rootId: string): string[]
  findLatestByPrefix(prefix: string, opts?: { descriptions?: readonly string[] }): SessionInfo | null
  resolveWorkingDir(input: string): Promise<string>
  emitEvent(sessionId: string, event: AgentSessionEvent): void
  createSession(
    agentId: string,
    parentId: string | null,
    description: string,
    agentName?: string,
    explicitId?: string,
    workingDir?: string | null,
    accessLevel?: 'readonly' | 'workspace' | null,
    title?: string,
  ): Promise<string>
  runSession(sessionId: string, message: string | ContentBlock[], stamp?: string, noEvo?: boolean): Promise<string>
  querySession(targetSessionId: string, callerSessionId: string, message: string, interrupt?: boolean): Promise<string>
  interruptSession(sessionId: string): void
  /** continue_task tool backend — see drainQueue. */
  requestSelfKick(sessionId: string): 'set' | 'not_interrupted' | 'no_turn'
  stopSession(sessionId: string): Promise<void>
  archiveSessionTree(sessionId: string): Promise<number>
  getSessionOutput(sessionId: string): string
}

/** Generate session ID */
function generateSessionId(): string {
  const ts = Date.now().toString(36)
  const rand = Math.random().toString(36).slice(2, 8)
  return `sid_${ts}_${rand}`
}

/** Who a turn that answered `batch` owes an interim report: a sub-agent its
 *  parent (the parent's query_session), a root its relay caller (a relay-prefixed
 *  channel message). null otherwise — local chat, a child's report, a goal round
 *  (G's messages carry neither mark), the continue_task kick. Pure: the recipient
 *  pick for sendInterimReport, and the gate in front of the turn-start child
 *  lookup (RunLastTurn.waitingOnChildren). */
function interimDoor(parentId: string | null, batch: QueuedMessage[]): 'parent' | 'relay' | null {
  if (parentId !== null) return batch.some((q) => q.sourceSessionId === parentId) ? 'parent' : null
  // includes, not startsWith: an `@scope` marker prepends INSTRUCTIONS blocks.
  // An inbound A2A message is the same door (relay.ts routes on reply_to's kind).
  return batch.some((q) => q.sourceSessionId === undefined && (q.text.includes(RELAY_CHANNEL_PREFIX) || q.text.includes(A2A_CHANNEL_PREFIX))) ? 'relay' : null
}

// ── SessionManager ──────────────────────────────────────────────────

export class SessionManager implements SessionManagerInternals {
  // The fields below are marked `internal:` because they're consumed by
  // helpers in this directory (session-tools.ts). Treat them as
  // package-private — never reach in from outside `agents/`.

  /** Only holds sessions with ACTIVE agent instances (running or just loaded) */
  /** @internal */
  sessions: Map<string, AgentSession> = new Map()
  /** Per-session lock promises — prevents concurrent initialization */
  private locks: Map<string, Promise<void>> = new Map()
  workspaceRoot: string
  private db: HaloDb
  /** UI log state + event routing for every session in this workspace. Carved
   *  out of this class (see SessionUIStore); constructed with `this` as host so
   *  it can read back db / workspaceRoot / sessions / the tombstone check. */
  private readonly uiStore: SessionUIStore
  /** Read-only session metadata queries + row→SessionInfo projection. Carved
   *  out of this class (see SessionQueryStore); reads db + the in-memory map
   *  (status only) through `this` as host. */
  private readonly queryStore: SessionQueryStore
  /** Agent construction pipeline (agent.yaml → ModelRuntime + system prompt +
   *  tools + /context metadata). Carved out (see SessionAgentBuilder); reads
   *  workspaceRoot / db / createSessionTools through `this` as host. */
  private readonly agentBuilder: SessionAgentBuilder
  /** Skill-backed slash-command permission resolver. Carved out (see
   *  SessionSkillCommands); pure reads over db + workspace files. */
  private readonly skillCommands: SessionSkillCommands
  /** rawMessages disk persistence (save/load agent state). Carved out (see
   *  SessionStateStore); reads workspaceRoot + the delete tombstone via host. */
  private readonly stateStore: SessionStateStore
  /**
   * Tombstones: ids of sessions deleted during this process's lifetime. After
   * deletion any in-flight log write for these ids must be skipped,
   * otherwise a pending debouncedPersist or background WS save resurrects the
   * file we just removed. Entries are dropped after `TOMBSTONE_TTL_MS` (well
   * past the 500ms persist debounce + any WS save), so the Set stays bounded
   * on a long-running process that deletes many sessions.
   */
  private deletedSessionIds: Set<string> = new Set()
  /** landForShutdown's marked copy of each session's half-streamed reply. */
  private shutdownPartials = new WeakMap<AgentSession, { text: string; msg: AnthropicMessage }>()
  /** Per root: the full to-do list todoNote last attached, so an unchanged one
   *  shrinks to a line. Dropped when the model may no longer see it — a
   *  compaction replaced the history, the exchange was deleted. Memory only: a
   *  restart sends the full list again. */
  private todoReminders = new Map<string, string>()
  /** Per root: when todoNote last attached the longest-untouched items — at
   *  most once per TODO_STALE_INTERVAL_MS, whatever happens to the list or the
   *  history (so not in forgetNotes). Memory only: a restart may repeat them. */
  private todoStaleAt = new Map<string, number>()
  /** Per session (sub-sessions too): hash of the playbook list playbookNote
   *  last attached — sent again only when it changed. Dropped with
   *  todoReminders (forgetNotes). A hash: every sub-session and stateless
   *  cron fire leaves an entry. */
  private playbookNotes = new Map<string, string>()
  /** How long a tombstone guards against a racing background save before it's
   *  swept. Must exceed the persist debounce (500ms) with comfortable margin. */
  private static readonly TOMBSTONE_TTL_MS = 60_000
  /** Run-ledger writes (`~/.halo/global/runs.db`, see run-ledger.ts) are
   *  server-only: `reconcileOrphansOnBoot` is exactly the "I am the long-lived
   *  server process" flag (CLI/TUI/evo-wrapper never pass it), so it doubles
   *  as the ledger switch. Off → insert/delete are no-ops. */
  private readonly ledgerEnabled: boolean
  isSessionDeleted(sessionId: string): boolean {
    return this.deletedSessionIds.has(sessionId)
  }

  /** The db holding a session's row: this workspace's, or — for internal
   *  agents (`__*__`), whose files live under
   *  `~/.halo/global/internal-sessions/` — the global db next to them, so a
   *  user workspace never carries platform-tooling rows. */
  metaDb(agentId: string): HaloDb {
    return sessionMetaDb(this.db, agentId)
  }

  /**
   * Single entry point for writing a session's UI log to disk.
   *
   * All UI-log persistence routes through here so the tombstone check
   * (`deletedSessionIds`) is honoured uniformly. WS handler, background
   * save closures, and SessionUIStore's own persists all delegate here
   * instead of writing the log directly. That keeps the invariant simple:
   *
   *   "If a session id has been deleted, no further writes for that id
   *    will ever land on disk."
   *
   * Without this single entry point, racing background saves could
   * resurrect a freshly-deleted file (this is the bug we hit when the
   * delete UI showed rows reappearing).
   *
   * It is also where the write's metadata lands in the session's db row — the
   * row is the only home of title / exchange count / token counts (the log
   * files carry none). updateSessionMeta skips no-op updates, so the 500ms
   * mid-turn persists don't churn the row.
   */
  persistUILog(
    sessionId: string, agentId: string, rows: SessionMessage[], inflight: SessionMessage | null,
    meta: UILogMeta, opts?: { archive?: boolean },
  ): number | null {
    if (this.deletedSessionIds.has(sessionId)) return null
    const res = saveUILog(sessionId, agentId, this.workspaceRoot, rows, inflight, { rewrite: opts?.archive })
    if (!res) return null
    if (res.foreign) this.rewriteRawLog(sessionId)
    updateSessionMeta(this.metaDb(agentId), sessionId, {
      titleIfUnset: deriveSessionTitle(rows, meta),
      // The archive commit moves rows out of the file; the exchange count is
      // the session's lifetime count and stays.
      exchangeDelta: opts?.archive ? 0 : res.userDelta,
      contextTokens: meta.contextTokens,
      totalOutputTokens: meta.totalOutputTokens,
    })
    return res.size
  }

  constructor(workspaceRoot: string, opts?: { reconcileOrphansOnBoot?: boolean }) {
    this.workspaceRoot = workspaceRoot
    const haloDir = path.join(workspaceRoot, '.halo')
    this.db = createDb(haloDir)
    this.uiStore = new SessionUIStore(this)
    this.queryStore = new SessionQueryStore(this)
    this.agentBuilder = new SessionAgentBuilder(this)
    this.skillCommands = new SessionSkillCommands(this)
    this.stateStore = new SessionStateStore(this)
    this.ledgerEnabled = opts?.reconcileOrphansOnBoot === true
    // Only the long-lived server process (which owns this workspace's runtime
    // and holds server.lock) passes this. CLI/TUI/channel-subprocess/evo-wrapper
    // share the same db while the server may be actively running sessions — they
    // must NOT reconcile, or they'd mark the server's live sub-agents stopped.
    //
    // server.lock alone is NOT sufficient: two servers with different
    // HALO_HOME (prod + dev) each hold their own server.lock yet can share
    // one workspace — the incident where a dev server's first getOrCreate
    // batch-stopped the prod server's live sub-sessions. So the reconcile is
    // additionally gated on claiming `<workspace>/.halo/runtime.lock` (pid
    // marker + liveness probe — see workspace-runtime-lock.ts for the full
    // protocol + race analysis). Not claimed → skip: prefer missing a
    // crash-orphan cleanup over stopping another process's live sessions.
    if (opts?.reconcileOrphansOnBoot) {
      if (claimWorkspaceRuntime(workspaceRoot)) {
        this.reconcileOrphansOnBoot()
        // Goal mode: nudge goal sessions that were mid-loop when the process
        // died — same ownership gate as the reconcile (db is the truth).
        sweepActiveGoals(this)
        // Run ledger: nudge plain root sessions that were mid-run when the
        // process died (their sub-agents were just reconciled stopped above).
        sweepInterruptedRuns(this)
      } else {
        console.warn(`[SessionManager] Boot reconcile skipped for ${workspaceRoot}: workspace runtime is owned by another live process (.halo/runtime.lock)`)
      }
    }
  }

  /**
   * Mark crash-orphaned sub-sessions as stopped. Called once when the owning
   * server process first builds this workspace's SessionManager.
   *
   * Rationale: a sub-session whose process was killed mid-run never got its
   * `stoppedAt` written, so it stays `stoppedAt IS NULL` forever — which (1)
   * displays as a false "running" and (2) permanently blocks its parent's
   * auto-report bubbling (`tryReportToParent` sees a "live" child that will
   * never report back). At the moment the server first touches a workspace,
   * nothing of that workspace is running in THIS process yet, so any non-root,
   * non-stopped, non-archived session is necessarily such an orphan. Only
   * sub-sessions are reconciled — a root session legitimately sits at
   * `stoppedAt IS NULL` (idle but resumable). If an orphan is later revived via
   * query_session, that path clears `stoppedAt` again, so this never traps a
   * session permanently.
   */
  private reconcileOrphansOnBoot(): void {
    try {
      const res = this.db.update(agentSessions)
        .set({ stoppedAt: Date.now() })
        .where(and(
          isNotNull(agentSessions.parentId),
          isNull(agentSessions.stoppedAt),
          isNull(agentSessions.archivedAt),
        ))
        .run()
      if (res.changes > 0) {
        console.debug(`[SessionManager] Boot reconcile (${this.workspaceRoot}): marked ${res.changes} orphaned sub-session(s) stopped`)
      }
    } catch (err) {
      console.error(`[SessionManager] Boot reconcile failed for ${this.workspaceRoot}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }


  getWorkspaceRoot(): string {
    return this.workspaceRoot
  }

  getDb(): HaloDb {
    return this.db
  }

  // ── Event routing + UI log (delegated to SessionUIStore) ────────────
  // These stay as thin pass-throughs so the 30+ external call sites (ws,
  // channels, cli, session-tools, skill-command) keep calling the manager.

  /** Store global event handler (backward compat — Phase 2 only) */
  setEventHandler(handler: (event: AgentSessionEvent) => void): void {
    this.uiStore.setEventHandler(handler)
  }

  registerEventListener(rootSessionId: string, handler: (event: AgentSessionEvent, state: UIState, turnId: string) => void): () => void {
    return this.uiStore.registerEventListener(rootSessionId, handler)
  }

  unregisterEventListener(rootSessionId: string): void {
    this.uiStore.unregisterEventListener(rootSessionId)
  }

  /** Find root session ID — O(1) via `>` separator in hierarchical session IDs */
  private findRootSessionId(sessionId: string): string {
    return sessionId.split('>')[0]
  }

  /** @internal */
  emitEvent(sessionId: string, event: AgentSessionEvent): void {
    this.uiStore.emitEvent(sessionId, event)
  }


  // ── Per-session lock ────────────────────────────────────────────────

  private async withLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    while (this.locks.has(sessionId)) {
      try { await this.locks.get(sessionId) } catch { /* ignore */ }
    }
    let release!: () => void
    const lock = new Promise<void>((r) => { release = r })
    this.locks.set(sessionId, lock)
    try {
      return await fn()
    } finally {
      this.locks.delete(sessionId)
      release()
    }
  }

  // ── Agent state persistence (delegated to SessionStateStore) ────────

  /** Directory for agent session files. Kept as a thin pass-through because
   *  getSessionTitle / getSessionOutput resolve session file paths too. */
  private sessionDir(agentId: string): string {
    return this.stateStore.sessionDir(agentId)
  }

  /** Persist agent.messages + the row (SessionStateStore). The two log files
   *  stay a pair: when the raw write replaced another process's write, the
   *  UI log is rewritten whole from memory in the same save — persistUILog
   *  does the reverse (rewriteRawLog). */
  private saveAgentState(session: AgentSession, opts?: { throttle?: boolean }): void {
    if (this.stateStore.saveAgentState(session, opts)) this.uiStore.rewriteLog(session.id)
  }

  /** persistUILog's half of the pairing: its UI write replaced another
   *  process's write, so the raw log is rewritten whole from memory now.
   *  Nothing to write from when the session isn't in memory. Mid-compact the
   *  live history carries the summarize instruction (see landForShutdown):
   *  only the baseline is dropped, and the post-compact save — a full
   *  rewrite — lands it. */
  private rewriteRawLog(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (!session) return
    forgetRawLogCache(rawLogPath(this.sessionDir(session.agentId), fileSegment(sessionId)))
    if (!session.isCompacting) this.stateStore.saveAgentState(session)
  }

  /** Load agent.messages from the delegated log file's rawMessages field */
  private loadAgentState(sessionId: string, agentId: string): unknown[] {
    return this.stateStore.loadAgentState(sessionId, agentId)
  }

  // ── Session tools ──────────────────────────────────────────────────

  /**
   * Resolve a working directory argument against the workspace root.
   * Accepts absolute paths or workspace-relative paths. Throws if the resolved path
   * is outside the workspace or does not exist.
   */
  /** @internal */
  async resolveWorkingDir(input: string): Promise<string> {
    return resolveWorkingDirIn(this.workspaceRoot, input)
  }

  /** Re-point a root session's persisted working_dir — `halo cli --dir` on a
   *  resumed session. `workingDir` is absolute (from resolveWorkingDir) or null
   *  = the workspace root. Returns the stored workspace-relative value before /
   *  after, or null when it's already the target (no write). The row is the
   *  truth: an idle in-memory copy is released so the next ensureSession
   *  rebuilds the prompt with the new dir; a running one refuses. */
  setWorkingDir(sessionId: string, workingDir: string | null): { from: string | null; to: string | null } | null {
    const row = this.db.select({ workingDir: agentSessions.workingDir }).from(agentSessions)
      .where(eq(agentSessions.id, sessionId)).get()
    const to = (workingDir && path.relative(this.workspaceRoot, workingDir)) || null
    // No row = an internal-agent session (lives outside the workspace db):
    // always at the root, so only a real folder is an error.
    if (!row) {
      if (to === null) return null
      throw new Error(`Session ${sessionId} has no workspace row; it can't take a working dir`)
    }
    const from = row.workingDir || null
    if (from === to) return null
    const inMem = this.sessions.get(sessionId)
    if (inMem?.promise) throw new Error(`Session ${sessionId} is running; its working dir can't change mid-turn`)
    if (inMem) this.releaseSession(sessionId)
    this.db.update(agentSessions).set({ workingDir: to }).where(eq(agentSessions.id, sessionId)).run()
    return { from, to }
  }

  /**
   * Build the session-management tools (start_session / query_session / etc.)
   * for the given parent session. Pure delegation — see `session-tools.ts`.
   */
  createSessionTools(sessionId: string): ToolDef[] {
    return buildSessionTools(this, sessionId)
  }

  /** Built-in continue_task tool (every agent, no yaml opt-in) — see
   *  session-agent-builder / requestSelfKick / drainQueue. */
  createContinueTaskTool(sessionId: string): ToolDef {
    return buildContinueTaskTool(this, sessionId)
  }

  /** Goal-mode tool set — injected only for the `goal` agent (see
   *  session-agent-builder / goal-mode.ts). */
  createGoalTools(sessionId: string): ToolDef[] {
    return buildGoalTools(this, sessionId)
  }

  /** Relay tool set — opt-in via agent.yaml `tools:` for full-access agents
   *  (see session-agent-builder / relay.ts). */
  createRelayTools(sessionId: string): ToolDef[] {
    return buildRelayTools(this, sessionId)
  }

  // ── Agent instance building (delegated to SessionAgentBuilder) ──────
  // The construction pipeline (agent.yaml → ModelRuntime + system prompt +
  // tools + /context metadata) lives in SessionAgentBuilder. createSession /
  // ensureSession / the rerun paths call through this one method.

  private buildAgentInstance(
    agentId: string,
    sessionId: string,
    parentId?: string | null,
    workingDir?: string,
    accessLevel: 'readonly' | 'workspace' | null = null,
  ): Promise<BuiltAgent> {
    return this.agentBuilder.buildAgentInstance(agentId, sessionId, parentId, workingDir, accessLevel)
  }

  // ── Session lifecycle ───────────────────────────────────────────────

  /** Create default AgentSession fields */
  private createAgentSession(
    id: string, parentId: string | null, agentId: string, agentName: string, agent: ModelRuntime,
    description: string, contextConfig: { maxTokens: number; compressAt: number },
    modelId: string, systemPrompt: string, thinkingEffort: string = 'off',
    workingDir: string | null = null,
    accessLevel: 'readonly' | 'workspace' | null = null,
    meta?: AgentMeta,
    imageOverride?: boolean,
  ): AgentSession {
    return {
      id, parentId, agentId, agentName, agent, description,
      output: '',
      lastActivityAt: null,
      streamedThisCall: false,
      callStreamText: '',
      finalOutput: '',
      turnError: null,
      turnErrorKind: null,
      promise: null,
      abortController: null,
      messageQueue: [],
      contextConfig,
      currentModelId: modelId,
      toolCallLog: [],
      warnedToolHashes: new Set(),
      turnStartTime: 0,
      interruptRequested: false,
      selfKick: false,
      resumedAfterInterrupt: false,
      isCompacting: false,
      compactAbortController: null,
      compactedThisTurn: false,
      noEvoTurn: false,
      foldAfterCompact: null,
      systemPrompt,
      thinkingEffort,
      workingDir,
      accessLevel,
      supportsImage: modelSupportsImage(modelId, imageOverride),
      lastContextTokens: 0,
      meta: meta ?? { toolNames: [], skillNames: [], mdFiles: [] },
      todoReminder: false,
      playbookIndex: playbookNoteFor(agentId, meta?.toolNames ?? []),
    }
  }

  /**
   * Ensure a session has an active agent instance.
   * If not in memory, acquires a per-session lock, loads from disk, rebuilds agent.
   */
  private async ensureSession(sessionId: string): Promise<AgentSession> {
    const existing = this.sessions.get(sessionId)
    if (existing) {
      console.debug(`[SessionManager] ensureSession ${sessionId} — already in memory (agent: ${existing.agentId})`)
      return existing
    }
    console.debug(`[SessionManager] ensureSession ${sessionId} — not in memory, restoring from disk`)

    return this.withLock(sessionId, async () => {
      const afterLock = this.sessions.get(sessionId)
      if (afterLock) return afterLock

      const rows = this.db
        .select()
        .from(agentSessions)
        .where(eq(agentSessions.id, sessionId))
        .all()
      let meta:
        | typeof rows[number]
        | { id: string; parentId: string | null; agentId: string; agentName: string | null; description: string | null; workingDir: string | null; accessLevel: string | null; archivedAt: number | null }
      if (rows.length === 0) {
        // Internal-agent sessions (evo / score / apply) keep their row in the
        // global internal-sessions db, next to their files under
        // `~/.halo/global/internal-sessions/` — the workspace they ran in (an
        // evo sandbox) may be gone. Look there before giving up.
        const internal = internalSessionsDb().select().from(agentSessions)
          .where(eq(agentSessions.id, sessionId)).get()
        if (!internal) throw new Error(`Session ${sessionId} not found in database`)
        meta = {
          id: sessionId,
          parentId: null,
          agentId: internal.agentId,
          agentName: internal.agentName || internal.agentId,
          description: internal.description || internal.title || null,
          workingDir: null,
          accessLevel: null,
          archivedAt: null,
        }
      } else {
        meta = rows[0]
      }
      if (meta.archivedAt) throw new Error(`Session ${sessionId} is archived and cannot be resumed`)

      const restoredAccessLevel = meta.accessLevel === 'readonly' ? 'readonly' : meta.accessLevel === 'workspace' ? 'workspace' : null
      const restoredWorkingDir = meta.workingDir ? path.resolve(this.workspaceRoot, meta.workingDir) : undefined
      const { agent, yamlConfig: resumedYaml, contextConfig, modelId, systemPrompt, thinkingEffort, meta: agentMeta, skillIds } = await this.buildAgentInstance(meta.agentId, sessionId, meta.parentId, restoredWorkingDir, restoredAccessLevel)

      // Raw is read from disk below; a cached root UIState must not be older
      // (reloadIfWrittenElsewhere — the UI half: the root isn't in memory).
      if (sessionId === this.findRootSessionId(sessionId)) this.reloadIfWrittenElsewhere(sessionId)
      const savedMessages = this.loadAgentState(sessionId, meta.agentId)
      if (savedMessages.length > 0) {
        agent.messages = savedMessages as typeof agent.messages
      }

      const resumedImageOverride = (resumedYaml?.model as Record<string, unknown> | undefined)?.image as boolean | undefined
      // Prefer the persisted display name; fall back to the live yaml `name`
      // (covers rows written before this field carried the real name), then id.
      const resumedAgentName = meta.agentName ?? resumedYaml?.name ?? meta.agentId
      const session = this.createAgentSession(
        sessionId, meta.parentId, meta.agentId, resumedAgentName, agent,
        meta.description ?? '', contextConfig, modelId, systemPrompt, thinkingEffort,
        restoredWorkingDir ?? null,
        restoredAccessLevel,
        agentMeta,
        resumedImageOverride,
      )
      session.todoReminder = todoReminderFor(sessionId, meta.parentId, rows[0]?.createdAt ?? 0, skillIds)
      this.sessions.set(sessionId, session)

      // Re-emit context if the on-disk log lost it (old sessions before the
      // save-order fix, or sessions compacted before context was preserved).
      // Without this the UI shows no Prompt button for resumed sessions.
      const rootId = this.findRootSessionId(sessionId)
      let state: ReturnType<SessionUIStore['ensureUIState']>
      try {
        state = this.uiStore.ensureUIState(rootId)
      } catch (err) {
        // The root's 1.x conversion failed (sub restored on its own): don't
        // leave a session in memory whose every event would throw.
        this.sessions.delete(sessionId)
        throw err
      }
      const hasContext = state.messageLog.some((m) => m.type === 'context' && m.agentName === (meta.agentName ?? meta.agentId))
      if (!hasContext) {
        this.emitEvent(sessionId, {
          type: 'context',
          agentId: meta.agentId,
          agentName: meta.agentName ?? meta.agentId,
          systemPrompt,
          taskId: meta.parentId ? sessionId : undefined,
        })
      }

      console.debug(`[SessionManager] Restored session ${sessionId} (agent: ${meta.agentId}, ${savedMessages.length} messages, workingDir: ${restoredWorkingDir ?? 'project root'})`)
      return session
    })
  }

  /**
   * Save everything we know about this session and drop it from memory.
   *
   * Two persistence streams need to land before we can claim release is
   * complete:
   *   1. **rawMessages** — what the model actually saw (api-shaped messages).
   *      Written by `saveAgentState` from `session.agent.messages`.
   *   2. **UI log** — what the UI replays (events, tool calls, usage). Written
   *      incrementally by `reduceIntoUIState` via the debounced persist
   *      timer. If a session is released between debounce trigger and fire,
   *      that batch would be lost without the explicit flush below.
   *
   * Without flushing the pending UIState, an interrupted run leaves the file
   * with stale `messages` and fresh `rawMessages`, so reload-from-disk and
   * agent-resume disagree.
   */
  private releaseSession(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (!session) return
    this.uiStore.flushSession(sessionId)
    this.saveAgentState(session)
    this.stateStore.forgetRowWrites(sessionId)
    // The raw writer baseline leaves with the history it describes: only an
    // in-memory session is ever checked or written against it, and
    // ensureSession's loadAgentState re-primes it on the next load.
    forgetRawLogCache(rawLogPath(this.sessionDir(session.agentId), fileSegment(sessionId)))
    this.sessions.delete(sessionId)
    console.debug(`[SessionManager] Released session ${sessionId}`)
    // Deliberately NOT dropping the root's UIState here. Turn end is the wrong
    // eviction point for the hot case: a session the admin has open (or a
    // channel chat mid-conversation) would pay a full-file disk rehydrate on
    // its very next message, every turn. And for the fire-and-forget pattern
    // the root releases while its subs still run — their live buffers sit in
    // the root's UIState. Eviction is the uiStore's idle sweep (10min TTL,
    // gated on hasActiveWorkInTree), which this release makes eligible.
  }

  /**
   * Create a new session. Inserts metadata into SQLite, builds agent, stores in-memory.
   * @param explicitId - Optional explicit session ID (for unifying frontend sessionId with agent sessionId)
   */
  async createSession(
    agentId: string,
    parentId: string | null,
    description: string,
    agentName?: string,
    explicitId?: string,
    workingDir?: string | null,
    accessLevel: 'readonly' | 'workspace' | null = null,
    title?: string,
  ): Promise<string> {
    // Gate only new sessions; restoring existing goals must keep working.
    if (agentId === GOAL_AGENT_ID && !config.goalModeEnabled) throw new Error('Goal mode is disabled.')

    const segment = generateSessionId()
    const sessionId = explicitId ?? (parentId ? `${parentId}>${segment}` : segment)
    const now = Date.now()

    const { agent, yamlConfig: createdYaml, contextConfig, modelId, systemPrompt, thinkingEffort, meta, skillIds } = await this.buildAgentInstance(agentId, sessionId, parentId, workingDir ?? undefined, accessLevel)

    // Resolve the display name once: an explicit caller-provided name wins
    // (sub-agents pass the yaml name already), else the agent.yaml `name`
    // (so a `default`-slot agent renamed to e.g. "Producer" shows that, not
    // the slot id), else the id as last resort.
    const resolvedAgentName = agentName ?? createdYaml?.name ?? agentId

    const row = {
      id: sessionId,
      parentId,
      agentId,
      agentName: resolvedAgentName,
      description,
      workingDir: workingDir ? path.relative(this.workspaceRoot, workingDir) : null,
      accessLevel,
      createdAt: now,
      updatedAt: now,
      // Caller-provided title lands in the row up front; the UI-log writes
      // only derive one while the row has none (sticky). 0, not null: null
      // marks a row from before 2.0 whose counts still sit in a 1.x file.
      title: title || null,
      exchangeCount: 0,
    }
    this.db.insert(agentSessions).values(row).run()
    // Internal agents: also the global row — the home of their metadata and
    // what a later restore from another workspace finds (see ensureSession).
    // The workspace row stays for this process's lifecycle updates, as in 1.x.
    if (isInternalAgent(agentId)) internalSessionsDb().insert(agentSessions).values(row).onConflictDoNothing().run()

    const createdImageOverride = (createdYaml?.model as Record<string, unknown> | undefined)?.image as boolean | undefined
    const session = this.createAgentSession(
      sessionId, parentId, agentId, resolvedAgentName, agent,
      description, contextConfig, modelId, systemPrompt, thinkingEffort,
      workingDir ?? null,
      accessLevel,
      meta,
      createdImageOverride,
    )
    session.todoReminder = todoReminderFor(sessionId, parentId, now, skillIds)
    this.sessions.set(sessionId, session)

    // Emit context event on creation (system prompt for debug viewing)
    this.emitEvent(sessionId, { type: 'context', agentId, agentName: resolvedAgentName, systemPrompt, taskId: parentId ? sessionId : undefined })

    console.debug(`[SessionManager] Created session ${sessionId} for agent "${agentId}" (parent: ${parentId ?? 'none'}, workingDir: ${workingDir ?? 'project root'})`)

    // Push so admin session lists refresh live (a new root session created by a
    // channel / TUI / CLI / web client, not just the admin's own UI). Only root
    // sessions surface in those lists — sub-agent children would be pure noise.
    if (parentId === null) broadcast({ type: 'session:changed' })

    return sessionId
  }

  // ── Session metadata queries (delegated to SessionQueryStore) ───────
  // Thin pass-throughs so external callers (ws / channels / routes / cli /
  // session-tools / evolution) and the SessionManagerInternals contract are
  // unchanged. The store reads db + the in-memory map (status only) via `this`.

  listSessions(opts?: {
    parentId?: string | null
    prefix?: string
    rootOnly?: boolean
    includeArchived?: boolean
    descriptions?: readonly string[]
    limit?: number
    cursor?: number
  }): { sessions: SessionInfo[]; nextCursor: number | null } {
    return this.queryStore.listSessions(opts)
  }

  listDescendants(rootIds: string[], opts?: { includeArchived?: boolean }): SessionInfo[] {
    return this.queryStore.listDescendants(rootIds, opts)
  }

  listDescendantIds(rootId: string): string[] {
    return this.queryStore.listDescendantIds(rootId)
  }

  findLatestByPrefix(prefix: string, opts?: { descriptions?: readonly string[] }): SessionInfo | null {
    return this.queryStore.findLatestByPrefix(prefix, opts)
  }

  /**
   * List skill commands the given session's agent is *allowed* to invoke.
   *
   * A skill is invokable only if:
   *   1. Its SKILL.md frontmatter declares a `command:`
   *   2. The agent's yaml has it in `skills:` (whitelist)
   *   3. It hasn't been disabled in the workspace's `disabled_items` table
   *
   * This is the source of truth for both the slash-suggest popup *and* the
   * server-side permission check in `execSkillCommand` — every channel (TUI,
   * WS, WeChat, Telegram, etc.) should call this rather than rolling its own.
   *
   * Returns an empty list if the session is unknown or its agent declares no
   * skills. Builtin commands are NOT included — combine with
   * `commandRegistry.listDescriptors()` if you also want builtins.
   */
  // ── Skill-command permissions (delegated to SessionSkillCommands) ───

  async listAvailableSkillCommands(sessionId: string): Promise<CommandDescriptor[]> {
    return this.skillCommands.listAvailableSkillCommands(sessionId)
  }

  async listAvailableSkillCommandsForAgent(
    agentId: string,
    accessLevel?: 'readonly' | 'workspace' | 'full' | null,
  ): Promise<CommandDescriptor[]> {
    return this.skillCommands.listAvailableSkillCommandsForAgent(agentId, accessLevel)
  }

  /** Look up a single session by ID. */
  getSessionById(sessionId: string): SessionInfo | null {
    return this.queryStore.getSessionById(sessionId)
  }

  /**
   * Build the full session tree rooted at `rootId` (its direct + transitive
   * children). Includes archived sessions for completeness — callers that want
   * a live-only view should filter on `status` themselves.
   *
   * Returns null if `rootId` is unknown.
   */
  getSessionTree(rootId: string): SessionTreeNode | null {
    return this.queryStore.getSessionTree(rootId)
  }

  /** Title from the session's `agent_sessions.title` column (the row is its
   *  only home) — channel `/list` calls this per row, so no file reads, except
   *  once for a row that predates the columns (`exchangeCount === null`, same
   *  signal routes/sessions.ts uses): probing its UI log migrates a 1.x file,
   *  back-filling the row. */
  getSessionTitle(sessionId: string): string | null {
    const owner = this.db.select({ agentId: agentSessions.agentId })
      .from(agentSessions).where(eq(agentSessions.id, sessionId)).get()
    if (!owner) return null
    const read = () => this.metaDb(owner.agentId).select({ title: agentSessions.title, exchangeCount: agentSessions.exchangeCount })
      .from(agentSessions).where(eq(agentSessions.id, sessionId)).get()
    const row = read()
    if (row && row.exchangeCount !== null) return row.title || null
    // A failed 1.x conversion (logged by the migrator) must not break the
    // caller's whole list — this row just keeps what it has.
    try {
      if (!uiLogExists(uiLogPath(this.sessionDir(owner.agentId), fileSegment(sessionId)))) return row?.title || null
    } catch {
      return row?.title || null
    }
    return read()?.title || null
  }

  /** Get in-memory session (for direct access by handler) */
  getSession(sessionId: string): AgentSession | undefined {
    return this.sessions.get(sessionId)
  }

  /**
   * Unified session view for frontend clients.
   *
   * Returns the live UI state (in-memory, updated on every event) merged
   * with current streaming buffer and run status. If the session has been
   * released to disk (no longer active), this loads and returns the disk
   * snapshot. This is the single entry point a frontend should use to
   * populate its session view — future non-web frontends call this the
   * same way.
   *
   * Returns null if the session is not found (not yet created or already
   * deleted).
   */
  async getSessionView(sessionId: string): Promise<SessionView | null> {
    const row = this.db.select().from(agentSessions)
      .where(eq(agentSessions.id, sessionId)).get()
    if (!row) return null

    const rootId = this.findRootSessionId(sessionId)

    // A running sub-session's live log lives in its ROOT's UIState under
    // `subSessionLogs[sessionId]`, not in a UIState keyed by the sub's own id
    // (events reduce into the root — see emitEvent). `ensureUIState(sessionId)`
    // would miss it entirely and, because the root is self-driven, never
    // re-read disk — so a viewer polling this would freeze on the first
    // snapshot. Pull the sub-log directly from the root when it's there; it
    // carries in-flight stream/tool buffers, fresher than the on-disk file.
    if (rootId !== sessionId) {
      const rootState = this.uiStore.getCachedUIState(rootId)
      const subLog = rootState?.subSessionLogs.get(sessionId)
      if (subLog) {
        const contextConfig = await this.getContextConfig(sessionId)
        return {
          messages: [...createSaveSnapshot(subLog)],
          // Sub-sessions don't track their own token totals (only the root's
          // UIState carries them). Report 0 to match both persistSubSession's
          // on-disk write and the disk fall-through this call hits once the sub
          // finishes — anything else (e.g. the root's counts) would make the
          // view jump at completion. Consumers needing real numbers read the
          // root's UIState directly.
          contextTokens: 0,
          outputTokens: 0,
          isRunning: this.isSessionRunning(sessionId),
          maxContextTokens: contextConfig.maxTokens,
        }
      }
    }

    // Viewing a session this process doesn't drive (e.g. a stopped sub-agent,
    // or a session updated by another client) must reflect what's on disk, not
    // a stale UIState cached from a previous view. ensureUIState returns the
    // cached object verbatim if present and never re-reads disk, so a second
    // view of an evolving session would otherwise show the first snapshot
    // forever. Evict the cache (keyed by the id ensureUIState is called with)
    // when neither the session nor its root is loaded in `this.sessions` — i.e.
    // nothing in memory is keeping it live. Sessions this process IS running
    // keep their cache (it holds in-flight streaming buffers not yet on disk).
    const selfDriven = this.sessions.has(sessionId) || this.sessions.has(rootId)
    // Ensure UIState is built (seeds from disk if needed). The state includes
    // in-flight streaming buffers + tool calls, so a view opened during a tool
    // execution sees the partial log. prepareForView evicts a stale cache first
    // when the session isn't self-driven, so a re-view reflects disk.
    const state = this.uiStore.prepareForView(sessionId, selfDriven)
    // createSaveSnapshot may return state.messageLog directly — copy to avoid
    // aliasing with the caller's client.messageLog (which would cause every
    // downstream push to hit both logs, producing duplicates on persist).
    const messages = [...createSaveSnapshot(state)]

    const contextConfig = await this.getContextConfig(sessionId)
    return {
      messages,
      contextTokens: state.contextTokens,
      outputTokens: state.outputTokens,
      isRunning: this.isSessionRunning(sessionId),
      maxContextTokens: contextConfig.maxTokens,
    }
  }

  /** Session context info for /context command */
  async getSessionContext(sessionId: string): Promise<{
    workspace: string
    agentId: string
    agentName: string
    modelId: string
    thinkingEffort: string
    contextTokens: number
    maxContextTokens: number
    messageCount: number
    meta: AgentMeta
  } | null> {
    let session = this.sessions.get(sessionId)
    if (!session) {
      try { session = await this.ensureSession(sessionId) } catch { return null }
    }
    const rootId = this.findRootSessionId(sessionId)
    const state = this.uiStore.getCachedUIState(rootId)
    return {
      workspace: this.workspaceRoot,
      agentId: session.agentId,
      agentName: session.description || session.agentId,
      modelId: session.currentModelId,
      thinkingEffort: session.thinkingEffort,
      contextTokens: session.lastContextTokens || (state?.contextTokens ?? 0),
      maxContextTokens: session.contextConfig.maxTokens,
      messageCount: session.agent.messages.length,
      meta: session.meta,
    }
  }

  /**
   * Get the live UIState for a root session. Returns null if not yet loaded.
   * Callers must NOT mutate the returned object — it is the single source of
   * truth shared across all consumers.
   */
  /**
   * Cached UI state — returns null if it hasn't been built yet for this
   * process. Use this when "nothing in memory" should mean "skip" (e.g.
   * a background save closure that should no-op for unloaded sessions).
   *
   * For "I want the state, build it from disk if needed" use `getUIState`.
   */
  getCachedUIState(rootSessionId: string): UIState | null {
    return this.uiStore.getCachedUIState(rootSessionId)
  }

  /** Whether a root's cached UIState holds local mutations not yet persisted.
   *  The WS save paths gate on this — a clean state (pure disk seed, or
   *  already flushed) must not be written back over a file that another
   *  process (the TUI, a manual `halo cli -s`) may have advanced since. */
  isUIStateDirty(rootSessionId: string): boolean {
    return this.uiStore.isUIStateDirty(rootSessionId)
  }

  /** Persist a loaded root's UI log now (WS detach / switch save). No-op
   *  when the state isn't loaded. */
  persistUIState(rootSessionId: string): void {
    this.uiStore.persistRoot(rootSessionId)
  }

  getUIState(rootSessionId: string): UIState | null {
    return this.uiStore.getUIState(rootSessionId)
  }

  /**
   * Server shutdown: land both halves of every running session — the UI logs
   * (flushAll), then the raw logs, in one synchronous slice so the two files
   * hold the same model-visible content. Running only (`promise !== null`,
   * subs too): an idle session's history is already on disk (every path that
   * changes it saves on the spot), and its in-memory copy may be stale — a
   * `halo cli` / TUI run may have written the same session since, and
   * a write here would replace that run's turns with the old copy (stamp
   * mismatch → full rewrite). Doesn't end anything: no abort, no
   * repair, no release, the run ledger untouched — the runs go on until the
   * process exits, and the next boot nudges them (ledger) and repairs their
   * unanswered tool_use on load. The UI's half-streamed reply is landed on
   * the raw side as a COPY (+ SHUTDOWN_REPLY_MARKER), the live history left
   * alone. Idempotent: with nothing new since the last call, nothing is
   * written (writeRawLog / writeUILog skip no-op writes).
   *
   * A session mid-compact keeps its raw log: its live history carries the
   * summarize instruction (selfCompactSession runs it in place); its raw log
   * on disk is the pre-compact state, which every result / finished call
   * already reached. Its row is written all the same (the two don't depend
   * on each other).
   */
  landForShutdown(): void {
    this.uiStore.flushAll()
    for (const session of this.sessions.values()) {
      if (session.promise === null || this.deletedSessionIds.has(session.id)) continue
      if (session.isCompacting) {
        this.stateStore.saveRow(session)
        continue
      }
      const messages: unknown[] = session.agent.messages
      let copy = messages
      if (session.callStreamText) {
        // Same object while the partial is unchanged, so a repeat call finds
        // nothing new (writeRawLog compares by reference).
        let landed = this.shutdownPartials.get(session)
        if (landed?.text !== session.callStreamText) {
          landed = { text: session.callStreamText, msg: { role: 'assistant', content: [{ type: 'text', text: session.callStreamText + SHUTDOWN_REPLY_MARKER }] } }
          this.shutdownPartials.set(session, landed)
        }
        copy = [...messages, landed.msg]
      }
      try {
        if (writeRawLog(rawLogPath(this.sessionDir(session.agentId), fileSegment(session.id)), copy)) this.uiStore.rewriteLog(session.id)
      } catch (err) {
        console.error(`[SessionManager] landForShutdown failed for ${session.id}: ${err instanceof Error ? err.message : String(err)}`)
      }
      // The row too: a throttled trailing write would die with the process.
      this.stateStore.saveRow(session)
    }
  }

  /** Returns the row's arrival stamp — pass it on to sendUserMessage /
   *  enqueueUserMessage so the raw turn carries the same turn key. `human`:
   *  a person typed it here — the session stops following up to a relay
   *  caller it already reported to. */
  appendUserMessage(sessionId: string, text: string, opts?: { local?: boolean; human?: boolean }): string {
    this.reloadIfWrittenElsewhere(this.findRootSessionId(sessionId))
    if (opts?.human) forgetReported(this.db, sessionId)
    return this.uiStore.appendUserMessage(sessionId, text, opts)
  }

  /** Another process — the TUI, a manual `halo cli -s` —
   *  may have written the tree since this process cached its idle copies: the
   *  root's UIState (kept past release, see releaseSession) and an
   *  AgentSession a view loaded. One stat per cached copy against its writer
   *  baseline; on a mismatch — or no baseline to tell (seeded over a torn line
   *  or another process's open in-flight row) — they are dropped
   *  (forgetExternalWrite) and re-read from disk, instead of one side being
   *  re-read while the other rewrites the files from its stale copy. Called
   *  where the two copies could part: a turn's user row about to land
   *  (appendUserMessage — before it lands, or the drop would discard it), raw
   *  about to be read from disk (ensureSession's restore), and the paths that
   *  read UI before raw or seed UI past their own guard (deleteExchange,
   *  compactSession). The other fork — UI seeded while the AgentSession is
   *  cached — is refreshStaleHistory; querySession waking a root with both
   *  cached drops the UIState only (see there). Skipped while the tree has
   *  work in flight or a queued message (see canDropTree). */
  private reloadIfWrittenElsewhere(rootId: string): void {
    if (!this.canDropTree(rootId)) return
    if (this.cachedCopiesWrittenElsewhere(rootId)) {
      console.debug(`[SessionManager] ${rootId} written by another process since cached — re-reading from disk`)
      this.forgetExternalWrite(rootId)
    }
  }

  /** Whether another process wrote the log of the root's cached UIState or of
   *  its in-memory AgentSession since this process cached it — one stat per
   *  cached copy; a file with no baseline to tell counts as written. */
  private cachedCopiesWrittenElsewhere(rootId: string): boolean {
    const session = this.sessions.get(rootId)
    return this.uiStore.uiLogWrittenElsewhere(rootId)
      || (session !== undefined && logWrittenElsewhere(rawLogPath(this.sessionDir(session.agentId), fileSegment(rootId))) !== false)
  }

  appendNotification(sessionId: string, text: string, agentName: string = 'System'): void {
    this.uiStore.appendNotification(sessionId, text, agentName)
  }

  /** Out-of-band one-liner into a session's chat, live AND persisted: unlike
   *  appendNotification (log only), this goes through the event path, so an
   *  open admin gets a `chat:system` frame now and a mid-turn channel
   *  responder relays it. Used by the evo ticker's auto-apply notice. */
  notifySystem(sessionId: string, text: string): void {
    this.emitEvent(sessionId, { type: 'system', text, outOfBand: true })
  }

  replaceMessageLog(sessionId: string, messages: SessionMessage[]): void {
    this.uiStore.replaceMessageLog(sessionId, messages)
  }

  dropUIState(sessionId: string): void {
    this.uiStore.dropUIState(sessionId)
  }

  /** Another process (the TUI, a manual `halo cli -s`) just wrote this root session's
   *  files. Drop the idle in-memory copies — the tree's AgentSessions (raw
   *  history, loaded by any view via ensureSession and never evicted while
   *  idle) and the root's UIState — WITHOUT saving, so the next view/message
   *  re-reads disk instead of overwriting the other writer's turn with this
   *  process's stale snapshot. Returns false (and drops nothing) while any
   *  turn/compact in the tree is in flight or a message waits in a queue
   *  (canDropTree): live state can't be discarded, and the two writers race —
   *  the accepted cost of sharing a session.
   *
   *  The UIState's pending debounced writes are cancelled, not flushed, when
   *  the UI log itself is no longer this process's (uiLogIsOwn): a flush
   *  would rewrite the other writer's file whole from the stale state just
   *  before the re-read. What they carried is made again after it (a
   *  restore's `context` row) or not yet in memory (the user row at turn
   *  start); a notice from the last ≤500ms is lost — the other writer wrote
   *  in that window. Another process's raw-only write leaves the UI file
   *  ours: the writes land as usual. */
  forgetExternalWrite(rootId: string): boolean {
    if (!this.canDropTree(rootId)) return false
    for (const id of [...this.sessions.keys()]) {
      if (id === rootId || id.startsWith(`${rootId}>`)) {
        this.sessions.delete(id)
        this.stateStore.forgetRowWrites(id)
      }
    }
    this.dropStaleUIState(rootId)
    // The re-read history is another writer's: whether it holds the notes last attached is unknown.
    for (const id of [rootId, ...this.playbookNotes.keys()]) {
      if (id === rootId || id.startsWith(`${rootId}>`)) this.forgetNotes(id)
    }
    return true
  }

  /** Drop the root's cached UIState for a re-read: its pending writes are
   *  flushed when the UI log is still this process's file, else cancelled
   *  (see forgetExternalWrite). */
  private dropStaleUIState(rootId: string): void {
    if (!this.uiStore.getCachedUIState(rootId)) return
    this.uiStore.dropUIState(rootId, { discard: !this.uiStore.uiLogIsOwn(rootId) })
  }

  /** The tree's in-memory copies may be dropped: no turn / compact in flight
   *  and no queued message — one enqueued as a turn ended waits on the idle
   *  session for the next turn, and a drop would lose it. */
  private canDropTree(rootId: string): boolean {
    for (const [id, session] of this.sessions) {
      if (id !== rootId && !id.startsWith(`${rootId}>`)) continue
      if (session.promise !== null || session.isCompacting || session.messageQueue.length > 0) return false
    }
    return true
  }

  /** SessionUIStoreHost: the root's UIState is being seeded from disk while an
   *  idle root AgentSession is in memory (a view loaded it; idle sessions are
   *  never evicted). When another process wrote its raw log since — or there
   *  is no baseline to tell — the history is reloaded from disk IN PLACE, not
   *  dropped: the seed runs inside callers that hold the session (querySession
   *  pushes to its queue, then emits the row that seeds), and the object, its
   *  queue included, must stay the live one. Kept as is when the file is gone
   *  or unreadable. */
  refreshStaleHistory(rootId: string): void {
    const session = this.sessions.get(rootId)
    if (!session || this.hasActiveWorkInTree(rootId)) return
    const file = rawLogPath(this.sessionDir(session.agentId), fileSegment(rootId))
    if (logWrittenElsewhere(file) === false) return
    try {
      const fresh = readRawLog(file, { prime: true })
      if (!fresh) return
      session.agent.messages = fresh as typeof session.agent.messages
      this.forgetNotes(rootId)  // as forgetExternalWrite
      console.debug(`[SessionManager] ${rootId} raw written by another process since loaded — history reloaded (${fresh.length} messages)`)
    } catch (err) {
      console.error(`[SessionManager] refreshStaleHistory failed for ${rootId}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** Whether the session's model history holds the user text stamped `stamp`
   *  (`[<stamp>] …`, runAgentTurn / batchInput) — the message reached a turn,
   *  not only the queue, which a restart drops. Cron's boot recovery checks
   *  the webhook events it handed to a resumed run with it. */
  rawHasStamp(sessionId: string, stamp: string): boolean {
    const live = this.sessions.get(sessionId)
    const agentId = live?.agentId ?? this.getSessionById(sessionId)?.agentId
    if (!agentId) return false
    const raw = (live ? live.agent.messages : this.loadAgentState(sessionId, agentId)) as AnthropicMessage[]
    const tag = `[${stamp}]`
    return raw.some((m) => m.role === 'user' && (typeof m.content === 'string'
      ? m.content.startsWith(tag)
      : m.content.some((b) => b.type === 'text' && b.text.startsWith(tag))))
  }

  // ── Loop detection ──────────────────────────────────────────────────

  private static readonly LOOP_EXEMPT_TOOLS = new Set([
    'session_list', 'get_session_output', 'query_agent',
  ])

  private checkLoop(session: AgentSession, toolName: string, toolInput: unknown): 'warn' | null {
    if (SessionManager.LOOP_EXEMPT_TOOLS.has(toolName)) return null
    const hash = simpleHash(JSON.stringify({ name: toolName, input: toolInput }))
    session.toolCallLog.push({ name: toolName, inputHash: hash })
    const recent = session.toolCallLog.slice(-15)
    const sameCount = recent.filter((t) => t.inputHash === hash).length
    // Warn once per identical-input pattern per turn. A real loop trips the
    // ≥3 threshold repeatedly; emitting on every repeat floods the chat with
    // duplicate warnings, so we remember which hashes we've already flagged.
    if (sameCount >= 3 && !session.warnedToolHashes.has(hash)) {
      session.warnedToolHashes.add(hash)
      return 'warn'
    }
    return null
  }

  // ── Enhanced event processing ──────────────────────────────────────

  /**
   * Process an agent event from a loop iteration, adding timing, loop detection,
   * modelId, and tool result truncation.
   */
  private processSessionEvent(session: AgentSession, event: AgentEvent): void {
    // Per-message speaker label = the agent's display name (yaml `name`),
    // not the slot id — so a renamed `default` slot shows "Producer" on
    // every assistant/tool/usage line in the transcript, not "default".
    const agentName = session.agentName
    // agentId is the *identity* (slot id), carried on every sub-session event
    // so the receiver can route/persist by id without reconstructing it from
    // the display name. agentName is a label only; never let it stand in for
    // the id. Without this, a bare stream/tool/usage event arriving before
    // agent_start (e.g. after a restart rebuilt the sub-session lazily) would
    // leave the sub-session log keyed on the display name → split dirs.
    const agentId = session.agentId
    const taskId = session.parentId ? session.id : undefined

    switch (event.type) {
      // Streaming chunks: UI-only. They never touch output / finalOutput —
      // the whole `text` event below still carries the reply for those.
      case 'text_delta': {
        session.streamedThisCall = true
        session.callStreamText += event.text ?? ''
        this.emitEvent(session.id, { type: 'stream_delta', text: event.text, agentName, agentId, taskId })
        break
      }

      case 'thinking_delta': {
        session.streamedThisCall = true
        this.emitEvent(session.id, { type: 'thinking_delta', text: event.text, agentName, agentId, taskId })
        break
      }

      case 'text': {
        // output: all turn text (filler + wrap-up) → get_session_output + disk.
        // finalOutput: only the wrap-up reply → auto-report to the parent, so
        // the parent gets the summary, not the mid-turn "let me check X" filler.
        session.output += event.text ?? ''
        session.lastActivityAt = new Date().toISOString()
        if (event.final) session.finalOutput += event.finalText ?? event.text ?? ''
        // An empty one only carries finalText: `streamed` keeps it out of the UI log.
        this.emitEvent(session.id, { type: 'stream', text: event.text, final: event.final, finalText: event.finalText, streamed: session.streamedThisCall || !event.text, agentName, agentId, taskId })
        break
      }

      case 'thinking': {
        this.emitEvent(session.id, { type: 'thinking', text: event.text, streamed: session.streamedThisCall, agentName, agentId, taskId })
        break
      }

      case 'tool_call': {
        session.lastActivityAt = new Date().toISOString()
        // Persist BEFORE the tool runs: agent-loop pushes the assistant message
        // (with its tool_use blocks) before yielding tool_call, so the raw
        // history already holds this call. Without this, a tool that kills the
        // server (`systemctl restart halo`, self-upgrade) is the one call that
        // never lands — on restart the agent sees "upgrade installed, not
        // restarted yet", restarts again, and loops forever. With it, repair
        // synthesizes an "[interrupted]" result for the dangling tool_use and
        // the agent knows the command was issued.
        this.saveAgentState(session, { throttle: true })
        const loopStatus = this.checkLoop(session, event.toolName!, event.toolInput)
        if (loopStatus === 'warn') {
          this.emitEvent(session.id, { type: 'system', text: `⚠️ Tool "${event.toolName}" called repeatedly with identical input. Consider a different approach.` })
        }
        this.emitEvent(session.id, { type: 'tool_call', toolName: event.toolName, toolUseId: event.toolUseId, toolInput: event.toolInput, agentName, agentId, taskId })
        break
      }

      case 'tool_result': {
        session.lastActivityAt = new Date().toISOString()
        // agent-loop lands each result in the history before yielding it;
        // persist it here, in the same synchronous slice as the UI's flush of
        // the result row below — a restart / crash mid-batch keeps every
        // finished result on both sides (a tail rewrite, not a full one).
        this.saveAgentState(session, { throttle: true })
        // UI always receives the full result (toolResultFull). The truncated
        // toolResult is LLM-facing only — already applied in agent-loop.ts
        // before the event was yielded. Don't re-truncate here.
        const resultStr = event.toolResultFull ?? event.toolResult ?? ''
        this.emitEvent(session.id, { type: 'tool_result', toolName: event.toolName, toolUseId: event.toolUseId, toolResult: resultStr, durationMs: event.durationMs, agentName, agentId, taskId })
        break
      }

      case 'usage': {
        const u = event.usage!
        // The call is done and its assistant turn is in the history: persist
        // it with the UI's flush of the usage row (same slice). Covers the
        // reply without tool calls — the final one — which had no save point
        // until release.
        this.saveAgentState(session, { throttle: true })
        this.emitEvent(session.id, {
          type: 'usage',
          totalTokens: u.totalTokens,
          inputTokens: u.inputTokens,
          outputTokens: u.outputTokens,
          cacheReadInputTokens: u.cacheReadInputTokens ?? 0,
          cacheWriteInputTokens: u.cacheWriteInputTokens ?? 0,
          modelId: session.currentModelId,
          agentName,
          agentId,
          taskId,
          e2eMs: event.durationMs,
          ttftMs: event.ttftMs,
          thinkingEffort: session.thinkingEffort,
        })
        session.lastContextTokens = (u.totalTokens ?? 0) + (u.cacheReadInputTokens ?? 0) + (u.cacheWriteInputTokens ?? 0)
        // usage closes a model call — the next call starts unstreamed.
        session.streamedThisCall = false
        session.callStreamText = ''
        break
      }

      case 'output_continue': {
        // The cut-off reply and the note after it are in the history: persist
        // both with the notice's row (same slice), so a restart resumes on them.
        this.saveAgentState(session, { throttle: true })
        console.warn(`[SessionManager] Session ${session.id} hit the output token limit, continuing (${event.attempt}/${MAX_OUTPUT_CONTINUES})`)
        this.emitEvent(session.id, { type: 'system', text: `⚠️ [${agentName}] Output token limit reached — continuing automatically (${event.attempt}/${MAX_OUTPUT_CONTINUES}).`, taskId })
        break
      }

      case 'stop': {
        if (event.stopReason === 'max_tokens') {
          // An HTTP 200 like a refusal: without turnError the reports took the
          // cut-off turn as a normal wrap-up.
          if (event.thinkingOnly) {
            // finalOutput: the pieces of this reply written before it, if any.
            const outcome = session.finalOutput ? 'the reply is incomplete' : 'no reply was written'
            console.warn(`[SessionManager] Session ${session.id} used up the output token limit thinking, stopping`)
            this.emitEvent(session.id, { type: 'system', text: `⚠️ [${agentName}] Thinking used up the output token limit — ${outcome}. Raise maxTokens in the agent's model settings; if it is already at the model's maximum, lower the thinking effort or switch models.` })
            session.turnError = `Output token limit used up by thinking, ${outcome}`
          } else {
            console.warn(`[SessionManager] Session ${session.id} hit the output token limit again after ${MAX_OUTPUT_CONTINUES} automatic continuations, giving up`)
            this.emitEvent(session.id, { type: 'system', text: `⚠️ [${agentName}] Response truncated: output token limit reached again after ${MAX_OUTPUT_CONTINUES} automatic continuations — the task is NOT finished.` })
            session.turnError = `Response truncated: output token limit reached again after ${MAX_OUTPUT_CONTINUES} automatic continuations`
          }
          session.turnErrorKind = 'output_limit'
        }
        if (event.stopReason === 'refusal') {
          const d = event.stopDetails
          const category = d?.category ? ` (${d.category})` : ''
          console.warn(`[SessionManager] Session ${session.id} model refused${category}: ${d?.explanation ?? 'no explanation'}`)
          this.emitEvent(session.id, { type: 'system', text: `⚠️ [${agentName}] Model declined to respond${category}: ${d?.explanation ?? 'no explanation given'}. The conversation content tripped the provider's safety / content filter — later turns on this history will likely be declined too; use /session new to start clean.` })
          // A refusal is an HTTP 200, so it never reaches the retry loop's
          // catch — without this the parent / relay / goal / A2A reports took
          // the turn as a normal wrap-up ("(no output)") and kept resuming it.
          session.turnError = `Model declined to respond${category}: ${d?.explanation ?? 'no explanation given'}`
          session.turnErrorKind = 'refusal'
        }
        break
      }
    }
  }

  // ── Core execution ──────────────────────────────────────────────────

  /**
   * Run a single agent turn with retries, error recovery, and enhanced events.
   * Called by runSession's runFn (opening turn) and drainQueue (each merged
   * follow-up turn). Returns the text output. Does NOT manage session lifecycle
   * (promise/release) — that's runSession's finally block.
   */
  private async runAgentTurn(
    session: AgentSession,
    message: string | ContentBlock[],
    opts?: { stamp?: string; stamped?: boolean; wake?: boolean },
  ): Promise<string> {
    let resultText = ''
    const maxRetries = config.agent.maxRetries

    // Reset per-turn output so get_session_output returns only this turn's text,
    // not the concatenation of every turn since the session was created.
    session.output = ''
    session.lastActivityAt = null
    session.finalOutput = ''
    session.turnError = null
    session.turnErrorKind = null

    // Arrival-time stamp. The model has no clock — the only time signal it ever
    // saw was the `[System @ <iso>]` sibling-status suffix — so it couldn't tell
    // a user who came back two days later from one who replied instantly, or
    // how long a sub-agent report took to land. Every user-role turn funnels
    // through here (opening turn + each drained batch; agent reports read
    // `[<iso>] (from: session X)\n…`). Stamped ONCE, before the retry loop;
    // only attempt 0 hands it to run() — retries resume on the history that
    // attempt already landed (see the loop). New array/blocks, never in
    // place — the caller still holds the original. The compact instruction
    // bypasses runAgentTurn and stays unstamped. The stamp is the message's
    // arrival time: the one its UI row carries (`stamp`, the turn key
    // deleteExchange locates the raw block by) when the caller passes it,
    // else now. A drained batch arrives pre-stamped (`stamped`), one block
    // per message (batchInput) — left as is. `wake`: this message woke the
    // session (runSession's opening turn) — the to-do reminder closes it. A
    // playbook list it needs goes before that; both land in history with the
    // message and are never rewritten (prompt cache).
    if (!opts?.stamped) {
      const tag = `[${opts?.stamp ?? nextTurnStamp()}]`
      const note = this.playbookNote(session) + (opts?.wake ? this.todoNote(session) : '')
      const stamped = (text: string): string => (text ? `${tag} ${text}` : tag) + note
      if (typeof message === 'string') {
        message = stamped(message)
      } else {
        const i = message.findIndex((b) => b.type === 'text')
        message = i === -1
          ? [{ type: 'text', text: stamped('') }, ...message]
          : message.map((b, j): ContentBlock => (j === i && b.type === 'text' ? { type: 'text', text: stamped(b.text) } : b))
      }
    }

    // OTel invoke_agent span for the whole turn (all attempts) — closed by the
    // single endTurn at the exit below.
    beginTurn(session, message)

    // Set once a tool batch has run in this turn, or a reply cut off at the
    // output limit is being continued (any attempt: a retry resumes on the
    // history that left behind). Gates the soft-interrupt point in
    // beforeCallModel below.
    let batchRan = false
    // Per turn, not per attempt: a retry neither gets new continuations nor
    // loses the pieces already written.
    const outputLimit: OutputLimitState = { continues: 0, held: '' }

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      session.abortController = new AbortController()
      const signal = session.abortController.signal
      resultText = ''

      // Attempt 0 lands the input; a retry RESUMES on the history that attempt
      // already left behind (run() with empty input skips the user push and
      // goes straight to the model call). run() never undoes its push on a
      // model error, so re-handing `message` stacked one more copy of the
      // input per attempt — 5 retries, 5 copies (and 5× the image tokens) —
      // while a retry after a mid-turn failure also merged the input into the
      // trailing tool_result message. Re-land only when a recovery branch
      // (repair / local compact) dropped the trailing user turn.
      const last = session.agent.messages[session.agent.messages.length - 1]
      const input = attempt === 0 || last?.role !== 'user' ? message : []

      try {
        session.turnStartTime = Date.now()
        // Mid-turn hook. Runs at the top of every loop iteration, after
        // previous tool_results were appended, before the next model call.
        // Auto-compact: without it, a single turn that accumulates many large
        // tool results (file_read, grep on large dirs) blows the window before
        // runSession's finally block can compact.
        // Then persist rawMessages: releaseSession only saves on turn end, so a
        // SIGTERM / crash mid-turn lost the whole turn's LLM history (user
        // message + every tool_use/tool_result) while the UI log — debounced
        // per event — kept it all. Saving here lands a complete state (last
        // message is always the user tool_result); only the tool_use in
        // flight at the moment of death is lost, and that is acceptable.
        const iter = session.agent.run(input, {
          cancelSignal: signal,
          outputLimit,
          // The streamed text is in the history now — no longer a partial
          // for landForShutdown / landErrorPartial to land a copy of.
          onAssistantLanded: () => { session.callStreamText = '' },
          beforeCallModel: async () => {
            // Server shutting down: a model call started now would be cut off
            // by the exit (tokens spent for nothing, and its tool calls could
            // start in a dying process). Park instead — no compact, no save:
            // the run stays open (promise set, ledger row kept), so
            // landForShutdown writes it and the next boot nudges it.
            if (isShuttingDown()) return parkUntilAborted(signal)
            this.trimImages(session)
            await this.maybeAutoCompact(session)
            // Again: shutdown may have begun while a compact ran.
            if (isShuttingDown()) return parkUntilAborted(signal)
            // Per model call, like tool_result: the row is throttled. A
            // compaction above has already saved itself, unthrottled.
            this.saveAgentState(session, { throttle: true })
            // Soft interrupt (a message queued while busy) lands HERE, at the
            // batch boundary: the batch that just finished ran every call, so
            // nothing is pending, and the turn unwinds before the next model
            // call for drainQueue to fold the message(s) in. Checked after the
            // compact so a message sent during it lands too. Never before the
            // turn's first batch: the turn proceeds, and the message merges at
            // the next boundary or drains after the turn ends — a turn never
            // ends on a bare user message.
            if (session.interruptRequested && batchRan) {
              console.debug(`[SessionManager] Soft interrupt at batch boundary in ${session.id}`)
              session.abortController?.abort(abortReason('interrupt'))
            }
          },
        })

        for await (const event of iter) {
          if (signal.aborted) break
          if (event.type === 'text') {
            resultText += event.text ?? ''
          }
          if (event.type === 'tool_result' || event.type === 'output_continue') batchRan = true
          onAgentEvent(session, event)
          this.processSessionEvent(session, event)
        }

        // Every call either reached `usage` or was cut by an abort, whose
        // partial run() already landed (INTERRUPTED_REPLY_MARKER).
        session.callStreamText = ''
        session.abortController = null

        if (session.interruptRequested) {
          session.agent.messages = repairConversationMessages(session.agent.messages, `[Session:${session.id}]`)
        }

        break // success
      } catch (err: unknown) {
        session.abortController = null
        // A call that died mid-stream never reached its `usage` event; the
        // retry below re-streams from scratch, so it must start unstreamed.
        // What it did stream decides the UI side of each exit: a retry drops
        // it (discardCall — the model never sees it either), giving up keeps
        // it on both sides (landErrorPartial).
        const streamedAny = session.streamedThisCall
        const partial = session.callStreamText
        session.streamedThisCall = false
        session.callStreamText = ''
        const taskId = session.parentId ? session.id : undefined
        // Before the branch's "retrying…" notice: that `system` event settles
        // the in-flight blocks into an assistant row.
        const discardCall = (): void => {
          if (streamedAny) this.emitEvent(session.id, { type: 'call_discarded', agentName: session.agentName, taskId })
        }
        // Before the `error` event (whose UI write is a flush): the raw log
        // gets the half the UI keeps, in the same slice. The last message is
        // always a user turn here (a failed call pushes nothing), so the
        // roles still alternate.
        const landErrorPartial = (): void => {
          if (!partial) return
          session.agent.messages.push({ role: 'assistant', content: [{ type: 'text', text: partial + ERROR_REPLY_MARKER }] })
          this.saveAgentState(session)
        }
        // Pure classification (branch predicates + msg/errName/httpStatus
        // derivation live in model-error.ts). The abort check below is still
        // evaluated first — it depends on our signal, which is not part of err.
        const { kind, msg, errName, httpStatus } = classifyModelError(err)

        // 1. Abort / graceful interrupt. Decided by OUR signal, not the message:
        // every interrupt path aborts `session.abortController` via abortReason(),
        // while an upstream error body can legitimately contain "aborted"
        // (Bedrock: "The operation was aborted due to …") and must NOT be
        // swallowed as a user interrupt — that produced silent empty replies.
        if (signal.aborted || errName === 'AbortError') {
          if (session.interruptRequested) {
            session.agent.messages = repairConversationMessages(session.agent.messages, `[Session:${session.id}]`)
          }
          break
        }

        // 2. Context overflow → local (no-LLM) compact then retry.
        // Overflow means the model already refused this payload, so calling an
        // LLM to summarize adds risk of a second stall. Local compaction is
        // instant and deterministic; the next turn's 90% soft compact can still
        // produce a higher-quality LLM summary if the user continues talking.
        if (kind === 'context_overflow') {
          console.debug(`[SessionManager] Session ${session.id} context overflow (attempt ${attempt + 1}), local-compacting...`)
          // Computed (pure) before the notice: whether this retries decides
          // discardCall, which must precede it.
          const result = localCompactMessages(session.agent.messages)
          if (result.compacted && attempt + 1 < maxRetries) discardCall()
          this.emitEvent(session.id, { type: 'system', text: `Session ${session.agentId} context overflow, compacting locally...` })
          if (result.compacted) {
            session.agent.messages = result.messages
            this.forgetNotes(session.id)
            this.saveAgentState(session)  // as selfCompactSession: land it now
            this.emitEvent(session.id, { type: 'system', text: `Session ${session.agentId} context compacted (${result.messages.length} messages remaining, local fallback)` })
            if (attempt + 1 < maxRetries) {
              recordRetry('context_overflow')
              continue
            }
          }
        }

        // 3a. Account-level errors (bad key, no balance, suspended) → unrecoverable,
        // don't retry.
        if (kind === 'account') {
          console.error(`[SessionManager] Session ${session.id} account error: ${msg}`)
          landErrorPartial()
          this.emitEvent(session.id, { type: 'error', error: msg, agentName: session.agentName, taskId })
          session.turnError = msg
          session.turnErrorKind = kind
          resultText = `Error: ${msg}`
          break
        }

        // 3b. Throttling → exponential backoff and retry
        if (kind === 'throttle') {
          if (attempt + 1 < maxRetries) {
            const baseDelay = 2000 * Math.pow(2, attempt) // 2s, 4s, 8s, 16s...
            const jitter = Math.random() * 1000
            const delay = Math.min(baseDelay + jitter, 60_000)
            console.debug(`[SessionManager] Session ${session.id} rate limited, retrying in ${Math.round(delay)}ms (attempt ${attempt + 1}/${maxRetries})`)
            recordRetry('throttle')
            discardCall()
            this.emitEvent(session.id, { type: 'system', text: `Session ${session.agentId} rate limited, retrying in ${Math.round(delay / 1000)}s...` })
            await sleep(delay)
            continue
          }
        }

        // 3b-2. Transient server-side errors (500/502/503/504 server-side +
        // 408 model timeout). Same exponential backoff as throttling.
        if (kind === 'server_error') {
          if (attempt + 1 < maxRetries) {
            const baseDelay = 2000 * Math.pow(2, attempt)
            const jitter = Math.random() * 1000
            const delay = Math.min(baseDelay + jitter, 60_000)
            console.debug(`[SessionManager] Session ${session.id} transient server error ${errName || httpStatus}, retrying in ${Math.round(delay)}ms (attempt ${attempt + 1}/${maxRetries})`)
            recordRetry('server_error')
            discardCall()
            this.emitEvent(session.id, { type: 'system', text: `Session ${session.agentId} hit a transient server error, retrying in ${Math.round(delay / 1000)}s...` })
            await sleep(delay)
            continue
          }
        }

        // 3c. Transient transport-layer errors (TCP reset, undici headers
        // timeout, DNS hiccups) → short backoff retry. Without a retry, one bad
        // packet kills the whole turn and the user has to /new — not great UX.
        if (kind === 'network') {
          if (attempt + 1 < maxRetries) {
            const delay = 1000 * Math.pow(2, attempt) + Math.random() * 500 // 1s, 2s, 4s, 8s + jitter
            // warn, not debug: a hung Bedrock stream costs 15 min per attempt
            // (SDK h2 requestTimeout) and the file log only keeps warn+ — at
            // debug, three back-to-back stalls left zero trace on disk.
            console.warn(`[SessionManager] Session ${session.id} transient network error, retrying in ${Math.round(delay)}ms (attempt ${attempt + 1}/${maxRetries}): ${msg}`)
            recordRetry('network')
            discardCall()
            this.emitEvent(session.id, { type: 'system', text: `Network hiccup, retrying in ${Math.round(delay / 1000)}s...` })
            await sleep(delay)
            continue
          }
        }

        // 3d. Bedrock-Mantle empty-response glitch → short backoff retry.
        // Mantle sometimes returns status=completed with an empty output[]
        // (no message/tool at all), which would otherwise end the turn with
        // no reply. It's transient — a re-call almost always succeeds.
        if (kind === 'empty_response') {
          if (attempt + 1 < maxRetries) {
            const delay = 1000 * Math.pow(2, attempt) + Math.random() * 500
            console.debug(`[SessionManager] Session ${session.id} Mantle empty response, retrying in ${Math.round(delay)}ms (attempt ${attempt + 1}/${maxRetries})`)
            recordRetry('empty_response')
            discardCall()
            await sleep(delay)
            continue
          }
        }

        // 4. Corrupted conversation → repair and retry
        if (kind === 'corrupted') {
          console.debug(`[SessionManager] Session ${session.id} corrupted conversation (attempt ${attempt + 1}/${maxRetries})`)
          session.agent.messages = repairConversationMessages(session.agent.messages, `[Session:${session.id}]`)
          if (attempt + 1 < maxRetries) {
            recordRetry('corrupted')
            discardCall()
            this.emitEvent(session.id, { type: 'system', text: 'Repairing conversation state...' })
            continue
          }
          this.emitEvent(session.id, { type: 'system', text: 'Conversation repair failed. Use /new to start a fresh session.' })
        }

        // 4b. 4xx multimodal rejection → degrade and retry once. A rejected
        // image block doesn't just fail this turn: history is replayed with
        // every request, so the same block re-fails ALL later requests and the
        // session is permanently bricked. Replace every image block with a
        // text placeholder and retry.
        // Naturally once-only: after a degrade no image blocks remain, so a
        // repeat error finds replaced === 0 and falls through to Unrecoverable.
        if (kind === 'multimodal_4xx') {
          const replaced = replaceImageBlocks(session.agent.messages, 'rejected by model provider')
          if (replaced > 0) {
            // A re-landed input (the attempt-top `input` pick) would coalesce
            // these blocks back in — degrade the local copy too, or the
            // rejected image walks right back into history.
            if (Array.isArray(message)) {
              message = message.map((b): ContentBlock => b.type === 'image' ? { type: 'text', text: '[image removed: rejected by model provider]' } : b)
            }
            // Persist immediately: releaseSession saves on turn end, but a
            // crash in between must not resurrect the rejected blocks from disk.
            this.saveAgentState(session)
            console.warn(`[SessionManager] Session ${session.id} multimodal 4xx — replaced ${replaced} image block(s) with placeholders (attempt ${attempt + 1}/${maxRetries})`)
            if (attempt + 1 < maxRetries) {
              recordRetry('multimodal_4xx')
              discardCall()
              this.emitEvent(session.id, { type: 'system', text: `Model rejected image data — removed ${replaced} image(s) from history, retrying...` })
              continue
            }
          }
        }

        // 5. Unrecoverable
        const errDetail = [errName, httpStatus ? `HTTP ${httpStatus}` : ''].filter(Boolean).join(' ')
        console.error(`[SessionManager] Session ${session.id} error (attempt ${attempt + 1}/${maxRetries})${errDetail ? ` [${errDetail}]` : ''}: ${msg}`)
        landErrorPartial()
        this.emitEvent(session.id, { type: 'error', error: msg, agentName: session.agentName, taskId })
        session.turnError = errName ? `${errName}: ${msg}` : msg
        session.turnErrorKind = kind
        resultText = `Error: ${errName ? `${errName}: ` : ''}${msg}`
        break
      }
    }

    // A reply cut off at the output limit whose continuation never finished (an
    // error, an interrupt, a cut-off tool call): the pieces already written are
    // the reply — reports and chat channels read final text only.
    if (outputLimit.held) {
      // A queued message's turn follows: half a reply is no answer to send as an
      // interim, and no flush comes in between — keep the two replies apart.
      const queued = session.messageQueue.length > 0
      if (!queued) session.finalOutput += outputLimit.held
      const finalText = outputLimit.held + (queued ? '\n\n' : '')
      this.emitEvent(session.id, { type: 'stream', text: '', final: true, finalText, streamed: true, agentName: session.agentName, agentId: session.agentId, taskId: session.parentId ? session.id : undefined })
    }

    session.abortController = null
    endTurn(session, { error: session.turnError ?? undefined })
    session.agent.messages = repairConversationMessages(session.agent.messages, `[Session:${session.id}]`)

    this.db.update(agentSessions)
      .set({ updatedAt: Date.now() })
      .where(eq(agentSessions.id, session.id))
      .run()

    // Turn-end auto-compact: covers turns that end exactly at the threshold
    // (no further model calls would have triggered the mid-turn hook).
    // maybeAutoCompact is a no-op when below threshold, so calling it
    // unconditionally here is safe and idempotent.
    await this.maybeAutoCompact(session)

    // Enqueue exactly one evo run per turn that compacted (mid-turn or
    // turn-end). selfCompactSession sets `compactedThisTurn = true`; this
    // helper checks that flag, enqueues if set, and clears it so the next
    // turn starts fresh.
    this.enqueueEvoForCompactedTurn(session)

    return resultText || 'Task completed (no text output)'
  }

  /**
   * Run a session with a message (agent-to-agent API).
   * Manages promise tracking, queue drain, and session release.
   */
  async runSession(
    sessionId: string,
    message: string | ContentBlock[],
    stamp?: string,
    noEvo?: boolean,
  ): Promise<string> {
    const session = this.sessions.get(sessionId)
    if (!session) throw new Error(`Session ${sessionId} not found`)
    extensionSessionAccess.resumeSession(this.workspaceRoot, sessionId)
    // `message` is the opening turn — a start_session / auto-report string, or
    // a user message's ContentBlock[] (sendUserMessage idle path). An empty
    // STRING means "the work is already in messageQueue" (querySession idle
    // path) — skip the opening turn and go straight to drain. `stamp`: the
    // opening message's arrival stamp (its UI row's turn key), if it has one.
    // `noEvo`: the opening message is a QueuedMessage.noEvo one.
    const hasFirst = typeof message === 'string' ? message !== '' : message.length > 0
    console.debug(`[SessionManager] runSession ${sessionId} (agent: ${session.agentId}, parent: ${session.parentId ?? 'none'}) — hasFirst: ${hasFirst}`)

    const lastTurn: RunLastTurn = { batch: [], waitingOnChildren: false }
    const runFn = async (): Promise<string> => {
      let result = ''
      if (hasFirst) {
        // Per-turn reset for the opening turn (drainQueue resets per merged
        // batch on its own): fresh loop detector + no stale interrupt flag.
        session.toolCallLog = []
        session.warnedToolHashes.clear()
        session.interruptRequested = false
        session.resumedAfterInterrupt = false
        session.selfKick = false
        this.setTurnNoEvo(session, noEvo === true)
        // The opening message as a source-less entry — the shape a channel /
        // relay send has when it is queued instead (sendUserMessage's busy branch).
        lastTurn.batch = [{ text: rawMessageText({ role: 'user', content: message }) }]
        lastTurn.waitingOnChildren = interimDoor(session.parentId, lastTurn.batch) !== null && listActiveChildren(this.db, session.id).length > 0
        result = await this.runAgentTurn(session, message, { stamp, wake: true })
        console.debug(`[SessionManager] runSession ${sessionId} first turn done — result: ${result.slice(0, 150)}`)
        // A follow-up already queued: the drain's next turn resets output, so
        // this turn's wrap-up (a natural end_turn → finalOutput set) would
        // never reach the end-of-run report. Forward it as an interim now.
        if (session.messageQueue.length > 0 && this.turnAnswered(session)) {
          this.sendOpeningInterim(session, lastTurn.batch)
        }
      }
      // Fold every queued message (user or agent) into merged follow-up turns
      // until the queue is empty. drainQueue re-checks after each merged turn,
      // so messages arriving mid-drain are picked up too. Without an opening
      // message the first batch is what woke the session (a report reaching
      // an idle root, messages queued during a /compact).
      if (session.messageQueue.length > 0) {
        await this.drainQueue(session, lastTurn, !hasFirst)
        result = session.output || result
      }
      return result
    }

    // Run ledger (server-only): the row lives exactly as long as the promise,
    // so anything still in the table at next boot was cut off mid-run.
    this.ledgerWrite(insertRunning, sessionId)
    session.promise = runFn()
    try {
      return await session.promise
    } finally {
      // promise = null BEFORE emitting complete: the CLI / web stream-close
      // logic gates on `complete && !hasRunningSessions()`, which reads
      // `promise !== null`. Emitting complete first would leave the session
      // still "running" at the moment the client decides whether to close.
      session.promise = null
      session.noEvoTurn = false
      this.ledgerWrite(deleteRunning, sessionId)
      if (session.parentId === null) {
        this.emitEvent(session.id, { type: 'complete' })
      }
      this.sendDeferredInterim(session, lastTurn)
      this.tryReportToParent(session)
      // Goal mode: a goal-bound root worker's turn end is a round end — route
      // the wrap-up to its goal session (fire-and-forget, like tryReportToParent's
      // querySession). No-op unless the row carries a goal_session_id.
      deliverGoalRound(this, session).catch((err) => {
        console.error(`[GoalMode] deliverGoalRound failed for ${session.id}: ${err instanceof Error ? err.message : String(err)}`)
      })
      // Relay: a session dispatched from another workspace reports its wrap-up
      // back to the caller (fire-and-forget; no-op without a reply_to row).
      deliverRelayReport(this, session).catch((err) => {
        console.error(`[Relay] deliverRelayReport failed for ${session.id}: ${err instanceof Error ? err.message : String(err)}`)
      })
      this.releaseSession(sessionId)
    }
  }

  /**
   * Ledger write that never propagates: a failing ~/.halo/global (disk full,
   * EIO) must not swallow the user's message or leave the session stuck at
   * `promise = null` without a `complete`. Worst case is one stale/missing
   * row → one spurious/missed nudge at next boot.
   */
  private ledgerWrite(op: (workspace: string, sessionId: string) => void, sessionId: string): void {
    if (!this.ledgerEnabled) return
    try {
      op(this.workspaceRoot, sessionId)
    } catch (err) {
      console.warn(`[RunLedger] ledger write failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** Per turn start: whether this turn skips pre-compact evo (noEvoTurn).
   *  Mirrored onto the run's ledger row only when it changes, so the boot
   *  sweep can resume a marked turn still marked (run-ledger.ts). */
  private setTurnNoEvo(session: AgentSession, noEvo: boolean): void {
    if (session.noEvoTurn === noEvo) return
    session.noEvoTurn = noEvo
    this.ledgerWrite((ws, id) => setRunningNoEvo(ws, id, noEvo), session.id)
  }

  /**
   * Check whether this session should auto-report its result to its parent.
   * Called when a session enters idle (promise = null) in runSession's finally.
   * Conditions: has parent + no active (non-stopped, non-archived) child sessions.
   */
  private tryReportToParent(session: AgentSession): void {
    if (!session.parentId) return

    const activeChildren = listActiveChildren(this.db, session.id)
    if (activeChildren.length > 0) {
      console.debug(`[SessionManager] tryReportToParent: ${session.id} has ${activeChildren.length} active children, skipping`)
      return
    }

    this.db.update(agentSessions)
      .set({ stoppedAt: Date.now() })
      .where(eq(agentSessions.id, session.id))
      .run()

    // Report the wrap-up reply (finalOutput), not the full turn text. Fall back
    // to the full output when the last turn ended without a closing message
    // (e.g. it stopped right after a tool call) so the parent still gets
    // something useful instead of "(no output)".
    let result = session.finalOutput || session.output || '(no output)'
    // Abnormal termination (retry budget exhausted / account error): the turn
    // died mid-flight, so whatever accumulated in output is a partial trace,
    // not a wrap-up. Without an explicit marker the parent LLM cannot tell the
    // two apart — it consumed "Now let me check X…" fragments (and literal
    // "(no output)") as completed reports. Prefix, don't suppress: skipping
    // the report entirely would leave the parent waiting forever, and the
    // partial trace still has diagnostic value.
    if (session.turnError) {
      // An account error (401/402/403, bad key, no balance) fails identically
      // on every attempt — steer the parent to the model config, not a re-dispatch.
      // A refusal sticks to the history itself — steer it to a fresh session.
      const next = session.turnErrorKind === 'account'
        ? `This is a model account / credential / balance / permission problem: retrying or re-dispatching will fail the same way. `
          + `Fix the model configuration first (or tell the user to fix it), and do not resume it with query_session("${session.id}", ...) until then.`
        : session.turnErrorKind === 'refusal'
          ? `This session's conversation history tripped the provider's safety / content filter: resuming it with query_session("${session.id}", ...) or re-sending will be declined the same way. `
            + `Do not resume it — start a NEW session with start_session and a clean brief instead, rewording the part that tripped the filter.`
        : session.turnErrorKind === 'output_limit'
          ? `It ran out of output tokens and was cut off, so the task is NOT finished: do not re-send the same request. `
            + `Split the work into smaller steps and send the first one with query_session("${session.id}", ...), telling it to write content to files first and keep each reply short.`
          : `Re-dispatch with query_session("${session.id}", ...) to let it resume.`
      result = `[SUB-AGENT ABORTED: the last turn was terminated by an unrecoverable error, NOT completed. `
        + `Error: ${session.turnError}. The text below is a partial trace of the aborted turn — do not treat it as a finished result. `
        + `${next}]\n\n${result}`
    }
    console.debug(`[SessionManager] Auto-report: ${session.id} → parent ${session.parentId} — result: ${result.slice(0, 150)}`)

    // Truncate the auto-report, but tell the parent WHEN we did — a bare slice
    // silently drops the tail, so the parent can't tell a short answer from a
    // cut-off one. The marker names get_session_output as the way to pull the
    // full text (get_session_output returns the full latest turn).
    const reportCap = config.limits.autoReportMax
    const truncatedReport = result.length > reportCap
      ? result.slice(0, reportCap) + `\n\n[Report truncated: ${result.length} chars total, showing first ${reportCap}. Use get_session_output("${session.id}") for the full result.]`
      : result

    this.emitEvent(session.parentId, {
      type: 'agent_done', agentName: session.agentName, agentId: session.agentId,
      taskId: session.id, sessionId: session.id, text: truncatedReport,
    })

    this.querySession(session.parentId, session.id, truncatedReport).catch((err) => {
      console.error(`[SessionManager] Auto-report querySession failed: ${session.id} → ${session.parentId}: ${err instanceof Error ? err.message : String(err)}`)
    })
  }

  /** Root has no parent, so tryReportToParent early-returns for it — root never
   *  learns whether its OTHER children are still running, and may wrap up early
   *  after consuming just one child's report. When root consumes a child report,
   *  append a sibling-status line so the root LLM waits for the rest.
   *
   *  "All done" requires BOTH conditions: no sibling still running in the DB
   *  (stoppedAt IS NULL) AND no sibling report still queued in memory
   *  (messageQueue) — a child can be stopped while its report is still waiting in
   *  the queue, so the DB check alone would falsely declare "all done". No
   *  identity-based exclusion of the reporting child is needed: it stamped its
   *  own stoppedAt in tryReportToParent before this report was delivered, so it
   *  is already excluded by `stoppedAt IS NULL` — unless it was re-dispatched a
   *  new task (resume clears stoppedAt), in which case it SHOULD count as running.
   *
   *  Per-child timestamps (created + last active) let a capable model reason
   *  about whether a still-running sibling was dispatched AFTER an earlier
   *  wrap-up (a fresh task) rather than being a leftover from the original batch.
   *
   *  Mid-tier parents are intentionally excluded (parentId !== null): their
   *  tryReportToParent bubble-up already gates them on a fully-drained subtree.
   *
   *  Returns two renderings of the same rows: `llm` (appended to the model
   *  input, ISO stamps for a clock-less model) and `ui` (the `system` event the
   *  admin shows — the message carries its own `timestamp`, so the header has no
   *  clock and per-child times are relative ages, not raw UTC ISO). */
  private siblingStatusSuffix(session: AgentSession): { llm: string; ui: string } {
    if (session.parentId !== null) return { llm: '', ui: '' }
    const now = Date.now()
    const nowIso = new Date(now).toISOString()
    const stillRunning = listActiveChildren(this.db, session.id)
    if (stillRunning.length === 0 && session.messageQueue.length === 0) {
      const done = 'All sub-agents you dispatched have completed. This is the final report — you may now consolidate and wrap up.'
      return { llm: `\n\n[System @ ${nowIso}] ${done}`, ui: `[System] ${done}` }
    }
    const head = `Do NOT wrap up yet — ${stillRunning.length} sub-agent(s) still running, ${session.messageQueue.length} report(s) still queued.\nStill running:\n`
    const llmList = stillRunning
      .map((c) => `  - ${c.agentName} (created ${new Date(c.createdAt).toISOString()}, last active ${new Date(c.updatedAt).toISOString()}): ${c.description.slice(0, 80)}`)
      .join('\n')
    const uiList = stillRunning
      .map((c) => `  - ${c.agentName} (started ${formatAge(now - c.createdAt)} ago, last active ${formatAge(now - c.updatedAt)} ago): ${c.description.slice(0, 80)}`)
      .join('\n')
    return { llm: `\n\n[System @ ${nowIso}] ${head}${llmList}`, ui: `[System] ${head}${uiList}` }
  }

  /** Drain queued messages (user→agent AND agent→agent share this one queue)
   *  after a session finishes a turn. The whole queue is folded into ONE turn:
   *   - agent→agent entries (with `sourceSessionId`) keep a `(from: session X)`
   *     prefix so multi-source reports stay distinguishable;
   *   - user entries are folded raw (no prefix), and their images are merged in;
   *   - the siblingStatusSuffix is appended ONLY when the batch carries at least
   *     one agent report — a pure-user batch must not see "all sub-agents done"
   *     noise.
   *  The outer while re-checks because new messages can land while the merged
   *  turn runs (a fresh interrupt, a sibling's report). For agent→agent entries
   *  the UI trace was already emitted at enqueue time (querySession), and user
   *  entries were traced by the channel before sendUserMessage — so drain does
   *  NOT re-emit a `user` event. It DOES emit one `queued_message` per merged
   *  batch (root only) to split the assistant bubble for the new turn. */
  private async drainQueue(session: AgentSession, lastTurn: RunLastTurn, wake: boolean): Promise<void> {
    while (session.messageQueue.length > 0) {
      const batch = session.messageQueue.splice(0)
      // Only the first batch can have woken the session (runSession's call
      // without an opening turn); every later one merged into a running run.
      const notes = this.playbookNote(session) + (wake ? this.todoNote(session) : '')
      wake = false
      // continue_task bookkeeping: remember whether this batch follows an interrupt
      // (gates the tool), and reset the one-turn flag. If we're dropping a `true`,
      // the model armed it and then got interrupted again before the kick fired —
      // tell it so it can re-arm after answering (it can't see the flag).
      session.resumedAfterInterrupt = session.interruptRequested
      const kickFlagReset = session.selfKick
      session.selfKick = false
      // Per merged batch reset (mirrors the opening turn): a prior interrupt may
      // have left the flag set; clear it so the merged turn isn't aborted at its
      // own first batch boundary, and refresh the loop detector for the new turn.
      session.interruptRequested = false
      session.toolCallLog = []
      session.warnedToolHashes.clear()
      this.setTurnNoEvo(session, batch.some((q) => q.noEvo))
      console.debug(`[SessionManager] Draining ${batch.length} queued message(s) for ${session.id} as one merged turn`)

      // Open a fresh streaming assistant bubble for this merged turn (root only;
      // sub-agents split per turnId inside their own bubble). The text is
      // cosmetic — event-processor forwards only `{chat:followup, agentName}`.
      // The cli (packages/cli/src/cli.ts) also relies on this event as the
      // "new root turn starts" marker to reset its per-turn text buffers: no
      // `complete` separates the opening turn from the first drained turn, so
      // this is the only reliable boundary. Don't drop or make it conditional.
      if (session.parentId === null) {
        this.emitEvent(session.id, { type: 'queued_message', text: '', agentName: session.agentName })
      }

      // Sibling-status only when the batch carries an agent report; a pure-user
      // batch must not trigger "all sub-agents completed" noise.
      const suffix = batch.some((q) => q.sourceSessionId !== undefined) ? this.siblingStatusSuffix(session) : { llm: '', ui: '' }
      // Surface the sibling-status line on the UI too (root only). It's injected
      // into the LLM input but was previously invisible, so a reviewer couldn't
      // see WHICH siblings root was told were still running / done — exactly the
      // context needed to debug a premature wrap-up. Reuses the `system` event
      // (no new type); the `ui` rendering has relative ages instead of the ISO
      // stamps the model gets.
      if (suffix.ui && session.parentId === null) {
        this.emitEvent(session.id, { type: 'system', text: suffix.ui, agentName: session.agentName })
      }
      const kickNote = kickFlagReset ? KICK_RESET_NOTE : ''
      const input = this.batchInput(session, batch, suffix.llm + kickNote + notes)

      lastTurn.batch = batch
      lastTurn.waitingOnChildren = interimDoor(session.parentId, batch) !== null && listActiveChildren(this.db, session.id).length > 0
      try {
        await this.runAgentTurn(session, input, { stamped: true })
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err)
        console.error(`[SessionManager] Drain run error for ${session.id}: ${errMsg}`)
        throw err
      }

      // Interim report: whenever ANOTHER turn follows this one (the kick below,
      // or a message already queued), the next runAgentTurn resets output /
      // finalOutput and this turn's text never reaches the end-of-run reports.
      // Forward it now if it was an answer — the model called continue_task
      // (its text is `final: false`, the response carried the tool_use), or it
      // end_turn'ed naturally (finalOutput set). An esc after continue_task
      // means no kick → the run ends → the final report carries this turn.
      const nextTurnFollows = (session.selfKick && !session.interruptRequested) || session.messageQueue.length > 0
      const isAnswer = session.selfKick || this.turnAnswered(session)
      if (nextTurnFollows && isAnswer) this.sendInterimReport(session, batch)

      // continue_task: the model asked to resume the interrupted task after
      // answering. Only when nothing else intervened: an externally aborted turn
      // never kicks — esc / `/interrupt` set interruptRequested without enqueuing,
      // and esc means "stop what you're doing"; the enqueue+interrupt paths
      // already skip via the queue check and get the reset-note next iteration
      // (the user's newest message might be "stop", so the model decides with
      // that in view, not us). Lives HERE (not in runSession's finally) so the
      // kick turn completes before tryReportToParent / deliverGoalRound /
      // deliverRelayReport fire, and so the batchBoundary complete below gives
      // it its own bubble.
      if (session.messageQueue.length === 0) {
        // A refusal / account error fails the same way on the same history /
        // config, and a turn that stopped at the output limit would most likely
        // hit it again — a kick turn would only burn more model calls. Other
        // turnErrors (e.g. throttle retries exhausted) may clear, so they kick.
        const deterministicFail = session.turnErrorKind === 'refusal' || session.turnErrorKind === 'account' || session.turnErrorKind === 'output_limit'
        if (session.selfKick && !session.interruptRequested && !deterministicFail) {
          const kickStamp = nextTurnStamp()
          // The kick carries no noEvo, even when the interrupting message was a
          // delivered one (cron fire / halo notify): its turn's compaction may
          // enqueue pre-compact evo. Accepted — it resumes the task that was
          // cut into, usually a person's; an awaited cron run stays gated by
          // its `{cron}` pointer; and any draft still faces review / the
          // auto-apply gates.
          session.messageQueue.push({ text: CONTINUE_TASK_KICK, stamp: kickStamp })
          // The kick is a raw user turn, so it needs a UI user row too — otherwise
          // deleteExchange's UI span and deleteRawTurn's raw span diverge (the UI
          // span would swallow the kick's reply, the raw one wouldn't). Traced at
          // enqueue like every other queued message (querySession / channels);
          // sub-agents route into their own log via taskId.
          const taskId = session.parentId !== null ? session.id : undefined
          this.emitEvent(session.id, { type: 'user', text: CONTINUE_TASK_KICK, agentName: 'user', report: true, taskId, stamp: kickStamp })
          console.debug(`[SessionManager] continue_task kick for ${session.id}`)
        }
        // Consumed by the kick above, or — after an esc — dead with its turn: the
        // loop exits on an empty queue and the flag must not dangle. (A non-empty
        // queue carries it to the next iteration's reset + note instead.)
        session.selfKick = false
      }

      // Another merged turn will follow → emit a batch-boundary `complete` (root
      // only) so block-oriented channels (wechat/telegram/slack/feishu) flush
      // THIS turn's text as its own message now, instead of buffering every
      // drain turn into one blob that lands only at the terminal complete (the
      // "8 reports in one lump" bug). Tagged `batchBoundary` so stream-closing
      // consumers (web-channel SSE / ACP) keep the stream open — the root is
      // still running and more output follows. The terminal complete for the
      // LAST turn comes from runSession's finally, so we only emit here when the
      // queue still has work.
      if (session.parentId === null && session.messageQueue.length > 0) {
        this.emitEvent(session.id, { type: 'complete', batchBoundary: true })
      }
    }
  }

  /** Whether the turn that just ended has an answer to forward: a wrap-up
   *  reply, or whatever it wrote before giving up at the output limit. */
  private turnAnswered(session: AgentSession): boolean {
    return session.turnErrorKind === 'output_limit' ? session.output.trim() !== '' : session.finalOutput !== '' && !session.turnError
  }

  /** Interim report for a drained turn (sendDeferredInterim sends through here
   *  too). A turn followed by another turn (kick /
   *  queued message) is otherwise lost to whoever asked: the end-of-run reports
   *  (tryReportToParent / deliverRelayReport) read only the LAST turn's output,
   *  and the next runAgentTurn resets it. So when the batch just answered came
   *  from the party this session owes a report — its parent (sub-agent) or a
   *  relay caller (root, relay-prefixed message) — forward the answer now.
   *  Neither path touches the final report's state: no stoppedAt / agent_done
   *  (parent's sibling-status still sees this child running), reply_to kept.
   *  Goal workers are deliberately excluded (G's messages carry neither mark):
   *  an interim would wake G mid-round, and a fresh query_session from G would
   *  interrupt W again. */
  private sendInterimReport(session: AgentSession, batch: QueuedMessage[]): void {
    const to = interimDoor(session.parentId, batch)
    if (to) this.deliverInterim(session, to)
  }

  /** Interim report for the OPENING turn (runSession's `hasFirst` turn): when it
   *  ends naturally while the queue already holds a follow-up, the drain resets
   *  output and the wrap-up is lost the same way. A sub-agent's opening message
   *  is its parent's dispatch, so it always owes the parent. A root owes its
   *  relay caller only when the opening message itself is relay-prefixed (same
   *  door as the drain path): a pending reply_to alone is not enough — a local
   *  user chatting into a root that still owes a relay report would otherwise
   *  have their answer forwarded to the caller. Goal workers have neither. */
  private sendOpeningInterim(session: AgentSession, batch: QueuedMessage[]): void {
    if (session.parentId !== null) this.deliverInterim(session, 'parent')
    else if (interimDoor(null, batch) === 'relay' && readReplyTo(this.db, session.id) !== null) this.deliverInterim(session, 'relay')
  }

  /** Interim report for the run's LAST turn while a still-running child holds
   *  the end-of-run report back. The loss it fixes: tryReportToParent /
   *  deliverRelayReport fire only once the subtree is quiet, and read only the
   *  last turn. A session waiting on a sub-agent is asked by its caller
   *  (relay_send / the parent's query_session) and answers; the run ends with the
   *  child still running, so both skip, and the child's report later wakes a new
   *  run whose first turn resets output — the answer reached no one. Sends only
   *  when that turn answered the owed party while already waiting
   *  (waitingOnChildren — door first, db lookup only past it) and the subtree is
   *  STILL busy. Runs in runSession's finally right before those two, which read
   *  the same db gate synchronously: children running → they skip and this sends;
   *  none → they report this turn as the final and this doesn't. Never overlaps
   *  sendInterimReport's drain call: a turn another turn follows is never the last. */
  private sendDeferredInterim(session: AgentSession, lastTurn: RunLastTurn): void {
    if (!lastTurn.waitingOnChildren || !this.turnAnswered(session)) return
    if (listActiveChildren(this.db, session.id).length === 0) return
    this.sendInterimReport(session, lastTurn.batch)
  }

  /** Body = the WHOLE turn's text (`output`, not `finalOutput`): in a turn that
   *  answered and then called continue_task the answer rides the tool_use
   *  response, whose text is `final: false` and never reaches finalOutput. */
  private deliverInterim(session: AgentSession, to: 'parent' | 'relay'): void {
    const cutOff = session.turnErrorKind === 'output_limit'
    if (session.turnError && !cutOff) return
    const answer = session.output
    if (!answer) return
    const cap = config.limits.autoReportMax
    const body = (cutOff ? '[This answer was cut off by the output token limit — it is NOT complete.]\n\n' : '')
      + (answer.length > cap ? answer.slice(0, cap) + `\n\n[Interim report truncated: ${answer.length} chars total.]` : answer)
    if (to === 'parent') {
      const text = `[Interim report · status: still running] Answered your message (below); the session is still working — its final report follows when done. Not the final result.\n\n${body}`
      this.querySession(session.parentId!, session.id, text).catch((err) => {
        console.error(`[SessionManager] Interim report failed: ${session.id} → ${session.parentId}: ${err instanceof Error ? err.message : String(err)}`)
      })
    } else {
      deliverRelayInterim(this, session.id, body).catch((err) => {
        console.error(`[Relay] deliverRelayInterim failed for ${session.id}: ${err instanceof Error ? err.message : String(err)}`)
      })
    }
  }

  // ── Session operations ─────────────────────────────────────────────

  /**
   * UI-only repair for a hard-aborted turn: emit a synthetic `tool_result` for
   * every pending tool call (tool_call seen, no output yet) in the session's
   * cached UI log. On abort, runAgentTurn's consumer loop breaks on
   * `signal.aborted` BEFORE processing the in-flight tool's real tool_result
   * event, so without this the UI block stays "running" forever. The batch
   * runs serially and setToolResult fills the first pending entry, so the
   * first pending call is the one that was running (`[interrupted by user]`,
   * model side: repair's do-not-retry marker) and the rest never started
   * (`[not run — interrupted]`, model side: agent-loop's "not run" result).
   * Routing through the normal emitEvent pipeline means ui-log-builder
   * persistence, admin WS push, and TUI rendering all pick it up unchanged.
   * Never touches agent.messages. Idempotent: completed tools
   * (output already set) are never overwritten. Call BEFORE awaiting the
   * aborted turn's promise — its finally emits `complete`, which flushes and
   * clears the pending buffers this scans. Returns how many it marked.
   */
  private markPendingToolCallsInterrupted(sessionId: string): number {
    const rootId = this.findRootSessionId(sessionId)
    const state = this.uiStore.getCachedUIState(rootId)
    if (!state) return 0
    // Sub-session logs live in the root's UIState under subSessionLogs —
    // same routing getTarget uses when the event is reduced back in.
    const target = sessionId === rootId ? state : state.subSessionLogs.get(sessionId)
    if (!target) return 0
    const pending = target.turnToolCalls.filter((tc) => !tc.output)
    if (pending.length === 0) return 0
    const session = this.sessions.get(sessionId)
    for (const [i, tc] of pending.entries()) {
      this.emitEvent(sessionId, {
        type: 'tool_result',
        toolName: tc.name,
        toolUseId: tc.toolUseId,
        toolResult: i === 0 ? '[interrupted by user]' : '[not run — interrupted]',
        agentName: session?.agentName,
        agentId: session?.agentId,
        taskId: sessionId === rootId ? undefined : sessionId,
      })
    }
    // Sub-session logs only hit their own file on usage/agent_done — a stopped
    // sub gets neither, so flush explicitly or the marker dies with the process.
    if (sessionId !== rootId) this.uiStore.flushSubSession(sessionId)
    console.debug(`[SessionManager] Marked ${pending.length} pending tool call(s) as interrupted in ${sessionId}`)
    return pending.length
  }

  /**
   * Interrupt the current loop immediately — including a tool/command that is
   * mid-execution (the abort signal propagates to shell_exec → SIGTERM). The
   * single semantic shared by esc (TUI / admin) and the `interrupt_session`
   * tool:
   *
   *   - abort the in-flight turn at once (not at the next batch boundary),
   *   - do NOT discard `messageQueue`: once the aborted turn unwinds,
   *     runSession's runFn drains every queued message into ONE merged follow-up
   *     turn (drainQueue). An empty queue just goes idle.
   *
   * Fire-and-forget: it does NOT await the turn. The abort propagates
   * synchronously and runAgentTurn's interrupt branch repairs the message
   * history when it unwinds, so callers don't need to wait. The
   * `interrupt_session` tool re-runs the sub-agent itself after calling this
   * (the runSession path has no auto-drain loop), so awaiting here would only
   * deadlock against that re-run.
   *
   * `notice`: UI line for an interrupt that would otherwise leave no trace —
   * the cut call had shown no text and no tool block gets marked, so the
   * session just looked stuck. Passed only by an entry point that gives the
   * user no feedback of its own (admin esc).
   */
  interruptSession(sessionId: string, notice?: string): void {
    // An auto-compact in flight is NOT cancelled: it runs on its own (no)
    // signal, and the abort below lands when beforeCallModel returns.
    const session = this.sessions.get(sessionId)
    if (!session?.abortController) return
    // Mark as interrupt so runAgentTurn preserves + repairs messages rather
    // than treating the abort as an error. drainQueue resets this to false
    // before the merged follow-up turn runs.
    session.interruptRequested = true
    session.abortController.abort(abortReason('interrupt'))
    session.abortController = null
    // UI-only: close out pending tool blocks now — the aborted tool will never
    // emit its real tool_result (runAgentTurn's loop breaks on signal.aborted).
    const marked = this.markPendingToolCallsInterrupted(sessionId)
    if (notice && marked === 0 && session.callStreamText === '') {
      this.emitEvent(sessionId, { type: 'system', text: notice, agentName: session.agentName, taskId: session.parentId ? sessionId : undefined })
    }
    console.debug(`[SessionManager] Interrupted session ${sessionId}`)
  }

  /** continue_task tool backend. Arms the one-turn selfKick flag that drainQueue
   *  turns into a synthetic resume turn — but only in a turn that itself started
   *  after an interrupt (resumedAfterInterrupt), so kicks ≤ interrupts. */
  requestSelfKick(sessionId: string): 'set' | 'not_interrupted' | 'no_turn' {
    const session = this.sessions.get(sessionId)
    // abortController is nulled by Stop BEFORE the abort lands, so a tool
    // callback that completes after a Stop must not re-arm the flag.
    if (!session || session.abortController === null) return 'no_turn'
    if (!session.resumedAfterInterrupt) return 'not_interrupted'
    session.selfKick = true
    return 'set'
  }

  /** Append text as a user turn to a session's agent.messages, coalescing into
   *  a trailing user message if one exists. Two invariants drive this:
   *   1. Anthropic rejects consecutive same-role messages, and the next
   *      wake-up unconditionally pushes another user turn (agent.run) — so a
   *      dangling user message left by an aborted turn must be merged INTO,
   *      not followed by, a second user turn.
   *   2. content MUST be a ContentBlock[] (never a bare string):
   *      repairConversationMessages' Phase 3 drops any message whose content
   *      isn't a non-empty array, so a string-content turn would be silently
   *      deleted by the repair that runs right after this. */
  private foldIntoAgentMessages(session: AgentSession, entries: QueuedMessage[]): void {
    // A compact in flight resets agent.messages when it unwinds (rollback or
    // rebuild), erasing a fold landed now — park it for clearCompacting.
    if (session.isCompacting) {
      session.foldAfterCompact = [...(session.foldAfterCompact ?? []), ...entries]
      return
    }
    // One stamped text block per entry, same shape as batchInput (images are
    // not folded) — each UI row keeps its own raw block for deleteExchange.
    const blocks: ContentBlock[] = entries.map((q) => ({
      type: 'text',
      text: `[${q.stamp ?? nextTurnStamp()}] ${q.sourceSessionId ? `(from: session ${q.sourceSessionId})\n${q.text}` : q.text}`,
    }))
    const msgs = session.agent.messages
    const last = msgs[msgs.length - 1]
    if (last?.role === 'user' && Array.isArray(last.content)) {
      last.content.push(...blocks)
    } else if (last?.role === 'user' && typeof last.content === 'string') {
      // Legacy string-content turn — normalize to blocks so repair keeps it.
      last.content = [{ type: 'text', text: last.content }, ...blocks]
    } else {
      msgs.push({ role: 'user', content: blocks })
    }
  }

  private revokeStoppedTree(sessionId: string): string[] {
    // Both Stop entry points cover offline descendants too. stoppedAt cannot
    // fence extension access: normal child auto-report also writes that field.
    const allIds = [sessionId, ...this.queryStore.listDescendantIds(sessionId)]
    for (const id of allIds) extensionSessionAccess.revokeSession(this.workspaceRoot, id, 'session-stopped')
    return allIds
  }

  async stopSession(sessionId: string): Promise<void> {
    const allIds = this.revokeStoppedTree(sessionId)
    // An owed inbound A2A task ends CANCELED, before the abort's turn-end hook
    // could report the partial output as completed.
    cancelOwedForSession(this.db, sessionId, 'stop')

    const now = Date.now()
    for (const id of allIds) {
      const session = this.sessions.get(id)
      if (session) {
        // Preserve un-drained queued messages: fold them into agent.messages as
        // a user turn BEFORE aborting, so the next time this session is woken it
        // remembers what was said while it was busy (matches /interrupt, which
        // also never drops a queued message — it just folds + reruns instead of
        // folding + parking). The single messageQueue carries both agent→agent
        // (query/interrupt_session, with `sourceSessionId`) and user→agent
        // (channel sends during a busy turn, no source) entries — agent entries
        // keep their `(from: session X)` prefix, user entries fold raw.
        // Done BEFORE abort so the aborted turn's runFn drain wakes to an empty
        // queue and stays stopped — no extra turn runs.
        const queued = session.messageQueue
        if (queued.length > 0) {
          this.foldIntoAgentMessages(session, queued)
          console.debug(`[SessionManager] stopSession ${id} — folded ${queued.length} un-drained message(s) into agent.messages`)
        }
        session.messageQueue = []
        // Clear before abort: the queue is empty now, so the aborted turn's
        // drain has nothing to fold — don't leave a stale interrupt flag that
        // would fire a redundant second abort at the next batch boundary.
        session.interruptRequested = false
        // Stop must never resurrect: a pending continue_task kick dies here too.
        session.selfKick = false
        if (session.abortController) {
          session.abortController.abort(abortReason('stop'))
          session.abortController = null
          // UI-only, and BEFORE awaiting the promise: runSession's finally
          // emits `complete`, which flushes + clears the pending tool buffers
          // this scans. Cascades naturally — the loop visits every descendant.
          this.markPendingToolCallsInterrupted(id)
        }
        // An auto-compact in flight is not cancelled — it runs inside the turn,
        // so this await waits for it to finish, then for the turn to exit.
        if (session.promise) {
          try { await session.promise } catch { /* expected */ }
        }
        // A manual /compact (no turn to await) is still running: releasing now
        // would persist the in-flight summarize instruction and drop the fold
        // parked above (endCompact lands it). The session stays in memory, as
        // after any manual compact.
        if (!session.isCompacting) {
          session.agent.messages = repairConversationMessages(session.agent.messages, `[Session:${id}]`)
          this.releaseSession(id)
        }
      }

      this.db.update(agentSessions)
        .set({ stoppedAt: now })
        .where(eq(agentSessions.id, id))
        .run()
    }
    console.debug(`[SessionManager] Stopped ${allIds.length} session(s) (root: ${sessionId})`)
  }

  /**
   * Agent-to-agent message. `interrupt` distinguishes the two tools that call
   * this — it is the ONLY behavioral difference between them:
   *   - query_session    (interrupt=false): enqueue, let the current loop finish
   *   - interrupt_session (interrupt=true):  enqueue, then abort the current loop
   *     so the queue drains immediately.
   * Both paths enqueue into the SAME `messageQueue` and trace the message to the
   * session file RIGHT NOW (the `type:'user'` emit), regardless of busy/idle —
   * that's what makes it behave like a root user message: the record survives
   * even a `stop_session` that later clears the queue. The new-assistant-bubble
   * signal (`queued_message`) is emitted by drainQueue, once per merged batch,
   * NOT here — so N reports folding into one turn yield one bubble, not N.
   */
  async querySession(
    targetSessionId: string,
    sourceSessionId: string,
    message: string,
    interrupt = false,
  ): Promise<string> {
    console.debug(`[SessionManager] querySession: ${sourceSessionId} → ${targetSessionId} (interrupt=${interrupt}) — message: ${message.slice(0, 150)}`)

    let target: AgentSession
    const cached = this.sessions.get(targetSessionId)
    try {
      target = await this.ensureSession(targetSessionId)
    } catch {
      return JSON.stringify({ code: 1, error: `session ${targetSessionId} not found` })
    }
    // An idle root with both copies cached (a view kept the AgentSession, the
    // UIState outlives release): ensureSession returned it and the emit below
    // won't seed, so no other check point runs. Only for the session cached
    // before the await — a restore just checked the UIState and read raw.
    // Drop the UIState only — the emit re-seeds it, refreshStaleHistory
    // reloads this object's history in place — never the session: a sub's
    // auto-report calls in from its finally, before its release; after the
    // await that release has run.
    if (target === cached && target.parentId === null && this.canDropTree(targetSessionId) && this.cachedCopiesWrittenElsewhere(targetSessionId)) {
      console.debug(`[SessionManager] querySession: ${targetSessionId} written by another process since cached — re-reading from disk`)
      this.dropStaleUIState(targetSessionId)
    }

    // query_session respects the queue cap (backpressure for agent fan-in
    // storms); interrupt_session is a deliberate action and bypasses it. The cap
    // counts ONLY agent-sourced entries (those with a sourceSessionId): user
    // messages share the same queue post-unification but are immune — a human
    // can't hand-type up to the cap, and counting them would let user chatter
    // consume the agents' backpressure budget or wrongly trigger a rejection.
    const agentQueued = target.messageQueue.filter((q) => q.sourceSessionId !== undefined).length
    if (!interrupt && target.promise !== null && agentQueued >= config.session.maxQueueSize) {
      console.debug(`[SessionManager] querySession: ${targetSessionId} queue full (${agentQueued} agent-sourced), rejecting from ${sourceSessionId}`)
      return JSON.stringify({ code: 1, error: `session ${targetSessionId} message queue is full (${agentQueued}/${config.session.maxQueueSize}).` })
    }

    // Resume a stopped session: clear stoppedAt so it re-enters normal lifecycle
    const targetMeta = this.db.select().from(agentSessions).where(eq(agentSessions.id, targetSessionId)).get()
    if (targetMeta?.stoppedAt) {
      this.db.update(agentSessions).set({ stoppedAt: null }).where(eq(agentSessions.id, targetSessionId)).run()
      console.debug(`[SessionManager] Resumed stopped session ${targetSessionId}`)
    }

    // Enqueue + trace to the session file immediately. The prefix is rebuilt at
    // drain time (drainQueue), so the queue entry stores the raw text + source.
    // The `user` trace (the green "report from sub-session" bubble) fires NOW,
    // at enqueue, so the report is visible the moment it arrives — but the
    // `queued_message` (new assistant bubble) is NOT emitted here: drainQueue
    // emits exactly one per merged batch, so N reports folding into one turn
    // produce one new bubble, not N ghost bubbles.
    const prefix = `(from: session ${sourceSessionId})\n`
    const taskId = target.parentId !== null ? targetSessionId : undefined
    const stamp = nextTurnStamp()
    target.messageQueue.push({ sourceSessionId, text: message, stamp })
    this.emitEvent(targetSessionId, { type: 'user', text: prefix + message, agentName: 'user', report: true, taskId, stamp })

    if (interrupt && target.promise !== null) {
      // Abort the in-flight turn; runSession's finally sees the non-empty queue
      // and schedules drainQueue, which folds in the message we just pushed.
      console.debug(`[SessionManager] querySession: ${targetSessionId} interrupt — aborting current loop`)
      this.interruptSession(targetSessionId)
      return JSON.stringify({ code: 0, message: `Session ${targetSessionId} interrupted; message will be processed next.` })
    }

    if (target.promise !== null) {
      // Busy → SOFT interrupt, mirroring a user message arriving mid-turn
      // (sendUserMessage's busy branch): the in-flight turn finishes its current
      // tool batch, then runAgentTurn's interrupt branch unwinds and runSession's runFn
      // drains the queue, folding this message INTO the same merged turn as any
      // sibling reports that landed alongside it. Without this, the current turn
      // runs to completion first and this message drains as its own later turn —
      // so an agent answering two queued questions would answer them one-by-one
      // instead of together, diverging from how root handles two user messages.
      target.interruptRequested = true
      console.debug(`[SessionManager] querySession: ${targetSessionId} is BUSY — message queued from ${sourceSessionId} (${target.messageQueue.length} in queue), soft interrupt requested`)
      return JSON.stringify({ code: 0, message: `Message queued for session ${targetSessionId}. It will be processed after the current step completes.` })
    }

    console.debug(`[SessionManager] querySession: ${targetSessionId} is IDLE — draining now`)
    this.runSession(targetSessionId, '').catch((err) => {
      const errMsg = err instanceof Error ? err.message : String(err)
      console.error(`[SessionManager] Query run error for ${targetSessionId}: ${errMsg}`)
    })

    return JSON.stringify({ code: 0, message: `Message sent to session ${targetSessionId}.` })
  }

  // ── Phase 2: sendUserMessage ───────────────────────────────────────

  /**
   * Expand `@scope <dir>` markers in a user message into directory-scoped
   * INSTRUCTIONS blocks for THIS turn only.
   *
   * `@scope src/foo` → the `.halo/INSTRUCTIONS.md` along workspaceRoot→src/foo
   * (root excluded — it's in the system prompt) is rendered as a
   * `<workspace-instructions>` block, prepended to the message; the marker text
   * itself is stripped so the model sees clean prose. The block lands in
   * rawMessages (acceptable — it reads as turn context, like `@file`); we just
   * don't re-inject it on later turns, so it stays loop-scoped.
   *
   * Invalid dirs (outside workspace / missing / empty) are dropped from the text
   * and reported via `warnings` — the turn still runs. Returns the cleaned text
   * unchanged (minus markers) when there are no valid scopes.
   */
  private async expandScopeMarkers(message: string): Promise<{ text: string; warnings: string[] }> {
    // Consume one trailing whitespace with the marker so removing a mid-sentence
    // `@scope x` doesn't leave a double space — WITHOUT a global whitespace
    // collapse, which would wreck intentional indentation (pasted code) elsewhere
    // in the message.
    const SCOPE_RE = /@scope\s+(?:"([^"]+)"|(\S+))\s?/g
    const dirs: string[] = []
    const cleaned = message.replace(SCOPE_RE, (_m, quoted?: string, bare?: string) => {
      dirs.push((quoted ?? bare ?? '').trim())
      return ''
    }).trim()

    if (dirs.length === 0) return { text: message, warnings: [] }

    const blocks: string[] = []
    const warnings: string[] = []
    const seen = new Set<string>()
    for (const dir of dirs) {
      if (!dir || seen.has(dir)) continue
      seen.add(dir)
      try {
        // Reuse resolveWorkingDir's in-workspace / is-directory / exists checks.
        await this.resolveWorkingDir(dir)
      } catch (err) {
        warnings.push(err instanceof Error ? err.message : String(err))
        continue
      }
      const block = await loadScopeInstructions(this.workspaceRoot, dir)
      if (block) blocks.push(block)
      else warnings.push(`@scope "${dir}": no INSTRUCTIONS.md found along that path`)
    }

    const text = blocks.length > 0 ? `${blocks.join('\n\n')}\n\n${cleaned}` : cleaned
    return { text, warnings }
  }

  /**
   * Send a user message to a session (WS handler → agent).
   * If idle: runs the message directly.
   * If busy: enqueues and requests graceful interrupt.
   * If compacting: enqueues for post-compact processing (plus a graceful
   * interrupt when the compact runs inside a live turn).
   * Returns 'running' | 'queued' to inform the caller.
   * `stamp`: the UI row's arrival stamp (appendUserMessage's return) — the
   * raw turn is stamped with it so deleteExchange can pair the two.
   * `noEvo`: no person sent it (QueuedMessage.noEvo) — the turn it opens or
   * merges into skips pre-compact evo.
   */
  async sendUserMessage(
    sessionId: string,
    message: string,
    images?: Array<{ data: string; mimeType: string }>,
    accessLevel?: 'readonly' | 'workspace' | null,
    stamp?: string,
    noEvo?: boolean,
  ): Promise<'running' | 'queued'> {
    const session = await this.ensureSession(sessionId)

    // Expand `@scope <dir>` into directory-scoped INSTRUCTIONS for this turn.
    // The caller already echoed the ORIGINAL text (marker visible) to the UI;
    // only the model-bound `message` is rewritten here. Done before the
    // queue/idle split so a message queued during a busy turn keeps its scope.
    const scoped = await this.expandScopeMarkers(message)
    message = scoped.text
    for (const w of scoped.warnings) {
      this.emitEvent(sessionId, { type: 'system', text: `⚠ ${w}` })
    }

    if (accessLevel !== undefined && accessLevel !== session.accessLevel) {
      extensionSessionAccess.revokeSession(this.workspaceRoot, sessionId, 'access-changed')
      session.accessLevel = accessLevel
      // Commit the authoritative level before the async rebuild; an old
      // full tool closure may still run while model construction awaits I/O.
      this.db.update(agentSessions).set({ accessLevel }).where(eq(agentSessions.id, sessionId)).run()
      const savedMessages = session.agent.messages
      const { agent, modelId, systemPrompt, skillIds, meta: rebuilt } = await this.buildAgentInstance(session.agentId, sessionId, session.parentId, session.workingDir ?? undefined, accessLevel)
      session.agent = agent
      session.agent.messages = savedMessages
      session.currentModelId = modelId
      session.systemPrompt = systemPrompt
      // The access level gates skills (requiresAccess): the halo skill may have come or gone.
      const createdAt = this.db.select({ createdAt: agentSessions.createdAt }).from(agentSessions).where(eq(agentSessions.id, sessionId)).get()?.createdAt ?? 0
      session.todoReminder = todoReminderFor(sessionId, session.parentId, createdAt, skillIds)
      session.playbookIndex = playbookNoteFor(session.agentId, rebuilt.toolNames)
    }

    // Resume a stopped session when the user sends a new message
    const meta = this.db.select().from(agentSessions).where(eq(agentSessions.id, sessionId)).get()
    if (meta?.stoppedAt) {
      this.db.update(agentSessions).set({ stoppedAt: null }).where(eq(agentSessions.id, sessionId)).run()
      console.debug(`[SessionManager] Resumed stopped session ${sessionId} via user message`)
    }

    if (session.isCompacting) {
      // Manual /compact or the turn-end auto-compact: no live model loop to
      // interrupt — just queue (endCompact / runSession's runFn drains it).
      // Mid-turn auto-compact (beforeCallModel — abortController still set):
      // the turn resumes after the compact, so request the same soft interrupt
      // as the busy branch below, or the queued message waits for the turn's
      // natural end.
      session.messageQueue.push({ text: message, images, stamp, noEvo })
      // Joins a live turn (mid-turn compact): the whole turn is marked, its
      // part before the merge too. A manual /compact (no run) is the user's.
      if (noEvo && session.promise !== null) this.setTurnNoEvo(session, true)
      if (session.abortController !== null) session.interruptRequested = true
      console.debug(`[SessionManager] sendUserMessage: ${sessionId} compacting — message queued`)
      return 'queued'
    }

    if (session.promise !== null) {
      // Busy → queue + SOFT interrupt: the in-flight turn finishes its current
      // tool batch, then runAgentTurn's interrupt branch unwinds and runSession's
      // runFn drains the queue. A mid-flight shell is NOT SIGTERM'd (that's the
      // hard interrupt_session path).
      session.messageQueue.push({ text: message, images, stamp, noEvo })
      // The running turn is marked at once: its part before the merge (a
      // separate runAgentTurn the soft interrupt ends) is the same turn.
      if (noEvo) this.setTurnNoEvo(session, true)
      session.interruptRequested = true
      console.debug(`[SessionManager] sendUserMessage: ${sessionId} busy — message queued, interrupt requested`)
      return 'queued'
    }

    // Idle — run the message. Repair agent.messages before sending to Bedrock:
    // the on-disk rawMessages may have been written by an older version or
    // corrupted by an external edit; repair is cheap and guarantees a valid
    // payload (no orphan tool pairs, no empty text blocks).
    console.debug(`[SessionManager] sendUserMessage: ${sessionId} idle — running`)
    session.agent.messages = repairConversationMessages(session.agent.messages, `[Session:${sessionId}]`)
    // Route through the single runSession loop (runFn runs the opening turn,
    // then drainQueue folds anything that piles up). runSession handles the
    // per-turn reset + lifecycle (promise / complete / release).
    this.runSession(sessionId, this.buildInput(message, images, session.supportsImage), stamp, noEvo).catch((err) => {
      console.error(`[SessionManager] runSession error for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`)
    })
    return 'running'
  }

  /**
   * Deliver a message no person typed into a session, without waiting for its
   * reply — the shared primitive of a delivered cron fire and `halo notify`.
   * The UI row (`ui`) and the model text (`model`) share one stamp; idle → a
   * new turn, busy / compacting → queued with a soft interrupt (merges into
   * the running turn). It takes no reply_to: the turn's reply goes to whoever
   * owns the session now (relay / A2A / an awaited cron run), else stays in
   * it (the notify route then re-owes a relay caller / cron job: oweFollowUp). The turn skips pre-compact evo (noEvo). A sub-session is woken like a
   * query_session target: stoppedAt cleared, and its turn end auto-reports to
   * its parent (tryReportToParent).
   */
  async deliverMessage(sessionId: string, ui: string, model: string): Promise<'running' | 'queued'> {
    let stamp: string
    if (sessionId.includes('>')) {
      // A sub-session's row goes to its own log (taskId), as querySession's.
      stamp = nextTurnStamp()
      this.emitEvent(sessionId, { type: 'user', text: ui, agentName: 'user', report: true, taskId: sessionId, stamp })
    } else {
      stamp = this.appendUserMessage(sessionId, ui)
    }
    // sendUserMessage clears stoppedAt (root or sub alike).
    return this.sendUserMessage(sessionId, model, undefined, undefined, stamp, true)
  }

  /** A drained batch as one turn's input: one block group per message — its
   *  images, then a text block `[<stamp>] <text>` (an agent message with its
   *  `(from: session X)` prefix after the stamp) — so each UI row's raw copy
   *  stays its own block, keyed by the row's stamp (deleteExchange).
   *  `suffix` (sibling status, the continue_task reset note) closes the last
   *  text block. A message without a stamp is stamped now. */
  private batchInput(session: AgentSession, batch: QueuedMessage[], suffix: string): ContentBlock[] {
    return batch.flatMap((q, i) => {
      const body = q.sourceSessionId ? `(from: session ${q.sourceSessionId})\n${q.text}` : q.text
      const text = `[${q.stamp ?? nextTurnStamp()}] ${body}${i === batch.length - 1 ? suffix : ''}`
      const built = this.buildInput(text, q.images, session.supportsImage)
      return typeof built === 'string' ? [{ type: 'text', text: built }] : built
    })
  }

  /** The to-do reminder closing a turn that woke `session` (todoReminderFor):
   *  the full list, or one line while it equals the last one attached. '' when
   *  the session doesn't qualify or nothing is due — the folder is only read
   *  for a qualifying session. */
  private todoNote(session: AgentSession): string {
    if (!session.todoReminder) return ''
    let reminder: ReturnType<typeof renderTodoReminder>
    try {
      reminder = renderTodoReminder(readTodos(this.workspaceRoot, session.id))
    } catch (err) {
      console.warn(`[SessionManager] todo reminder skipped for ${session.id}: ${err instanceof Error ? err.message : String(err)}`)
      return ''
    }
    if (!reminder) {
      this.todoReminders.delete(session.id)
      return ''
    }
    let stale = ''
    if (reminder.stale && Date.now() - (this.todoStaleAt.get(session.id) ?? 0) >= TODO_STALE_INTERVAL_MS) {
      this.todoStaleAt.set(session.id, Date.now())
      stale = `\n${reminder.stale}`
    }
    if (this.todoReminders.get(session.id) === reminder.full) return `\n\n${reminder.unchanged}${stale}`
    this.todoReminders.set(session.id, reminder.full)
    return `\n\n${reminder.full}${stale}`
  }

  /** The playbook list a message to `session` carries (playbookNoteFor): the
   *  whole list when the session hasn't seen this one, '' otherwise. */
  private playbookNote(session: AgentSession): string {
    if (!session.playbookIndex) return ''
    const index = renderPlaybookIndex(listPlaybooks(this.workspaceRoot).playbooks)
    if (!index) {
      this.playbookNotes.delete(session.id)
      return ''
    }
    const hash = createHash('sha256').update(index).digest('base64')
    if (this.playbookNotes.get(session.id) === hash) return ''
    this.playbookNotes.set(session.id, hash)
    return `\n\n${index}`
  }

  /** What todoNote / playbookNote last attached to `id` may no longer be in
   *  the history its model sees: send them in full next time. */
  private forgetNotes(id: string): void {
    this.todoReminders.delete(id)
    this.playbookNotes.delete(id)
  }

  /** Build multimodal input from text + optional images */
  private buildInput(text: string, images: Array<{ data: string; mimeType: string }> | undefined, supportsImage: boolean): string | ContentBlock[] {
    if (!images || images.length === 0) return text
    if (!supportsImage) {
      return text + '\n\n[注意：用户发送了图片，但当前模型不支持视觉输入，图片已被忽略]'
    }
    // Whitelist media_type at the model boundary (same set the web channel
    // filters on). The admin WS path arrives here unfiltered, and the admin's
    // fileToBase64 fallback can pass through an arbitrary `file.type` (bmp/
    // tiff/empty) — an unaccepted media_type 400s the request and, once in
    // history, every later request too.
    const accepted = images.filter((img) => VISION_IMAGE_MIME_TYPES.includes(img.mimeType))
    const dropped = images.length - accepted.length
    if (dropped > 0) {
      console.warn(`[SessionManager] buildInput: dropped ${dropped} image(s) with unsupported media_type (${images.filter((i) => !VISION_IMAGE_MIME_TYPES.includes(i.mimeType)).map((i) => i.mimeType || '(empty)').join(', ')})`)
      text += `\n\n[注意：${dropped} 张图片格式不受支持（仅支持 jpeg/png/gif/webp），已被忽略]`
    }
    if (accepted.length === 0) return text
    const contentBlocks: ContentBlock[] = []
    for (const img of accepted) {
      contentBlocks.push({
        type: 'image',
        source: { type: 'base64', media_type: img.mimeType, data: img.data },
      })
    }
    contentBlocks.push({ type: 'text', text })
    return contentBlocks
  }

  // ── Phase 2: Compact ──────────────────────────────────────────────

  /** Enqueue an evo run for a session that just finished compacting (or
   *  has the `compactedThisTurn` flag set). Idempotent on the flag —
   *  always reads the per-session boolean and clears it after enqueue.
   *  Failures are logged but never thrown; evo is opt-in. Root sessions
   *  only — sub-agents are tracked through their parent's lifecycle. */
  private enqueueEvoForCompactedTurn(session: AgentSession): void {
    if (!session.compactedThisTurn) return
    session.compactedThisTurn = false
    // Sub-agent compaction is internal plumbing — we don't want to teach evo
    // from a sub-agent's history (its prompt surface is different from the
    // root agent's). Gate on parentId, the authoritative parent-link, not on
    // the legacy `id.includes('>')` heuristic.
    if (
      evoLevelRank(evoLevelFor(this.workspaceRoot)) < 1
      || !config.evolution.triggers.preCompact
      || session.parentId
    ) return
    // A cron run's turn teaches nothing: nobody took part in it — a stored
    // job prompt and what the run fetched — yet as a full session it would
    // clear the L2/L3 source gate. /evo on it still works. An awaited run
    // holds reply_to `{cron}` across all its turns; a delivered fire's prompt
    // marks the one turn it rides (noEvoTurn), even one a person shares.
    if (session.noEvoTurn) return
    const owed = readReplyTo(this.db, session.id)
    if (owed && 'cron' in owed) return
    try {
      const result = enqueueEvoRun({
        sm: this,
        workspacePath: this.workspaceRoot,
        sourceSessionId: session.id,
        trigger: 'pre-compact',
      })
      if (!result.ok) {
        console.warn(`[Evo] pre-compact enqueue failed for ${session.id}: ${result.reason} — ${result.error}`)
      } else {
        console.debug(`[Evo] pre-compact queued ${result.runId} for ${session.id} (turn-end)`)
      }
    } catch (err) {
      console.warn(`[Evo] pre-compact enqueue threw for ${session.id}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** Byte-budget counterpart of maybeAutoCompact (which only sees tokens):
   *  drop the oldest history images once their base64 outgrows the request
   *  body limit. Same beforeCallModel hook, so the trimmed state is what the
   *  hook's saveAgentState persists. */
  private trimImages(session: AgentSession): void {
    const replaced = trimHistoryImages(session.agent.messages)
    if (replaced === 0) return
    console.warn(`[SessionManager] Session ${session.id} history images over budget — replaced ${replaced} oldest with placeholders`)
    this.emitEvent(session.id, { type: 'system', text: `Removed ${replaced} older image(s) from context to keep the request under the size limit`, taskId: session.parentId ? session.id : undefined })
  }

  /** Mid-turn auto-compact: invoked by agent-loop's beforeCallModel hook.
   *  Runs once per loop iteration — without this, a single long turn that
   *  accumulates many large tool results (file_read, grep) blows the window
   *  before runSession's finally block ever gets to compact.
   *
   *  Strategy: when over threshold, always go through `selfCompactSession`
   *  (LLM summary). The LLM sees the full pre-compact messages — including
   *  the original tool_result content — so the summary preserves what was
   *  actually in those tool outputs. selfCompactSession's tail-side micro
   *  pass (A1) then clears bulk content from the kept-recent messages, so
   *  the post-compact state is light enough not to immediately re-trigger.
   *
   *  No mid-turn-only "cheap path": doing micro before LLM would replace
   *  tool_result content with placeholders BEFORE the summarizer reads them,
   *  defeating the summary's whole purpose.
   *
   *  Sets `compactedThisTurn` (via selfCompactSession) but does NOT enqueue
   *  evo here — that runs once at runSession's finally block, even if the
   *  turn compacted multiple times. */
  private async maybeAutoCompact(session: AgentSession): Promise<void> {
    // The summarize call would be cut off by the exit (mid-turn and turn-end
    // alike); the next boot's turn compacts if still over the threshold.
    if (isShuttingDown()) return
    if (session.lastContextTokens <= 0) return
    if (session.isCompacting) return
    const overThreshold = session.lastContextTokens > session.contextConfig.maxTokens * session.contextConfig.compressAt
    if (!overThreshold) return
    // Feasibility gate BEFORE the preflight notice: selfCompactSession returns
    // null when there is nothing to compact (too few messages). Announcing
    // "Compacting context…" first and then silently not compacting left an
    // orphan notification with no matching "Auto-compacted" in the chat log.
    // Reads the exact state (session.agent.messages) selfCompactSession
    // re-checks in the same synchronous slice — gate and compact can't drift.
    const cut = compactCut(session.agent.messages)
    if (cut === 0) return

    // For sub-agents, route notifications + summary into THEIR sub-session
    // log (not the root). ui-log-builder uses `taskId` to pick the target
    // log; root sessions pass undefined, sub-agents pass their own session
    // id. Without this, sub-agent compaction noise leaks into the user's
    // main conversation flow even though the user usually never sees the
    // sub-agent's messages directly.
    const taskId = session.parentId ? session.id : undefined
    try {
      session.isCompacting = true
      // Pre-flight notice — selfCompactSession runs an LLM call that can take
      // 5-10s; without this the UI looks frozen mid-turn. emitEvent('system')
      // persists into messageLog via ui-log-builder.
      const preflightText = `Compacting context (${Math.round(session.lastContextTokens / 1000)}K tokens)…`
      this.emitEvent(session.id, { type: 'system', text: preflightText, taskId })
      // No signal: an auto-compact is not cancellable. Stop / Esc abort the
      // turn's own controller, which the loop checks once beforeCallModel
      // returns — so they take effect when the compact is done. The only bound
      // is the model call's idle timeout (agent-loop, re-armed on every delta).
      const result = await this.selfCompactSession(session.id)
      if (result) {
        session.lastContextTokens = result.estimatedTokens
        this.emitEvent(session.id, { type: 'system', text: `Auto-compacted ${result.olderCount} older messages`, taskId })
        // Sub-agent compactions also route via taskId — go through emitEvent
        // directly with explicit taskId rather than appendUserMessage (which
        // is hardcoded for the root path).
        this.emitEvent(session.id, { type: 'user', text: `[Conversation Summary — ${result.olderCount} messages compacted]\n${result.summary}`, agentName: 'user', report: true, compactSummary: true, taskId })
        this.emitEvent(session.id, { type: 'compacted', totalTokens: result.estimatedTokens, taskId })
        console.debug(`[SessionManager] Auto-compact ${session.id}: ${result.olderCount} messages compacted`)
      } else {
        // The one bail the gate above can't predict: the summarize LLM call
        // returned no text (selfCompactSession → null).
        this.localCompactFallback(session, cut, 'no summary produced', taskId)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.debug(`[SessionManager] Auto-compact ${session.id} failed: ${msg}`)
      this.localCompactFallback(session, cut, msg, taskId)
    } finally {
      this.clearCompacting(session)
    }
  }

  /** Auto-compact fallback when the LLM summary failed (threw / idle-timed out
   *  / came back empty). selfCompactSession has already rolled the history
   *  back; leaving it as-is kept the session over threshold, so every later
   *  model call re-ran the same failing summarize. Do the no-LLM compact
   *  instead, with the LLM path's tail micro-compact + token estimate. */
  private localCompactFallback(session: AgentSession, cut: number, reason: string, taskId: string | undefined): void {
    const local = localCompactMessages(session.agent.messages)
    if (local.compacted) {
      const [summaryMsg, ...tail] = local.messages
      const tailMicro = microCompactMessages(tail, 1)
      session.agent.messages = [summaryMsg, ...(tailMicro.compacted ? tailMicro.messages : tail)]
      this.forgetNotes(session.id)
      this.saveAgentState(session)  // as selfCompactSession: land it now
    }
    session.lastContextTokens = estimateMessageTokens(session.agent.messages) + estimateMessageTokens([{ role: 'user', content: session.systemPrompt }])
    const why = reason.length > 80 ? `${reason.slice(0, 80)}…` : reason
    // compactEnd: the WS layer closes the admin's compacting state on it.
    this.emitEvent(session.id, { type: 'system', text: `Auto-compacted ${cut} older messages (local fallback — LLM summary failed: ${why})`, taskId, compactEnd: true })
  }

  /** Leave the compact-in-flight state (auto: maybeAutoCompact's finally;
   *  manual: endCompact), then land a queue fold a Stop parked meanwhile
   *  (see foldIntoAgentMessages) on the post-compact history. */
  private clearCompacting(session: AgentSession): void {
    session.isCompacting = false
    session.compactAbortController = null
    const parked = session.foldAfterCompact
    if (!parked) return
    session.foldAfterCompact = null
    this.foldIntoAgentMessages(session, parked)
    // After a manual /compact the session sits idle — no turn exit will save
    // the fold, and landForShutdown skips idle sessions.
    this.saveAgentState(session)
  }

  /** Check if a session is compacting */
  isSessionCompacting(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.isCompacting ?? false
  }

  /** Any message waiting in the session's queue (a turn / endCompact drains it) */
  hasQueuedMessages(sessionId: string): boolean {
    return (this.sessions.get(sessionId)?.messageQueue.length ?? 0) > 0
  }

  /** Check if a session is running */
  isSessionRunning(sessionId: string): boolean {
    const session = this.sessions.get(sessionId)
    return session?.promise !== null && session?.promise !== undefined
  }

  hasRunningSessions(): boolean {
    for (const session of this.sessions.values()) {
      if (session.promise !== null || session.isCompacting) return true
    }
    return false
  }

  /** Any in-flight turn or compact anywhere in a root's session tree (root or
   *  `root>…` descendants). SessionUIStoreHost member — the UI store's idle
   *  sweep gates eviction on this, because a root's UIState carries its running
   *  subs' live buffers even while the root itself is between turns. */
  hasActiveWorkInTree(rootId: string): boolean {
    for (const [id, session] of this.sessions) {
      if (id !== rootId && !id.startsWith(`${rootId}>`)) continue
      if (session.promise !== null || session.isCompacting) return true
    }
    return false
  }

  /** Get context config for a session */
  async getContextConfig(sessionId: string): Promise<{ maxTokens: number; compressAt: number }> {
    const session = this.sessions.get(sessionId)
    if (session) return session.contextConfig
    // Not in memory — load from YAML
    const row = this.db.select().from(agentSessions).where(eq(agentSessions.id, sessionId)).get()
    if (!row) return { maxTokens: config.model.maxContextTokens, compressAt: config.model.compressAt as number }
    const yamlConfig = await loadAgentYaml(row.agentId, this.workspaceRoot)
    // Same resolution as buildModelRuntime (agent.yaml > global, clamped to
    // the model max) — keeps the cold-session display in
    // sync with what actually takes effect on resume.
    const { maxTokens, compressAt } = resolveEffectiveContext(yamlConfig?.model?.id, yamlConfig?.context)
    return { maxTokens, compressAt }
  }

  /** Begin compact for a session. Returns AbortController for cancellation. */
  async beginCompact(sessionId: string): Promise<AbortController | null> {
    let session = this.sessions.get(sessionId)
    if (!session) {
      try { session = await this.ensureSession(sessionId) } catch { return null }
    }
    session.isCompacting = true
    session.compactAbortController = new AbortController()
    return session.compactAbortController
  }

  /**
   * End compact for a session (call in finally block of the MANUAL /compact
   * path; mid-turn auto-compact never calls this — its turn is still running
   * and drains the queue itself when it ends).
   *
   * Also drains any messages queued **during** the compact — without this,
   * messages sit in `messageQueue` until the next inbound message lazily
   * triggers a turn, which feels like "the compact succeeded but my message
   * vanished" to the user.
   *
   * Drain goes through the single runSession loop (empty opening message =
   * straight to drainQueue), fire-and-forget so the compact finally block
   * doesn't block on a long agent turn. The `promise === null` guard prevents
   * a double-drain: if a queued user message already kicked off a turn (or a
   * sub-agent report did), that turn's runFn owns the drain.
   */
  endCompact(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (!session) return
    this.clearCompacting(session)
    if (session.messageQueue.length > 0 && session.promise === null) {
      console.debug(`[SessionManager] Compact ${sessionId} ended — draining ${session.messageQueue.length} queued message(s)`)
      this.runSession(sessionId, '').catch((err) => {
        console.error(`[SessionManager] Post-compact drain failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`)
      })
    }
  }

  /** Cancel an in-progress compact. */
  cancelCompact(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (!session) return
    if (session.compactAbortController) {
      session.compactAbortController.abort()
      session.compactAbortController = null
    }
  }

  /**
   * Self-compact: let the current agent summarize its own conversation.
   * The agent already has full context cached, so this is fast and lossless.
   * Returns the summary text, or null if compaction was not needed/failed.
   */
  async selfCompactSession(sessionId: string, signal?: AbortSignal): Promise<{ summary: string; olderCount: number; estimatedTokens: number } | null> {
    const session = this.sessions.get(sessionId)
    if (!session) return null

    const messages = session.agent.messages
    // Split messages: keep recent, summarize older (0 = nothing to compact).
    const cut = compactCut(messages)
    if (cut === 0) return null

    // Mark the session so an enqueueing wrapper (turn-end auto-compact, or
    // manual /compact) knows a compaction happened. We deliberately do NOT
    // enqueue an evo run here — that would fire once per compact, including
    // mid-turn auto-compacts, producing multiple runs for a single turn.
    // The actual enqueue happens at turn-end (runSession) or right after
    // /compact returns. See `compactedThisTurn` doc on the session type.
    session.compactedThisTurn = true

    const olderCount = cut

    // Inject compact instruction and run the agent for one turn
    const compactInstruction = [
      'Summarize the conversation so far into a concise summary that preserves:',
      '- Key decisions and conclusions reached',
      '- File paths, code changes, and technical details discussed',
      '- Action items and current state of work',
      '- Any errors encountered and how they were resolved',
      'Omit: pleasantries, redundant back-and-forth, verbose tool output.',
      'Write in the SAME LANGUAGE as the conversation.',
      'Output ONLY the summary, no preamble.',
    ].join('\n')

    // No wall-clock cap: a long but still-streaming summary is fine. A hung
    // call is bounded by agent-loop's model idle timeout (re-armed on every
    // delta), which throws MODEL_TIMEOUT_ERROR out of run().

    // Snapshot the keep-region BEFORE running the compact turn. The run below
    // feeds the agent a throwaway "summarize yourself" instruction and mutates
    // session.agent.messages in place. agent-loop.run() coalesces a new user
    // turn INTO the trailing user message when one already exists (a mid-turn
    // tool_result, or pending user input) instead of appending a separate
    // message — so the instruction can land *inside* the last kept message
    // rather than after it. Rebuilding from the post-run array (the old
    // `slice(cut, preRunLen)`) then left "Summarize the conversation…" stuck
    // in the kept tail, and the model answered it as a real reply next turn.
    // A pre-run deep snapshot sidesteps where the instruction landed entirely.
    const cleanRecent = messages.slice(cut).map((m) => structuredClone(m))
    // Same leak on the FAILURE paths (timeout / cancel → throw, empty summary →
    // null): run() has already coalesced or appended the instruction and never
    // undoes it, so every retry stacked another copy. Record length + a deep
    // copy of the trailing message so `finally` can roll the array back
    // whenever the success path didn't replace it.
    const preRunLen = messages.length
    const preRunTail = structuredClone(messages[preRunLen - 1])
    let rebuilt = false

    try {
      let summaryText = ''
      const iter = session.agent.run(compactInstruction, { cancelSignal: signal })
      for await (const event of iter) {
        if (signal?.aborted) break
        // A summarize call must not run tools — the loop would really execute
        // one, invisibly (none of these events reach the UI). Stop at the
        // announcement, before execution (break → iter.return() ends the
        // generator at this yield). No summary: the text of a tool_use
        // response is pre-tool filler ("let me check…"), and using it would
        // replace the older history with that. `finally` rolls back the
        // tool_use turn run() already appended.
        if (event.type === 'tool_call') {
          summaryText = ''
          break
        }
        if (event.type === 'text') {
          summaryText += event.text ?? ''
        }
      }

      // Only manual /compact passes a signal (auto-compact is not cancellable).
      if (signal?.aborted) throw new Error('Self-compact cancelled')
      if (!summaryText.trim()) return null

      // Rebuild: summary + recent messages, dropping older + the compact turn messages.
      const summaryMsg: AnthropicMessage = {
        role: 'user',
        content: [{ type: 'text', text: `[Conversation Summary — ${olderCount} messages compacted]\n${summaryText}` }],
      }
      // Aggressive micro-compact on the kept tail: if those few "recent"
      // messages each carry a 50KB tool result, the post-summary state can
      // still exceed the threshold. Keep only the single newest tool
      // result's content; clear the rest in place. tool_use_id pairing is
      // preserved so the conversation stays valid for the next API call.
      const tailMicro = microCompactMessages(cleanRecent, 1)
      const finalTail = tailMicro.compacted ? tailMicro.messages : cleanRecent
      session.agent.messages = [summaryMsg, ...finalTail]
      // The lists the model saw may be in the summarized part: send them in full.
      this.forgetNotes(session.id)
      rebuilt = true
      // Land the compacted history now (a full rewrite the next save would
      // make anyway): until then a hard kill restores the pre-compact raw
      // under a UI log that already shows the summary row.
      this.saveAgentState(session)

      const estimatedTokens = estimateMessageTokens(session.agent.messages) + estimateMessageTokens([{ role: 'user', content: session.systemPrompt }])
      return { summary: summaryText, olderCount, estimatedTokens }
    } finally {
      if (!rebuilt) {
        // Roll back the compact turn: drop whatever run() appended (instruction
        // and any partial assistant reply) and put back the pre-run trailing
        // message in case the instruction was coalesced into it.
        session.agent.messages.length = preRunLen
        session.agent.messages[preRunLen - 1] = preRunTail
      }
    }
  }

  /**
   * User-initiated compact — the single entry point for all channels.
   *
   * Operates ONLY on `rawMessages` (the LLM-facing history). The UI log
   * is left intact: the user keeps seeing the full conversation, but the
   * agent only sees the summarized version on its next call. This mirrors
   * the auto-compact flow so the two paths produce identical session state.
   * (Earlier this method also rebuilt the UI log into "summary + recent N",
   * which was confusing — the UI looked compacted while auto-compact left
   * it unchanged. Single behavior now.)
   *
   * Side effects on success:
   *   - rawMessages is replaced with [summary, ...recent] (selfCompactSession)
   *   - one notification is appended to the UI log so the user has a
   *     visible record that compaction happened, plus the summary text
   *     that was actually sent to the LLM
   *   - chat-stream `system` + `compacted` events fire for live UI updates
   *   - evo run is enqueued (mirrors turn-end auto-compact)
   *
   * Returns a status string or throws on unexpected errors.
   */
  async compactSession(
    sessionId: string,
    opts?: { onProgress?: (status: 'started' | 'summarizing' | 'done') => void },
  ): Promise<'nothing' | 'compacted' | 'cancelled' | 'running' | 'already' | 'no_session'> {
    // Before the lookup: the UI is seeded only after beginCompact, past
    // refreshStaleHistory's guard.
    this.reloadIfWrittenElsewhere(this.findRootSessionId(sessionId))
    let session = this.sessions.get(sessionId)
    if (!session) {
      try { session = await this.ensureSession(sessionId) } catch { return 'no_session' }
    }
    if (this.isSessionRunning(sessionId)) return 'running'
    if (session.isCompacting) return 'already'

    // Feasibility gate BEFORE the preflight notice — same shared computation
    // as selfCompactSession (see compactCut), so "gate said yes, compact said
    // no" can't happen for the nothing-to-compact case. After this gate the
    // only reachable null from selfCompactSession is the empty-summary /
    // session-evicted case, which gets an explicit close-out notice below.
    const rawCount = session.agent.messages.length
    if (compactCut(session.agent.messages) === 0) return 'nothing'

    const ac = await this.beginCompact(sessionId)
    if (!ac) return 'no_session'

    opts?.onProgress?.('started')
    opts?.onProgress?.('summarizing')

    // Route notifications to root vs sub-session log depending on context.
    const taskId = session.parentId ? session.id : undefined

    // Pre-flight notice — same UX as auto-compact.
    const preflightText = `Compacting context (${Math.round((session.lastContextTokens || 0) / 1000)}K tokens)…`
    this.emitEvent(sessionId, { type: 'system', text: preflightText, taskId })

    try {
      const result = await this.selfCompactSession(sessionId, ac.signal)
      if (!result) {
        // Preflight already went out — close it out (empty summary from the
        // LLM, or session evicted mid-call). Silent return left an orphan
        // "Compacting context…" with no outcome line in the chat log.
        this.emitEvent(sessionId, { type: 'system', text: 'Compaction skipped — no summary produced', taskId })
        return 'nothing'
      }

      // Update token estimate (selfCompactSession already replaced rawMessages).
      session.lastContextTokens = result.estimatedTokens

      // Surface what happened in the UI log + chat stream. We do NOT rewrite
      // the UI log with "summary + recent" — keep the full visible history.
      // Same shape as auto-compact: small system notification + a user-role
      // message carrying the summary text (so it renders as a normal turn).
      const noticeText = `Context compacted: ${result.olderCount} older messages summarized`
      this.emitEvent(sessionId, { type: 'system', text: noticeText, taskId })
      this.emitEvent(sessionId, { type: 'user', text: `[Conversation Summary — ${result.olderCount} messages compacted]\n${result.summary}`, agentName: 'user', report: true, compactSummary: true, taskId })
      this.emitEvent(sessionId, { type: 'compacted', totalTokens: result.estimatedTokens, taskId })
      console.debug(`[SessionManager] Compact ${sessionId}: ${result.olderCount} older messages summarized, raw ${rawCount} → ${session.agent.messages.length}`)

      // Manual /compact: enqueue evo immediately. selfCompactSession set
      // `compactedThisTurn = true`; we consume + clear it here so a manual
      // compact between turns doesn't double-fire when the next turn ends.
      this.enqueueEvoForCompactedTurn(session)

      return 'compacted'
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      // A cancel is read off our own signal, not the error text: a real
      // provider rejects the aborted fetch with an AbortError that leaves run()
      // before selfCompactSession's own 'Self-compact cancelled' throw. A model
      // error / idle timeout is a failure and takes the rethrow path below.
      // Not 'nothing': the notice is the whole reply, and callers answer
      // 'nothing' with "Nothing to compact".
      if (ac.signal.aborted) {
        this.emitEvent(sessionId, { type: 'system', text: 'Compact cancelled' })
        return 'cancelled'
      }
      // Rethrow path: callers only log / toast the error — nothing lands in
      // the persistent chat log, so close out the preflight here first.
      this.emitEvent(sessionId, { type: 'system', text: 'Compaction failed — context unchanged', taskId })
      throw err
    } finally {
      this.endCompact(sessionId)
      opts?.onProgress?.('done')
    }
  }

  /**
   * Set raw agent messages directly (for compact rebuild).
   */
  setAgentMessages(sessionId: string, messages: AnthropicMessage[]): void {
    const session = this.sessions.get(sessionId)
    if (session) session.agent.messages = messages
  }

  /** Get raw agent messages (for compact). */
  getAgentMessages(sessionId: string): AnthropicMessage[] | null {
    return this.sessions.get(sessionId)?.agent.messages ?? null
  }

  // ── Delete a single exchange (one user turn + its responses) ────────

  /**
   * Delete one exchange from a root session, identified by `userOrdinal` — the
   * 0-based index of the target user turn among all `role === 'user'` messages
   * in the UI log (the admin computes the same ordinal from the rendered list,
   * so client/server message-id divergence never matters).
   *
   * Two layers, matching the two message streams:
   *  - UI log (`messages`): SOFT delete — the target user message and every
   *    following message up to (not including) the next user message get
   *    `deleted: true`. Array length is unchanged (messageCount semantics hold),
   *    so the turn stays visible, greyed out.
   *  - Raw log (`rawMessages`, LLM-facing): PHYSICAL delete — by the row's
   *    `stamp` (its arrival stamp, which leads its raw text block) when it has
   *    one: that block and its images, plus the reply when the row owns it
   *    (deleteRawBlock). A row from before stamps (or one whose stamp raw
   *    doesn't hold — a caller that didn't pass it on) falls back to matching
   *    the UI user text against a raw user turn (both normalized, see
   *    normalizeTurnText), removed from that turn's start to the next user
   *    turn start (so tool_use/tool_result pairs never split). Either way
   *    `repairConversationMessages` cleans the seam.
   *
   * The two halves move together: a turn after the last compaction must be
   * located in raw, or the delete is refused (`'raw_unmatched'`, nothing
   * changes) — a UI-only delete would leave the model with a turn the user
   * thinks is gone. Without a stamp that covers a raw turn merged from several
   * UI rows (queue batch, Stop fold, run()'s merge into a dangling turn): one
   * row can't be cut out of it by text; a stamped row is its own block there.
   * A stamp held by more than one UI row or raw block is refused too. A turn
   * BEFORE the last compaction summary is mostly gone from raw (raw keeps the
   * summary): its stamped block, if compactCut kept it in the tail, is
   * removed with it; otherwise the delete is UI-only, `'deleted'`. A summary
   * row itself is refused (`'raw_unmatched'`): deleting raw's summary would
   * drop the compacted history.
   *
   * Rejects while the session is running or compacting (raw mutation mid-turn
   * would corrupt the in-flight conversation). Memory + disk stay in sync: a
   * live session's `agent.messages` / UI log are updated in place then persisted;
   * a cold session is edited on disk directly.
   *
   * Also rejects once the UI log has archived segments (`archiveCount > 0`) —
   * see the `'archived'` note below.
   */
  async deleteExchange(
    sessionId: string,
    userOrdinal: number,
    archiveCount: number,
  ): Promise<'deleted' | 'running' | 'compacting' | 'not_found' | 'no_exchange' | 'archived' | 'raw_unmatched'> {
    const rootId = this.findRootSessionId(sessionId)
    if (this.isSessionRunning(rootId)) return 'running'
    if (this.isSessionCompacting(rootId)) return 'compacting'
    // The UI log is read (and soft-deleted) before raw is: both copies
    // current first.
    this.reloadIfWrittenElsewhere(rootId)

    const info = this.getSessionById(rootId)
    if (!info) return 'not_found'

    // `userOrdinal` is positional over the log both sides can see, so it is only
    // meaningful while client and server agree on where the log starts. Archiving
    // moves that start forward: a chat panel that was open across the compact
    // still counts from the pre-archive top, and an ordinal computed there maps
    // onto a DIFFERENT turn here — a silently wrong delete. `archiveCount` is the
    // client's anchor — the segment count its view was opened against (from the
    // subscribe/reattach snapshot or the REST log read) — so a match means both
    // sides count from the same top. Compare against the committed segments on
    // disk, not memory: they are the truth about what was archived.
    if (countArchiveSegments(this.sessionDir(info.agentId), fileSegment(rootId)) !== archiveCount) return 'archived'

    const uiState = this.getUIState(rootId)
    if (!uiState) return 'not_found'
    const messageLog = uiState.messageLog

    // Locate the target user turn + its response span in the UI log.
    let start = -1
    let seen = -1
    for (let i = 0; i < messageLog.length; i++) {
      if (messageLog[i].role !== 'user') continue
      // Align with the admin's isMainConversationMessage taskId filter (types.ts):
      // it counts ordinals on the subset excluding sub-agent (taskId) messages, so
      // skip them here too or the ordinal drifts and we'd delete the wrong turn.
      if (messageLog[i].taskId) continue
      seen++
      if (seen === userOrdinal) { start = i; break }
    }
    if (start === -1) return 'no_exchange'

    // Summary rows are refused; the last one splits the log: raw holds only the
    // turns after it (see the doc comment for why that line isn't exact).
    if (isCompactSummaryRow(messageLog[start])) return 'raw_unmatched'
    let summaryAt = -1
    for (let i = messageLog.length - 1; i >= 0; i--) {
      const m = messageLog[i]
      if (m.role === 'user' && !m.taskId && isCompactSummaryRow(m)) { summaryAt = i; break }
    }

    // Soft-delete the UI span (new objects so the admin's memoized rows re-render).
    const newLog = messageLog.slice()
    for (let i = start; i < newLog.length; i++) {
      if (i > start && newLog[i].role === 'user') break
      newLog[i] = { ...newLog[i], deleted: true }
    }

    const live = this.sessions.get(rootId)
    // Read lazily: a pre-summary row without a stamp is UI-only and never needs it.
    let raw: AnthropicMessage[] | undefined
    const rawSource = (): AnthropicMessage[] => raw ??= live
      ? (live.agent.messages as AnthropicMessage[])
      : (this.loadAgentState(rootId, info.agentId) as AnthropicMessage[])
    let newRaw: AnthropicMessage[] | null = null
    const stamp = messageLog[start].stamp
    if (stamp) {
      if (messageLog.filter((m) => m.role === 'user' && !m.taskId && m.stamp === stamp).length > 1) return 'raw_unmatched'
      const hit = this.deleteRawBlock(rawSource(), stamp)
      if (hit === 'ambiguous') {
        console.debug(`[SessionManager] deleteExchange ${rootId}: UI turn #${userOrdinal} stamp held by several raw blocks — refused`)
        return 'raw_unmatched'
      }
      newRaw = hit
    }

    if (!newRaw && start < summaryAt) {
      this.replaceMessageLog(rootId, newLog)
      console.debug(`[SessionManager] deleteExchange ${rootId}: soft-deleted UI turn #${userOrdinal} (before the last compaction — UI only)`)
      return 'deleted'
    }

    // A stamped row whose block raw lacks never reached the model's history
    // (queued, then lost to a restart before the drain; a send that threw
    // after the append) — refused: the text match would land on another
    // turn with the same text. Only rows from before stamps match by text.
    if (!newRaw && !stamp) newRaw = this.deleteRawTurnByText(messageLog, start, summaryAt, rawSource())
    if (!newRaw) {
      console.debug(`[SessionManager] deleteExchange ${rootId}: UI turn #${userOrdinal} not located in raw — refused`)
      return 'raw_unmatched'
    }

    // Raw and UI are separate files; each write here is a full atomic rewrite
    // (the raw array shrank, the UI rows were replaced).
    const repaired = repairConversationMessages(newRaw, `[Session:${rootId}]`)
    // The deleted turn may have carried the lists the next turn would take as seen.
    this.forgetNotes(rootId)
    if (live) {
      live.agent.messages = repaired
      this.saveAgentState(live)
    } else if (!this.deletedSessionIds.has(rootId)) {
      writeRawLog(rawLogPath(this.sessionDir(info.agentId), fileSegment(rootId)), repaired)
    }

    this.replaceMessageLog(rootId, newLog)
    console.debug(`[SessionManager] deleteExchange ${rootId}: soft-deleted UI turn #${userOrdinal}, raw ${rawSource().length}→${newRaw.length}`)
    return 'deleted'
  }

  /** deleteExchange's text fallback for a row from before stamps: the
   *  normalized row text located among raw turn starts (deleteRawTurn).
   *  Legacy rows only match legacy turns — stamped rows are left out of the
   *  occurrence count and the raw turns their stamps lead are left out of
   *  the candidates, so a newer turn with the same text (or a stamped row
   *  whose raw copy is missing) can't shift the count onto the wrong turn. */
  private deleteRawTurnByText(messageLog: SessionMessage[], start: number, summaryAt: number, rawSource: AnthropicMessage[]): AnthropicMessage[] | null {
    const target = normalizeTurnText(messageLog[start].content)
    const stamped = new Set<string>()
    for (const m of messageLog) if (m.stamp) stamped.add(`[${m.stamp}]`)
    // Occurrence of this text among the live (not deleted) unstamped user rows
    // after the summary, counted from both ends — lets duplicate prompts ("hi"
    // sent twice) map to the right raw turn. Same taskId skip as the ordinal loop.
    let fromStart = 0
    let fromEnd = 0
    for (let i = summaryAt + 1; i < messageLog.length; i++) {
      const m = messageLog[i]
      if (m.role !== 'user' || m.taskId || m.stamp || m.deleted || normalizeTurnText(m.content) !== target) continue
      if (i <= start) fromStart++
      if (i >= start) fromEnd++
    }
    // The same rank among the raw candidates no stamped row owns, mapped back
    // onto deleteRawTurn's candidate list (which counts every candidate).
    let total = 0
    const legacy: number[] = []
    for (const msg of rawSource) {
      if (!isRawTurnStart(msg) || rawTurnText(msg) !== target) continue
      const owned = Array.isArray(msg.content) && msg.content.some((b) => b.type === 'text' && stamped.has(b.text.slice(0, b.text.indexOf(']') + 1)))
      if (!owned) legacy.push(total)
      total++
    }
    const at = legacy[fromStart - 1]
    if (at === undefined || at !== legacy[legacy.length - fromEnd]) return null
    return this.deleteRawTurn(rawSource, target, at + 1, total - at)
  }

  /** Remove the raw copy of the UI row stamped `stamp`: its `[<stamp>] …` text
   *  block plus the image blocks right before it (buildInput / batchInput put
   *  a message's images ahead of its text). A later user text in the same
   *  message is a later row (queue batch, Stop fold, run()'s merge into a
   *  dangling turn) and owns the reply; otherwise the reply goes too, through
   *  to the next turn start, and what the message keeps (tool results it
   *  answers, earlier rows' blocks) merges into the next turn's opening — the
   *  same seam as deleteRawTurn. The turn's output-limit notes go with it.
   *  Returns the new array; null when no block
   *  carries the stamp; 'ambiguous' when more than one does. */
  private deleteRawBlock(raw: AnthropicMessage[], stamp: string): AnthropicMessage[] | null | 'ambiguous' {
    const tag = `[${stamp}]`
    let hit: { i: number; j: number } | null = null
    for (let i = 0; i < raw.length; i++) {
      const c = raw[i].content
      if (raw[i].role !== 'user' || !Array.isArray(c)) continue
      for (let j = 0; j < c.length; j++) {
        const b = c[j]
        if (b.type !== 'text' || !b.text.startsWith(tag)) continue
        if (hit) return 'ambiguous'
        hit = { i, j }
      }
    }
    if (!hit) return null
    const { i, j } = hit
    const content = raw[i].content as ContentBlock[]
    let from = j
    for (let b = content[from - 1]; b && (b.type === 'image' || (b.type === 'text' && b.text.startsWith('[image removed: '))); b = content[from - 1]) from--
    const rest = [...content.slice(0, from), ...content.slice(j + 1)]
    if (content.slice(j + 1).some((b) => b.type === 'text' && !b.text.startsWith('[image removed: '))) {
      return [...raw.slice(0, i), { ...raw[i], content: rest }, ...raw.slice(i + 1)]
    }
    let end = raw.length
    for (let k = i + 1; k < raw.length; k++) {
      if (isRawTurnStart(raw[k])) { end = k; break }
    }
    const tail = raw.slice(end)
    if (tail.length > 0) tail[0] = withoutLeadingNotes(tail[0])
    if (rest.length === 0) return [...raw.slice(0, i), ...tail]
    const next = tail[0]
    if (next && Array.isArray(next.content)) {
      return [...raw.slice(0, i), { role: 'user', content: [...rest, ...next.content] }, ...tail.slice(1)]
    }
    return [...raw.slice(0, i), { role: 'user', content: rest }, ...tail]
  }

  /** Locate the raw user turn whose text matches `target` — the `fromStart`-th
   *  match counted from the start AND the `fromEnd`-th from the end; the two
   *  must agree, or the turn can't be told apart (a duplicate prompt with one
   *  copy merged / compacted on one side) — and remove it through to the next
   *  user turn start (keeps tool_use/tool_result pairs intact). A turn that
   *  run() merged into the previous batch's results message (soft interrupt)
   *  leaves those results behind — they answer the previous turn. Returns the
   *  new array, or null when no single turn matches. */
  private deleteRawTurn(raw: AnthropicMessage[], target: string, fromStart: number, fromEnd: number): AnthropicMessage[] | null {
    const starts: number[] = []
    for (let i = 0; i < raw.length; i++) {
      if (isRawTurnStart(raw[i]) && rawTurnText(raw[i]) === target) starts.push(i)
    }
    const start = starts[fromStart - 1]
    if (start === undefined || start !== starts[starts.length - fromEnd]) return null
    let end = raw.length
    for (let i = start + 1; i < raw.length; i++) {
      if (isRawTurnStart(raw[i])) { end = i; break }
    }
    const opening = raw[start].content
    const results = Array.isArray(opening) ? opening.filter((b) => b.type === 'tool_result') : []
    const tail = raw.slice(end)
    if (tail.length > 0) tail[0] = withoutLeadingNotes(tail[0])
    if (results.length === 0) return [...raw.slice(0, start), ...tail]
    // Right after their assistant, merged into the next turn's opening when
    // there is one (roles must alternate; tool_result blocks lead).
    const next = tail[0]
    if (next && Array.isArray(next.content)) {
      return [...raw.slice(0, start), { role: 'user', content: [...results, ...next.content] }, ...tail.slice(1)]
    }
    return [...raw.slice(0, start), { role: 'user', content: results }, ...tail]
  }

  // ── Phase 2: deleteSession (SQLite only) ──────────────────────────

  /**
   * Delete a session and all descendants from SQLite.
   * Does NOT delete log files — use deleteSessionLogs for that.
   * Order: delete_log first (needs SQLite to find children), then deleteSession.
   */
  async deleteSession(sessionId: string): Promise<string[]> {
    cancelOwedForSession(this.db, sessionId, 'delete')
    const allIds: string[] = [sessionId, ...this.queryStore.listDescendantIds(sessionId)]
    for (const id of allIds) extensionSessionAccess.revokeSession(this.workspaceRoot, id, 'session-deleted')
    // Stop if running
    const session = this.sessions.get(sessionId)
    if (session) {
      if (session.abortController) {
        session.abortController.abort(abortReason('delete'))
        session.abortController = null
      }
      // Clear BEFORE awaiting the promise: the aborted turn's drainQueue would
      // otherwise see an armed continue_task flag and run a real kick turn.
      session.selfKick = false
      if (session.promise) {
        try { await session.promise } catch { /* expected */ }
      }
      this.sessions.delete(sessionId)
    }

    // Stop the descendants collected before awaiting the parent.
    for (const id of allIds.slice(1)) {
      const childSession = this.sessions.get(id)
      if (childSession) {
        if (childSession.abortController) {
          childSession.abortController.abort(abortReason('delete'))
          childSession.abortController = null
        }
        childSession.selfKick = false
        this.sessions.delete(id)
      }
    }

    // Dissolve any active goal bindings touching the doomed ids BEFORE the
    // rows go away — the goal record lives on G's row, so this is the last
    // moment it can be read. Deleting G would otherwise leave W's dangling
    // back-pointer (🎯 badge, stale banner); deleting W would leave a
    // forever-"active" goal with no worker. Reads the db, not memory.
    dissolveGoalBindingsFor(this.db, allIds)

    // Batch delete from SQLite
    for (const id of allIds) {
      this.db.delete(agentSessions).where(eq(agentSessions.id, id)).run()
    }
    // The folder itself goes with the files (findAndDeleteSessionFile).
    for (const id of allIds) {
      this.forgetNotes(id)
      this.todoStaleAt.delete(id)
    }

    // Drop any in-memory UI state, pending debounced writes, and event
    // listeners for the deleted tree. Mark the ids as tombstoned so that a
    // racing background save (e.g. an outstanding WS `saveSession` closure
    // capturing the now-stale state) can detect deletion and bail.
    for (const id of allIds) {
      this.uiStore.purge(id)
      this.deletedSessionIds.add(id)
      this.stateStore.forgetRowWrites(id)
    }

    // Sweep the tombstones once the race window (persist debounce + any in-flight
    // WS save) has passed, so the Set doesn't grow unbounded on a long-running
    // process. unref() so this timer never keeps the process alive.
    const tombstoned = [...allIds]
    setTimeout(() => {
      for (const id of tombstoned) this.deletedSessionIds.delete(id)
    }, SessionManager.TOMBSTONE_TTL_MS).unref?.()

    console.debug(`[SessionManager] Deleted ${allIds.length} sessions from SQLite (root: ${sessionId})`)
    return allIds
  }

  /**
   * Archive a session + all descendants: set archivedAt in SQLite, stop in-flight work,
   * drop in-memory state. Log files and SQLite rows are preserved so the UI can still
   * view the session in detail. Returns total count of archived sessions.
   */
  async archiveSessionTree(sessionId: string): Promise<number> {
    const allIds: string[] = [sessionId, ...this.queryStore.listDescendantIds(sessionId)]

    const now = Date.now()
    for (const id of allIds) {
      this.db.update(agentSessions).set({ archivedAt: now })
        .where(eq(agentSessions.id, id)).run()
      await this.archiveSession(id)
      this.forgetNotes(id)
      this.todoStaleAt.delete(id)
    }
    // An archived root's to-do list goes (by path); a sub-tree leaves its root's.
    if (!sessionId.includes('>')) removeTodoDir(this.workspaceRoot, sessionId)
    return allIds.length
  }

  /**
   * Archive a session: stop in-flight work and drop from in-memory maps.
   * SQLite records and log files are preserved — archivedAt is set by the caller.
   */
  async archiveSession(sessionId: string): Promise<void> {
    cancelOwedForSession(this.db, sessionId, 'archive')
    const session = this.sessions.get(sessionId)
    if (session) {
      if (session.abortController) {
        session.abortController.abort(abortReason('archive'))
        session.abortController = null
      }
      // Clear BEFORE awaiting the promise: the aborted turn's drainQueue would
      // otherwise see an armed continue_task flag and run a real kick turn.
      session.selfKick = false
      if (session.promise) {
        try { await session.promise } catch { /* expected */ }
      }
      session.messageQueue = []
      this.sessions.delete(sessionId)
      this.stateStore.forgetRowWrites(sessionId)
    }
    this.uiStore.dropUIState(sessionId)
  }

  // ── Session output + status ────────────────────────────────────────

  /** get_session_output rides the generic tool-result cap (agent-loop.ts
   *  `config.limits.toolResultMax`, head-kept). For a turn transcript the
   *  conclusion is at the TAIL, so a head-kept cut drops exactly what the
   *  caller wants and also eats the trailing JSON fields. Self-cap here,
   *  tail-kept, under the generic cap so the envelope always survives. */
  private truncateOutputTail(output: string): string {
    const cap = config.limits.toolResultMax - 500   // headroom for the JSON envelope + marker
    if (output.length <= cap) return output
    return `[Output truncated: ${output.length} chars total, showing LAST ${cap}. Earlier text omitted.]\n\n` + output.slice(-cap)
  }

  getSessionOutput(sessionId: string): string {
    const session = this.sessions.get(sessionId)
    const meta = this.db.select({ stoppedAt: agentSessions.stoppedAt, agentId: agentSessions.agentId }).from(agentSessions)
      .where(eq(agentSessions.id, sessionId)).get()
    if (!session && !meta) return JSON.stringify({ code: 1, error: `session ${sessionId} not found` })
    // 'running' = a turn is in flight; 'stopped' = row stamped stopped_at (sub-agent
    // reported / user stopped); otherwise 'idle' — finished its turn, may run again.
    const status: 'running' | 'idle' | 'stopped' =
      session?.promise ? 'running' : meta?.stoppedAt ? 'stopped' : 'idle'

    let output = ''
    let lastActivityAt: string | null = null
    if (session) {
      output = session.output
      lastActivityAt = session.lastActivityAt
    } else {
      // The row the raw save wrote (metaDb: internal agents' is the global one).
      const read = () => this.metaDb(meta!.agentId).select({ output: agentSessions.output, lastActivityAt: agentSessions.lastActivityAt })
        .from(agentSessions).where(eq(agentSessions.id, sessionId)).get()
      let row = read()
      // NULL output may mean a 1.x session not yet converted (its output sits
      // in the `.json` header): probing the UI log converts it, back-filling
      // the column — then read the row again.
      if (row && row.output === null) {
        try {
          if (uiLogExists(uiLogPath(this.sessionDir(meta!.agentId), fileSegment(sessionId)))) row = read()
        } catch (err) {
          return JSON.stringify({ code: 1, error: err instanceof Error ? err.message : String(err) })
        }
      }
      output = row?.output ?? ''
      lastActivityAt = row?.lastActivityAt ?? null
    }
    return JSON.stringify({ code: 0, status, output: this.truncateOutputTail(output) || '(no output yet)', last_activity_at: lastActivityAt })
  }

  /**
   * Return a snapshot of a session's raw messages — what the LLM actually
   * saw / produced (tool calls, results, system prompts, etc.). Callers that
   * need an unchanging snapshot of the conversation should grab this, then
   * keep it (write to disk, send over wire, whatever) — the live array keeps
   * mutating as the user chats.
   *
   * Returns the in-memory array for live sessions (after a forced save so
   * subsequent disk reads stay consistent); falls back to the on-disk
   * `rawMessages` for cold sessions. Throws if the session row is missing.
   *
   * The returned array is a shallow copy — the message objects inside are
   * still references to the live state. Don't mutate them; serialize and
   * forget. JSON.stringify is the typical use.
   */
  getSessionRawMessages(sessionId: string): unknown[] {
    const row = this.db.select().from(agentSessions)
      .where(eq(agentSessions.id, sessionId)).get()
    if (!row) throw new Error(`session ${sessionId} not found in db`)

    const liveSession = this.sessions.get(sessionId)
    if (liveSession) {
      // Persist first so cold-path callers can re-read the same content.
      this.saveAgentState(liveSession)
      return Array.isArray(liveSession.agent.messages) ? [...liveSession.agent.messages] : []
    }
    return this.loadAgentState(sessionId, row.agentId)
  }

  /** Return the assembled system prompt for a live session, or null if the
   *  session isn't loaded in memory. Used by the evo enqueue path to
   *  capture the exact prompt the agent was running with at trigger time
   *  (which it then bakes into the snapshot and hands to evo / scorer). */
  getSessionSystemPrompt(sessionId: string): string | null {
    const session = this.sessions.get(sessionId)
    return session ? session.systemPrompt : null
  }

  /** Enqueue a user message directly (admin WS busy/compacting queue path).
   *  Pushes onto the single messageQueue with no `sourceSessionId` (a user
   *  message), and requests a SOFT interrupt so a busy turn yields after its
   *  current tool batch — same effect as sendUserMessage's busy branch, minus the
   *  idle/run path (the caller already established the session is busy or
   *  compacting). A compact outside a live model loop (manual /compact, or the
   *  turn-end auto-compact — abortController already null) has nothing to
   *  interrupt, so the flag is NOT set there (mirrors sendUserMessage's
   *  compacting branch): the drain would snapshot it into resumedAfterInterrupt
   *  and let continue_task arm a kick in a turn that interrupted nothing. A
   *  mid-turn auto-compact (beforeCallModel) does interrupt a live turn — the
   *  flag is set, so the turn yields at its next batch boundary instead of running on
   *  to its natural end with the message still queued. */
  async enqueueUserMessage(sessionId: string, text: string, images?: Array<{ data: string; mimeType: string }>, stamp?: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (!session) return
    // Expand @scope here too: this path (admin WS busy/compacting queue) skips
    // sendUserMessage, so without this a scoped message queued while busy would
    // reach the model with the raw marker. Warnings surface as system events.
    const scoped = await this.expandScopeMarkers(text)
    for (const w of scoped.warnings) {
      this.emitEvent(sessionId, { type: 'system', text: `⚠ ${w}` })
    }
    session.messageQueue.push({ text: scoped.text, images, stamp })
    if (!session.isCompacting || session.abortController !== null) session.interruptRequested = true
    console.debug(`[SessionManager] User message enqueued for ${sessionId} (${session.messageQueue.length} in queue)`)
  }

  /** Hard stop — abort immediately (for explicit user stop button).
   *  Never drops a queued message: fold the WHOLE messageQueue (user entries
   *  raw, agent reports with their `(from: session X)` prefix) into agent.messages
   *  BEFORE aborting, so anything already sent survives the stop and is remembered
   *  on the next wake-up. Mirrors stopSession's fold — a stop parks the work, it
   *  doesn't discard it. */
  stopUserSession(sessionId: string): void {
    this.revokeStoppedTree(sessionId)
    // The admin Stop button: same A2A outcome as stopSession (CANCELED).
    cancelOwedForSession(this.db, sessionId, 'stop')
    const session = this.sessions.get(sessionId)
    if (!session) return
    const queued = session.messageQueue
    if (queued.length > 0) {
      this.foldIntoAgentMessages(session, queued)
      console.debug(`[SessionManager] stopUserSession ${sessionId} — folded ${queued.length} un-drained message(s) into agent.messages`)
    }
    session.messageQueue = []
    session.interruptRequested = false
    // Stop must never resurrect: a pending continue_task kick dies here too.
    session.selfKick = false
    if (session.abortController) {
      session.abortController.abort()
      session.abortController = null
      // UI-only: close out pending tool blocks — the aborted tool will never
      // emit its real tool_result.
      this.markPendingToolCallsInterrupted(sessionId)
    }
    this.cancelCompact(sessionId)
    // An auto-compact in flight (not cancellable) still owns agent.messages —
    // its finally rolls the summarize turn back by length, which a repaired
    // (re-built) array here would break. The turn repairs on exit anyway.
    if (!session.isCompacting) {
      session.agent.messages = repairConversationMessages(session.agent.messages, `[Session:${sessionId}]`)
      // A fold into an idle session (a queue left by enqueueUserMessage's
      // await racing the turn end) has no turn exit to save it, and
      // landForShutdown skips idle sessions — land it now.
      if (queued.length > 0 && session.promise === null) this.saveAgentState(session)
    }
  }
}
