/**
 * MantleAgent — the **OpenAI Responses API** surface of Amazon Bedrock. Two
 * hosts speak the identical format, so one class serves two providers (both
 * yamls say `runtime: bedrock-mantle`; the endpoint picks the host):
 *   - `aws-bedrock-mantle` → bedrock-mantle.<region>.api.aws/openai/v1
 *     (OpenAI GPT-6 / 5.6; templates/models/aws-bedrock-mantle.yaml)
 *   - `aws-bedrock-openai` → bedrock-runtime.<region>.amazonaws.com/openai/v1
 *     (Grok 4.6 / Kimi K3 via `global.*` inference profiles;
 *     templates/models/aws-bedrock-openai.yaml)
 *
 *   POST <endpoint>/responses   (stream: true — Responses API SSE, folded by
 *   Authorization: Bearer <AWS_BEARER_TOKEN_BEDROCK>   `readResponsesStream` below)
 *
 * Why a dedicated class (not the generic OpenAIAgent): Mantle rejects Chat
 * Completions / Converse / InvokeModel (404). The Responses API has a different
 * shape than Chat Completions:
 *   - `input: [...]` items, not `messages: [...]` (system role → `developer`)
 *   - tools are flat `{type:'function', name, ...}`, not nested under `function`
 *   - tool calls come back as `function_call` items in `output[]`, and results
 *     are fed back as `function_call_output` input items keyed by `call_id`
 *   - reasoning via `reasoning:{effort, summary:'auto'}`, text length via `text:{verbosity}`
 *   - assistant text lands in `output[].content[].output_text`
 *
 * Prompt caching is automatic on Bedrock-Mantle (prefix ≥ 1024 tokens, ~5min
 * idle TTL) — there is no cache_control to send; we only READ the cached-token
 * count back from usage. No 1h TTL option (that's a Claude/Anthropic feature).
 *
 * Output is text-only (no audio/video/image generation); image INPUT is
 * supported and sent as `input_image` data URLs.
 */
import { resolveMaxOutputTokens } from '../config.js'
import { SignatureV4 } from '@smithy/signature-v4'
import { Sha256 } from '@aws-crypto/sha256-js'
import { defaultProvider } from '@aws-sdk/credential-provider-node'
import { AgentLoop, ACTIVITY_DELTA } from './agent-loop.js'
import type { AnthropicMessage, ContentBlock, ModelCallResult, ModelDelta, ToolDef } from './agent-loop.js'
import { readSseJson } from './sse.js'
import { parseToolInput } from './tool-input.js'

export interface MantleAgentConfig {
  modelId: string
  endpoint: string
  /** Bedrock long-term API key, sent as a Bearer token. Empty/absent → fall
   *  back to SigV4 IAM auth (credential chain), the other half of the two
   *  documented Mantle auth modes. */
  apiKey: string
  systemPrompt: string
  tools: ToolDef[]
  maxTokens?: number
  /** thinking.enabled=true + effort=low|medium|high|xhigh|max → reasoning.effort.
   *  thinking.enabled=false → omit reasoning (model picks its own minimal). */
  thinking?: { enabled: boolean; effort?: string }
  /** Output length for the final answer (Responses API `text.verbosity`).
   *  From agent.yaml `model.verbosity` only (the registry default is written
   *  there at scaffold time); absent → 'low' (terse, cheaper — best for
   *  tool-driven agent turns). */
  verbosity?: 'low' | 'medium' | 'high'
  /** Explicit AWS credentials for SigV4 (when no bearer token). Empty → SDK
   *  credential chain (IAM role / env / ~/.aws). */
  credentials?: { accessKeyId: string; secretAccessKey: string }
}

export class MantleAgent extends AgentLoop {
  private readonly config: MantleAgentConfig

  constructor(config: MantleAgentConfig) {
    super(config.tools)
    this.config = config
  }

  protected async callModel(signal: AbortSignal | undefined, onDelta?: (delta: ModelDelta) => void): Promise<ModelCallResult> {
    const url = this.config.endpoint.replace(/\/+$/, '') + '/responses'
    const startTime = Date.now()

    const input = this.buildInput()
    const tools = this.buildTools()

    const body: Record<string, unknown> = {
      model: this.config.modelId,
      input,
      stream: true,
      max_output_tokens: this.config.maxTokens ?? resolveMaxOutputTokens(this.config.modelId),
      text: { verbosity: this.config.verbosity ?? 'low' },
      ...(tools.length > 0 ? { tools } : {}),
    }

    // Reasoning is opt-in. Live endpoint accepts low|medium|high|xhigh|max
    // (max works but isn't in the model's own validation-error list — see
    // aws-bedrock-mantle.yaml); anything else falls back to high so a
    // misconfigured agent doesn't 400.
    if (this.config.thinking?.enabled && this.config.thinking.effort) {
      const e = this.config.thinking.effort
      const valid = ['low', 'medium', 'high', 'xhigh', 'max']
      // summary: 'auto' makes OpenAI GPT models return reasoning summaries
      // (without it summary[] stays empty); other models ignore it (probed 2026-11-05).
      body.reasoning = { effort: valid.includes(e) ? e : 'high', summary: 'auto' }
    }

    const payload = JSON.stringify(body)
    const response = this.config.apiKey
      ? await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${this.config.apiKey}` },
          body: payload,
          signal,
        })
      : await this.sigv4Fetch(url, payload, signal)

    if (!response.ok) {
      const errText = await response.text().catch(() => '')
      throw new Error(`[MantleAgent] API error ${response.status}: ${errText}`)
    }

    const { data, ttftMs } = await readResponsesStream(response, onDelta, startTime, signal)
    const output = (data.output as Array<Record<string, unknown>> | undefined) ?? []

    let text = ''
    let thinking = ''
    let refusal: string | undefined
    const toolCalls: Array<{ id: string; name: string; input: unknown }> = []
    const assistantBlocks: ModelCallResult['assistantBlocks'] = []

    for (const item of output) {
      const itemType = item.type as string
      if (itemType === 'message') {
        const content = (item.content as Array<Record<string, unknown>> | undefined) ?? []
        for (const part of content) {
          if (part.type === 'output_text' && typeof part.text === 'string') {
            text += part.text
          } else if (part.type === 'refusal') {
            refusal = (refusal ?? '') + (typeof part.refusal === 'string' ? part.refusal : '')
          }
        }
      } else if (itemType === 'reasoning') {
        // OpenAI GPT: summary[] of summary_text (requested via reasoning.summary).
        // Kimi K3: raw content[] of reasoning_text, no summary. Grok: both empty.
        const parts = [
          ...((item.summary as Array<Record<string, unknown>> | undefined) ?? []),
          ...((item.content as Array<Record<string, unknown>> | undefined) ?? []),
        ]
        for (const part of parts) {
          if (typeof part.text === 'string' && part.text) thinking += (thinking ? '\n\n' : '') + part.text
        }
      } else if (itemType === 'function_call') {
        const callId = (item.call_id as string) ?? (item.id as string) ?? ''
        const name = (item.name as string) ?? ''
        const { input, error } = parseToolInput(item.arguments ?? '{}', name)
        toolCalls.push({ id: callId, name, input, ...(error ? { inputError: error } : {}) })
        assistantBlocks.push({ type: 'tool_use', id: callId, name, input })
      }
    }

    // Bedrock-Mantle occasionally returns a glitched "successful" response with
    // an EMPTY output[] (status=completed, incomplete_details=null, no message /
    // reasoning / function_call at all). Confirmed by diagnostic: the turn just
    // vanishes — the user sees no reply after a tool call. It's transient (a
    // re-call almost always succeeds), so throw a marked error and let
    // runAgentTurn's retry loop handle it rather than silently ending the turn.
    // Guard on output.length to avoid misfiring on a legitimately-empty-text
    // turn that still carried tool calls or a (possibly empty) message item.
    // A content-filter cut-off may also come with an empty output[] — that's
    // a refusal, not the glitch, so it skips the retry. So does running out of
    // output tokens before anything came out (max_tokens below).
    const incompleteReason = (data.incomplete_details as Record<string, unknown> | undefined)?.reason as string | undefined
    if (output.length === 0 && !text && toolCalls.length === 0 && incompleteReason !== 'content_filter' && incompleteReason !== 'max_output_tokens') {
      throw new Error('MantleEmptyResponse: Bedrock-Mantle returned an empty output[] (status=completed); transient, retrying')
    }

    if (thinking) {
      assistantBlocks.unshift({ type: 'thinking', thinking } as unknown as ContentBlock)
    }
    if (text) {
      assistantBlocks.push({ type: 'text', text })
    }

    // Responses API status drives stop reason. `incomplete` with reason
    // `content_filter` ("the server-side safety filter activated and cut off
    // the response") or a `refusal` content part (the model's safety refusal)
    // → refusal, same handling as Anthropic's; `max_output_tokens` →
    // max_tokens; otherwise tool calls → tool_use; else end.
    const status = data.status as string | undefined
    const category = incompleteReason === 'content_filter' ? 'content_filter'
      : refusal !== undefined ? 'refusal'
      : undefined
    const stopReason = category ? 'refusal'
      : incompleteReason === 'max_output_tokens' ? 'max_tokens'
      : toolCalls.length > 0 ? 'tool_use'
      : 'end_turn'
    void status

    const usage = data.usage as Record<string, unknown> | undefined
    const inputTokens = (usage?.input_tokens as number) ?? 0
    const outputTokens = (usage?.output_tokens as number) ?? 0
    const cachedTokens = ((usage?.input_tokens_details as Record<string, unknown> | undefined)?.cached_tokens as number) ?? 0

    return {
      assistantBlocks,
      stopReason,
      ...(category ? { stopDetails: { category, explanation: refusal || null } } : {}),
      text,
      thinking,
      toolCalls,
      usage: {
        // input_tokens is inclusive of cached tokens; report the non-cached
        // portion as inputTokens and surface the cached count separately so
        // the UI's cache-hit math matches the other providers.
        inputTokens: inputTokens - cachedTokens,
        outputTokens,
        totalTokens: (inputTokens - cachedTokens) + outputTokens,
        ...(cachedTokens ? { cacheReadInputTokens: cachedTokens } : {}),
      },
      durationMs: Date.now() - startTime,
      ttftMs,
    }
  }

  /** Build the Responses API `input` array from system prompt + message log. */
  private buildInput(): Array<Record<string, unknown>> {
    const items: Array<Record<string, unknown>> = []
    // System prompt is a `developer` role message in the Responses API.
    items.push({ role: 'developer', content: this.config.systemPrompt })

    for (const msg of this.messages) {
      if (msg.role === 'user') {
        if (typeof msg.content !== 'string' && msg.content.some((b) => b.type === 'tool_result')) {
          items.push(...this.convertToolResults(msg.content))
          // Mixed tool_result + user-content turn (interrupt-repair synthesis
          // coalesced with the next user message, or a stop-fold): emit the
          // non-tool_result remainder too, or that user text silently vanishes.
          const rest = msg.content.filter((b) => b.type !== 'tool_result')
          if (rest.length > 0) {
            items.push({ role: 'user', content: this.convertUserContent(rest) })
          }
        } else {
          items.push({ role: 'user', content: this.convertUserContent(msg.content) })
        }
      } else {
        items.push(...this.convertAssistantMessage(msg))
      }
    }
    return items
  }

  /** Tool results feed back as `function_call_output` items keyed by call_id.
   *  A block-array result (view_image: text + image) goes out as input_text /
   *  input_image parts — `output` takes content parts, not only a string
   *  (verified live on gpt-5.6-terra and gpt-6-astra). Flattening it to text
   *  used to hand the model an `[image]` placeholder instead of the pixels. */
  private convertToolResults(content: ContentBlock[]): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = []
    for (const block of content) {
      if (block.type === 'tool_result') {
        const output = typeof block.content === 'string'
          ? block.content
          : block.content.map((b) => b.type === 'text'
            ? { type: 'input_text', text: b.text }
            : { type: 'input_image', image_url: `data:${b.source.media_type};base64,${b.source.data}` })
        out.push({ type: 'function_call_output', call_id: block.tool_use_id, output })
      }
    }
    return out
  }

  /** User content → Responses input content. Plain text passes through as a
   *  string; multimodal becomes input_text / input_image parts. */
  private convertUserContent(content: string | ContentBlock[]): unknown {
    if (typeof content === 'string') return content
    const parts: Array<Record<string, unknown>> = []
    for (const b of content) {
      if (b.type === 'text') {
        parts.push({ type: 'input_text', text: b.text })
      } else if (b.type === 'image') {
        parts.push({ type: 'input_image', image_url: `data:${b.source.media_type};base64,${b.source.data}` })
      }
    }
    // If nothing converted (e.g. only unsupported blocks), fall back to empty text.
    return parts.length > 0 ? parts : ''
  }

  /** Assistant turn → Responses input items: an output-style message for text,
   *  plus a `function_call` item per tool call (so the model sees its own prior
   *  calls). Reasoning is not replayed (the API manages its own reasoning state). */
  private convertAssistantMessage(msg: AnthropicMessage): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = []
    if (typeof msg.content === 'string') {
      if (msg.content) out.push({ role: 'assistant', content: msg.content })
      return out
    }
    const textParts: string[] = []
    const toolCalls: Array<Record<string, unknown>> = []
    for (const block of msg.content) {
      if (block.type === 'text') {
        textParts.push(block.text)
      } else if (block.type === 'tool_use') {
        toolCalls.push({
          type: 'function_call',
          call_id: block.id,
          name: block.name,
          arguments: JSON.stringify(block.input),
        })
      }
    }
    if (textParts.length > 0) {
      out.push({ role: 'assistant', content: textParts.join('') })
    }
    out.push(...toolCalls)
    return out
  }

  /** Responses API tools are flat (name/description/parameters at top level),
   *  unlike Chat Completions which nests them under `function`. */
  private buildTools(): Array<Record<string, unknown>> {
    return this.config.tools.map((t) => ({
      type: 'function',
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
    }))
  }

  /**
   * POST to Mantle signed with SigV4 (service `bedrock`) when no bearer token
   * is set — the IAM credential-chain half of Mantle's two documented auth
   * modes. Verified against us-east-2: SigV4 over the OpenAI Responses surface
   * returns 200. Credentials come from explicit config or the SDK default chain
   * (IAM role / env / ~/.aws), mirroring how bedrock-agent leaves creds implicit.
   */
  private async sigv4Fetch(url: string, payload: string, signal: AbortSignal | undefined): Promise<Response> {
    const u = new URL(url)
    const region = extractRegionFromHost(u.hostname)
    const credentials = this.config.credentials?.accessKeyId && this.config.credentials?.secretAccessKey
      ? { accessKeyId: this.config.credentials.accessKeyId, secretAccessKey: this.config.credentials.secretAccessKey }
      : defaultProvider()
    const signer = new SignatureV4({ service: 'bedrock', region, credentials, sha256: Sha256 })
    const signed = await signer.sign({
      method: 'POST',
      protocol: u.protocol,
      hostname: u.hostname,
      path: u.pathname,
      headers: { host: u.hostname, 'content-type': 'application/json' },
      body: payload,
    })
    return fetch(url, { method: 'POST', headers: signed.headers as Record<string, string>, body: payload, signal })
  }
}

/** Responses API stream event — only the fields we consume. Every frame has `type`. */
interface ResponsesStreamEvent {
  type: string
  /** `response.output_text.delta` / `response.reasoning_summary_text.delta` / `response.reasoning.delta` / `response.function_call_arguments.delta` */
  delta?: string
  /** `response.reasoning_summary_text.delta`: which summary part the delta belongs to. */
  summary_index?: number
  /** `response.completed` / `response.incomplete` / `response.failed` carry the full final response object. */
  response?: Record<string, unknown>
  /** `error` event — bedrock-runtime nests the fields under `error`; the flat shape is the older form. */
  error?: { code?: string; message?: string; type?: string }
  code?: string
  message?: string
}

/** Both mid-stream failure frames throw this one `<code>: <message>` form —
 *  model-error.ts keys its retry branches off the code. */
function streamError(code: string | undefined, message: string | undefined): Error {
  return new Error(`[MantleAgent] API error in stream: ${code ?? '?'}: ${message ?? ''}`)
}

/**
 * Fold the Responses API SSE into the final `response` object. The terminal
 * `response.completed` / `response.incomplete` frame carries the complete
 * response — identical in shape to the non-streaming JSON body (output[],
 * status, incomplete_details, usage) — so callModel's existing parse code
 * runs on it unchanged; the per-token frames are only used to report text /
 * reasoning-summary deltas live and to stamp time-to-first-token. Both hosts
 * speak the same event vocabulary; bedrock-runtime additionally ends with
 * `data: [DONE]`, which `readSseJson` skips.
 */
async function readResponsesStream(
  res: Response,
  onDelta: ((delta: ModelDelta) => void) | undefined,
  startTime: number,
  signal: AbortSignal | undefined,
): Promise<{ data: Record<string, unknown>; ttftMs?: number }> {
  if (!res.body) throw new Error('[MantleAgent] empty response body')

  let final: Record<string, unknown> | undefined
  let firstDeltaAt: number | undefined
  let lastSummaryIndex: number | undefined
  // Every read is liveness for the idle timer — argument deltas, empty
  // summary deltas and comment frames included, which report nothing below.
  for await (const ev of readSseJson<ResponsesStreamEvent>(res.body, () => onDelta?.(ACTIVITY_DELTA))) {
    switch (ev.type) {
      case 'response.output_text.delta':
        firstDeltaAt ??= Date.now()
        if (ev.delta) onDelta?.({ type: 'text_delta', text: ev.delta })
        break
      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning.delta': // Kimi K3's raw reasoning_text
        firstDeltaAt ??= Date.now()
        // A new summary part (summary_index) is a new section — keep the gap the final text has.
        if (ev.summary_index !== undefined && lastSummaryIndex !== undefined && ev.summary_index !== lastSummaryIndex) onDelta?.({ type: 'thinking_delta', text: '\n\n' })
        lastSummaryIndex = ev.summary_index ?? lastSummaryIndex
        if (ev.delta) onDelta?.({ type: 'thinking_delta', text: ev.delta })
        break
      case 'response.function_call_arguments.delta':
        // Arguments are re-read whole from the final output[]; nothing to show live.
        firstDeltaAt ??= Date.now()
        break
      case 'response.completed':
      case 'response.incomplete':
        final = ev.response
        break
      // No HTTP status exists mid-stream (the 200 already went out), so
      // classifyModelError reads the `<code>` of these messages instead
      // (server_error → transient retry, rate_limit_* → throttle).
      case 'response.failed': {
        const err = (ev.response as { error?: { code?: string; message?: string } } | undefined)?.error
        throw streamError(err?.code, err?.message ?? JSON.stringify(ev.response).slice(0, 300))
      }
      case 'error':
        throw streamError(ev.error?.code ?? ev.error?.type ?? ev.code, ev.error?.message ?? ev.message)
      // created / in_progress / output_item.* / content_part.* / *.done: the
      // final response.output[] carries everything, nothing to fold.
    }
  }
  // Same guard as fetchAnthropicStream: a body that ends cleanly at the abort instant must not come back as a completed call.
  if (signal?.aborted) throw new DOMException('Model call aborted', 'AbortError')
  // A stream cut before its terminal frame is indistinguishable from the
  // known empty-output[] glitch for the caller — reuse the MantleEmptyResponse
  // marker so model-error.ts's `empty_response` retry branch handles both.
  if (!final) throw new Error('MantleEmptyResponse: stream ended without response.completed; transient, retrying')
  return { data: final, ttftMs: firstDeltaAt !== undefined ? firstDeltaAt - startTime : undefined }
}

/** Extract the AWS region from either Bedrock OpenAI-surface hostname —
 *  bedrock-mantle.<region>.api.aws or bedrock-runtime.<region>.amazonaws.com
 *  (the `aws-bedrock-openai` provider). Falls back to us-east-1 (matches both
 *  template defaults). */
function extractRegionFromHost(hostname: string): string {
  const m = hostname.match(/^bedrock-(?:mantle|runtime)\.([a-z0-9-]+)\./)
  return m?.[1] ?? 'us-east-1'
}
