# Agent — Design

Agent instances, lifecycle, tools, and message formats.

## Agent instance

Each session is 1:1 with a `ModelRuntime`. `ModelRuntime` is a provider-agnostic interface; `agent.yaml`'s `model.provider` names a provider, and that provider yaml's `runtime:` field selects the concrete implementation.

**Files**:
- [packages/server/src/agents/model-runtime.ts](../../../packages/server/src/agents/model-runtime.ts) — the interface, `resolveProviderRuntime(providerId)` (provider yaml → `runtime` name) and the `createModelRuntime(runtime, cfg)` dispatcher
- [packages/server/src/agents/bedrock-agent.ts](../../../packages/server/src/agents/bedrock-agent.ts) — the `bedrock-invoke` runtime, used by the `aws-bedrock-claude-invoke` provider (Bedrock InvokeModelWithResponseStream, streaming)
- [packages/server/src/agents/anthropic-stream.ts](../../../packages/server/src/agents/anthropic-stream.ts) — `AnthropicStreamAccumulator` (stream events → `ModelCallResult`, shared by every Anthropic-Messages provider) + `fetchAnthropicStream` (the HTTP + SSE `callModel` body of anthropic / mimo / minimax / qwen); `sse.ts` is the generic SSE → JSON reader underneath

### State

```
messages: AnthropicMessage[]    ← full conversation history (external code can mutate for compact/repair)
run(input, opts): AsyncGenerator ← the only public entry point
```

Each provider's SDK client and config details are encapsulated inside its runtime implementation; session-manager does not see them.

### Core loop

`*run(input, {cancelSignal})` — async generator:
1. Append the user message to `messages`
2. `callModel(signal, onDelta?)` → invoke the provider API. Every provider streams (Bedrock, the Anthropic-Messages providers anthropic / mimo / minimax / qwen, the OpenAI-family openai / deepseek / kimi / zhipu / doubao / hunyuan, and Mantle aws-bedrock-mantle / aws-bedrock-openai) and reports chunks through `onDelta` as they arrive; the loop yields them as `text_delta` / `thinking_delta` events *during* the call and re-arms the per-call timeout on any data received — including `activity` deltas (pings, tool-argument fragments, empty reasoning chunks, SSE comment frames), which only re-arm the timer and never reach the event stream (idle timeout, default 10 min). A provider that ignores `onDelta` still works — the loop only ever sees the whole event. Either way the call resolves with one complete `ModelCallResult`
3. Yield the whole `thinking` / `text` (with `final`) / `tool_call` / `usage` events exactly as before — consumers that only care about `final` never see deltas
4. If `stop_reason=tool_use` → execute tools, yield `tool_result` events → loop. A call whose `toolCalls[]` entry carries `inputError` (arguments weren't a valid JSON object) is not run — it gets an `is_error` result telling the model to resend with complete JSON; the rest of the batch runs normally
5. Otherwise yield a `stop` event and return. On `max_tokens` with `tool_use` blocks in the reply, none of them run: each gets an `is_error` result ("hit the output token limit … resend, splitting large content") appended to `messages` and yielded as `tool_result` before the `stop`, so history stays paired without conversation repair. A turn run by SessionManager continues after a `max_tokens` cut-off instead, up to twice in a row, unless the response was all thinking ([session.md](session.md#output-limit--automatic-continuation))

### Adding a new provider

1. Write the model manifest and capabilities at `~/.halo/global/models/<providerId>.yaml` (see `aws-bedrock-claude-invoke.yaml` for shape), with `runtime:` naming the implementation
2. Reusing an existing wire protocol (e.g. another Anthropic- or OpenAI-compatible gateway)? Set `runtime:` to that runtime's name (`anthropic-messages`, `openai-chat`, …) and stop. A new protocol: add its name to `MODEL_RUNTIME_NAMES` and a case to the switch in `model-runtime.ts` returning a class that implements `ModelRuntime`
3. Nothing else changes — session-manager resolves `agent.yaml`'s `model.provider` → the yaml's `runtime` → the class

## Agent build pipeline (SessionManager.buildAgentInstance)

1. Load `agent.yaml` (workspace > global)
2. Resolve `model.provider`, `model.id`, `model.endpoint` — all three **must** be specified in `agent.yaml`; missing any one throws an error (no defaults)
3. Filter the workspace tool set by `yaml.tools`
4. Build the system prompt: AGENT.md > YAML `system_prompt` > built-in default
5. Inject the MD layers (USER.md / AGENT.md / INSTRUCTIONS.md chain / INDEX.md)
6. **Render AGENT.md placeholders**: `{{var}}` / `{{<skill-id>.params.<key>}}` / `<<ENV>>` substitution (see [prompt-system.md](prompt-system.md#placeholder-rendering-pipeline))
7. Inject skill metadata (use `activate_skill` to load the full body on demand)
8. `createModelRuntime(resolveProviderRuntime(providerId), {modelId, endpoint, systemPrompt, tools, ...})` — the provider yaml must exist and carry a known `runtime:`, else the build throws; credentials (`resolveApiKey` / `resolveAwsCredentials`) stay keyed by the provider id

See [prompt-system.md](prompt-system.md).

### When agent.yaml changes take effect

`agent.yaml` (and AGENT.md, INSTRUCTIONS, USER.md, prompts, skill metadata) is read **only at agent-instance build time** — nothing re-reads it mid-turn. But an instance doesn't outlive its run: `runSession`'s finally calls `releaseSession` on every run end, dropping the session from the in-memory Map, so the next message goes through `ensureSession` and rebuilds from the current files. Build points in `SessionManager`:

1. **`createSession`** — every new session (sub-agents included) builds fresh
2. **`ensureSession`** — any session not in the Map rebuilds on next access; since every run ends in `releaseSession`, this is the normal path for an existing session's next turn
3. **Access-level change** — `sendUserMessage` with a different `accessLevel` rebuilds in place (messages preserved)

Practical consequence: a yaml edit reaches an existing session on its **next turn**, not at the next restart. The run in flight — including queued messages it drains before releasing — finishes on the old instance; a session loaded into memory by a view path (`getSessionContext`, `/context`, compact) runs one more turn on the config it was loaded with. User-facing summary: [guide/delegation-and-access.md](../guide/delegation-and-access.md#2-when-a-config-edit-takes-effect).

## Session tools

Agents manage other sessions with these tools. The whole 8-tool bundle is granted automatically by a non-empty `team` in `agent.yaml` (listing them under `tools:` has no effect); the `team` ids also scope who's reachable. Full schema in [dev/tools.md](../dev/tools.md#session-tools), gating in [prompt-system.md](prompt-system.md#agent-roster).

| Tool | Purpose |
|------|---------|
| `start_session` | Start a new sub-session asynchronously; auto-reports to its parent when done |
| `session_list` | List the current session's children and their status |
| `query_session` | Send a message to another session (runs immediately if idle, queues if busy) |
| `interrupt_session` | Enqueue a message + immediately abort the in-flight turn so the queue drains now (= `query_session` + abort) |
| `stop_session` | Fold the queue into history (preserve, don't drop) + abort + repair, no re-run |
| `archive_session` | Archive a session and all its descendants (sets archivedAt) |
| `get_session_output` | Read the latest text output of a session |
| `query_agent` | Get an agent's full details (AGENT.md, YAML config, skills); team-gated to the agent's roster |

Plus the workspace tools for direct work. The tool set varies by access level and OS-sandbox availability (bwrap on Linux, sandbox-exec on macOS):

| Level | Tools (with OS sandbox) | Tools (without) |
|---|---|---|
| `full` | All 9 tools | All 9 tools |
| `workspace` | All 9 tools | All 9 tools |
| `readonly` | All 9 tools | file_read, view_image, file_list, grep, glob (5 tools) |

`view_image` is also vision-gated: models that don't declare `capabilities.image: true` get the same lists minus `view_image`, so the model never sees a tool that would 400 the moment it called it. See [dev/tools.md](../dev/tools.md#view_image).

When `accessLevel` is not `full`, tool execution is routed through an OS sandbox (`packages/server/src/tools/sandbox.ts`) — bwrap on Linux, Seatbelt (`sandbox-exec`) for `shell_exec` on macOS; `getSandboxBackend()` reports which one (`'bwrap' | 'seatbelt' | null`, also exposed as `sandbox` on `/api/health`):
- Base: `--ro-bind / /` (entire filesystem read-only) + `--tmpfs /tmp` (isolated writable temp)
- Sensitive paths hidden via tmpfs / empty-file overlays — the built-in `DEFAULT_HIDDEN_DIRS` / `DEFAULT_HIDDEN_FILES` (single source, `tools/sandbox.ts`) plus extra entries from `settings.yaml general.sandbox.hidden_dirs/hidden_files`, which are appended, never replace the built-ins (`config.ts` `resolveSandboxPaths()`, shared by server and CLI; scope: global only, workspace cannot override). Hidden files are covered with a zero-byte `~/.halo/.sandbox-empty`, not `/dev/null` (a `/dev/null` bind reads as EACCES inside bwrap, and git treats an unreadable `~/.gitconfig` as fatal) — so they read as empty
- `workspace`: workspace directory overridden with `--bind` (rw). Global hidden-path masks are re-applied after any overlapping workspace / extra writable bind (including workspace = `$HOME`); later writable mounts must not expose them again.
- Linux session processes explicitly use a private **user** namespace, so host-process ptrace-read checks deny `/proc/<host-pid>/{root,cwd,environ,fd}`. The PID namespace stays shared: `--unshare-pid` would kill detached background jobs when their foreground shell exits. Host PIDs remain visible, but their filesystem/environment/descriptor links are inaccessible. Extension backends retain their separate write-isolation-only profile.
- Linux hides `/run`, `/var/run` and an absolute `XDG_RUNTIME_DIR` after writable mounts, preserving the resolved `/etc/resolv.conf` file for DNS. SysV IPC is unshared. Network remains shared for curl, SSH and loopback `halo notify`; abstract Unix sockets and control endpoints outside the masked paths are **not** isolated by these mounts. Non-full shells already clear `SSH_AUTH_SOCK` and hide host SSH keys; this does not change the admin Git panel's agent access or SSH with session-provided credentials.
- `readonly`: workspace stays ro from the root bind; without an OS sandbox, tool set is reduced to 5 read-only tools
- Host git identity (`user.name` / `user.email` only, read once at boot) is passed in as `GIT_AUTHOR_*` / `GIT_COMMITTER_*` env, since `~/.gitconfig` is hidden
- Server-only `halo notify`: non-full `shell_exec` allowlists four context variables (`HALO_WORKSPACE`, `HALO_SESSION_ID`, `HALO_NOTIFY_URL`, `HALO_NOTIFY_TOKEN`) through bwrap `--setenv` / Seatbelt env. The token is a workspace-bound HMAC shared by all non-full sessions there; it can wake any session in that workspace, including full sessions, but none elsewhere. Notices remain data, not instructions; neither the hidden boot-token file nor extension credentials are exposed. Existing profiles allow loopback/process execution. Full keeps file-based notify auth. See [tools.md](../dev/tools.md#shell_exec).
- macOS: the Seatbelt profile has the same shape — `(allow default)`, deny all writes, re-allow writes to the workspace + `writable_dirs` (+ temp dirs, `/dev`; readonly gets neither workspace nor `writable_dirs`), then deny read+write on every hidden path. File tools on macOS run in-process behind `assertPathAllowed`. Mach/LaunchServices/Apple Events delegation is not restricted by this profile; closing that gap needs a Mac-validated service deny list that preserves ordinary CLI runtimes. Linux namespace/mount changes do not address it.
- Workspace runtime state (`.halo/sessions`, `.halo/logs`, `.halo/evo`, `halo.db` + sqlite sidecars) is masked even *inside* the workspace — hardcoded constants, not settings — because it holds other channels'/users' conversations on a shared workspace. The principle: workspace knowledge (INSTRUCTIONS, docs, skills, memory, …) stays readable, runtime state is hidden. These masks must be mounted *after* the workspace `--bind` (bwrap: last mount on a path wins; ordering gotcha in [memory/2026-08-05-sandbox-workspace-hidden-and-auth-hot-reload.md](../../memory/2026-08-05-sandbox-workspace-hidden-and-auth-hot-reload.md))
- The shell command is grouped after `cd "$1" && shift && { … }`: a trailing `&` must background only the user's job, not the whole AND-list (which otherwise retains the output pipes and holds the call open). This is shell wrapping, not an isolation-rule change.
- Error sanitization: sandbox internals (bwrap flags, mount details) are stripped from error messages before reaching the agent

Every hidden path — global lists and workspace-relative set alike — is enforced twice: OS-sandbox masks when available, and `assertPathAllowed` for in-process file tools. `assertPathAllowed` mirrors the OS sandbox: **read** anywhere except the hidden sets, **write** only inside the workspace (minus the hidden set) and `writable_dirs`, never for readonly; symlinks are judged by their resolved target. The in-process resolver uses `lstat` and resolves dangling-link targets before validating a new file write (including links in ancestors); unresolved links fail closed. Hidden-path comparisons case-fold on macOS/Windows, and keep Linux case-sensitive; the resolved hidden lists remain cached until settings change. A hidden configuration entry that cannot be resolved keeps its absolute lexical spelling in the mask list rather than blocking unrelated accesses; actual target resolution and writable grants remain strict. Windows tool access still normalizes to Full for ordinary sessions; only the internal evo agents (spawned with `HALO_STRICT_ACCESS=1`) keep their level there and get this in-process path check, with `shell_exec` refused since Windows has no OS shell sandbox. Without an OS sandbox, that in-process check is the only boundary and `shell_exec` is blocked entirely for non-full sessions.

Non-full `glob` walks also prune hidden directories before traversal and omit hidden files, using the same effective lists; ordinary host files outside the workspace remain searchable. Server-side file handoffs do not inherit the tool sandbox: channel/cron media and A2A files require both lexical and canonical workspace/temp containment **and** both hidden-path exclusions for non-full callers (cron always uses the restricted rule). Full media sends remain unrestricted. `/api/web/file` keeps its stricter workspace-only containment and denies host-hidden paths as well as workspace runtime state for every token, checked on the canonical target.

`shell_exec` also runs an **rm guard** (`assertRmSafe`) at every access level, `full` included, on every platform except Windows: an `rm` / `rmdir` whose target resolves to `/`, `$HOME`, `~/.halo`, the workspace root, a parent of any of those, or a system directory / its direct child is refused before spawning. It's a heuristic against mistakes rather than a shell parser — details in [dev/tools.md](../dev/tools.md#rm-guard).

The admin chat input picks the session's level per message (see [requirements/chat.md](../requirements/chat.md#access-level)); the server applies it on the idle path of `handleChat` and rebuilds the agent when it changes.

**`activate_skill`**: auto-injected whenever the YAML has a non-empty `skills` list (does **not** need to be declared in `tools`). It loads the full SKILL.md on demand. Disabled skills are excluded.

**`continue_task`**: injected for **every** agent unconditionally — the only tool that is (`activate_skill` is gated on `skills`, session tools on `team`). It lets a turn that was started by an interruption resume the interrupted task after answering; right before the resume, the answer is forwarded as an interim report to whoever the session owes one (a sub-agent's parent via `querySession`, a relay target's caller via `deliverRelayInterim`), since the resume turn resets the output the end-of-run report reads. See [session.md → continue_task](session.md#message-queue-and-drain).

## Root agent rule

Root agent = `!parentId` (i.e. `parentId === null`).

| Injected content | Root agent | Sub-agent |
|---|---|---|
| USER.md | ✓ | ✗ |
| AGENT.md | ✓ | ✓ |
| INSTRUCTIONS.md (global + per-level) | ✓ | ✓ |
| INDEX.md (project root) | ✓ | ✓ |
| `prompts/all/` | ✓ | ✓ |
| `prompts/root/` | ✓ | ✗ |
| `prompts/bootstrap/` | ✓ (only when needsBootstrap) | ✗ |
| `"workspace at..."` | ✓ | ✓ |
| `"Working directory: ..."` | only when workingDir ≠ root | always |

Seed default agent: id `default`, priority 99. The chat panel auto-selects the highest-priority agent when no session is active and the user hasn't picked one manually, so `default` wins as long as no other agent is configured with `priority > 99`.

## Scaffolding new agents (`scaffoldModelBlock`)

When the admin UI creates a new agent (POST `/agent-configs`), the `model:` block in the freshly written `agent.yaml` is a **copy of the default agent's `model:` mapping**: for workspace scope `<project>/.halo/agents/default/agent.yaml` if it exists, else the global `~/.halo/global/agents/default/agent.yaml`; for global scope the global one. So switching the default agent's model (by hand, or `halo setup`'s provider rebind) makes later agents follow it — there is no separate "default provider" setting.

When that file is missing or has no `model` mapping — and always when `ensureDefaultAgent` seeds the default agent itself — the block comes from the provider registry (`registryModelBlock`):

1. **Provider** — `aws-bedrock-claude-invoke` if installed, else the first provider on disk.
2. **Model id, endpoint, prompt-caching TTL, thinking defaults** — read from that provider's YAML in `<global>/models/<id>.yaml`:
   - `defaultModelId` → `model.id`
   - `defaultEndpoint` → `model.endpoint`
   - The selected model's `capabilities.promptCaching.default` → `model.promptCaching`
   - `capabilities.thinking.defaultEnabled / default / defaultBudgetTokens` → `model.thinking.{enabled, effort, budget_tokens}`

Only `model` is copied; `context` stays the scaffold default. Existing `agent.yaml` files are never rewritten — only subsequently-scaffolded agents pick up the default agent's model. Implementation: [packages/server/src/routes/agent-configs.ts](../../../packages/server/src/routes/agent-configs.ts) `scaffoldModelBlock()` / `registryModelBlock()`; the field derivation is `modelBlockFromProvider()` in [packages/server/src/setup-providers.ts](../../../packages/server/src/setup-providers.ts), shared with `halo setup`'s provider rebind.

## Graceful interrupt (message queueing)

When the user sends a new message while the agent is working (the **soft** interrupt):
1. The message is pushed onto the single `messageQueue` (no `sourceSessionId` — it's a user entry) and `interruptRequested` is set
2. The abort lands at the **batch boundary**: `runAgentTurn`'s `beforeCallModel` hook (after image trim, auto-compact and state save, right before the next model call) checks `interruptRequested && batchRan` and calls `abortController.abort(abortReason('interrupt'))` (a `DOMException` wrapper — see [session.md](session.md#resilient-execution-loop) for why the reason must not be a bare string). The current `tool_use` batch always runs to completion — a mid-flight `shell_exec` is **not** killed and no call in a parallel batch is skipped. `batchRan` is set on any `tool_result` and survives retries; there is never an abort before the turn's first batch, so a message sent during the first model call lets that call's batch run and merges at the next boundary (or drains as its own turn if that call ended the turn)
3. The loop returns before calling the model — nothing is mid-stream and every `tool_use` already has its result, so there is nothing to repair. Control returns to `runSession`, whose `drainQueue` folds the queued message into one merged follow-up turn

**Hard interrupt** — Esc / `interrupt_session` (queue kept, drains next) and the Stop button / `stop_session` (queue folded into history, no follow-up turn) — aborts at once, and the abort can land anywhere:
- **Mid-stream**: the text already streamed is pushed as an assistant message with a `[reply interrupted by the user here …]` marker (`agent-loop.ts` `run()`, the model-call `finally` — it runs on both exits: the provider's AbortError and the consumer's `for await … break`). Streaming providers throw after a cancel and return no partial result, so this is the only way the reply the user saw reaches the model's history — before it, the UI log had the partial and `agent.messages` had no assistant turn at all, and the model denied ever writing it. Text only: partial thinking is dropped (an unsigned thinking block is rejected in history), and a partial `tool_use` never lands — a half-built input would be JSON-parsed / paired with a synthetic `tool_result` and make the model believe it made the call. An abort before the first text delta still leaves a dangling user turn, which the next `run()` coalesces into
- **Mid-batch**: results that already landed are kept; the call the abort cut is left for **conversation repair** (`repairConversationMessages`), which pairs the orphan `toolUse` with a synthesized `[interrupted]` error `tool_result` (so the model knows the call was cut short and doesn't re-issue it) and strips any orphan `toolResult` (see [session.md](session.md#conversation-repair)); calls the batch never started get a "was not run … safe to re-issue" result from the agent loop itself. The UI shows `[interrupted by user]` for the cut call and `[not run — interrupted]` for the rest. A landed partial-text turn is a plain non-empty text block, so repair leaves it alone

Neither hard path discards the queue: Stop folds the un-drained messages into history first so nothing is lost (see the three-tier interrupt model + stop/archive contrast in [session.md](session.md#message-queue-and-drain)).

## Limits

Source: `packages/server/src/config.ts`

| Config | Default | Description |
|---|---|---|
| `model.maxContextTokens` | 272,000 | Global-default context window (env: `HALO_MAX_CONTEXT_TOKENS`) — the last tier of the resolution chain below |
| `model.compressAt` | 0.9 | Auto-compact threshold (90%) |
| `agent.maxRetries` | 5 | Max retry count (settings: `general.agent.max_retries`) |
| `session.maxQueueSize` | 256 | inter-session message queue cap (settings: `general.session.max_queue_size`) |
| `session.maxNestingDepth` | 16 | Max session nesting depth (settings: `general.session.max_nesting_depth`) |

Note: there is no `model.defaultModelId` — model ID must be specified per-agent in `agent.yaml`.

### Context window resolution

A session's context budget (`contextConfig.maxTokens` / `compressAt`, drives compaction thresholds and the token ring) resolves through `resolveEffectiveContext(modelId, yaml.context)` (config.ts):

1. agent.yaml `context.maxTokens` / `context.compressAt` — the agent's own values
2. else the global defaults — `config.model.maxContextTokens` (272K) capped at the model's max, and `general.compact.compress_at` (0.9)
3. then `maxTokens` is clamped to the model's max (registry `maxContextWindow`, else `contextWindow`; `resolveModelContext`), with a `[SessionAgentBuilder] … clamped` warning

The registry's recommended `contextWindow` / `compressAt` are not read here — they're written into agent.yaml when the agent is created (scaffold; compressAt = explicit global `compress_at` > model `compressAt` > 0.9) or the form switches model, so a registry update never moves an existing agent. Verbosity likewise: agent.yaml `model.verbosity` only, absent → `low`. See [storage.md](storage.md#model-registry-format).

Two consumers apply the same chain: `buildModelRuntime` (session-agent-builder.ts) when a session is built, and the cold-session `getContextConfig()` path (session-manager.ts) for sessions not in memory — so what the UI displays for a cold session matches what actually takes effect on resume.

## Error handling

When a sub-agent session crashes, the error is auto-reported back to its parent from `runSession`'s finally (`tryReportToParent`, with a `[SUB-AGENT ABORTED …]` prefix when the turn died — including a model refusal stop, whose hint says to start a new session with a clean brief instead of resuming; see [session.md](session.md)) — the parent never silently loses work.
