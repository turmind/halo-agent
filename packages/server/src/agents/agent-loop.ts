/**
 * AgentLoop — provider-agnostic agent loop with tool execution.
 *
 * Subclasses implement `callModel()` to handle the actual LLM API call.
 * The loop logic (user message → model call → tool execution → repeat) lives here.
 */
import { config } from '../config.js'

/**
 * Sentinel prefixes for tool outcomes. Tools tag their own output so the UI
 * can color-code without parsing the body — the old `includes('Error:')`
 * heuristic misfired on perfectly fine file_read results that happened to
 * mention exception classes in source/docstrings.
 *
 *   __TOOL_ERROR__  red — actual failure (exception, exit code, unknown tool)
 *   __TOOL_WARN__   yellow — user-visible problem the tool deliberately
 *                   surfaces (bad arg, file too big, timeout, etc.) — the
 *                   call didn't crash but the user should see it
 *
 * The marker is the FIRST line of the result text; the rest is the actual
 * message the LLM sees. The admin UI strips the marker before rendering.
 */
export const TOOL_ERROR_MARKER = '__TOOL_ERROR__'
export const TOOL_WARN_MARKER = '__TOOL_WARN__'

/** Thrown by the agent loop when a single model call exceeds
 *  `config.timeout.modelRequest`. SessionManager's catch matches this to route
 *  the failure into the transient-network retry branch (a hung connection is a
 *  transport failure, not a model-semantic error). */
export const MODEL_TIMEOUT_ERROR = 'Model request timed out'

/** Appended to the text a streaming reply had already produced when the caller
 *  aborted the model call mid-stream; the two are pushed together as the
 *  assistant turn (see `run()`'s model-call `finally`). Without it the partial
 *  existed only as `text_delta` events: the UI showed and persisted it while the
 *  model's history had no assistant turn at all. */
export const INTERRUPTED_REPLY_MARKER = '\n\n[reply interrupted by the user here — the text above is what was shown before the cut]'

/** Same landing for a reply a model error cut off when the turn gives up (no
 *  retry): SessionManager pushes the streamed text + this marker, so the raw
 *  history keeps the half the UI showed and kept. */
export const ERROR_REPLY_MARKER = '\n\n[reply cut off here by an error — the text above is what was shown before the failure]'

/** Same landing for a reply still streaming when the server shut down
 *  (SessionManager.landForShutdown): only on disk — the live history is left
 *  alone, the run keeps going until the process exits. */
export const SHUTDOWN_REPLY_MARKER = '\n\n[reply cut off here by a server restart — the text above is what was shown before it]'

/** Responses in a row cut off at the output token limit that the loop continues
 *  on its own before the turn gives up; a tool that ran starts the count over. */
export const MAX_OUTPUT_CONTINUES = 2

const OUTPUT_LIMIT_NOTE_PREFIX = '[System] Your last response hit the output token limit'

/** What the loop tells the model before it continues a reply cut off mid-text. */
export const OUTPUT_LIMIT_TEXT_NOTE = `${OUTPUT_LIMIT_NOTE_PREFIX} and was cut off. Continue from exactly where it stopped: do not repeat anything, apologize or start over — the pieces are joined into one reply as they are. A newer message after this one takes priority.`

/** Same, for a response that left nothing in the history (all of it thinking). */
export const OUTPUT_LIMIT_THINKING_NOTE = `${OUTPUT_LIMIT_NOTE_PREFIX}: all of it went into thinking and nothing was kept. Do not plan the whole solution again. Do the first step now — write its result to a file or give it directly — then go on one step at a time. A newer message after this one takes priority.`

/** A text block of a user message that is one of the two notes above: part of
 *  the turn it landed in, not a user message of its own. */
export function isOutputLimitNote(text: string): boolean {
  return text.startsWith(OUTPUT_LIMIT_NOTE_PREFIX)
}

// ── Types ────────────────────────────────────────────────────────────

/** A single block in a tool result. Mirrors Anthropic's tool_result content shape. */
export type ToolResultBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }

/** Tool definition */
export interface ToolDef {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  /** Return a plain string (wrapped as a text block) or a block array for multi-modal results (text + image). */
  callback: (input: unknown, signal?: AbortSignal) => Promise<string | ToolResultBlock[]> | string | ToolResultBlock[]
  /** If true, the agent loop ends after this tool executes (tool results are still recorded). */
  forceEndTurn?: boolean
}

/** Anthropic content block types */
export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; tool_use_id: string; content: string | Array<{ type: 'text'; text: string } | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }>; is_error?: boolean }

/**
 * The images inside a turn's tool results (view_image), prefixed with a label
 * — empty when there are none. Chat Completions `tool` messages are text-only,
 * so the OpenAI-compatible runtimes send these in a user message right after
 * the tool messages; without it the model only ever saw an `[image]` string.
 */
export function toolResultImages(content: ContentBlock[]): ContentBlock[] {
  const images: ContentBlock[] = []
  for (const block of content) {
    if (block.type !== 'tool_result' || typeof block.content === 'string') continue
    for (const b of block.content) if (b.type === 'image') images.push(b)
  }
  return images.length > 0 ? [{ type: 'text', text: '[Images from the tool results above]' }, ...images] : []
}

/** Anthropic message format */
export interface AnthropicMessage {
  role: 'user' | 'assistant'
  content: string | ContentBlock[]
}

/** Stop reasons from Anthropic Messages API */
export type StopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'stop_sequence' | 'refusal'

/** Anthropic's `stop_details` — only present when stop_reason is 'refusal'. */
export interface StopDetails { category: string | null; explanation: string | null }

/** Auto-continue state of one turn, owned by the caller so a retried `run()`
 *  goes on counting where the failed one stopped. */
export interface OutputLimitState {
  /** Continuations since the last tool that ran. */
  continues: number
  /** Text of the cut-off replies so far — the head of the final reply. Left
   *  non-empty when the run ended before that reply did. */
  held: string
}

/**
 * Events emitted per loop iteration. `text_delta` / `thinking_delta` are
 * yielded DURING a model call by streaming providers (one per chunk); the
 * whole-text `text` / `thinking` events still follow every call exactly as
 * before, so consumers that only care about `final` never see deltas.
 */
export interface AgentEvent {
  type: 'text' | 'thinking' | 'text_delta' | 'thinking_delta' | 'tool_call' | 'tool_result' | 'usage' | 'output_continue' | 'stop'
  text?: string
  /** For 'text' events: true only on the wrap-up reply (stopReason !== 'tool_use'),
   *  i.e. the model is done and won't call another tool (nor continue a reply
   *  cut off at the output limit). Lets consumers persist
   *  only the final summary into session.output, dropping mid-turn filler text
   *  emitted before tool calls. UI streaming ignores this and shows all text. */
  final?: boolean
  /** On a final 'text' event that ends an auto-continued reply: the whole reply,
   *  every piece in order; `text` is the last piece alone ('' when that call
   *  added none). */
  finalText?: string
  /** For 'output_continue' events: which continuation this is (1-based). */
  attempt?: number
  toolName?: string
  toolUseId?: string
  toolInput?: unknown
  toolResult?: string
  /** Full untruncated result for UI display; toolResult carries the LLM-capped copy. */
  toolResultFull?: string
  durationMs?: number
  /** For 'usage' events: time to first streamed chunk (streaming providers only). */
  ttftMs?: number
  /** On 'stop' and 'usage' events: the model call's stop reason. */
  stopReason?: StopReason
  /** For 'stop' events with stopReason 'refusal': Anthropic's stop_details. */
  stopDetails?: StopDetails
  usage?: {
    inputTokens: number
    outputTokens: number
    totalTokens: number
    cacheReadInputTokens?: number
    cacheWriteInputTokens?: number
  }
}

/** Result from a single model call */
export interface ModelCallResult {
  assistantBlocks: ContentBlock[]
  stopReason: string
  stopDetails?: StopDetails
  text: string
  thinking: string
  /** `inputError` (from `parseToolInput`): the arguments didn't parse to an
   *  object — `input` is `{}` and the loop answers the call with an error
   *  result instead of running the tool. */
  toolCalls: Array<{ id: string; name: string; input: unknown; inputError?: string }>
  usage: {
    inputTokens: number
    outputTokens: number
    totalTokens: number
    cacheReadInputTokens?: number
    cacheWriteInputTokens?: number
  }
  /** Model call duration in milliseconds (measured by provider) */
  durationMs?: number
  /** Time to first streamed content chunk in milliseconds (streaming providers only) */
  ttftMs?: number
}

/** Incremental chunk a streaming provider reports through `callModel`'s `onDelta`.
 *  `activity` is a liveness signal for data with nothing to show (ping, tool
 *  argument fragment, empty reasoning chunk, SSE comment frame): it only
 *  re-arms the idle timer, never reaches the event stream; `text` is ''. */
export interface ModelDelta {
  type: 'text_delta' | 'thinking_delta' | 'activity'
  text: string
}

/** The `activity` delta — one shared value, it carries nothing. */
export const ACTIVITY_DELTA: ModelDelta = { type: 'activity', text: '' }

// ── AgentLoop ────────────────────────────────────────────────────────

export abstract class AgentLoop {
  messages: AnthropicMessage[] = []
  protected readonly toolMap: Map<string, ToolDef>

  constructor(protected readonly tools: ToolDef[]) {
    this.toolMap = new Map(tools.map((t) => [t.name, t]))
  }

  /**
   * Provider-specific model call. Resolves with the full response once the
   * call completes. Streaming providers may additionally report text /
   * thinking chunks through `onDelta` as they arrive — the loop yields them as
   * `text_delta` / `thinking_delta` events — plus an `activity` delta for any
   * other data received. The loop resets the idle timer on every delta.
   * Non-streaming providers simply ignore the callback.
   */
  protected abstract callModel(
    signal: AbortSignal | undefined,
    onDelta?: (delta: ModelDelta) => void,
  ): Promise<ModelCallResult>

  /** Coalesce into a trailing user message rather than pushing a second one:
   *  Anthropic rejects consecutive same-role messages. A dangling user turn
   *  can be left by an aborted turn (the model call died before it produced
   *  any text — an abort mid-stream lands the partial as an assistant turn,
   *  see the model-call `finally` in run()), a response that was all thinking,
   *  or parked by stopSession's queue-preservation fold — what comes next must
   *  merge into it. */
  private landUser(content: ContentBlock[]): void {
    const last = this.messages[this.messages.length - 1]
    if (last?.role === 'user' && Array.isArray(last.content)) {
      last.content.push(...content)
    } else {
      this.messages.push({ role: 'user', content })
    }
  }

  /**
   * Main agent loop — call LLM, execute tools, repeat.
   * Yields AgentEvent after each complete model call and tool execution.
   */
  async *run(
    input: string | ContentBlock[],
    options?: {
      cancelSignal?: AbortSignal
      /**
       * Optional pre-call hook. Runs at the top of every loop iteration —
       * AFTER previous tool_results were appended to `messages`, BEFORE the
       * next `callModel`. Used by SessionManager to interleave context
       * management (microCompact / autoCompact) so a single long-running
       * turn that accumulates lots of tool output doesn't blow the window.
       * The hook can mutate `this.messages` in place; the loop reads them
       * fresh on the next callModel.
       */
      beforeCallModel?: () => Promise<void>
      /**
       * Called synchronously right after a model call's assistant turn lands
       * in `messages` (the full reply, or an interrupted call's partial).
       * SessionManager drops its copy of the call's streamed text here, so a
       * shutdown / error landing in the gap before the next event never adds
       * a second copy of a reply the history already holds.
       */
      onAssistantLanded?: () => void
      /**
       * Continue on its own when a response is cut off at the output token
       * limit (up to MAX_OUTPUT_CONTINUES in a row). Absent (self-compact): the
       * run stops at the first one.
       */
      outputLimit?: OutputLimitState
    },
  ): AsyncGenerator<AgentEvent> {
    const userContent: ContentBlock[] = typeof input === 'string'
      ? [{ type: 'text', text: input }]
      : input
    // Empty = resume: the caller already landed this turn's input on an earlier
    // attempt (SessionManager's retry after a mid-turn model failure) —
    // nothing to push, go straight to the next model call on the existing
    // history.
    if (userContent.length > 0) this.landUser(userContent)
    const limit = options?.outputLimit

    while (true) {
      if (options?.cancelSignal?.aborted) return

      if (options?.beforeCallModel) {
        await options.beforeCallModel()
        if (options.cancelSignal?.aborted) return
      }

      // Bound each model call with a timeout, merged into the caller's cancel
      // signal. A bare fetch has no default timeout, so a half-open connection
      // (peer accepted but never sends bytes, no RST) would hang this await
      // forever. For non-streaming providers this is a wall-clock cap on the
      // whole call; streaming providers re-arm it on any data the stream
      // delivers (see onDelta below), making it an idle timeout — a
      // slow-but-alive stream is not a hung connection. Manual controller +
      // clearTimeout so a fast response doesn't leave a 10-min timer dangling;
      // unref so a pending timer never blocks process exit.
      const timeoutController = new AbortController()
      const timer = setTimeout(() => timeoutController.abort(), config.timeout.modelRequest)
      timer.unref?.()
      const callSignal = options?.cancelSignal
        ? AbortSignal.any([options.cancelSignal, timeoutController.signal])
        : timeoutController.signal
      // `undefined` until the call resolves — the finally below reads it to tell
      // an interrupted call from a completed one.
      let result: ModelCallResult | undefined
      // Text the provider streamed so far this call. Streaming providers throw
      // AbortError after a cancel and return no partial result, so this is the
      // only copy of what the user already saw.
      let streamedText = ''
      try {
        // A generator can't yield from inside a callback, so onDelta queues the
        // chunk and wakes the drain loop below, which yields everything queued
        // and parks again until the call settles. Chunks and settlement both
        // wake it; nothing is lost because the queue is drained before the
        // settled check and no await sits between the two.
        const deltas: Array<{ type: 'text_delta' | 'thinking_delta'; text: string }> = []
        let wake: (() => void) | null = null
        let settled = false
        const notify = () => { if (wake) { wake(); wake = null } }
        const call = this.callModel(callSignal, (d) => {
          timer.refresh()
          // Liveness only — nothing to yield, so it never enters the queue.
          if (d.type === 'activity') return
          deltas.push({ type: d.type, text: d.text })
          notify()
        })
        call.then(() => { settled = true; notify() }, () => { settled = true; notify() })
        while (!settled) {
          if (deltas.length === 0) await new Promise<void>((r) => { wake = r })
          while (deltas.length > 0) {
            const d = deltas.shift()!
            if (d.type === 'text_delta') streamedText += d.text
            yield { type: d.type, text: d.text }
          }
        }
        result = await call
      } catch (err) {
        // Distinguish the two abort sources merged into callSignal: a timeout
        // is a transport failure the SessionManager should retry, so rethrow it
        // as a recognizable error. A caller cancel (user interrupt) is handled
        // by the `cancelSignal?.aborted` checks above/below — let it propagate.
        if (timeoutController.signal.aborted && !options?.cancelSignal?.aborted) {
          throw new Error(MODEL_TIMEOUT_ERROR)
        }
        throw err
      } finally {
        clearTimeout(timer)
        // Caller cancel mid-stream: land what was already streamed as the
        // assistant turn, marked, so the model's history matches what the UI
        // showed (and persisted via the deltas) — before this the partial was
        // dropped and the model had no record of a reply it visibly gave. Runs
        // on both cancel exits: the provider's AbortError rethrown above, and
        // the consumer breaking its for-await at a delta `yield` (gen.return()).
        // Text only: a partial thinking block has no signature and would be
        // rejected in history, and a partial tool_use never reaches here (the
        // providers throw instead of returning a half-built input). Gated on
        // the caller's signal, not the timeout: an idle timeout is retried by
        // SessionManager and the retry re-streams from scratch — pushing here
        // would duplicate the text.
        if (result === undefined && options?.cancelSignal?.aborted && streamedText.length > 0) {
          this.messages.push({ role: 'assistant', content: [{ type: 'text', text: streamedText + INTERRUPTED_REPLY_MARKER }] })
          options.onAssistantLanded?.()
        }
      }

      if (result.stopReason === 'refusal') {
        // Anthropic's safety classifier declined the request (HTTP 200, stop_reason
        // 'refusal'). Docs: treat any partial output as incomplete and discard it —
        // so don't push the assistant turn (a truncated tool_use would otherwise be
        // orphaned and get an "[interrupted]" tool_result synthesized by
        // conversation-repair next turn) and don't announce tool_calls that will
        // never run. Surface usage + the stop so the SessionManager can tell the user.
        yield { type: 'usage', usage: result.usage, durationMs: result.durationMs, ttftMs: result.ttftMs, stopReason: 'refusal' }
        yield { type: 'stop', stopReason: 'refusal', stopDetails: result.stopDetails }
        return
      }

      const toolUseBlocks = result.assistantBlocks.filter(
        (b): b is ContentBlock & { type: 'tool_use' } => b.type === 'tool_use',
      )
      const cutOff = result.stopReason === 'max_tokens' && limit !== undefined
      const continues = cutOff && limit.continues < MAX_OUTPUT_CONTINUES
      // Cut off with nothing but thinking (or blank text): no assistant turn to
      // keep — a thinking-only one is rejected by Chat Completions providers.
      const nothingKept = cutOff && toolUseBlocks.length === 0 && result.text.trim() === ''

      if (result.assistantBlocks.length > 0 && !nothingKept) {
        this.messages.push({ role: 'assistant', content: result.assistantBlocks })
        options?.onAssistantLanded?.()
      }

      if (result.thinking) {
        yield { type: 'thinking', text: result.thinking }
      }

      // A cut-off reply is final only once the loop stops continuing it; the
      // text before a cut-off tool call is mid-turn filler, as before any other.
      const final = result.stopReason !== 'tool_use' && !continues && !(cutOff && toolUseBlocks.length > 0)
      const text = nothingKept ? '' : result.text
      const held = limit?.held ?? ''
      if (limit) {
        if (continues && toolUseBlocks.length === 0) limit.held = held + text
        // Giving up on a cut-off tool call leaves `held` to the caller: a reply
        // that will get no final 'text' event.
        else if (!cutOff || continues || final) limit.held = ''
      }
      if (text || (final && held)) {
        yield { type: 'text', text, final, ...(final && held ? { finalText: held + text } : {}) }
      }

      // tool_calls MUST be emitted before usage. The ui-log-builder rotates
      // `currentTurnId` on the usage event, so anything yielded after usage
      // captures the NEXT turn's id — which would orphan tool_calls from
      // the assistant message they belong to (their turnId no longer
      // matches the thinking/text/tool_call blocks of this turn). Symptom
      // before fix: each tool_call rendered in the next turn's message
      // bubble, with usages displayed before their tool_calls in the UI.
      for (const tc of result.toolCalls) {
        yield { type: 'tool_call', toolName: tc.name, toolUseId: tc.id, toolInput: tc.input }
      }

      yield {
        type: 'usage',
        usage: result.usage,
        durationMs: result.durationMs,
        ttftMs: result.ttftMs,
        stopReason: result.stopReason as StopReason,
      }

      if (result.stopReason !== 'tool_use') {
        // Output-limit stop mid tool call: none of the calls run (the last one's
        // arguments may be cut off, and a truncated one parses to `{}`). Answer
        // each one now so the UI's tool_call closes and conversation-repair
        // doesn't pair it with its "interrupted — do not retry" marker, which
        // is for a call that was actually started.
        if (result.stopReason === 'max_tokens' && toolUseBlocks.length > 0) {
          const notRun = toolUseBlocks.map((tu) => ({
            name: tu.name,
            id: tu.id,
            content: `${TOOL_ERROR_MARKER}\nError: tool "${tu.name}" was not run — the response hit the output token limit, so its arguments may be cut off. Resend it, splitting large content into smaller calls.`,
          }))
          // Land before yielding: a consumer breaking out at a yield must not leave them unanswered.
          this.messages.push({ role: 'user', content: notRun.map((r) => ({ type: 'tool_result' as const, tool_use_id: r.id, content: r.content, is_error: true })) })
          for (const r of notRun) {
            yield { type: 'tool_result', toolName: r.name, toolUseId: r.id, toolResult: r.content, toolResultFull: r.content, durationMs: 0 }
          }
        }
        if (continues) {
          // The "not run" results above already tell the model what to do.
          if (toolUseBlocks.length === 0) {
            this.landUser([{ type: 'text', text: nothingKept ? OUTPUT_LIMIT_THINKING_NOTE : OUTPUT_LIMIT_TEXT_NOTE }])
          }
          limit.continues++
          yield { type: 'output_continue', attempt: limit.continues }
          continue
        }
        yield { type: 'stop', stopReason: result.stopReason as StopReason }
        return
      }

      if (toolUseBlocks.length === 0) return
      const inputErrors = new Map(result.toolCalls.filter((tc) => tc.inputError).map((tc) => [tc.id, tc.inputError!]))

      // The batch's results message: pushed into this.messages with the FIRST
      // result, each later result appended to it as it completes — so every
      // finished result is in the history at its `tool_result` yield, where
      // SessionManager persists it (the UI logs it there too). Before this the
      // results only landed when the batch ended, so a restart / crash
      // mid-batch kept the tool_use but lost every finished result, while the
      // UI log had them.
      let resultsMsg: AnthropicMessage | null = null
      const land = (block: ContentBlock): void => {
        if (!resultsMsg) {
          resultsMsg = { role: 'user', content: [block] }
          this.messages.push(resultsMsg)
          return
        }
        // tool_result blocks must lead the message: a Stop mid-batch folds its
        // queued text into this message (foldIntoAgentMessages), and the
        // "not run" answers the finally adds land after that.
        const content = resultsMsg.content as ContentBlock[]
        const at = content.findIndex((b) => b.type !== 'tool_result')
        if (at === -1) content.push(block)
        else content.splice(at, 0, block)
      }
      let shouldEndTurn = false
      // The call the abort landed on while it ran — its result is dropped (see
      // the post-callback check) and left for conversation-repair's marker.
      let cutId: string | null = null
      // try/finally so a batch cut short by a hard interrupt — the cancel
      // checks below, or the consumer breaking out of its for-await, which
      // finishes this generator at the `yield` via .return() — still answers
      // the calls it never started. (A soft interrupt never cuts a batch:
      // SessionManager aborts at the batch boundary, beforeCallModel.) The
      // finished results are already in the history (land), so an interrupt
      // during a parallel batch never re-runs work that already happened (a
      // real hazard for side-effecting calls: commit, append, send).
      try {
        for (const tu of toolUseBlocks) {
          if (options?.cancelSignal?.aborted) return

          const toolDef = this.toolMap.get(tu.name)
          if (toolDef?.forceEndTurn) shouldEndTurn = true
          const startTime = Date.now()
          let resultContent: string | ToolResultBlock[]
          let resultText: string
          let isError = false
          const inputError = inputErrors.get(tu.id)

          if (!toolDef) {
            resultContent = `${TOOL_ERROR_MARKER}\nError: unknown tool "${tu.name}"`
            resultText = resultContent
            isError = true
          } else if (inputError) {
            // Tools don't validate their schema — run on `{}` they misbehave
            // (grep matches every line, file_list lists the root) instead of failing.
            resultContent = `${TOOL_ERROR_MARKER}\nError: tool "${tu.name}" was not run — its arguments were not valid JSON (${inputError}). Resend the call with complete JSON arguments.`
            resultText = resultContent
            isError = true
          } else {
            // A call that ran is progress; one answered "not run" above isn't.
            if (limit) limit.continues = 0
            try {
              const raw = await toolDef.callback(tu.input, options?.cancelSignal)
              if (typeof raw === 'string') {
                resultContent = raw
                resultText = raw
              } else {
                resultContent = raw
                resultText = raw.map((b) => b.type === 'text' ? b.text : `[image ${b.source.media_type}]`).join('\n')
              }
            } catch (err) {
              resultContent = `${TOOL_ERROR_MARKER}\nError: ${err instanceof Error ? err.message : String(err)}`
              resultText = resultContent
              isError = true
            }
          }

          // Cancel fired WHILE this tool ran → it is the one the abort killed (or
          // raced). Drop its result and stop: the finally lands the earlier ones
          // plus "not run" for the later ones, and conversation-repair pairs this
          // id with the "[interrupted — do not retry]" marker, same as before.
          // Keeping a killed shell's "Command failed: aborted + partial stdout"
          // here would read as a completed run and lose the anti-retry steering
          // that marker exists for.
          if (options?.cancelSignal?.aborted) { cutId = tu.id; return }

          // Truncate the tool result before it enters this.messages (the LLM
          // input). Without this cap, a single shell_exec / web_fetch can pull
          // in megabytes that get re-sent on every subsequent turn, blowing
          // up the cache-write side and pushing context past compact threshold.
          // The same cap is applied at the ui-log level in session-manager
          // (so the UI was already showing 8K), but the LLM-facing path was
          // unbounded. Now both paths see the same trimmed value, and the
          // appended marker tells the LLM the output was cut so it can grep
          // / re-run with narrower scope when it needs more.
          // Preserve the result for UI display before applying the (smaller)
          // LLM cap. The UI path gets its own, far larger cap: a normal command's
          // full output stays visible, but a multi-MB `cat` is bounded so it can't
          // bloat the session file / WS payload / browser render.
          const uiCap = config.limits.toolResultUiMax
          const resultTextFull = resultText.length > uiCap
            ? resultText.slice(0, uiCap) + `\n\n[Content truncated: ${resultText.length} chars total, showing first ${uiCap}. Use file_read for the complete content.]`
            : resultText

          // activate_skill is exempt from the LLM cap: a SKILL.md body is
          // instructions, not data — truncating it hands the model half a manual
          // (and the "re-run with narrower scope" hint is meaningless for it).
          // Skill size is the skill author's responsibility, not a runtime cap's.
          const cap = tu.name === 'activate_skill' ? Infinity : config.limits.toolResultMax
          const truncationNote = (origLen: number) =>
            `\n\n[Content truncated: ${origLen} chars total, showing first ${cap}. Re-run with narrower scope (e.g. grep / file_read with offset+limit) to see specific sections.]`
          if (typeof resultContent === 'string' && resultContent.length > cap) {
            const orig = resultContent.length
            resultContent = resultContent.slice(0, cap) + truncationNote(orig)
            resultText = resultContent
          } else if (Array.isArray(resultContent)) {
            // Multi-block result (e.g. view_image returns text + image). Cap
            // each text block individually; image blocks pass through. The
            // shape match keeps `resultContent` typed as ToolResultBlock[].
            let mutated = false
            resultContent = resultContent.map((b) => {
              if (b.type === 'text' && b.text.length > cap) {
                mutated = true
                return { type: 'text' as const, text: b.text.slice(0, cap) + truncationNote(b.text.length) }
              }
              return b
            })
            if (mutated) {
              resultText = (resultContent as ToolResultBlock[])
                .map((b) => b.type === 'text' ? b.text : `[image ${b.source.media_type}]`)
                .join('\n')
            }
          }

          const durationMs = Date.now() - startTime
          land({
            type: 'tool_result',
            tool_use_id: tu.id,
            content: resultContent,   // truncated — LLM-facing only
            ...(isError ? { is_error: true } : {}),
          })

          yield {
            type: 'tool_result',
            toolName: tu.name,
            toolUseId: tu.id,
            toolResult: resultText,           // truncated (LLM cap applied)
            toolResultFull: resultTextFull,   // full — for UI display
            durationMs,
          }
        }
      } finally {
        // Calls a cut batch never started are answered "not run" here — safe
        // to re-issue, unlike the cut call, which repair pairs with its
        // "interrupted — do not retry" marker. None on a completed batch.
        const landed = (resultsMsg as AnthropicMessage | null)?.content
        const answered = new Set(Array.isArray(landed) ? landed.map((b) => (b as { tool_use_id?: string }).tool_use_id) : [])
        for (const tu of toolUseBlocks) {
          if (answered.has(tu.id) || tu.id === cutId) continue
          land({
            type: 'tool_result',
            tool_use_id: tu.id,
            content: `${TOOL_ERROR_MARKER}\nError: tool "${tu.name}" was not run — the turn was interrupted before this call started. Safe to re-issue if still needed.`,
            is_error: true,
          })
        }
      }

      if (shouldEndTurn) {
        yield { type: 'stop', stopReason: 'end_turn' as StopReason }
        return
      }
    }
  }
}
