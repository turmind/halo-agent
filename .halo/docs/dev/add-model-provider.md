# Adding a Model Provider

How to wire up a new LLM provider (OpenAI-compatible, a local model server — anything that speaks chat completions).

## Reality check

Halo is **not a plugin system** for providers today. A provider yaml's `id` is the provider identity (model picker, `agent.yaml` `model.provider`, settings namespace `<id>.secrets.*`); its `runtime:` field names the implementation class — the wire protocol. `createModelRuntime` (in `model-runtime.ts`) switches on the **runtime name only**; the provider id is never matched against it.

A provider whose upstream speaks a protocol Halo already has (Anthropic Messages, OpenAI Chat Completions, …) is **one new YAML manifest** with `runtime:` set to that name — no code. A new wire protocol means:
- One new runtime class extending `AgentLoop`
- One new YAML manifest on disk
- One name added to `MODEL_RUNTIME_NAMES` + one case added to the switch in `model-runtime.ts`
- API key wiring is automatic: `secrets:` in the manifest (see step 4)

No recompile of the frontend — the Form view's Provider dropdown reads the manifest at startup and picks up the new provider automatically. Server code needs a rebuild only when you added a runtime.

Total effort: typically a few hours depending on how weird the upstream API is about tool use and response format.

### Existing providers

Runtime names (`runtime:` value → class): `bedrock-invoke` → `BedrockAgent`, `bedrock-mantle` → `MantleAgent` (OpenAI Responses API), `anthropic-messages` → `AnthropicAgent`, `openai-chat` → `OpenAIAgent` (Chat Completions); the vendor subclasses keep their vendor name (`kimi`, `deepseek`, `minimax`, `qwen`, `hunyuan`, `doubao`, `zhipu`, `gemini`). No implementation class reads the provider id — the endpoint (required in `agent.yaml`) carries everything host-specific.

| Provider ID | `runtime` | Class | File | Notes |
|---|---|---|---|---|
| `aws-bedrock-claude-invoke` | `bedrock-invoke` | `BedrockAgent` | `bedrock-agent.ts` | Anthropic Messages API via AWS SDK |
| `kimi` | `kimi` | `KimiAgent` | `kimi-agent.ts` | OpenAI-compatible, streaming via `fetchChatCompletionStream` (usage arrives in its own `choices: []` chunk), thinking (reasoning_content). Cached tokens via `cachedPromptTokens` (every known usage key — which one Kimi reports isn't pinned). **K3 family** (K3.1 Pro, K3.2 Flash, K3) — vision (base64 data URLs only, no public-URL input), thinking always-on server-side, sole knob is top-level `reasoning_effort`: the picked level is sent (low / high / max; K3.2 Flash also medium / xhigh), an undocumented one is dropped so the API default (max) applies. Before 2.5.9 it always sent `max`. The **K2.x** branch (`thinking:{type:'enabled'|'disabled'}`, no `reasoning_effort`) stays for custom ids; Moonshot shut K2.x down in 2026-12. Never send the K2.x `thinking` parameter to K3 |
| `deepseek` | `deepseek` | `DeepSeekAgent` | `deepseek-agent.ts` | OpenAI-compatible, streaming via `fetchChatCompletionStream` (first chunk has `content: null` + `reasoning_content: ''`; the usage chunk still carries `choices`), thinking (reasoning_content). Output is capped with `max_tokens`; `max_completion_tokens` is silently ignored. Thinking is on by default, so off is sent explicitly as `thinking:{type:'disabled'}`. On, it sends `reasoning_effort` with the label unmapped: presets are the API's own low / high / max, and the API folds medium / xhigh to high itself, so older agents keep working. Vision per model: `deepseek-flash` (V4.1-Flash) sees `image_url` data URLs; `deepseek-v4-pro` accepts the block but ignores it (live-probed 2026-09-24 with a 64×64 blue PNG) — registry `image` flag gates it |
| `minimax` | `minimax` | `MiniMaxAgent` | `minimax-agent.ts` | Anthropic Messages API (x-api-key), streaming via `fetchAnthropicStream` — note `message_start.usage` is all zeros and the real input / cache counts arrive in `message_delta.usage` (the accumulator takes them from there). Two thinking schemes, branched on registry `thinking.mode`: **adaptive** (M4, M3.1 Flash, M3) — vision, `thinking:{type:'adaptive'}` with no budget_tokens, plus `output_config.effort` when the picked value is low … max (M4 / M3.1 Flash; since 2.5.9). The `adaptive` preset sends no effort, because the API 400s on that value. No `promptCaching` in the manifest on purpose (caching is passive); **manual** (budget_tokens) — M2.x, offline since 2026-11-18, and custom ids |
| `qwen` | `qwen` | `QwenAgent` | `qwen-agent.ts` | Aliyun Bailian Anthropic-compatible API, streaming via `fetchAnthropicStream` (SSE frames come as `data:{…}` with no space after the colon — the reader accepts both), thinking enable/disable both honored; omitting the field means thinking on, so off is always sent as `type:'disabled'`. Two thinking schemes, branched on registry `thinking.mode`: **4 Max / 4 35B A3B / 3.8 Max / 3.8 Flash** (`adaptive`) send `thinking:{type:'enabled'}` + `output_config.effort` (Qwen4: low / high / xhigh; 3.8: low / medium / xhigh, the API folds high / max onto xhigh). **3.7 / 3.6** (`manual`) send `budget_tokens` via `effortToBudget`. An agent.yaml with an explicit `budget_tokens` keeps sending it on either. Prompt caching (5m only), vision on Plus, max no vision |
| `hunyuan` | `hunyuan` | `HunyuanAgent` | `hunyuan-agent.ts` | Tencent Hy4 / Hy4.1 Flash / Hy3 / Hy3 preview via OpenAI-compatible (tokenhub.tencentmaas.com), streaming via `fetchChatCompletionStream` (`stream_options.include_usage` accepted; usage in its own `choices: []` chunk), reasoning_effort low/high, thinking off sends `reasoning_effort: 'none'` (an omitted field thinks by default — live-probed 2026-10-10), automatic prompt caching (cached_tokens). Images go out as `image_url` parts since 2.5.9 (dropped before); the registry flag gates them: Hy4 / Hy4.1 Flash see, Hy3 doesn't |
| `doubao` | `doubao` | `DoubaoAgent` | `doubao-agent.ts` | ByteDance Doubao Seed 2.2 / 2.1 / 2.0 on Volcengine Ark, OpenAI-compatible, streaming via `fetchChatCompletionStream` (usage in its own `choices: []` chunk) + `thinking:{type:'enabled'/'disabled'}` (no `auto`), automatic prompt caching. `reasoning_effort` (low / high / max) is sent for Seed 2.2 only: 2.1 / 2.0 agents all store the On/Off label `medium`, which would lower 2.1 from its default high. Images go out as `image_url` content parts |
| `zhipu` | `zhipu` | `ZhipuAgent` | `zhipu-agent.ts` | Zhipu GLM-5.x on open.bigmodel.cn, OpenAI-compatible, streaming via `fetchChatCompletionStream` (tool-call arguments arrive complete in one fragment; usage chunk carries `choices`). Output cap via `max_tokens` only (`max_completion_tokens` is silently ignored). Thinking branched on modelId: **glm-5.3\*** / **glm-5.4** always think — always sends `thinking:{type:'enabled',clear_thinking:false}`, `reasoning_effort` only when low/high/max (`disabled` / other efforts 400); other ids (glm-5.2) honour `thinking:{type:'disabled'}`. Vision per model: `glm-5.4` / `glm-5.3-flash` / `glm-5.3-flashx` see `image_url` data URLs; `glm-5.3` / `glm-5.2` are text-only and 400 on any image part (code 1210, classified `multimodal_4xx` so leftover history images degrade). Automatic caching, `prompt_tokens_details.cached_tokens` (included in `prompt_tokens`, subtracted). |
| `gemini` | `gemini` | `GeminiAgent` | `gemini-agent.ts` | Google Gemini 4 / 3.x on the Gemini API's OpenAI-compatible surface (`generativelanguage.googleapis.com/v1beta/openai`, Bearer key), streaming via `fetchChatCompletionStream`. **Thought signatures**: the first tool call of a reply carries `extra_content.google.thought_signature`, and a follow-up that replays a current-turn call without it 400s. The runtime takes the signatures from the raw frames (the `onChunk` hook) and re-attaches them by tool-call id. A call it never saw (rebuilt instance) gets Google's placeholder `skip_thought_signature_validator`. Tool-call replies end with `finish_reason: "stop"`, so they're folded as `tool_calls`. Thinking can't be turned off on Gemini 3. The level goes as `extra_body.google.thinking_config.thinking_level` with `include_thoughts` (this 400s next to `reasoning_effort`). The summary streams inline as `<thought>…</thought>` at the start of `content` and is split out into thinking. Levels per model: 3.8-flash low / medium / high, 3.5-flash-lite minimal…high, Gemini 4 up to xhigh (sent since 2.5.9, dropped on 3.x); max invalid everywhere. Usage: `completion_tokens` excludes thought tokens, so output = `total_tokens − prompt_tokens`. Implicit caching via `prompt_tokens_details.cached_tokens` (included in `prompt_tokens`, subtracted). Vision via `image_url` data URLs (probed 2026-10-12) |
| `openai` | `openai-chat` | `OpenAIAgent` | `openai-agent.ts` | **Generic OpenAI-compatible**. Use for native OpenAI or any third-party OpenAI gateway (incl. Ollama / llama.cpp). Ships a short Bedrock Mantle list callable with a Bedrock API key (`openai.gpt-5.5` default, `openai.gpt-5.4`; `defaultEndpoint` Mantle us-east-1 `/openai/v1`, presets us-east-1 / us-west-2 / api.openai.com — GPT-6.x / 5.6 reject `max_tokens`, so they stay on the Responses-API providers) plus the legacy `gpt-4o` placeholder (official API only); any other endpoint + model id can be typed, and capabilities for unlisted ids are openly editable in the form. Streaming via `fetchChatCompletionStream` — always sends `stream: true` + `stream_options: { include_usage: true }` (OpenAI's own field; Ollama ≥ 0.3 / vLLM / LM Studio accept it too). A gateway that rejects unknown fields would 400 — accepted trade-off, no non-streaming fallback. Forgiving about cache field names (`cachedPromptTokens`: first value > 0 of `prompt_tokens_details.cached_tokens`, top-level `cached_tokens`, `prompt_cache_hit_tokens`, `cache_read_tokens`) and reasoning field names (`reasoning_content` for OpenAI o-series/DeepSeek, `reasoning` for Ollama/llama.cpp). |
| `anthropic` | `anthropic-messages` | `AnthropicAgent` | `anthropic-agent.ts` | **Generic Anthropic Messages**. Use for api.anthropic.com or any Anthropic-compatible gateway. Ships a short Bedrock Mantle list callable with a Bedrock API key as `x-api-key` (`anthropic.claude-opus-5-5` default — Mantle has no Claude 5.6 as of 2026-12-22, /v1/models and /anthropic/v1/messages both 404 —, `anthropic.claude-haiku-4-5`; `defaultEndpoint` Mantle us-east-1 `/anthropic`, presets us-east-1 / us-west-2 / api.anthropic.com) plus the legacy `claude-sonnet-4-6` placeholder (official API only); any other endpoint + model id can be typed. Streaming via `fetchAnthropicStream` (the gateway must support `stream: true` SSE — the reference Anthropic behaviour). Standard `cache_control: ephemeral` with optional `ttl: '1h'`. |
| `mimo-token-plan-china` | `anthropic-messages` | `AnthropicAgent` | (reuses `anthropic-agent.ts`) | Xiaomi MiMo (UI name "Xiaomi MiMo"; the id keeps its historical name so existing configs don't break) — Anthropic-compatible gateway, streams like `anthropic` (gateway built for Claude Code, which always streams; not live-probed); no dedicated class, just `runtime: anthropic-messages` in its yaml (`defaultEndpoint` `token-plan-cn.xiaomimimo.com/anthropic`). The key type picks the endpoint: Token Plan `tp-`/`ttp-` keys only work on `token-plan-{cn,sgp,ams}.xiaomimimo.com/anthropic`, pay-as-you-go `sk-` keys only on `api.xiaomimimo.com/anthropic` — all four ship as `endpointPresets` (pay-as-you-go live-probed 2026-09-24; sgp / ams from the docs only). V2.6 (`mimo-v2.6-pro` / `-flash`, both vision, 1M / 131072) is the only generation listed; `mimo-v2.5(-pro)` (officially retired 2026-10-21) were dropped from the template in revision 2026101401 |
| `aws-bedrock-mantle` | `bedrock-mantle` | `MantleAgent` | `mantle-agent.ts` | OpenAI GPT-6.3 Astra, GPT-6.2 (Sol / Astra), GPT-6.1 (Sol / Terra), GPT-6 (Astra / Sol / Luna) and GPT-5.6 (Sol / Terra / Luna) on Amazon Bedrock via the **OpenAI Responses API** (not Completions/Converse/InvokeModel). Vision, reasoning via `reasoning.effort` (low/med/high/xhigh/max, no budget_tokens; on 5.6 `max` is accepted live but absent from the model's own validation list — measured ~6% more reasoning_tokens than xhigh; on Astra it's on the official list), `text.verbosity` (low/medium/high, same on both generations). **Region split** (live-probed 2026-09-24): us-east-1 serves every model — GPT-6.3 Astra + GPT-6.2 Sol / Astra (added 2026-12-22, us-east-1 only; 6.3 rate-limited at probe time, specs from its card) + GPT-6.1 Sol / Terra + GPT-6 Astra / Sol / Luna + every 5.6 model (GPT-6.1 Sol probed 2026-09-30 and Terra 2026-10-27, both us-east-1 only; Astra on us-east-1 probed 2026-10-22 and on its model card); us-east-2 serves only the 5.6 trio; us-west-2 serves Astra (Standard tier only — Astra's Ultrafast is Mantle us-east-1 only) + 5.6 Terra / Luna. Template ships all three as `endpointPresets` (us-east-1 / us-west-2 / us-east-2, default us-east-1, `openai.gpt-6-sol` default model) and pins each model's regions with per-model `endpoints:` (Astra us-east-1 + us-west-2; GPT-6.3 Astra / GPT-6.2 Sol / Astra / GPT-6.1 Sol / Terra / GPT-6 Sol / Luna us-east-1; GPT-5.6 Sol us-east-1 + us-east-2; Terra / Luna none = all presets), so the form only offers — and on a model switch moves to — a region that serves the model; `extractRegionFromHost` falls back to us-east-1. GPT-6.2 Sol / Astra and GPT-6 Astra / Sol / Luna: 1,050,000 context / 128,000 max output; GPT-6.3 Astra 1,050,000 / 130,000; GPT-6.1 Sol 1M / 131,072 (card; Mantle accepts any `max_output_tokens` ≥ 16, so the cap isn't enforced server-side); same effort (none/low/medium/high/xhigh/max) + verbosity surface. Input beyond 272K tokens bills at 2x, so every entry ships `contextWindow: 272000` (what a new agent gets) with the 1M-class figure as `maxContextWindow`; raise `context.maxTokens` past 272K only on purpose. Reasoning summaries: with Thinking on, `MantleAgent` sends `reasoning: { effort, summary: 'auto' }` and folds `output[].reasoning.summary` (`summary_text`) into thinking, streamed live from `response.reasoning_summary_text.delta` (without the field the summary stays empty while `reasoning_tokens` counts up). Live-probed 2026-11-05 at effort low on a trivial prompt: GPT-6 Sol and Astra (us-east-1) return a summary; GPT-6.1 Terra and GPT-5.6 Luna answer 200 with an empty one, so it may be empty on simple prompts — not "never". `auto`, not `detailed`: one `detailed` run (bedrock-runtime GPT-6 Sol) came back empty. A reply that needs no reasoning shows no thinking panel. Streams (`stream: true`, Responses API SSE folded by `readResponsesStream` in the same file): `response.output_text.delta` frames go out live, the terminal `response.completed` / `response.incomplete` frame carries the full final response object; this host sends **no** `data: [DONE]` (live-probed 2026-09-29). |
| `aws-bedrock-openai` | `bedrock-mantle` | `MantleAgent` | (reuses `mantle-agent.ts`) | Frontier models on Bedrock via the **bedrock-runtime** host's OpenAI Responses surface (`https://bedrock-runtime.<region>.amazonaws.com/openai/v1` — AWS's recommended endpoint for new apps; Mantle is the compatibility one). Same wire format, so its yaml just says `runtime: bedrock-mantle` + `extractRegionFromHost` accepts both hostnames (SigV4 signs with the host's region — a mismatched region 401s "Credential should be scoped to a valid region"). Rules that differ from Mantle: model ids must be cross-Region inference profiles (`global.*` / `us.*`; bare ids 400 "on-demand throughput isn't supported"); **no region split** — live-probed 2026-09-24, all nine `global.*` ids answer 200 from us-east-1 / us-west-2 / eu-west-1 / ap-northeast-1 alike; **no server-side tools** — `tools:[{type:"web_search"}]` 400s "web search is not supported for this request", which is why the web-search skill's deep gear stays on Mantle. Ships the same eleven **GPT-6.3 / 6.2 / 6.1 / 6 / 5.6** entries as the Mantle template (`global.openai.gpt-6.3-astra`, `global.openai.gpt-6.2-{sol,astra}`, `global.openai.gpt-6.1-{sol,terra}`, `global.openai.gpt-6-{astra,sol,luna}`, `global.openai.gpt-5.6-{sol,terra,luna}`; identical effort none/low/medium/high/xhigh/max + verbosity surface per each model's own validation error — except Astra, GPT-6.1 Sol and GPT-6.2 Sol / Astra 400 on `none`, which the runtime never sends), plus **Grok 4.6** (500K ctx, 2x input price past 200K, max output undisclosed → 64000 carry-over, effort **only** low/medium/high/xhigh — `none`/`max` 400, so no Max preset; vision OK; $2/$6) and **Kimi K3** (1M ctx / 131072 out, effort none…max all accepted, ladder advisory on short prompts; vision OK; $3/$15). All: implicit prompt caching verified (run 1 `cache_write_tokens`, runs 2+ `cached_tokens` ≈ prefix). Reasoning text: same request as Mantle (`reasoning: { effort, summary: 'auto' }` with Thinking on); the thinking panel takes `summary[]` `summary_text` (GPT) and `content[]` `reasoning_text` (Kimi K3's raw reasoning — no summary, streamed as `response.reasoning.delta`). Live-probed 2026-11-05 at effort low on a trivial prompt: GPT-6 Sol returns a summary and Kimi K3 its reasoning_text; GPT-6 Luna and Grok 4.7 / 4.6 answer 200 with no text (may be empty on simple prompts, not "never"); GLM 5.3 untested (429). Streams like Mantle (same event vocabulary) but this host **does** append a trailing `data: [DONE]`, which `readSseJson` skips; grok-4.6 emits a `reasoning` output item (no summary text deltas) before the `message` item. |

---

## The contract

Your runtime must extend `AgentLoop` (which implements `ModelRuntime`):

```ts
// packages/server/src/agents/agent-loop.ts
export abstract class AgentLoop {
  messages: AnthropicMessage[] = []
  protected abstract callModel(
    signal: AbortSignal | undefined,
  ): Promise<ModelCallResult>
}

// packages/server/src/agents/model-runtime.ts
export interface ModelRuntime {
  messages: AnthropicMessage[]
  run(
    input: string | ContentBlock[],
    options?: { cancelSignal?: AbortSignal },
  ): AsyncGenerator<AgentEvent>
}
```

`AgentLoop` handles the tool execution loop (call model → execute tools → loop). You only implement `callModel(signal, onDelta?)` — the provider-specific API call. It always returns a `Promise<ModelCallResult>` containing the complete response; the base class `run()` method yields events per loop iteration. **Streaming is optional and per-provider**: if the upstream API streams, call `onDelta({ type: 'text_delta' | 'thinking_delta', text })` per chunk as it arrives — the loop yields those as `text_delta` / `thinking_delta` events during the call and re-arms the per-call timeout on each (so it becomes an idle timeout) — then still return the whole result. For data that arrives but has nothing to show (ping events, tool-argument fragments, empty reasoning chunks, SSE comment frames) call `onDelta(ACTIVITY_DELTA)` (exported from `agent-loop.ts`; `type: 'activity'`, empty text): it only re-arms the idle timer and never reaches the event stream, so a long tool-call argument or a silent reasoning stretch doesn't trip the idle timeout. The shared readers do this for you — `readSseJson`'s per-chunk callback is wired to it in `fetchAnthropicStream` / `fetchChatCompletionStream` / `readResponsesStream`, and the Bedrock agent reports it once per stream event. A non-streaming provider would simply ignore `onDelta`; today every built-in provider streams — Bedrock, the Anthropic-Messages providers (anthropic / mimo / minimax / qwen), the OpenAI-family (openai / deepseek / kimi / zhipu / doubao / hunyuan) and Mantle (aws-bedrock-mantle / aws-bedrock-openai). The fold from Anthropic stream events into a `ModelCallResult` lives in `anthropic-stream.ts` (`AnthropicStreamAccumulator`); for an HTTP gateway speaking Anthropic Messages, `fetchAnthropicStream({ url, headers, body, signal, onDelta, tag })` in the same file is the whole `callModel` body — it posts with `stream: true`, parses the SSE with the generic `readSseJson` reader in `sse.ts` (also skips the OpenAI `[DONE]` terminator), maps a mid-stream `event: error` frame onto the `[tag] <status> <type>: <message>` error shape `classifyModelError` parses, and re-throws `AbortError` if the body ended at the abort instant. For an OpenAI-compatible `chat/completions` endpoint, `fetchChatCompletionStream({ url, headers, body, signal, onDelta, tag })` in `openai-chat-stream.ts` is the transport half of `callModel` — it posts with `stream: true` + `stream_options: { include_usage: true }`, folds the `chat.completion.chunk` frames (text / `reasoning_content` (or the Ollama `reasoning` alias) appended and reported via `onDelta`; `tool_calls[]` fragments matched by `index`, the first fragment carrying `id` + `function.name`, later ones appending `function.arguments`; `finish_reason` / `usage` last-non-null-wins — the usage chunk arrives with `choices` on deepseek / zhipu and as `choices: []` on kimi / doubao / hunyuan) back into the non-streaming `choices[0].message` + `finishReason` + `usage` shape, and throws today's `[<Tag>Agent] API error <status>: <body>` on non-2xx — `chatCompletionResult(folded, usage, startTime)` in `openai-chat-format.ts` then turns the folded reply into a `ModelCallResult`, with the usage numbers the agent computed itself. Mantle's Responses API needs no accumulator at all: `readResponsesStream` (module-level in `mantle-agent.ts`) reports `response.output_text.delta` / `response.reasoning_summary_text.delta` live and keeps the `response` object off the terminal `response.completed` / `response.incomplete` frame, which is the full final response in exactly the non-streaming JSON shape — the existing `output[]` / `incomplete_details` / `usage` parse runs on it unchanged; a stream that ends without a terminal frame throws the same `MantleEmptyResponse` marker as the empty-`output[]` glitch so `classifyModelError`'s `empty_response` retry covers both.

Two important constraints:

1. **`messages` is public and externally mutated.** SessionManager's compact / repair code reaches into it. You must carry the `AnthropicMessage[]` shape and translate to the upstream's native format on each `callModel()` invocation.

2. **`ModelCallResult` is the return contract.** Your `callModel()` must populate and return a `ModelCallResult` with the full response:

   ```ts
   interface ModelCallResult {
     assistantBlocks: ContentBlock[]
     stopReason: string
     text: string
     thinking: string
     toolCalls: Array<{ id: string; name: string; input: unknown }>
     usage: { inputTokens; outputTokens; totalTokens; cacheReadInputTokens?; cacheWriteInputTokens? }
     durationMs?: number
     ttftMs?: number   // streaming providers only: time to first content chunk
   }
   ```

   The base class `run()` translates this into `AgentEvent`s (`text`, `thinking`, `tool_call`, `tool_result`, `usage`, `stop`; plus `text_delta` / `thinking_delta` during the call for streaming providers) that the rest of Halo consumes.

### Usage reporting convention

All providers must normalize token counts so the UI calculates context window usage correctly:

- `inputTokens` = **non-cached** input tokens (total input minus cache hits)
- `outputTokens` = output tokens
- `totalTokens` = `inputTokens + outputTokens` (does NOT include cached tokens)
- `cacheReadInputTokens` = cache hit tokens (optional)
- `cacheWriteInputTokens` = cache write tokens (optional)

The UI computes full context as: `totalTokens + cacheRead + cacheWrite`.

For providers where the API returns `prompt_tokens` inclusive of cached (e.g. Kimi, DeepSeek), subtract cache hit before reporting `inputTokens`.

---

## Steps

### 1. Write the runtime

Create `packages/server/src/agents/<provider>-agent.ts`. Extend `AgentLoop` and implement `callModel()`.

Reference implementations:
- OpenAI-compatible: [kimi-agent.ts](../../../packages/server/src/agents/kimi-agent.ts), [deepseek-agent.ts](../../../packages/server/src/agents/deepseek-agent.ts) — conversion helpers in [openai-chat-format.ts](../../../packages/server/src/agents/openai-chat-format.ts)
- Anthropic Messages over HTTP: [qwen-agent.ts](../../../packages/server/src/agents/qwen-agent.ts), [minimax-agent.ts](../../../packages/server/src/agents/minimax-agent.ts) — body helpers in [anthropic-request.ts](../../../packages/server/src/agents/anthropic-request.ts)
- AWS native: [bedrock-agent.ts](../../../packages/server/src/agents/bedrock-agent.ts)

Rough shape for OpenAI-compatible providers — the format conversion is shared (`openai-chat-format.ts`); what the class writes itself is the provider's quirks: the request body (output-cap field, thinking / reasoning knobs), the image mode, the usage mapping and the error tag:

```ts
import { AgentLoop } from './agent-loop.js'
import type { ModelCallResult, ModelDelta, ToolDef } from './agent-loop.js'
import { fetchChatCompletionStream } from './openai-chat-stream.js'
import { chatCompletionResult, toChatMessages, toChatTools } from './openai-chat-format.js'

export class MyProviderAgent extends AgentLoop {
  constructor(config: MyConfig) { super(config.tools); ... }

  protected async callModel(signal, onDelta?): Promise<ModelCallResult> {
    const startTime = Date.now()
    // AnthropicMessage[] → chat messages; image mode = the provider's vision support:
    // 'parts' (image_url parts) | 'if-image' (parts only when an image is present) | 'drop' (text only)
    const messages = toChatMessages(this.config.systemPrompt, this.messages, 'parts')
    const tools = toChatTools(this.config.tools)   // ToolDef[] → OpenAI function calling format

    const body = { model, messages, max_tokens /* or max_completion_tokens */, ...(tools.length > 0 ? { tools } : {}) }
    // + this provider's thinking / reasoning fields

    // POSTs with stream: true, reports text / reasoning chunks through onDelta,
    // returns the folded { message, finishReason, usage, ttftMs }
    const folded = await fetchChatCompletionStream({ url, headers, body, signal, onDelta, tag: 'MyProviderAgent' })

    // Per-provider usage math: which field carries cached tokens, how they're deducted.
    const cached = ...
    return chatCompletionResult(folded, { inputTokens: prompt - cached, outputTokens, cacheReadInputTokens: cached }, startTime)
  }
}
```

**Things that bite**:

- **Tool results format.** Anthropic stores tool results as `{ role: 'user', content: [{ type: 'tool_result', ... }] }`. OpenAI-compatible APIs need separate `{ role: 'tool', tool_call_id, content }` messages, and tool-result images ride in a user message right after them. `toChatMessages()` in openai-chat-format.ts does both.
- **Thinking/reasoning replay.** If the provider returns `reasoning_content` and requires it in follow-up messages (Kimi, DeepSeek with tool calls), it must be stored in `result.assistantBlocks` as a `{ type: 'thinking', thinking: '...' }` block and replayed as `reasoning_content` — `chatCompletionResult()` stores it and `toChatMessages()` replays it.
- **Reasoning field name varies.** OpenAI o-series/DeepSeek emit reasoning in `message.reasoning_content`; Ollama / llama.cpp's OpenAI-compat layer uses `message.reasoning`. The shared stream accumulator (`ChatCompletionAccumulator` in `openai-chat-stream.ts`) folds both into one reasoning stream (`reasoning_content ?? reasoning`), so every `fetchChatCompletionStream` provider gets it. A vendor-specific class should read whichever its API uses.
- **The stream must carry a `finish_reason`.** `ChatCompletionAccumulator.finish()` treats a stream that ends without one as cut off: it throws `OpenAIStreamTruncated`, which the turn retries with the network backoff (a usage chunk or `[DONE]` alone doesn't count as the end). Every built-in OpenAI-family provider sends it on the last choices chunk (live-probed 2026-10-17); probe a new endpoint for it before onboarding — one that never sends it would retry every turn and then fail.
- **Malformed tool arguments.** Parse tool-call arguments with `parseToolInput(json, toolName)` (`tool-input.ts`) — every built-in path does (Anthropic stream accumulator, `chatCompletionResult`, Mantle). It returns `{ input, error? }` and never throws: empty / missing arguments are `{}` with no error; arguments that aren't valid JSON or aren't a plain JSON object (`null`, an array, a scalar) become `{}` plus an `error` and a `[ToolInput]` warn (tool name and the first 200 chars). Pass the error through as `inputError` on the `toolCalls[]` entry (keep `input: {}` in `assistantBlocks`) — the loop then skips that call and returns an `is_error` result asking the model to resend complete JSON, instead of running the tool with `{}`. A `max_tokens` stop never runs any of the reply's tool calls; the loop answers each with an `is_error` result itself.
- **Cancellation.** The caller passes `signal`; pass it to `fetch()` directly.
- **Max tokens.** Use `config.maxTokens ?? resolveMaxOutputTokens(config.modelId)` for consistency.
- **Prompt caching and thinking** are optional per provider. If unsupported, silently ignore.

### 2. Write the manifest

Create `packages/server/templates/models/<provider>.yaml` (deployed to `~/.halo/global/models/` on init):

```yaml
id: myprovider                         # required, must match filename and agent.yaml model.provider
runtime: myprovider                    # required, implementation class — an existing name (e.g. openai-chat) or your new one
revision: 2026100501                   # required for bundled / hub yamls — integer YYYYMMDDNN, bump on every edit
displayName: My Provider
description: Short description
defaultEndpoint: https://api.example.com/v1
endpointPresets:                       # optional — the form's endpoint dropdown
  - https://api.example.com/v1

models:
  - id: my-model-v1
    displayName: My Model V1
    # endpoints: [https://api.example.com/v1]  # optional — only when this model is served on a subset of the presets
    maxOutputTokens: 16384
    contextWindow: 200000               # recommended window for a new agent: official figure, ≤ 272000
    maxContextWindow: 200000            # the model's true limit (absent → contextWindow)
    compressAt: 0.9                     # compaction ratio for a new agent, (0, 1]
    capabilities:
      image: true                      # supports image input
      video: false                     # no video understanding
      audio: false                     # no audio input
      promptCaching:                   # omit this block if the provider can't cache
        ttlPresets:
          - { value: 5m, label: 5min }
      thinking:                        # omit to hide Thinking toggle in the UI
        effortPresets:
          - { value: enabled, label: On }
          - { value: disabled, label: Off }
```

**Capability flags drive the UI.** The Form view reads this file directly to decide which controls to render:
- `defaultEndpoint` → auto-fills endpoint when switching provider in agent/settings UI
- `endpointPresets` → the endpoint dropdown; a model's own `endpoints:` replaces it for that model, and the form moves the endpoint onto that list when the user switches to the model (`resolveModelEndpoints`, `models/model-endpoints.ts` + the admin copy)
- `capabilities.image` / `capabilities.video` / `capabilities.audio` → modality badges (green = supported, grey = unsupported); also controls runtime behavior in two ways: (a) the `view_image` workspace tool is dropped from the agent's tool list at session-create time when `image: false`, so the model never sees a tool the provider would 400 on; (b) user-supplied images on inbound messages are filtered with a text notice instead of being sent to the API
- `capabilities.promptCaching.ttlPresets` → renders the Prompt Caching dropdown with those options
- `capabilities.thinking.effortPresets` → renders the Thinking effort dropdown
- Omit either block → the UI hides that control for this model

**What users see in Settings.** A provider's Settings page lists its models read-only below the credential fields ([requirements/settings.md → Models browse](../requirements/settings.md#models-browse-provider-pages)). The view only displays — it changes nothing at runtime — but it is where users compare models, so these fields are user-visible:

| yaml field | Shown as |
|---|---|
| `runtime`, `revision` | provider line: "Runtime · Revision" |
| `defaultModelId` | provider line "Default model" + the card's Default tag; absent → the first model |
| `models[].displayName`, `models[].id` | card title (absent → the id) and the copyable mono id under it |
| `models[].contextWindow`, `maxContextWindow` | "Context 272K (max 1M)" — the max only when it differs |
| `models[].compressAt` | tooltip on the context: "Compacts at 90% of the context" |
| `models[].maxOutputTokens` | "Output 128K" |
| `capabilities.image` / `video` / `audio` | Image / Video / Audio chips; all three false → "Text only" |
| `capabilities.thinking` | "Thinking low / … / max" from `effortPresets[].value` with `default` bold; `mode: manual` → "Thinking budget 4K" from `defaultBudgetTokens` (8192 when absent); `defaultEnabled: true` → "· on by default" |
| `capabilities.promptCaching` | "Cache 5m / 1h" from `ttlPresets[].value`, `default` bold |
| `capabilities.verbosity` | "Verbosity low / medium / high" from `presets[].value`, `default` bold |
| `models[].endpoints`, `endpointPresets`, `defaultEndpoint` | endpoint chips via `resolveModelEndpoints` (the default first if the presets omit it): `bedrock-runtime.<region>.amazonaws.com` / `bedrock-mantle.<region>.api.aws` → the region, any other URL → its host; the default highlighted |

Chips show preset `value`s, not their `label`s. Sizes read as K / M (a power-of-two size binary: 262144 → 256K). The provider's `displayName` / `description` head the page from the settings schema, and `secrets:` are the form above.

**Context fields** — `contextWindow` is the *recommended* window, written into a new agent's `context.maxTokens`: the official figure, capped at 272000 (1M-class models bill input past 272K at long-context rates); `maxContextWindow` is the model's true limit; `compressAt` the new agent's compaction ratio. Read through `resolveModelContext()` / `resolveEffectiveContext()` in [config.ts](../../../packages/server/src/config.ts). At runtime a session's budget (compaction threshold, token ring) is agent.yaml `context.maxTokens` / `compressAt`, else the global defaults (`config.model.maxContextTokens` 272K capped at the model's max, `general.compact.compress_at` 0.9), then clamped to the model's max — the same chain for live sessions (`buildModelRuntime`, session-agent-builder.ts) and cold ones (`getContextConfig()`, session-manager.ts). The registry's recommended `contextWindow` / `compressAt` and `capabilities.verbosity.default` are **scaffold-only**: written into agent.yaml when an agent is created or the form switches model, never read at runtime for an existing agent. A new agent's compressAt is the explicitly set global `compress_at`, else the model's `compressAt`, else 0.9. Declare all three on every model entry; without `maxContextWindow` / `contextWindow` a small-window model (e.g. 128K) runs at 272K and overflows before compaction kicks in. Details: [design/storage.md#model-registry-format](../design/storage.md#model-registry-format).

Shape source: [packages/server/templates/models/aws-bedrock-claude-invoke.yaml](../../../packages/server/templates/models/aws-bedrock-claude-invoke.yaml) and [design/storage.md#model-registry-format](../design/storage.md#model-registry-format).

**`revision` decides which copy is in effect.** The same provider yaml can exist twice: the bundled copy (`templates/models/` → `~/.halo/global/models/`, overwritten on every template refresh) and a hub copy (`~/.halo/global/models.d/<id>.yaml`, installed by `/extension models` from the hub's `models-v*` release, never touched by seeding). Per `id` the higher `revision` wins; on a tie the `models.d` copy wins; a yaml without `revision` counts as 0 (a user's own custom yaml in `models/`). The merge lives in one place, [models/registry.ts](../../../packages/server/src/models/registry.ts) (`loadProviders`), behind the server registry, the Settings secrets forms, `halo setup` and the hub installer. **Bump `revision` on every edit — bundled or hub — or the edit loses to the other copy.** Use the edit date: `YYYYMMDD` + a two-digit sequence for that day.

### Distributing a provider change through the hub

A new model, a renamed model id or a changed endpoint doesn't need a halo release: edit the yaml in [halo-hub](https://github.com/turmind/halo-hub) `models/`, bump its `revision`, `node scripts/pack.mjs models`, and publish the zip as release `models-v<YYYY.MM.DD>` (see the hub README). Users run `/extension models` (or say "更新模型列表"); `halo models install` writes the files into `models.d/`, and the server's `models.d` watcher drops the registry cache and pushes `models:changed`, so open admins re-fetch — no restart, no reload. Install-time refusals: a `runtime:` this build doesn't know ("needs a newer halo" — a **new runtime class always needs a halo release**), a missing `revision`, a `secrets[].default` other than empty / `<<ENV_NAME>>`. Also refused: model `contextWindow` / `maxContextWindow` that aren't positive integers, `contextWindow` > `maxContextWindow`, `compressAt` outside (0, 1], `endpoints` that isn't a list of `https://` URLs. A new provider, a changed `defaultEndpoint` / `endpointPresets`, or a model `endpoints:` URL the provider didn't use anywhere before is listed and needs the user's explicit OK (`--yes`). Mirror the change in `templates/models/` with the same revision so the next release bundles it.

### 3. Wire the dispatcher

Skip this step when the manifest's `runtime:` names an existing runtime. For a new one, add the name to `MODEL_RUNTIME_NAMES` in [packages/server/src/models/registry.ts](../../../packages/server/src/models/registry.ts) (kept there, dependency-free, so `halo models install` can validate against it; `model-runtime.ts` re-exports it), then the import and switch case in [packages/server/src/agents/model-runtime.ts](../../../packages/server/src/agents/model-runtime.ts) (keyed by the runtime name, not the provider id):

```ts
// models/registry.ts
export const MODEL_RUNTIME_NAMES = [/* … */, 'myprovider'] as const

// agents/model-runtime.ts
import { MyProviderAgent } from './myprovider-agent.js'

case 'myprovider':
  return new MyProviderAgent({
    modelId: cfg.modelId,
    endpoint: cfg.endpoint,          // required — agent.yaml model.endpoint
    apiKey: cfg.apiKey ?? '',
    systemPrompt: cfg.systemPrompt,
    tools: cfg.tools,
    maxTokens: cfg.maxTokens,
    thinking: cfg.thinking,
  })
```

### 4. Declare API key in the provider yaml

Add a `secrets:` section to the provider manifest you wrote in step 2:

```yaml
# packages/server/templates/models/myprovider.yaml
id: myprovider
displayName: My Provider
defaultEndpoint: https://api.example.com/v1

secrets:
  - key: api_key
    description: My Provider API Key
    description_zh: 我的供应商 API Key
    default: <<MY_PROVIDER_API_KEY>>
    secret: true

models:
  - id: my-model-v1
    ...
```

The Settings page reads this declaration and renders inputs grouped under "My Provider". Values land in `~/.halo/secrets/settings.yaml` at `myprovider.secrets.api_key`.

`resolveApiKey('myprovider')` reads `<provider-id>.secrets.api_key` automatically — **no `config.ts` changes needed for bearer-token providers**. AWS-credential-style providers (access_key_id + secret_access_key) get them via `resolveAwsCredentials(providerId)`.

If a user wants to keep the key in an env var, they leave the `default` (`<<MY_PROVIDER_API_KEY>>`) as the value; `getServerSecret` expands `<<…>>` references at read time. Missing env var → the literal `<<MY_PROVIDER_API_KEY>>` propagates to the API call, which fails loudly with a clear 401 — there is **no hard-coded silent fallback** to a canonical env var, by design (typoed env-var names should be discoverable, not masked by a global default).

> Only put a key under `params:` if a *skill* needs to inject it into a shell command (e.g. `curl -H "Authorization: Bearer {{tavily-web-search.params.api_key}}"`). Server-side provider keys belong in `secrets:` — they're never visible to agents.

### 5. Bump template version

In [packages/server/src/init.ts](../../../packages/server/src/init.ts), increment `TEMPLATE_VERSION` so new manifests and settings deploy on the next server start or `halo cli` / `halo tui` run (both call `refreshTemplatesIfOutdated`). Editing an existing bundled yaml also bumps its `revision` (step 2).

### 6. Use it

In any `agent.yaml`:

```yaml
model:
  provider: myprovider
  id: my-model-v1
  endpoint: https://api.example.com/v1
```

Or via the Form view: the Provider dropdown will include the new provider once the manifest is on disk and the server restarts.

---

## Testing

1. Set the API key as env var or in settings.yaml
2. Edit an agent's YAML to use your new provider (or switch via Form view)
3. Send a plain message → check text arrives
4. Send a "read this file" message → check tool calls fire and the agent uses the result
5. Check the usage badges: `inputTokens` (non-cached) + `cacheRead` should equal total prompt tokens; token ring should show correct context window percentage
6. If the provider supports thinking, verify `reasoning_content` appears and tool loop works across multiple turns

If something's wrong, server logs under `~/.halo/global/logs/server.log` are the first place to look. Session build throws a `[model-runtime]` error naming the provider and its yaml path when no manifest has that `id` (`Unknown provider "..."`), when the manifest has no `runtime:` (stale seed — run `halo setup` or restart the server), or when `runtime:` names something not in `MODEL_RUNTIME_NAMES` (the error lists the valid names).

---

## When to use the generic `openai` / `anthropic` provider instead of writing a new class

(A curated provider of your own for a stock-protocol vendor is just a manifest with `runtime: openai-chat` or `runtime: anthropic-messages` — `mimo-token-plan-china` is that case.)

Two of the providers above are deliberately generic — they take whatever `endpoint` + `model id` the user fills in the form. Their model list is short on purpose: a few Bedrock Mantle models that work out of the box with a Bedrock API key (the default endpoint is Mantle us-east-1) plus one legacy placeholder, and the models census skips them — new models are tracked through the `aws-bedrock-*` providers. Use them when:

- The new vendor speaks **stock OpenAI chat completions** or **stock Anthropic Messages** with no quirks worth coding around. Examples: self-hosted vLLM, third-party OpenAI gateway.
- You don't want to maintain a model registry for that vendor — users are expected to know what model id and endpoint to use.

Write a dedicated provider class when:

- The vendor's wire shape diverges enough that hard-coding it makes sense (auth header is non-standard, cache field has a unique name, thinking field uses a vendor-specific shape, image format is custom, etc.).
- You want the form to lock down certain capabilities (e.g. "Doubao Mini doesn't support thinking auto-mode" → manifest enforces; user can't accidentally set it).

In the admin form, when the user picks `openai` / `anthropic` **and** types a model id that isn't in the (sparse) `models:` list, the form treats every capability as user-editable: `image` / `video` / `audio` become checkboxes (instead of read-only badges), and the thinking control shows both effort labels and a "use budget" link to flip to a numeric `budget_tokens` input. The choice is persisted to `agent.yaml model.image/video/audio` and overrides the registry default at runtime via `modelSupportsImage(modelId, override)`.

---

## Onboarding gotchas (lessons from MiniMax / Qwen)

Things that bit during recent provider integrations — fix them before you ship the manifest, not after.

### Don't trust capability claims — probe before declaring

Vendor docs say one thing; the wire returns another. Before writing `capabilities.image: true|false` etc. in the manifest, run a one-off probe with the API key and confirm. Examples we hit:

- **MiniMax doc:** "thinking 完全支持" with no detail. Live probe: `thinking:{type:'disabled'}` and omitting the field both still produce a thinking block — thinking can't actually be disabled. Manifest needs to reflect this (no off toggle).
- **Aliyun Qwen doc:** says image input "需视觉模型" (requires vision models). Live probe: `qwen3.6-plus` correctly identifies a colored PNG; `qwen3.7-max` returns `Unexpected item type in content`. So one model in the same family supports vision and the other doesn't, contrary to the doc grouping. Capability flags must be per-model, not copy-pasted.
- **MiniMax M2.7 caching:** vendor doesn't document it, and a single cold-miss probe returns `cache_creation_input_tokens: 0`. Easy to conclude "doesn't support caching" — wrong. The cache **does** get written; M2.7 just doesn't report the creation count. You only see this by sending the same prompt twice and watching `cache_read_input_tokens` light up on turn 2.

### Prompt caching probes — always send the same prompt twice

`cache_creation_input_tokens` is reported by some providers, suppressed by others. The reliable signal that caching works is: same exact prompt → second turn shows `cache_read_input_tokens > 0`. **One-shot cache-buster probes are the wrong test** — they only show you what creation looks like, not whether read happens.

Minimum experiment for any new provider that claims caching:

```js
// Same long system prompt, two turns
for (let i = 0; i < 2; i++) {
  const res = await fetch(endpoint, { ..., body: JSON.stringify({
    system: [{ type: 'text', text: longSys, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: 'hi' }],
  })})
  console.log(`turn ${i+1} usage:`, (await res.json()).usage)
}
```

Turn 2 should show non-zero `cache_read_input_tokens`. If yes → caching works regardless of what turn 1 reports.

### Use the doc's TTL — don't infer from "no error returned"

If you POST `cache_control: { ttl: 'banana' }` and the server doesn't 400, that's **not** evidence the gateway accepted `banana`. Most Anthropic-compatible gateways are lenient; they ignore unknown attributes silently and use the default TTL. Set `ttlPresets` from what the doc says, not from "what didn't error."

(Example: MiniMax docs say 5min, no `1h` mention → manifest only exposes `5m`. Aliyun's `cache_creation` field name is `ephemeral_5m_input_tokens`, also confirming 5min default. Don't put `1h` in the form just because `ttl: '1h'` doesn't 400.)

### Manifest changes in `models/` need a server restart

The models registry is `{global}/models/*.yaml` merged with `{global}/models.d/*.yaml`, cached in the process (see [config.ts:loadModelsRegistry](../../../packages/server/src/config.ts)). Only `models.d/` is watched ([models/watcher.ts](../../../packages/server/src/models/watcher.ts) drops the cache and broadcasts `models:changed`). Editing or copying a new `models/<provider>.yaml` while the server is running has **no effect** — the form will keep showing the old presets until the next restart. To try a change live, put it in `models.d/` with a higher `revision` (or `halo models install <dir>`).

The cache is built **lazily on first access**, not at module-init. This is load-bearing for the seed flow: `ensureHaloHome` (which writes new provider manifests into `{global}/models/`) runs inside `main()`, but ES module imports — including `config.ts` — evaluate *first*. An eager `const registry = loadModelsRegistry()` at import time would read the dir before a freshly-added manifest lands, so a brand-new provider would be missing from the dropdown until a *second* restart. Lazy loading defers the read to a request / session-build path, which is always after `ensureHaloHome`. Don't switch it back to eager. (Fixed 2026-06-15; surfaced when a new provider needed two restarts to appear.)

(Distinct from `settings.yaml`, which is mtime-watched and re-read on each access.)

### env var → secret expansion — settings.yaml entry is required

Adding `default: <<MY_PROVIDER_API_KEY>>` to the manifest's `secrets:` block does **not** automatically populate settings.yaml. `resolveApiKey('myprovider')` reads from `<provider>.secrets.api_key` in settings.yaml, then expands `<<…>>` against env vars. If settings.yaml has no entry for the provider, you get `undefined` even when the env var is set.

`halo setup` writes the entry on first run. For a hot deploy without re-running setup, append it manually:

```yaml
# ~/.halo/secrets/settings.yaml
myprovider:
  secrets:
    api_key: <<MY_PROVIDER_API_KEY>>
```

### Effort labels are Halo-side only

`effortPresets: [low, medium, high]` is purely a UI affordance — it lives on the form and gets translated to `budget_tokens` (or whatever the provider wants) inside the agent class via an effort→budget table (for the Anthropic-format providers, `effortToBudget()` in `anthropic-request.ts`). Don't write `effort=medium` directly to the wire. Provider doesn't know what `medium` means.

Probe each preset's actual budget against the model's `maxOutputTokens`. We hit this with MiniMax: `low` (1024 budget) caused `stop=max_tokens` before any thinking completed — left it out of the preset list.

### Image probes — verify with a real image, not a 1×1 pixel

A 1×1 PNG is too small to be meaningful — some providers return generic "I can't see an image" responses on it even when they do support vision. Use a 64×64 solid-color PNG and ask for the dominant color. If the model says "Red" / "Blue" → vision works.

```python
# generate a 64x64 solid PNG (any color), base64-encode for the API
import base64, struct, zlib
def png(w, h, rgb):
    sig = b'\x89PNG\r\n\x1a\n'
    ihdr = struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)
    raw = b''.join(b'\x00' + bytes(rgb * w) for _ in range(h))
    idat = zlib.compress(raw)
    chunk = lambda t, d: struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d))
    return sig + chunk(b'IHDR', ihdr) + chunk(b'IDAT', idat) + chunk(b'IEND', b'')
print(base64.b64encode(png(64, 64, [255, 0, 0])).decode())
```

### Bedrock-Mantle returned streaming snapshots as separate output items (5.5-era, workarounds removed)

**Historical** — this affected GPT-5.5 on Mantle; 7 live probes across 5.6-sol and 5.4 showed zero recurrence, so the two `MantleAgent` workarounds below were removed with the GPT-5.6 rollout. Kept here as diagnosis knowledge in case the quirk resurfaces on a future model.

`aws-bedrock-mantle` (GPT-5.x via Bedrock's OpenAI Responses surface) had a server-side quirk: with **reasoning enabled**, it returned the *streaming generation* of a single logical output as **multiple completed items**, each a growing superset of the last. Two faces of the same bug:

- **`message`**: emitted as `reasoning → message → reasoning → message …`, each later `message` repeating the prior as a growing superset → `MantleAgent` kept only the **last** message item.
- **`function_call`**: a **long-argument** tool call came back as `reasoning,fc,reasoning,fc,…` — N items, each carrying a growing **prefix snapshot** of the arguments JSON. Only the last was complete, valid JSON; the earlier N-1 were truncated mid-string (verified: a `draft` call returned 11 truncated snapshots + 1 complete, arguments length 461→…→2214). `MantleAgent` filtered on **JSON completeness** — a truncated fragment fails `JSON.parse` and got skipped, keeping genuine parallel tool_use (each `function_call` its own complete JSON) fully preserved.

Distinguishing snapshot-spam from real parallel calls: snapshots are same-`name` with `reasoning,fc` **interleaved** and arguments forming a growing prefix chain; parallel calls are one `reasoning` then `fc,fc,fc` **consecutive** with independent complete arguments. Root cause was in Bedrock-Mantle, not halo — first-party OpenAI returns a single final item.

Diagnosis note (still applies): the session file's `rawMessages` stores arguments **after** parsing, so a truncated snapshot shows as `{}` — it looks like an "empty tool call", not a snapshot. To see the real shape you must capture Mantle's **raw response body** (temporary `console.warn` in the parse loop; `console.log` is dropped at the default `warn` log level).

The `MantleEmptyResponse` retry guard in session-manager is unrelated to this and stays — that's a separate transient fault (`status=completed` with an empty `output[]`).

---

## Not a plugin system — why not

Keeping it a hard-coded switch is deliberate for now:
- Each provider has enough quirks (auth, response format, tool calling conventions, thinking replay rules) that a generic "provider interface with fetch client" would leak abstractions
- Each provider independently extends `AgentLoop` — no shared OpenAI-compatible base class, to avoid coupling when APIs diverge; the shared pieces are helper functions, not a base class — transport (`fetchChatCompletionStream`, `fetchAnthropicStream`) and format (`openai-chat-format.ts`: message / tool / result conversion; `anthropic-request.ts`: system / tools / `cache_control` placement and the thinking-budget math) — each agent still owns its request body, thinking shape, usage mapping and error tag
- The Agent management UI reads the manifest directly; a runtime-registered plugin would need to notify the frontend dynamically
- One provider lands every few months, not every week

The switch is keyed by runtime name (one case per wire protocol / vendor class), so providers that share a protocol never add a case. If / when the switch becomes unwieldy, the next step would be a module-load registry — each runtime exports a `register(runtimeName, factory)` call that the dispatcher discovers at boot. Until then, editing the switch is simpler than managing a registry.

---

## References

- Base class (agent loop): [packages/server/src/agents/agent-loop.ts](../../../packages/server/src/agents/agent-loop.ts)
- Dispatcher + interface: [packages/server/src/agents/model-runtime.ts](../../../packages/server/src/agents/model-runtime.ts)
- Bedrock (Anthropic native): [packages/server/src/agents/bedrock-agent.ts](../../../packages/server/src/agents/bedrock-agent.ts)
- Kimi (OpenAI-compatible + vision): [packages/server/src/agents/kimi-agent.ts](../../../packages/server/src/agents/kimi-agent.ts)
- DeepSeek (OpenAI-compatible, no vision): [packages/server/src/agents/deepseek-agent.ts](../../../packages/server/src/agents/deepseek-agent.ts)
- OpenAI-family format helpers: [packages/server/src/agents/openai-chat-format.ts](../../../packages/server/src/agents/openai-chat-format.ts)
- Anthropic-family body helpers: [packages/server/src/agents/anthropic-request.ts](../../../packages/server/src/agents/anthropic-request.ts)
- Manifest examples: [packages/server/templates/models/](../../../packages/server/templates/models/)
- Models registry loader: [packages/server/src/config.ts](../../../packages/server/src/config.ts) (`getModelsRegistry`), merge rule in [packages/server/src/models/registry.ts](../../../packages/server/src/models/registry.ts), hub installer in [models/install.ts](../../../packages/server/src/models/install.ts), live reload in [models/watcher.ts](../../../packages/server/src/models/watcher.ts)
- Architecture context: [design/architecture.md#modelruntime](../design/architecture.md#modelruntime--llm-interaction-layer-provider-agnostic)
- Agent lifecycle context: [design/agent.md#agent-instance](../design/agent.md#agent-instance)
