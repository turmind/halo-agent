/**
 * UI log builder — pure reducer that folds OrchestratorEvents into a UIState.
 *
 * Owned by SessionManager: the backend is now the source of truth for the
 * UI-visible message log. Frontends subscribe and receive snapshots/deltas,
 * but they never reconstruct log state themselves.
 *
 * Design notes:
 * - No WS, no disk I/O. Push those decisions to the caller (a new sub-session
 *   log's on-disk history arrives through applyEvent's `loadHistory`).
 * - State is mutated in place for throughput; callers that need isolation
 *   should `structuredClone` the returned snapshot.
 * - Sub-session logs are tracked in `subSessionLogs`; same shape as main.
 */
import { randomUUID } from 'node:crypto'
import type { OrchestratorEvent } from '../agents/agent-events.js'
import type { SessionMessage, ToolCallEntry, ContentBlockEntry } from './session-types.js'

// ── State types ─────────────────────────────────────────────────────

export interface TurnState {
  messageLog: SessionMessage[]
  streamBuffer: string
  streamingAgent: string
  turnToolCalls: ToolCallEntry[]
  turnContentBlocks: ContentBlockEntry[]
  currentTurnId: string
  /** Id of the in-flight assistant (stream buffer + turn blocks), assigned by
   *  the first snapshot that includes it and kept by the message the buffer is
   *  finally flushed into — so every disk write, live view and the finalized
   *  row agree on ONE id (the log file appends in-flight records under it;
   *  a fresh id per snapshot would leave one ghost assistant per write). */
  inflight?: { id: string; at: number }
}

export interface SubSessionLog extends TurnState {
  agentId: string
  agentName: string
  description: string
}

export interface UIState extends TurnState {
  contextTokens: number
  outputTokens: number
  subSessionLogs: Map<string, SubSessionLog>
}

export function createEmptyUIState(): UIState {
  return {
    messageLog: [],
    streamBuffer: '',
    streamingAgent: 'default',
    contextTokens: 0,
    outputTokens: 0,
    turnToolCalls: [],
    turnContentBlocks: [],
    currentTurnId: randomUUID(),
    subSessionLogs: new Map(),
  }
}

// ── Message ID generator ────────────────────────────────────────────

let msgCounter = 0

export function genId(): string {
  return `m_${Date.now().toString(36)}_${(++msgCounter).toString(36)}`
}

// ── Formatters ──────────────────────────────────────────────────────

export function formatToolInput(input: unknown): string {
  // Store the full input — truncation is the render layer's job (the admin
  // chat panel previews in the collapsed row and shows everything on expand).
  if (!input) return ''
  if (typeof input === 'string') return input
  const obj = input as Record<string, unknown>
  if (obj.input && typeof obj.input === 'string') return obj.input
  if (obj.path && typeof obj.path === 'string') return obj.path
  if (obj.command && typeof obj.command === 'string') return obj.command
  return JSON.stringify(input)
}

export function formatToolResult(result: unknown): string {
  if (!result) return '(empty)'
  if (typeof result === 'string') {
    try {
      const parsed = JSON.parse(result) as Record<string, unknown>
      if (parsed.toolResult) {
        const tr = parsed.toolResult as Record<string, unknown>
        if (Array.isArray(tr.content)) {
          const texts = (tr.content as Array<{ text?: string }>).map((c) => c.text ?? '').filter(Boolean)
          if (texts.length > 0) return texts.join('\n').slice(0, 500)
        }
      }
      if (parsed.text && typeof parsed.text === 'string') return parsed.text.slice(0, 500)
    } catch { /* not JSON */ }
    return result.slice(0, 500)
  }
  return JSON.stringify(result).slice(0, 500)
}

// ── Turn mutations ──────────────────────────────────────────────────

function getTarget(state: UIState, taskId?: string): TurnState {
  if (taskId) return state.subSessionLogs.get(taskId) ?? state
  return state
}

function appendThinking(target: TurnState, text: string): void {
  const last = target.turnContentBlocks[target.turnContentBlocks.length - 1]
  if (last?.type === 'thinking') last.text += text
  else target.turnContentBlocks.push({ type: 'thinking', text, turnId: target.currentTurnId })
}

function appendStream(target: TurnState, text: string, agentName: string): void {
  target.streamBuffer += text
  target.streamingAgent = agentName
  const last = target.turnContentBlocks[target.turnContentBlocks.length - 1]
  if (last?.type === 'text') last.text += text
  else target.turnContentBlocks.push({ type: 'text', text, turnId: target.currentTurnId })
}

function addToolCall(target: TurnState, entry: ToolCallEntry, msg: SessionMessage): void {
  target.turnToolCalls.push({ ...entry })
  target.turnContentBlocks.push({ type: 'tool_call', toolCall: { ...entry }, turnId: target.currentTurnId })
  target.messageLog.push(msg)
}

function setToolResult(target: TurnState, rawResult: unknown, durationMs?: number): void {
  // Store the full result string — truncation is the render layer's job
  // (InlineToolCall already previews at 120 chars; expand shows everything).
  const resultStr = typeof rawResult === 'string' ? rawResult : JSON.stringify(rawResult ?? '')
  // Attach to the FIRST entry without an output — results arrive in call
  // order (agent-loop executes tool_use blocks serially), so first-pending is
  // the one this result belongs to. Never overwrite a completed entry: that
  // keeps the interrupt marker (markPendingToolCallsInterrupted) idempotent
  // and fixes reversed attachment when a turn has parallel tool calls.
  const entry = target.turnToolCalls.find((tc) => !tc.output)
  if (entry) {
    entry.output = resultStr; entry.durationMs = durationMs
  }
  for (const b of target.turnContentBlocks) {
    if (b.type === 'tool_call' && !b.toolCall.output) {
      b.toolCall.output = resultStr; b.toolCall.durationMs = durationMs; break
    }
  }
}

// ── Flush + snapshot ────────────────────────────────────────────────

/**
 * Flush current stream buffer + accumulated tool calls into an assistant message.
 *
 * Only `contentBlocks` is attached: `addToolCall` pushes every entry into BOTH
 * turn buffers, so the blocks are a strict superset of `turnToolCalls` and a
 * `toolCalls` copy would duplicate every tool's input+output byte-for-byte in
 * the session file. Readers render blocks first and only fall back to
 * `toolCalls` for sessions written before blocks existed (design/storage.md
 * "Assistant rendering priority"). `turnToolCalls` stays in memory — it's what
 * setToolResult / markPendingToolCallsInterrupted scan.
 */
export function flushAssistantMessage(state: TurnState, taskId?: string): void {
  if (!state.streamBuffer.trim() && state.turnToolCalls.length === 0) return
  const msg: SessionMessage = {
    id: takeInflightId(state), type: 'assistant', role: 'assistant', content: state.streamBuffer,
    timestamp: Date.now(), agentName: state.streamingAgent, taskId,
  }
  state.turnToolCalls = []
  if (state.turnContentBlocks.length > 0) {
    msg.contentBlocks = [...state.turnContentBlocks]
    state.turnContentBlocks = []
    state.currentTurnId = randomUUID()
  }
  state.messageLog.push(msg)
  state.streamBuffer = ''
}

/**
 * Flush the completed portion of the current assistant turn, preserving any
 * pending tool_call (and blocks after it) in place. Used when a user message
 * arrives mid-turn: everything already produced belongs to the previous
 * assistant turn, but an in-flight tool_call must stay in the buffer so its
 * tool_result can still be attached.
 *
 * Split point: first tool_call whose output is unset. If no pending tool_call
 * exists, falls back to a full flush.
 */
export function flushCompletedAssistantMessage(state: TurnState, taskId?: string): void {
  const firstPendingIdx = state.turnContentBlocks.findIndex(
    (b) => b.type === 'tool_call' && !b.toolCall.output,
  )

  if (firstPendingIdx === -1) {
    flushAssistantMessage(state, taskId)
    return
  }

  const completed = state.turnContentBlocks.slice(0, firstPendingIdx)
  const pending = state.turnContentBlocks.slice(firstPendingIdx)

  if (completed.length === 0 && !state.streamBuffer.trim()) return

  // The completed part takes the in-flight id (it is what the snapshots showed
  // under it); the pending tail gets a fresh one on its next snapshot.
  const msg: SessionMessage = {
    id: takeInflightId(state), type: 'assistant', role: 'assistant', content: state.streamBuffer,
    timestamp: Date.now(), agentName: state.streamingAgent, taskId,
  }
  // contentBlocks only — see flushAssistantMessage on why no toolCalls copy.
  if (completed.length > 0) msg.contentBlocks = completed
  state.messageLog.push(msg)

  const pendingToolCalls: ToolCallEntry[] = []
  for (const b of pending) {
    if (b.type === 'tool_call') pendingToolCalls.push(b.toolCall)
  }

  state.streamBuffer = ''
  state.turnContentBlocks = pending
  state.turnToolCalls = pendingToolCalls
  state.currentTurnId = randomUUID()
}

/** The in-flight id, handed to the message the buffer is flushed into. */
function takeInflightId(state: TurnState): string {
  const id = state.inflight?.id ?? genId()
  state.inflight = undefined
  return id
}

/**
 * The in-flight streaming state as a temporary assistant message, or null when
 * nothing is in flight. Its id and timestamp are `state.inflight` (assigned
 * here on first use — the one mutation), so repeated snapshots and the
 * eventual flushed row share the id, and the shell the log file re-appends
 * only changes when the text does.
 */
export function inflightMessage(state: TurnState): SessionMessage | null {
  if (!state.streamBuffer.trim() && state.turnToolCalls.length === 0) return null
  state.inflight ??= { id: genId(), at: Date.now() }
  const tempMsg: SessionMessage = {
    id: state.inflight.id, type: 'assistant', role: 'assistant', content: state.streamBuffer,
    timestamp: state.inflight.at, agentName: state.streamingAgent,
  }
  // contentBlocks only — see flushAssistantMessage on why no toolCalls copy.
  if (state.turnContentBlocks.length > 0) tempMsg.contentBlocks = [...state.turnContentBlocks]
  return tempMsg
}

/**
 * Build a save snapshot that includes the current in-flight streaming state
 * as a temporary assistant message (see inflightMessage). This is what views
 * show so that reload-during-sleep preserves tool calls / partial text.
 */
export function createSaveSnapshot(state: TurnState): SessionMessage[] {
  const tempMsg = inflightMessage(state)
  return tempMsg ? [...state.messageLog, tempMsg] : state.messageLog
}

// ── Sub-session lifecycle ───────────────────────────────────────────

/** Start or resume a sub-session's log. A new log starts from `loadHistory`
 *  (the caller's read of the sub's own file), so it holds the whole history
 *  and is persisted like the root's: a whole-file overwrite. */
export function initSubSessionLog(
  state: UIState, taskId: string, agentId: string, agentName: string, text: string,
  loadHistory?: (taskId: string) => SessionMessage[],
): void {
  const existing = state.subSessionLogs.get(taskId)
  if (existing) {
    existing.agentId = agentId
    existing.agentName = agentName
    existing.streamingAgent = agentName
    if (text) {
      existing.description = text
      existing.messageLog.push({ id: genId(), type: 'user' as const, role: 'user' as const, content: text, timestamp: Date.now(), agentName })
    }
    return
  }
  const messageLog = loadHistory?.(taskId) ?? []
  if (text) messageLog.push({ id: genId(), type: 'user' as const, role: 'user' as const, content: text, timestamp: Date.now(), agentName })
  state.subSessionLogs.set(taskId, {
    agentId, agentName, description: text, streamingAgent: agentName,
    messageLog,
    streamBuffer: '', turnToolCalls: [], turnContentBlocks: [], currentTurnId: randomUUID(),
  })
}

// ── Usage helpers ───────────────────────────────────────────────────

export function buildUsageData(event: OrchestratorEvent): NonNullable<SessionMessage['usage']> {
  return {
    inputTokens: event.inputTokens ?? 0,
    outputTokens: event.outputTokens ?? 0,
    totalTokens: event.totalTokens ?? 0,
    cacheReadInputTokens: event.cacheReadInputTokens ?? 0,
    ...(event.cacheWriteInputTokens ? { cacheWriteInputTokens: event.cacheWriteInputTokens } : {}),
    ...(event.ttftMs != null ? { ttftMs: event.ttftMs } : {}),
    ...(event.e2eMs != null ? { e2eMs: event.e2eMs } : {}),
    ...(event.thinkingEffort ? { thinkingEffort: event.thinkingEffort } : {}),
  }
}

export function buildUsageMsg(
  event: OrchestratorEvent, agentName: string, taskId?: string, turnId?: string,
): SessionMessage {
  return {
    id: genId(), type: 'usage', role: 'system',
    content: `[Usage] in=${event.inputTokens ?? 0} out=${event.outputTokens ?? 0} cache=${event.cacheReadInputTokens ?? 0}`,
    timestamp: Date.now(), agentName, taskId,
    usage: buildUsageData(event), modelId: event.modelId, turnId,
  }
}

// ── Reducer result ──────────────────────────────────────────────────

/**
 * The log an event changed and when to rewrite its file — one rule for the
 * root's log and a sub-session's (its own file), see applyEvent.
 */
export interface ApplyResult {
  /** The sub-session whose log changed; absent = the root's log. */
  taskId?: string
  /** 'flush' = write now (turn end), 'debounce' = coalesce within 500ms,
   *  absent = no write (the next one carries the change). */
  persist?: 'flush' | 'debounce'
}

/**
 * Apply an event to the UI state. Mutates `state` in place.
 *
 * Persist rule, identical for root and sub-session logs:
 *  - context, user, system → debounce;
 *  - turn end (root `complete`, sub `agent_done`) → flush;
 *  - tool_call, tool_result, usage, error, call_discarded → flush: the points
 *    where SessionManager writes the raw log too (tool_use, each result, the
 *    finished call, an abandoned partial), so both files hold the same model
 *    -visible content at every write (a debounce would leave the UI behind);
 *  - everything else (deltas, thinking, stream, agent_start, followup_start,
 *    queued_message, compacted) → no write; the next write carries it.
 * Interrupts flush through the store (flushSession / flushSubSession).
 *
 * `loadHistory` returns a sub-session's on-disk UI log; every new sub-log
 * starts from it.
 */
export function applyEvent(
  state: UIState, event: OrchestratorEvent, loadHistory?: (taskId: string) => SessionMessage[],
): ApplyResult {
  const agentName = event.agentName ?? 'default'
  const taskId = event.taskId
  const result: ApplyResult = { taskId }

  // Lazy sub-session entry: a sub-session can keep producing events while the
  // root's `subSessionLogs` map is empty (e.g. server restart re-built root
  // state from disk, but the in-memory map starts blank). Without an entry,
  // `getTarget` would silently fall back to root and the sub-agent's stream/
  // tool/usage all leak into the parent file. Initialize on first sight so
  // routing is correct from this event onward. agent_start has its own init
  // path; agent_done deletes after handling and would leave a stub.
  if (taskId
      && event.type !== 'agent_start'
      && event.type !== 'agent_done'
      && !state.subSessionLogs.has(taskId)) {
    // agentId is identity; never fall back to the display name (`agentName`)
    // — that's what split the on-disk dir into `Developer/` vs `developer/`.
    // An empty id here is harmless: the store resolves the real id from the
    // session/db by taskId, not from this field.
    initSubSessionLog(state, taskId, event.agentId ?? '', agentName, '', loadHistory)
  }

  switch (event.type) {
    // Streaming chunks land in the turn blocks as they arrive; the whole
    // `thinking` / `stream` that follows is stamped `streamed` and skipped so
    // the text isn't appended twice. Deltas don't trigger a save — the usage /
    // tool events that follow do.
    case 'thinking_delta':
      appendThinking(getTarget(state, taskId), event.text ?? '')
      break

    case 'stream_delta':
      appendStream(getTarget(state, taskId), event.text ?? '', agentName)
      break

    case 'thinking':
      if (event.streamed) break
      appendThinking(getTarget(state, taskId), event.text ?? '')
      break

    case 'stream':
      if (event.streamed) break
      appendStream(getTarget(state, taskId), event.text ?? '', agentName)
      break

    case 'agent_start':
      if (!taskId) {
        state.messageLog.push({
          id: genId(), type: 'agent_start', role: 'system',
          content: `${agentName} started: ${event.text ?? ''}`,
          timestamp: Date.now(), agentName, taskId,
        })
      }
      if (taskId) initSubSessionLog(state, taskId, event.agentId ?? '', agentName, event.fullText ?? event.text ?? '', loadHistory)
      break

    case 'agent_done':
      if (!taskId) {
        flushAssistantMessage(state, taskId)
        state.messageLog.push({
          id: genId(), type: 'agent_done', role: 'system',
          content: `${agentName} completed task`,
          timestamp: Date.now(), agentName, taskId,
        })
      }
      if (taskId) {
        const sub = state.subSessionLogs.get(taskId)
        if (sub) flushAssistantMessage(sub)
        result.persist = 'flush'
      }
      break

    case 'tool_call': {
      const inputStr = formatToolInput(event.toolInput)
      const entry: ToolCallEntry = { name: event.toolName ?? '', input: inputStr, toolUseId: event.toolUseId }
      const msg: SessionMessage = {
        id: genId(), type: 'tool_call', role: 'system',
        content: `${agentName} → ${event.toolName}: ${inputStr}`,
        timestamp: Date.now(), agentName, taskId,
        toolName: event.toolName, toolInput: event.toolInput,
      }
      addToolCall(getTarget(state, taskId), entry, msg)
      result.persist = 'flush'
      break
    }

    case 'tool_result': {
      const target = getTarget(state, taskId)
      // Pass raw result — setToolResult stores the full string.
      // formatToolResult (500-char truncation) is kept only for the human-readable
      // `content` summary line; the actual output stored in toolCalls[].output
      // and toolOutput is always complete.
      setToolResult(target, event.toolResult, event.durationMs)
      const resultSummary = formatToolResult(event.toolResult)
      target.messageLog.push({
        id: genId(), type: 'tool_result', role: 'system',
        content: `Result: ${resultSummary}`,
        timestamp: Date.now(), agentName, taskId,
        toolOutput: event.toolResult, durationMs: event.durationMs,
      })
      result.persist = 'flush'
      break
    }

    case 'call_discarded': {
      // A failed model call is being retried: its streamed text / thinking
      // never reaches the model's history (the retry re-streams from scratch),
      // so drop it from the turn too. Its blocks carry the current turnId —
      // the failed call never got the `usage` that rotates it. Text is always
      // the tail of the stream buffer (the call streamed last).
      const target = getTarget(state, taskId)
      let dropped = 0
      target.turnContentBlocks = target.turnContentBlocks.filter((b) => {
        if ((b.type !== 'text' && b.type !== 'thinking') || b.turnId !== target.currentTurnId) return true
        if (b.type === 'text') dropped += b.text.length
        return false
      })
      if (dropped > 0) target.streamBuffer = target.streamBuffer.slice(0, target.streamBuffer.length - dropped)
      result.persist = 'flush'
      break
    }

    case 'followup_start':
      flushAssistantMessage(state)
      break

    case 'usage': {
      if (!taskId) {
        state.contextTokens = (event.totalTokens ?? 0)
          + (event.cacheReadInputTokens ?? 0)
          + (event.cacheWriteInputTokens ?? 0)
        state.outputTokens += event.outputTokens ?? 0
        state.messageLog.push(buildUsageMsg(event, agentName, taskId, state.currentTurnId))
        state.currentTurnId = randomUUID()
      }
      if (taskId) {
        const sub = state.subSessionLogs.get(taskId)
        if (sub) {
          // No flush here: at usage time every tool_call of this model call is
          // still pending (tools run after the loop yields usage), so flushing
          // would split thinking/text from the tool_calls into two assistant
          // messages. Mirror the root path — the turn buffer is persisted at
          // agent_done / the next user or system event / the interrupt flush.
          sub.messageLog.push(buildUsageMsg(event, agentName, taskId, sub.currentTurnId))
          sub.currentTurnId = randomUUID()
        }
      }
      result.persist = 'flush'
      break
    }

    case 'complete':
      flushAssistantMessage(state)
      state.turnToolCalls = []
      state.turnContentBlocks = []
      state.inflight = undefined
      state.currentTurnId = randomUUID()
      result.persist = 'flush'
      break

    case 'context': {
      const ctxMsg: SessionMessage = {
        id: genId(), type: 'context', role: 'system',
        content: `[System Prompt: ${agentName}]`,
        timestamp: Date.now(), agentName, taskId,
        systemPrompt: event.systemPrompt,
      }
      if (!taskId) {
        state.messageLog.push(ctxMsg)
      } else {
        if (!state.subSessionLogs.has(taskId)) {
          // agentId is identity; never fall back to the display name. The real
          // dir id is resolved by taskId when the store persists, so an empty id
          // here is harmless. (Earlier `?? agentName` caused split dirs like
          // `Developer/` vs `developer/`.)
          initSubSessionLog(state, taskId, event.agentId ?? '', agentName, '', loadHistory)
        }
        state.subSessionLogs.get(taskId)!.messageLog.push(ctxMsg)
      }
      result.persist = 'debounce'
      break
    }

    case 'queued_message':
      flushAssistantMessage(state)
      break

    case 'system': {
      // Route by taskId — sub-agents push to their own sub-session log so
      // their compaction noise doesn't leak into the root conversation.
      // Flush whatever assistant content has been buffered so far so the
      // notification lands at the right position in the chat flow.
      const target = getTarget(state, taskId)
      flushCompletedAssistantMessage(target, taskId)
      target.messageLog.push({
        id: genId(), type: 'notification', role: 'system',
        content: event.text ?? '', timestamp: Date.now(), agentName: 'System',
        ...(event.compactStart ? { compactStart: true } : {}),
      })
      result.persist = 'debounce'
      break
    }

    case 'error':
      // Same split as a user / system row, on the root log the row lands in —
      // the admin adds the error frame with no taskId, so placeAroundStreaming
      // splits the ROOT bubble for a sub-session's error too.
      flushCompletedAssistantMessage(state)
      state.messageLog.push({
        id: genId(), type: 'notification', role: 'system',
        content: `Error: ${event.error}`, timestamp: Date.now(), agentName, taskId,
      })
      // Lands in the root log even for a sub-session (existing routing), so
      // it's the root's file that changes.
      result.taskId = undefined
      result.persist = 'flush'
      break

    case 'compacted':
      // Only the root agent's context tokens drive the user-visible token
      // ring. Sub-agent compactions leave the root counter alone.
      if (!taskId) state.contextTokens = event.totalTokens ?? 0
      break

    case 'user': {
      const target = getTarget(state, taskId)
      flushCompletedAssistantMessage(target)
      target.messageLog.push({
        id: genId(), type: 'user', role: 'user',
        content: event.text ?? '', timestamp: Date.now(),
        ...(event.compactSummary ? { compactSummary: true } : {}),
        ...(event.stamp ? { stamp: event.stamp } : {}),
      })
      result.persist = 'debounce'
      break
    }
  }

  return result
}
