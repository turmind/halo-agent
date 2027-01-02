/**
 * MiniMaxAgent — MiniMax via the Anthropic-compatible Messages API.
 *
 *   POST https://api.minimaxi.com/anthropic/v1/messages
 *   header: x-api-key: <key>
 *           anthropic-version: 2023-06-01
 *
 * Wire format is native Anthropic Messages — `content[]` blocks with
 * `text` / `thinking` / `tool_use`, `stop_reason`, and `usage` with
 * `input_tokens` / `output_tokens` / `cache_creation_input_tokens` /
 * `cache_read_input_tokens`. So we can pass `this.messages` straight
 * through and reuse the same translation that BedrockAgent uses.
 *
 * Differences from BedrockAgent:
 *   - HTTP fetch (no AWS SDK), `x-api-key` instead of SigV4
 *   - No `anthropic_version` field in the body — the header carries it
 *   - Thinking is two shapes depending on model generation, selected via
 *     `thinkingMode` (from the registry): M3 and later use adaptive
 *     (`thinking: { type: 'adaptive' }` — no budget_tokens), plus
 *     `output_config.effort` on M3.1 / M4 when a real level is picked;
 *     M2.x used the legacy/manual shape
 *     (`thinking: { type: 'enabled', budget_tokens: N }`) with the effort
 *     label translated through `effortToBudget`.
 *   - Image input is per-model: M3 and later support it (standard Anthropic image
 *     blocks pass straight through via `this.messages`); M2.x does not
 *     (the API silently treats image blocks as missing attachments). We
 *     don't filter inbound images here — the session manager already drops
 *     them when the model registry says `capabilities.image=false`.
 *
 * Streaming: `stream: true`, SSE parsed by `fetchAnthropicStream` in anthropic-stream.ts.
 */
import { resolveMaxOutputTokens } from '../config.js'
import { AgentLoop } from './agent-loop.js'
import type { ModelCallResult, ModelDelta, ToolDef } from './agent-loop.js'
import { fetchAnthropicStream } from './anthropic-stream.js'
import { anthropicPromptFields, capThinkingBudget, effortToBudget } from './anthropic-request.js'

export interface MiniMaxAgentConfig {
  modelId: string
  endpoint: string  // base, e.g. https://api.minimaxi.com/anthropic
  apiKey: string
  systemPrompt: string
  tools: ToolDef[]

  maxTokens?: number
  promptCaching?: boolean | '5m' | '1h'
  thinking?: { enabled: boolean; effort?: string }
  /** Which thinking API shape the model wants (from the registry):
   *  'adaptive' (M3 and later) vs 'manual' (M2.x). Undefined falls back to manual
   *  for backward compatibility with custom model ids. */
  thinkingMode?: 'adaptive' | 'manual'
  /** Explicit budget_tokens override; when omitted we translate from
   *  `thinking.effort` via the same table BedrockAgent uses. */
  thinkingBudgetTokens?: number
}

/** `output_config.effort` values the API takes (anything else 400s, live probe
 *  2027-01-02). The registry's `adaptive` label isn't one of them — it means
 *  "no effort field", i.e. the server default. */
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])

export class MiniMaxAgent extends AgentLoop {
  private readonly config: MiniMaxAgentConfig

  constructor(config: MiniMaxAgentConfig) {
    super(config.tools)
    this.config = config
  }

  protected async callModel(
    signal: AbortSignal | undefined,
    onDelta?: (delta: ModelDelta) => void,
  ): Promise<ModelCallResult> {
    return fetchAnthropicStream({
      url: `${this.config.endpoint.replace(/\/$/, '')}/v1/messages`,
      headers: {
        'x-api-key': this.config.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: this.buildRequestBody(),
      signal,
      onDelta,
      tag: 'minimax',
    })
  }

  private buildRequestBody(): Record<string, unknown> {
    const caching = this.config.promptCaching
    const cacheControl = caching
      ? { type: 'ephemeral' as const, ...(caching === '1h' ? { ttl: '1h' as const } : {}) }
      : null

    const body: Record<string, unknown> = {
      model: this.config.modelId,
      max_tokens: this.config.maxTokens ?? resolveMaxOutputTokens(this.config.modelId),
      ...anthropicPromptFields(this.config.systemPrompt, this.config.tools, this.messages, cacheControl),
    }

    // Thinking — two API shapes depending on the model's thinkingMode.
    if (this.config.thinking?.enabled && this.config.thinking.effort) {
      if (this.config.thinkingMode === 'adaptive') {
        // M3 and later: adaptive only, no budget_tokens.
        body.thinking = { type: 'adaptive' }
        if (EFFORTS.has(this.config.thinking.effort)) body.output_config = { effort: this.config.thinking.effort }
      } else {
        // M2.x (or custom model id with no registry mode): manual budget.
        const budget = this.config.thinkingBudgetTokens
          ?? effortToBudget(this.config.thinking.effort, this.config.maxTokens)
        body.thinking = { type: 'enabled', budget_tokens: capThinkingBudget(budget, this.config.maxTokens) }
      }
    }

    return body
  }
}
