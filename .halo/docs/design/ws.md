# WebSocket — Design

One WebSocket connection carries every real-time channel: chat, agent events, and terminal I/O.

File: `packages/server/src/ws/handler.ts`

## Connection

- Endpoint: `ws://localhost:9527/ws?ticket=<ticket>`
- Auth: `verifyAdminWebSocket` (`middleware/auth.ts`, wired as `verifyClient`) requires the JWT cookie **and** a 60-second signed `admin-ws` ticket bound to that cookie. Before each connection/reconnect, the admin POSTs `/api/auth/ws-ticket` with its cookie and reads `{ticket}` (`Cache-Control: no-store`). The ticket binds to the effective cookie after any middleware refresh; it never authenticates without the cookie and cannot be used as an admin/extension-asset token. Desktop loads this same admin client.
- Provenance: explicit `Sec-Fetch-Site` other than `same-origin` rejects the upgrade with 403. Missing metadata is allowed only with the cookie + ticket proof; no Origin/Host comparison, preserving Host-rewriting proxies. A same-site cross-origin page can send a Lax cookie but cannot read the ticket response under the default CORS policy. Ticket issuance uses the normal cookie-mutation metadata guard (absent / `same-origin` / `none` allowed).
- Runtime loss of the configured password (with no `HALO_PASSWORD` alternative) rejects cookie authentication, including new upgrades; restoring the config restores normal validation. No implicit passwordless mode.
- All messages are JSON-encoded
- Compression: permessage-deflate (`perMessageDeflate: { zlibDeflateOptions: { level: 1 }, threshold: 1024 }` in `index.ts`) — frames ≥ 1 KB are compressed when the client offers the extension (browsers do), so a multi-MB subscribe snapshot ships ~4× smaller; stream deltas stay raw. Context takeover is on (~300 KB of zlib state per connection, allocated on the first compressed frame). Only the admin `/ws` server; the node / transcribe / jupyter / extension-backend (`/api/ext/<id>/*`) upgrade routes don't compress

### Server-side keepalive

The server pings every connection at the WS protocol level every 10 s (keeps reverse-proxy idle timeouts from closing the socket). It tolerates **2 consecutive missed pongs** (~20-30 s of silence) before `ws.terminate()` — a single miss is routinely just laptop sleep/wake or a browser event-loop stall, not a dead peer. Protocol-level pings serve the *server's* view only — browser JS never sees them — so the client runs its own **application-level** probe on top: it sends `{type:'__ping__'}` and the server answers `{type:'__pong__'}`, giving the client an inbound frame it can observe.

### Client-side liveness & reconnect

The browser client ([packages/admin/src/shared/ws-client.ts](../../../packages/admin/src/shared/ws-client.ts)) runs a 15 s self-check timer (`startLiveness`) that catches three half-dead states: socket stuck in `CONNECTING` >10 s, `CLOSED` without `onclose` firing, and a **zombie-OPEN** socket — `readyState === OPEN` but the underlying TCP is dead (laptop sleep, NAT/proxy idle timeout; the server terminated its side but the FIN never arrived). Zombies are proven by a missed round-trip: every tick sends an app-level `__ping__` which the server answers with `__pong__`, so a healthy link sees inbound traffic newer than the previous probe on every tick; **2 consecutive probes with no inbound reply** → force-close so the exponential-backoff reconnect (1 s → 30 s cap) runs. Miss-counting is probe-relative, not wall-clock, so background-tab timer throttling doesn't misread a healthy-but-idle link as dead. (An earlier `bufferedAmount`-drain heuristic was removed — a ~20-byte probe is handed to the kernel instantly even when the peer is gone, so it never detected anything; the kernel keeps retransmitting for ~15 min before `onclose` fires.)

Two OS/browser signals supplement the timer:

- **`online` event** → `reconnectIfStale(0)`: the NIC was provably down, so the socket is torn down unconditionally (a stalled `CONNECTING` socket included).
- **`visibilitychange`** → `reconnectIfStale(LINK_STALE_MS)` (45 s), double-gated: the tab must have been **hidden ≥ 5 min** AND inbound traffic must actually be stale. Ungated visibility/focus probes were removed once before — inside iframes (code-server preview, embedded admin) they fire constantly and tore down healthy connections in an endless loop. The hidden-duration gate keeps that fix (iframe flapping hides the tab for milliseconds, never minutes) while restoring coverage for wake-from-sleep on a zombie link where no `online` event ever fires; the staleness gate means a healthy connection (background tabs keep receiving WS traffic fine) sails through untouched.

**Auth expiry**: ticket issuance returning 401 stops reconnecting and emits `_auth_expired`; the admin page listens and swaps to the login screen. Ticket fetches have a 10 s timeout, are deduplicated while in flight and aborted on disconnect; other failures take the existing backoff. When the WS handshake itself is rejected (close before `onopen` — the browser WS API hides the HTTP status), the client still probes `/api/auth/check`: 401 emits `_auth_expired`, any other outcome (server restarting, network blip, ticket/cookie changed during handshake) falls through to normal backoff and a fresh ticket.

After a successful `_connected` event, session-resume messages are re-issued: `subscribe` (chat / agent state — sent by **use-websocket.ts only**, and only for the **chat tab on screen**: `releaseBackgroundTabs()` in `chat-tabs.ts` drops every background tab's store, keeping only its header, and returns the active tab's session, `''` for a draft; a released tab subscribes again when it is next shown. The `_connected` subscribe is skipped while `useChatTabs.projectId` is not yet the active project — `restoreTabs` subscribes once it runs, and it is also the only subscriber on a workspace switch. A second subscribe on reconnect would consume the detached-session reattach and then re-run the normal path over it) and `terminal:reattach` (terminal-panel.tsx: re-attaches every PTY of the workspace — a snapshot each, then live output — and re-subscribes to PTYs other pages start there).

### Abandoned-listener reclaim and the `__ping__` contract

The two keepalives above still miss one state: a **frozen renderer on a healthy TCP link**. When a tab's JS is suspended (Chrome tab freeze, energy/memory saver) the browser's *network process* keeps answering protocol pings — the server-side keepalive says "healthy" — while the page sends nothing, reads nothing, and never sends a close frame. `ws.on('close')` never runs, so the connection's event listener stays registered forever: every session event is also serialized into a socket nobody reads (measured: 5000×4 KB events → 18.4 MB `bufferedAmount`, +77 MB RSS), and the client's eventual reconnect registers a second listener next to the dead one. Live-process forensics: 4 listeners on one session, 3 admin sockets all `readyState=OPEN`, abandoned sockets receiving exactly 36 B/min — the protocol-pong floor, zero application frames.

So the server treats **inbound application traffic** as the liveness signal — only running JS produces it. On the existing 10 s keepalive tick, each connection checks **itself** (`reclaimIfAbandoned`; deliberately no cross-connection authority — an earlier evict-the-peer-on-subscribe design made two tabs sharing one localStorage session mutually evict at ~1 Hz):

- `readyState === CLOSED` with a listener still attached → reclaim immediately (unambiguous, no threshold).
- Socket OPEN but **no inbound frame for `CLIENT_SILENCE_LIMIT_MS` = 3 min** → release the listener, keep the socket open. 3 min rather than the ~40 s two missed client probes would suggest: background-tab throttling stretches the 15 s probe to ~1/min, and anything under ~2 min kills the listener of a user who merely switched tabs. Only the listener is released — closing the socket would detach per-connection terminals (5-min PTY kill timers) and file watchers as collateral; a real close still takes the normal path.

Reclaim alone would leave a *resumed* tab permanently deaf with a green light: the server still answers its probes with `__pong__`, so the client's staleness clock stays fresh and neither its zombie detection nor the visibility probe ever fires. Hence the release also sends **`listener:released` `{sessionId}`** on the reclaimed connection — **one frame per released session** (a reclaim releases every listener in the connection's subscription set). `sendJson`'s OPEN guard makes it a no-op for truly dead sockets, while a frozen tab reads it from the kernel buffer on resume. The admin (`state-handlers.ts`) re-subscribes only when the frame is for the **chat tab on screen**. For a background tab it only releases the store (`releaseSessionTab`, same rule as a reconnect), and the tab loads again on its next show. Subscribe is idempotent per connection, and the re-subscribe itself refreshes the silence clock (worst case one frame per 3 min, no storm). Belt-and-braces: `bindOrCreateSession` also re-registers a reclaimed listener when a `chat` arrives (`subscribeSession` adds the id back to the set when it is missing), so typing into a resumed tab self-heals even if the frame was missed — without it the agent ran the turn while this connection received nothing.

**Implicit contract for any WS consumer** (the admin's `ws-client.ts` satisfies both):
1. Send `__ping__` periodically — any inbound frame counts as the aliveness signal (terminal input, subscribes, chats all refresh it), but a consumer that stays silent for >3 min loses its event listener.
2. Handle `listener:released` by re-sending `subscribe` for each session it still wants to receive — it is the only recovery signal a frozen-and-resumed tab ever gets.

### Chat delivery: ack / resend / dedup

Liveness probes bound how long a zombie lives, but a chat sent *into* the zombie window would still vanish silently (`ws.send()` on a zombie-OPEN socket reports nothing). Chat is the one message class that must survive this, so it rides a dedicated ack/resend protocol; everything else stays fire-and-forget.

- **Client** ([ws-client.ts](../../../packages/admin/src/shared/ws-client.ts)): every chat carries a client-generated `clientMsgId` and enters a pending-ack table (capacity 100 — past that the oldest entry is failed visibly) before transmission. Transmission is gated on freshness: if inbound has been silent > 30 s, the socket is torn down first and the chat rides the reconnect instead of being trusted to a suspect link. **5 s without `chat:ack`** → force-close, and the `onopen` flush retransmits every unacked entry in insertion order. After **3 transmit attempts** the client stops tearing the link down on that chat's behalf (rapid network flaps would otherwise turn one chat into endless connection churn) but the entry stays pending and still rides every flush. A **2 min wall-clock deadline** per entry is the final arbiter: every chat terminates either in an ack or in a visible `_chat_send_failed` (red "send failed" badge on the bubble + its empty placeholder converged) — no infinite lurking.
- **Server** ([handler.ts](../../../packages/server/src/ws/handler.ts)): ack semantics = *the message is in the session log*. `handleChat` rechecks dedup after its async preparation, then calls `rememberChat` **synchronously right after `appendUserMessage`** (no `await` in between — an await there opens a double-append window against a racing resend), stamps the exact accepted session's extension human-input marker before enqueue/send, then replies `{type:'chat:ack', clientMsgId}` once enqueueing is done. Resends are deduped against a handler-scoped FIFO of the last 500 acked ids (handler-scoped because a resend arrives on a *new* connection): a duplicate is re-acked without re-appending. At-least-once resend + server dedup ≈ exactly-once in the session log.
- **Indicator**: the connection indicator (the network segment of the activity bar's quick-toggles entry) is tri-state (`fresh` / `stale` / `down`, [use-websocket.ts](../../../packages/admin/src/shared/use-websocket.ts)) driven by inbound-traffic age rather than last-known socket state — `stale` (amber) at > 45 s of silence (3× probe interval), `down` (red) on close. A zombie link can no longer sit green.
- **Known boundary (accepted)**: the dedup FIFO is in-memory. If the server restarts inside the narrow window between "ack sent but lost in flight" and the client's resend, the new process re-appends the message and the agent runs it twice. The overlap is seconds-rare, and persisting the table would put a synchronous disk write on the chat hot path — not worth it unless observed in practice.

## Client → Server

Source: [handler.ts](../../../packages/server/src/ws/handler.ts) — top-level `switch (msg.type)` in the connection handler.

Both directions are typed in `packages/core/src/protocol/ws-frames.ts` (`WsClientMessage` / `WsServerMessage`, exported from `@turmind/halo-core/protocol`) and imported by server `ws/handler.ts` and admin `ws-client.ts` — that file is the source of truth for field names; this doc explains semantics. `__ping__` is a member of `WsClientMessage.type` (previously the server compared it via a string cast).

| Type | Purpose |
|---|---|
| `subscribe` | **Add** a session to this connection's subscription set (load history, re-attach detached). The other subscriptions stay. Re-subscribing an id already in the set registers nothing and only re-sends its snapshot. A subscribe without `sessionId` just pins the workspace (file watcher) and gets a seed snapshot. A `projectId` different from the connection's current one first drops every subscription (they belong to the previous workspace's manager) |
| `unsubscribe` | Remove a session from the set: flush its UI state, release its listener. No reply frame; a running agent keeps running. The admin doesn't send it today (it never closes a tab — deleting the session is the only removal); kept for other WS clients |
| `chat` | Send a user message (queued when the agent is busy); acked per `clientMsgId` — see [Chat delivery](#chat-delivery-ack--resend--dedup) |
| `__ping__` | Application-level liveness probe; server replies `__pong__` |
| `chat:stop` | Hard-abort the current generation (ends the turn, no re-run) → `stopUserSession`. During a manual `/compact` (compacting, no turn running) it cancels the compact instead (`cancelCompact`, history rolls back). During an auto-compact — which runs inside a turn and is not cancellable — the abort takes effect once the compact finishes. |
| `chat:interrupt` | Interrupt the in-flight turn now (aborts a command mid-run); the server then folds any queued messages into one follow-up turn → `interruptSession`. Admin chat esc maps to this. Same compact semantics as `chat:stop`: a manual `/compact` with no turn running is cancelled; an auto-compact finishes first, then the interrupt lands. Optional `lang` (`'zh' \| 'en'`, the admin's UI language) picks the language of the notice the interrupt leaves in the chat; absent → `general.language`, unknown → `'en'`. |
| `session:delete` | Delete session files + cascade-delete descendants in SQLite (handled inline), then release this connection's listener for it (no save — the session is gone) |
| `exchange:delete` | Delete one exchange (a user turn + its responses): **soft-delete** in the UI log (`deleted: true` markers, kept visible/greyed) + **physical-delete** the turn's copy from `rawMessages` (LLM context; located by the row's `stamp` — a row from before stamps by its text, among old rows and turns only) → `deleteExchange`. Fields: `userOrdinal` (0-based index among *main-conversation* user turns, i.e. excluding `taskId` sub-agent messages — matches the admin's `isMainConversationMessage` count), `archiveCount` (the archived-segment count the client's view was opened against — its archive anchor, from the `state:snapshot` it got on subscribe), optional `sessionId` / `projectId`. On success the server answers this connection — when it is subscribed to the session — with `exchange:deleted` (ids only, no snapshot). Rejected (→ `error`) while the session is running or compacting. The server also compares `archiveCount` against the archive segments on disk (`countArchiveSegments`); only a **mismatch** is refused, with `code: 'archived'` ("… archived history since it was opened — reopen it to delete individual turns") — a session with archives can still be deleted from as long as the anchor matches. A turn after the last compaction whose raw copy can't be located (a stamped row whose block raw doesn't hold — never a text fallback; an unstamped row merged with others, or its text not found), a stamp shared by two rows or two raw blocks, or a summary row is refused with `code: 'raw_unmatched'`, nothing changed. See [session.md](session.md#exchange-deletion-soft-ui--hard-raw). |
| `command:<name>` | Route through shared `dispatchCommand` (see [command.md](command.md)); `/session compact` handled inline for UI callbacks |
| `terminal:start` | Spawn a new PTY in `workspacePath`, named `name` (the tab name every page shows); pushed to the workspace's other subscribers as `terminal:opened` |
| `terminal:input` | Send keystrokes; the sender becomes the PTY's size driver (PTY switches to the size it last reported). `terminalId` is **required** — an id-less frame is logged and dropped (it used to fall back to the first entry of the process-global terminal map, which could write into a PTY of another workspace) |
| `terminal:resize` | Report this page's size; applied when the sender is the driver or no driver is attached, otherwise only recorded. `terminalId` required, same rejection as `terminal:input` |
| `terminal:close` | Kill the PTY — every attached page gets `terminal:exit` |
| `terminal:reattach` | `{workspacePath}` — attach to every PTY of that workspace (any browser / device: no per-browser owner) and subscribe to the workspace |

`session:clear` (and its `session:cleared` reply) was removed in 1.5.3-alpha. "Start fresh" (`/session new`, `/clear`, "+ New Session", the Agents tab's Test button) now opens a **draft tab** on the client (`newTab` in `chat-tabs.ts`) and sends nothing. The previous session stays subscribed in its own tab. A draft gets its session id on its first `chat` or `command:*`, which the server's `bindOrCreateSession` creates and subscribes.

**Which session a frame acts on.** One connection carries every open chat tab, so the admin always names the session (`sessionId`) on `chat`, `chat:stop`, `chat:interrupt`, `command:*`, `session:delete` and `exchange:delete`. `null` (what the admin sends on stop / interrupt from a draft tab) means there is nothing to act on. When the field is **absent** on `chat:stop` / `chat:interrupt` / `command:*` / `session:delete`, the server's `frameSessionId` resolves it to the connection's **sole** subscription — the one-session-per-connection form older WS clients use. With several subscriptions an id-less frame has no target and is ignored (`session:delete` replies with an `error`; `command:*` with `No active session`).

Optional `chat` fields:
- `images`: `Array<{data: base64, mimeType}>` — multimodal
- `agentId`: specify the agent this session should use
- `clientMsgId`: client-generated id for the ack/resend/dedup protocol (admin always sends it)
- `accessLevel`: `'full' | 'workspace' | 'readonly'` — the level picked in the admin input-box selector. Applied only on `handleChat`'s idle path (a message queued behind a running / compacting turn runs at the level that turn was built with); `'full'`, or any value on a host with no OS sandbox (`getSandboxBackend() === null`), maps to `null`. Passed to `sendUserMessage`, which rebuilds the agent and writes `agent_sessions.access_level` when it differs from the session's current level. Omitted = leave the session's level unchanged

## Server → Client

Source: [event-processor.ts](../../../packages/server/src/ws/event-processor.ts) `sendWsNotification` switch.

### Agent event → WS message mapping

| Agent event | WS type | Fields |
|---|---|---|
| `thinking_delta` (no taskId) | `chat:thinking` | text, agentName, turnId, sessionId |
| `stream_delta` (no taskId) | `chat:stream` | text, agentName, turnId, sessionId |
| `thinking` (no taskId) | `chat:thinking` | text, agentName, turnId, sessionId — **not forwarded** when `streamed: true` |
| `stream` (no taskId) | `chat:stream` | text, agentName, turnId, sessionId — **not forwarded** when `streamed: true` |
| `call_discarded` (no taskId) | `chat:discard` | turnId, sessionId — a failed model call is about to be retried: drop that turn's streamed text / thinking from the live bubble (the UI log drops them too, the model never saw them; the retry re-streams) |
| `agent_start` | `agent:start` | agentName, task, taskId, sessionId |
| `agent_done` | `agent:done` | agentName, taskId, sessionId |
| `tool_call` | `agent:tool_call` | tool, toolUseId, input, agentName, taskId, turnId, sessionId |
| `tool_result` | `agent:tool_result` | result, toolUseId, agentName, taskId, durationMs, sessionId |
| `followup_start` / `queued_message` | `chat:followup` | agentName, sessionId |
| `usage` (no taskId) | `chat:usage` | contextTokens, outputTokens, turnId, modelId, usage, sessionId |
| `complete` | `chat:complete` | sessionId, batchBoundary (only between drained queued turns; the admin closes bubbles but doesn't ring the finish bell) |
| `context` | `agent:context` | agentName, systemPrompt, taskId, sessionId |
| `system` | `chat:system` | text, taskId, agentName, sessionId, `compactStart?` (the notice announces a compact) |
| `error` | `error` | error, agentName, taskId, sessionId |
| `user` (report, no taskId) | `chat:user` | text, sessionId |

Every provider streams (Bedrock, the Anthropic-Messages providers anthropic / mimo / minimax / qwen, the OpenAI-family openai / deepseek / kimi / zhipu / doubao / hunyuan, and Mantle aws-bedrock-mantle / aws-bedrock-openai): they emit `stream_delta` / `thinking_delta` per chunk *during* the model call, and the whole `stream` / `thinking` that follows the call is stamped `streamed: true` — the wire frame is the same `chat:stream` / `chat:thinking` either way (the admin appends by `turnId`), so the whole event is dropped to avoid rendering the text twice. A provider that never calls `onDelta` would still send the whole event only, exactly as before streaming existed.

Sub-agent text is root-tree noise on this wire: the listener is the root's (sub ids normalize to it), every admin view filters `taskId` rows out, and the Sessions tab reads a sub-session's log from disk. So the four text events above go out **root only**. A sub-agent's `stream*` / `thinking*` produce no frame, while its `agent:start` / `agent:done`, tool frames, `agent:context`, `chat:system` and `error` still carry `taskId`. Web SSE (and ACP on top of it), the IM channels and A2A register their own event listeners rather than reading these frames, so they are unaffected. Two harmless side effects in the admin. A text-only sub-agent leaves its empty `agent:start` placeholder in the root store, and after a link drop `convergeStaleStreaming` may mark it interrupted; every view filters that row out anyway. A background tab's unread dot no longer lights for sub-agent text alone, though the sub-agent's tool and `agent:*` frames still light it.

`sessionId` is the session the emitting listener belongs to. A connection holds one listener per subscribed session (`createEventListener(client, sessionId)`), and each listener is bound to its id when it is created. Since 1.5.3-alpha the session-scoped frames sent outside the event mapping carry it too: `compact:started` / `compact:summarizing` / `compact:done`, `session:compacted`, `chat:queued`, `chat:system` / `error` replies to a command or chat, the detached-buffer replays (`agent:start` / `agent:done` / `error` / `chat:followup` from `bufferDetachedNotification`), and `chat:usage` on subscribe.

**Admin routing** (`storeForFrame` in `chat-tabs.ts`, used by `chat-handlers.ts` / `agent-handlers.ts` / `state-handlers.ts`): a frame with a `sessionId` goes to the store of the loaded tab holding that session, background tabs included. A frame landing in a background tab lights its unread dot; state flips (snapshot, compact progress) don't. A frame for a session no tab has loaded (never opened, or released by a reconnect) is dropped. A frame without a `sessionId` (connection-level replies) goes to the tab on screen. `<<<CAPTURE>>>` / `<<<SHOW>>>` markers fire on `chat:complete` only for the tab on screen — a background session must not grab a screen frame or drive the face the user is looking at.

`chat:thinking` / `chat:stream` / `chat:followup` / `agent:tool_call` / `agent:tool_result` additionally carry `replay: true` (plus `sessionId`) when synthesized by the reattach path (never on live events) — see [Reconnect flow](#reconnect-flow) step 6.

**Notice language.** `chat:system` notices, and the `error` / `chat:queued` / `session:compacted` texts phrased for the user, are written in `general.language` (`config.language`) when they are sent — [session.md](session.md#notice-language). Their wording is not an interface: a client reads fields (`compactStart`, `code`, …), never the text. English wordings are quoted below. Protocol errors (missing parameter, invalid JSON) stay English.

`chat:system` producers (`session-manager.ts`'s `stop` event handling): a `max_tokens` stop emits `⚠️ [<agent>] Output token limit reached — the response was cut off. …`, or `⚠️ [<agent>] Thinking used up the output token limit — no reply was written. …` when the response was all thinking ([session.md](session.md#output-limit)); a `refusal` stop (Anthropic `stop_reason: "refusal"` or an OpenAI-format content-filter stop such as finish_reason `content_filter`, HTTP 200 — the model or the provider's filter declined, not an error) emits `⚠️ [<agent>] Model declined to respond (<category>): <explanation> — …` suggesting `/session new` (see [session.md](session.md#resilient-execution-loop)).

Server-internal flags on `AgentSessionEvent` that are **not** carried into the WS frame: `stream.final` (marks the turn's wrap-up text vs. pre-tool filler — consumed by channel responders and the cli, see [session.md](session.md#message-queue-and-drain)), `stream.streamed` / `thinking.streamed` (the text already went out as deltas — decides whether the whole event is forwarded at all), `system.outOfBand` (a `notifySystem` notice from outside the turn — the evo auto-apply line; still a plain `chat:system` here, only the cron run and `halo cli` leave it out of their printed text). The admin renders every streamed block, so none is needed on the wire.

### Other Server → Client messages

| Type | Source | Purpose |
|---|---|---|
| `state:snapshot` | handler.ts on connect | Initial state (agents, messages, sessionId). On **subscribe / reattach only** it also carries `archiveCount` — the number of committed UI-log archive segments, which the admin's scroll-up loader counts down from (see [Archive anchor](#archive-anchor-in-statesnapshot)) — and `accessLevel` (`'workspace' | 'readonly' | null`, null = full), which seeds the admin's access-level selector. Subscribe includes `accessLevel` only when the session already exists; for a not-yet-created session it's omitted, and the admin leaves the selector alone when the field is absent (so a level picked before the first send isn't reset). The subscribe / reattach rows leave out the log's `tool_call` / `tool_result` rows (`adminSnapshotRows`, `sessions/session-types.ts`) — the chat renders each tool call from the assistant row's `contentBlocks`; usage / context rows stay. The admin's REST reads of the same data (`GET /api/sessions/logs/:id` and the archive segment route) apply the same filter, so every admin read path carries the same rows; `messageCount` there still counts the full active log. The on-disk UI log and the other channels keep them. The admin reuses the objects of unchanged rows on replace (`reconcileMessages`), so memoized rows skip re-render |
| `exchange:deleted` | `handleExchangeDelete` (this client, when subscribed to the session) | An `exchange:delete` landed — `{sessionId, deletedIds, userOrdinal, userRows}`: `deletedIds` is every soft-deleted row id of the active log (idempotent), `userOrdinal` the turn just deleted, `userRows` the log's user rows without `taskId` (deleted ones included — the count the ordinal runs over). The admin flags those rows plus the `userOrdinal` turn's span (rows this tab created live carry client ids the server log doesn't know) — no log replace. When the tab's own count differs from `userRows` (a turn another connection sent with `localEcho`, a `sendFailed` bubble) it flags the ids only and re-sends `subscribe`, whose snapshot corrects the log |
| `chat:ack` | `handleChat` | Chat with `clientMsgId` is persisted in the session log — releases the client's pending-ack entry (see [Chat delivery](#chat-delivery-ack--resend--dedup)) |
| `__pong__` | `__ping__` handler | Reply to the client's application-level liveness probe |
| `listener:released` | `reclaimIfAbandoned` (this client only) | One of this connection's event listeners was reclaimed (silent >3 min / CLOSED) — `{sessionId}` (never null), one frame per released session. Client must re-`subscribe` to reattach; the admin does so only for the tab on screen. See [Abandoned-listener reclaim](#abandoned-listener-reclaim-and-the-__ping__-contract). |
| `chat:queued` | `handleChat` while the session is compacting | User-message-queued notification — `{reason, message, sessionId}` |
| `file:changed` | WorkspaceWatcher · GitDirWatcher · `routes/git.ts` | File change notification (path + action). Three sources: (1) **WorkspaceWatcher** — recursive workspace watch, deliberately excludes `.git`, one per workspace root shared across connections (`ws/watcher-pool.ts`); (2) **`routes/git.ts`** — every git mutation route re-broadcasts `path:'.git'` itself (the recursive watcher ignores `.git`), via `broadcastToWorkspace` so only clients bound to that workspace are woken (a git write in A used to make every tab showing B refetch status + ignored + log); (3) **GitDirWatcher** — a non-recursive `.git`-dir watch for command-line git ops, *plus* a degraded "watch the workspace root for `.git` appearing" phase that fires `path:'.git'` on a terminal `git init`/`clone` so the Source Control entry auto-surfaces. See [source-control.md](../requirements/source-control.md#auto-refresh-no-polling). |
| `terminal:ready` / `terminal:output` / `terminal:exit` / `terminal:reattached` / `terminal:opened` / `terminal:snapshot` | TerminalManager | PTY output / exit to every attached page; `reattached {terminals:[{id,name}]}` answers `terminal:reattach`; `opened {terminalId,name}` pushes a PTY another page started in a subscribed workspace; `snapshot {terminalId,data,cols,rows}` is the serialized headless mirror sent on each attach, joined to the live stream with nothing lost or repeated. See [requirements/terminal.md](../requirements/terminal.md#shared-persistent-terminals) |
| `session:changed` | `SessionManager` (broadcast to all clients) | Root session list changed — re-fetch. Fires on root-session create *and* on each root turn `complete` (so channel-driven messages refresh the count/title/ordering, not just admin's own turns). |
| `session:switched` | handler.ts (this client only) | The server added a session to this connection's subscription set after a command `switchTo` or a goal-mode divert — `{sessionId, fromSessionId?, clientMsgId?}`. See [switchTo & `session:switched`](#switchto--sessionswitched) |
| `goal:changed` | `writeGoalState` (`agents/goal-mode.ts`, broadcast to all clients) | Retained legacy event: `{goalSessionId, workerSessionId, status, round, maxRounds}`, no workspace marker. Emitted on goal state writes for existing goal bindings, unchanged. |
| `session:deleted` | session:delete handler (this client only) | Session delete complete — `{sessionId}` |
| `chat:stopped` | `chat:stop` / `chat:interrupt` handlers (this client only) | Stop/interrupt acknowledged — `{sessionId}` |
| `session:compacted` | compact handler | Compaction complete — `{message?, contextTokens, sessionId}` |
| `compact:started` / `compact:summarizing` / `compact:done` | compact handler; `ws/event-processor.ts` | Compaction progress, `{sessionId}`. A root `system` event carrying `compactStart` also emits `compact:started`. An auto-compact whose LLM summary failed falls back to a local compact and closes with a `system` event carrying `compactEnd`, which also emits `compact:done` (the success path closes via `compacted`). |
| `cron:job_changed` / `cron:run_changed` | `cron/runner.ts` + `routes/cron.ts` (broadcast) | Cron job/run state changed — the Triggers (cron) tab re-fetches instead of polling. `cron:job_changed`: `{jobId, kind?}` (`created` / `updated` / `deleted` / `reconciled` / `missed`; a run's finalize sends `lastRunStatus` + `lastRunAt` instead), plus — whenever the job still exists, except `missed` — `workingDir` (workspace-relative, `null` = root), `stateless` (boolean) and `sessionAgentId` (agent of the job's existing session, `null` when stateless / not created / unreadable; the job's agent is locked to it). `cron:run_changed`: `{jobId, runId, status}`; `status: 'deleted'` = that run row was withdrawn (a webhook fire's re-check found the session taken by another owner) — clients just re-fetch the list. See [cron.md](cron.md). |
| `evolution:run_changed` / `evolution:apply_changed` | `evolution/ticker.ts` + `routes/evolution.ts` (broadcast) | Evolution run/apply state changed — drives the Evolution tab. Includes the L2/L3 auto path (`running → approved` plus the new `approved_by='auto'` apply, pushed by the ticker's diff) and `rolled_back` (pushed by the rollback route). See [evolution.md](evolution.md). |
| `models:changed` | `models/watcher.ts` `reloadAndBroadcast` (broadcast to all clients) | `~/.halo/global/models.d/` changed (hub provider yamls installed by `halo models install` / `/extension models` / Settings → Sync latest models, or removed by hand) and the merged registry differs from the last one — the server has already dropped its registry cache. No payload: the admin bumps its models bus, and the Agents panel / agent form, the composer's image-capability check and the Settings page re-fetch `/agent-configs/models` / the settings schema. Also bumped on WS reconnect (a frame lost while down). Global, no workspace marker. See [storage.md](storage.md#model-registry-format). |
| `skills:changed` | `ws/skills-changed.ts` `notifySkillsChanged` (REST `POST` / `DELETE /skills`, `PATCH /skills/:id/toggle`, `/skill disable` · `enable` · `delete`) · `ws/watcher-pool.ts` (the workspace watcher saw `.halo/skills/**` change) | A skill was created / deleted / toggled, or a workspace skill folder changed on disk (an agent's `file_write`, a hand edit). No payload: the admin bumps its skill bus, and the chat slash-command popup, the Skills page and the agent form's skill picker re-fetch. Scoped on the server: a workspace skill or a toggle (the disable flag lives in that workspace's db) goes via `broadcastToWorkspace`, a global skill via `broadcast`. Only real changes emit: a no-op mutation (409 / 404 / already disabled) sends nothing, and the watcher path compares a per-workspace key (folder ids + each SKILL.md's frontmatter), so body / resource edits and the echo of a mutation that already notified stay silent. The watcher debounce is 300 ms on top of the file watcher's own 300 ms flush. `~/.halo/global/skills/` has no watcher, so a hand edit there shows on the Skills page's window-focus refetch. Also bumped on WS reconnect while the Skills page is open. |
| `extension:changed` | `extensions/watcher.ts` `rescanAndBroadcast` (broadcast to all clients) | `~/.halo/global/extensions/` changed (install / upgrade / uninstall / on-off switch, from the admin upload, the one-click update, the `extension` skill, or a manual `mv`/`rm`; a switch rewrites `.state.json`, which trips the same watcher) — carries the **full** `ExtensionsSnapshot` (`{extensions, disabled, errors}`: switched on, switched off, refused), not a diff, and only fires when the snapshot key differs from the last one. The admin replaces its extension list wholesale (a missing `disabled`, from an older server, reads as `[]`): the preview registry re-resolves open tabs from `extensions` only (an upgraded extension remounts, or shows a banner if the tab is dirty; an uninstalled or switched-off one falls back to the "no built-in preview" page, or keeps a dirty tab alive with a banner) and the Settings → Extensions panel re-renders. Global, no workspace marker — extensions are server-wide. See [canvas-extensions.md](canvas-extensions.md). |
| `updates:changed` | `updates/core-check.ts` · `updates/extension-check.ts` (broadcast to all clients) | An update check finished, or (extensions scope) a watcher rescan changed a cached verdict — `{scope: 'core' \| 'extensions', status}`, `status` = the same `CoreUpdateStatus` / `ExtensionsUpdateStatus` that `GET /api/updates?scope=…` returns. Checks start only from that GET (cache ≥ 24 h old) or `POST /api/updates/check`, never on a timer. The Settings sidebar foot (`core`) and Settings → Extensions (`extensions`) replace their status with it; nothing else listens. Global, no workspace marker. See [canvas-extensions.md → Updates](canvas-extensions.md#updates-updatejson). |
| `nodes:changed` | `nodes/hub.ts` `announce` (broadcast to all clients) | A `halo-node` connected or disconnected — carries the **full** list of online machines, `{online: [{accountId, root, shell, os, since}]}` (`root: null` = whole-machine mode), not a diff. The admin's Channels → Linked machines page replaces its online map wholesale and re-fetches the account list on WS reconnect. Global, no workspace marker (the channels page is a global view). See [node.md](node.md). |

### Extension backend notices

The frozen types in `extension-notices.ts` compose into `WsClientMessage` (`ExtensionNoticeRespondFrame`) and `WsServerMessage` (`ExtensionNoticeServerFrame`). Backend messages enter only through private child IPC, never a public notice route. `extensions/notices.ts` validates and retains a proxy-owned caller binding; no bearer key reaches Admin. See [canvas-extensions.md → Backend notices](canvas-extensions.md#backend-notices).

| Direction / type | Fields / meaning |
|---|---|
| Server → `extension:notice` | `{extensionId,generation,projectId,sessionId?,notice,expiresAt}`; `projectId` is the canonical workspace path and `sessionId` is the exact caller, including child sessions |
| Server → `extension:notice:snapshot` | `{projectId,notices: ExtensionNoticeRecord[]}`; pending records after workspace `subscribe`, including reconnect and an empty/draft chat; original deadlines, never renewed |
| Server → `extension:notice:resolved` | `{extensionId,generation,id,decision:'confirm'|'cancel'|'expired'|'withdrawn'}`; only Admin sockets bound to that workspace, never a global fallback |
| Client → `extension:notice:respond` | `{extensionId,generation,id,decision:'confirm'|'cancel'}`; workspace authority comes from the authenticated socket binding, not payload fields |
| Server → `extension:notice:response` | Same identity plus `status:'accepted'|'already-resolved'|'expired'|'denied'`; only to the responding socket |

The socket stores a canonical workspace path once on workspace binding (`realpath`, including symlink bookmarks). Broadcast targeting, reconnect snapshots and answer authorization all use that same identity, not the raw client path. Before publishing a resolved workspace, Admin `workspace-storage.ts` migrates path-keyed UI state (editor layout, current/legacy chat, Face, selected session and dismissed goal) from the server's `requestedPath` (the old lexical `path.resolve` identity; raw target fallback for older servers). Only an absent canonical key is moved: read raw into memory, remove the old entry to free quota, then write canonical; a failed write restores the original raw value. An existing canonical key leaves both entries untouched, preserving old data that may not have migrated. Canvas tuple IDs/context and one-use navigation metadata follow the canonical path too; existing canonical state is never overwritten. `chat:stop` always enters `stopUserSession`, including manual compact and offline sessions; its shared Stop boundary revokes the DB-discovered extension caller subtree before any early return.

First valid answer consumes the notice synchronously. Wrong workspace/generation/id, no confirmation, revoked caller/consent or an unavailable backend cannot approve. Concurrent Admin answers cannot both succeed. A late answer to a consumed receipt reports already-resolved/expired; generation exit forgets the receipt and denies it. Expiry is pushed by one nearest-deadline timer. Hidden chat tabs do not lose workspace notices; no fetch interval. Open/dismiss is not Confirm, and answers never append chat or advance a human-input marker.

**Admin input marker.** `WsHandlerDeps.acceptAdminInput` is called after accepted chat append/dedup and before enqueue/send, for the session that actually receives the input. Explicit skill commands pass `onAcceptedHumanInput` through shared dispatch to `execSkillCommand`, only after its permission/render validation and append, before execution. Builtin/help/rejected commands and other channels do not stamp it. Chat resend dedup is checked again after async preparation so two sockets cannot rotate it twice. The broker callback rotates session bearers; a marker is not semantic approval or a login-success claim.

`index.ts` wires these handler dependencies to `extensionSessionAccess` and the notice broker. It subscribes private backend IPC and caller events before the listener starts accepting requests; the actual bound listener supplies the loopback URL. Shutdown revokes caller bindings and closes notices before Admin sockets/backends, then removes subscriptions. AgentCore never starts these hooks. Admin `shared/ws-handlers/extension-handlers.ts` handles all four server frames; `features/extensions/notice-queue.tsx` renders the [persistent notice queue](canvas-extensions.md#backend-notices), whose Open action uses the implemented [file-less Canvas tabs](canvas-extensions.md#file-less-canvas-tabs).

### `error` frames: optional `code`

`{ type: 'error', error }` normally means "something failed"; the admin prefixes it with `Error:` when rendering. An **expected refusal** the server already phrased for the user adds a `code` — both from `exchange:delete`: `'archived'` (the client's `archiveCount` anchor no longer matches the on-disk count) and `'raw_unmatched'` (the turn is a compaction summary, or its model-side copy can't be singled out — a stamped row whose block the model's history never got, an older unstamped row merged with other messages, not found, or a duplicated stamp — nothing deleted) — and the admin renders such a frame verbatim without the prefix. So: add `code` when the message is a complete user-facing sentence, omit it when the client should present it as a fault.

### Archive anchor in `state:snapshot`

`archiveCount` rides only the snapshots sent on **subscribe** and **reattach** — one segment count per session open. The per-turn snapshots deliberately omit it (and `exchange:delete` answers with `exchange:deleted`, no snapshot): the client's "load older" cursor is an anchor pinned at the moment the session was opened, and a segment written mid-session (a compact while the tab is open) must not move it. The client then requests segments over HTTP (`GET /api/sessions/logs/:id/archive/:n`), not WS — one whole segment per call, cached client-side because segments are immutable. See [session.md](session.md#ui-log-archiving).

The same anchor is what the client sends back as `archiveCount` on `exchange:delete`, so the server can tell a stale ordinal from a live one.

## WS Handler as a thin session client

> **History**: originally the WS handler directly created and owned Orchestrator instances in a `client.orchestrators` map. Agent logic is now fully owned by SessionManager; the WS handler is a thin routing client.

### ConnectedClient state

```typescript
interface ConnectedClient {
  ws: WebSocket
  subscriptions: Map<string, () => void>   // root session id → its event listener's unsubscribe; one per loaded admin chat tab
  projectId: string | null
  sessionManager: SessionManager | null    // shared per workspace
  agentId: string
  terminalManager: TerminalManager
  lastClientPingAt: number                 // wall-clock ms of last INBOUND frame — the reclaim's liveness stamp
  commandUserId: string                    // `ws-<n>`, this connection's key into the command layer's active-session map
}
```

Until 1.5.3-alpha a connection was bound to a single session (`sessionId` + `unsubscribeEvents`, plus a `backgroundSaves` map for sessions left by `session:clear`). It now holds a set: `subscribeSession` adds an id (idempotent — an id already in the set keeps its one listener), `unsubscribeSession` saves and releases one, and `setClientProject` drops all of them when the connection moves to another workspace. Only root ids are ever subscribed; sub-agent sessions (`parent>child`) reach the client through their root's listener.

File watchers are **not** per connection: `ws/watcher-pool.ts` keeps one `WorkspaceWatcher` + `GitDirWatcher` per workspace root and fans each event out to every socket attached to that root (`attach` on subscribe / chat-bind, `detach` on close; the watchers stop when the last socket leaves). N tabs on one workspace = one native recursive subscription, not N.

UI state (messageLog / streamBuffer / turnToolCalls / tokens) belongs to SessionManager's `UIState`, not the client.

### Command dispatch

- `subscribe` / `unsubscribe` / `session:delete` — handled inline (subscription-set and delete logic specific to the WS client lifecycle). `session:delete` deletes through `SessionManager.deleteSession`, then drops the id from `subscriptions` without the save `unsubscribeSession` does, because the session is gone.
- `command:session` with `compact` verb — calls `sm.compactSession(sid, { onProgress })` directly for real-time progress feedback
- All other `command:*` — builds a shared `CommandContext` and routes through `dispatchCommand()` (see [command.md](command.md))

**Active-session override is per connection.** The shared command layer tracks
"which session is this user on" in an `activeOverrides` map; the WS handler owns
one map at handler scope but keys it by `client.commandUserId` (`ws-1`, `ws-2`,
… minted per socket) rather than a single literal `'ws'`. With a global key, two
admin tabs on different sessions overwrote each other's current session and
slash commands landed in the wrong conversation. The entry is deleted on close,
so the map stays the size of the open connection set. Subscribe / detach /
reattach lifecycle is unchanged — this only affects command routing.

### switchTo & `session:switched`

When a command result carries `switchTo` (e.g. `/session new <args>`, `/session switch <n>`, `/goal create`), the WS handler doesn't just report the new id — it **adds the target to this connection's subscription set** (`subscribeSession`), then sends `session:switched {sessionId, fromSessionId}`, where `fromSessionId` is the session the command was sent from. The source session stays subscribed: its tab stays open. Without the subscribe, streaming events from the switched-to session (e.g. G's intake greeting after `/goal create`) would never reach the connection.

The same mechanics run when `handleChat` diverts a chat to a different session than the one it was addressed to (the retained legacy goal routing overlay, which still applies to any existing goal binding): the goal session is added to the set and `session:switched` is sent with `fromSessionId` **and the chat's `clientMsgId`**. The message landed in the goal session's log, not the source's, so on receipt the admin drops the optimistic copy from the source tab (`dropOptimisticSend`) — otherwise its bubble would spin forever. The admin then opens the target in its own tab, or focuses the tab already showing it (`focusSessionTab`). A newly loaded tab still **subscribes**, to pull the disk-seeded snapshot so the target session's existing transcript renders (`chat-handlers.ts`).

### Message flow

1. `chat` → check if the session exists → `SessionManager.createSession()` or `sendUserMessage()`
2. Events flow back through `registerEventListener(rootId, handler)` → handler calls `sendWsNotification(event, state, turnId, ctx)`
3. State mutation is done by `SessionManager.reduceIntoUIState()` via `applyEvent` — the WS handler only reads state, never mutates it

## Session detachment & reattach

When the client drops while an agent is still working, each subscribed session detaches on its own:
1. A session enters the **detached pool** when `hasActiveWorkInTree(sid)` is true — something in **that session's own tree** (the root or a `root>…` descendant) is running or compacting. The others are flushed (`saveSession`) and released. Before 1.5.3-alpha the gate was the workspace-wide `hasRunningSessions()`; with N subscriptions it would have parked N buffers and timers whenever anything anywhere ran. A session already parked by another connection keeps its entry: overwriting it would orphan that entry's listener until its timer fired
2. Agents keep running (owned by SessionManager)
3. **Grace period**: fixed `config.timeout.sessionGrace` (5 min default) — single `setTimeout`, no auto-extension
4. **DetachedSession** holds: `sessionManager`, `sessionId`, `projectId`, `timer`, `pendingEvents`, `unsubscribe`
5. State (messageLog / streamBuffer / tokens) lives in SessionManager's `UIState` — not duplicated in the detached session
6. Event handler: `bufferDetachedNotification(event, pendingEvents, sessionId)` — buffers structural events only (agent_start / agent_done / error / system / followup / complete), each stamped with `sessionId` so the replay lands in that session's tab
7. On grace expiry: session is saved and torn down

Teardown lives in one function (`cleanupConnection`) shared by the socket's `close` **and** `error` events: ws normally emits `close` right after `error`, but nothing guarantees it, and the old error path only stopped the watchers — leaking the keepalive interval, the event listener, unflushed background saves and attached PTYs. `clients.delete(client)` is the idempotency gate, so the usual error→close double-fire runs the body exactly once (a second detach pass would overwrite the `detachedSessions` entry and double-register its buffering handler).

### Reconnect flow

Client reconnects and sends `subscribe`:
1. Server detects the detached session
2. Loads UIState from SessionManager (via `getUIState`) and builds a save snapshot
3. Sends `state:snapshot` — messages from `createSaveSnapshot(state)`, or the settled `messageLog` only when the session is still running (see step 6), minus the `tool_call` / `tool_result` rows — plus `archiveCount`, re-pinning the scroll-up anchor for the reopened log
4. Replays buffered `pendingEvents`
5. Re-attach the event listener — live streaming continues seamlessly — and put the new socket back on the workspace's `WatcherPool` entry (the old socket left it on close; this branch used to return without it, so a reconnect while the tree had active work got no `file:changed` until a chat or plain subscribe re-attached it)
6. If the session is still running, synthesizes the in-progress turn as an **authoritative replay**: every synthesized message carries `replay: true` — a `chat:followup`, then the turn's `turnContentBlocks` in order (`chat:thinking` / `chat:stream` / `agent:tool_call` + `agent:tool_result` if completed), each with the session's real `agentName` and the block's real `turnId` so usage badges / turn grouping survive the reconnect. The running-session snapshot in step 3 sends the settled `messageLog` only (no `createSaveSnapshot` temp in-flight message — the replay carries that turn instead).

**Client replace semantics** (`chat-handlers.ts` + `state-handlers.ts`): the client stashes every reattach snapshot (even when the in-flight guard skips the visible replace). On a replay-flagged `chat:followup` it **discards its locally-held in-flight turn** — resetting `messages` to the stashed settled log — and rebuilds the turn from the replayed events. Without the replace, a client that had kept its streamed text through the drop (the snapshot guard assumes it did) got the same text appended again by the replay; `toolUseId` dedup only covered tool rows. Live (non-replay) followups keep append behavior. `setMessages` also moves the store's `roundStart` cursor to the end of the loaded log, so `<<<SHOW>>>` / `<<<CAPTURE>>>` markers in loaded history (snapshot or the settled log of a replay) never fire — only bubbles that arrive after it and settle at `chat:complete` do. Replayed tool entries still carry `toolUseId` (dedup + `tool_result` pairing by id, with a first-pending positional fallback for entries without one — old persisted sessions).

### Double-subscribe guard

The reattach path reads the cached UIState (`getCachedUIState`), never disk. A plain subscribe goes through `getSessionView` → `prepareForView`, which keeps the cached state while the session is live in this process (self-driven, or active work in its tree) and re-seeds from disk otherwise — so a repeat subscribe can't overwrite in-flight state with stale file data.

### Client-side reconnect reconciliation

The chat stream reconciles itself (above), but several admin panels keep state in sync purely from incremental `file:changed` / bus deltas — events emitted while the socket was down are lost forever, leaving them stale until an unrelated event arrives, or indefinitely when none does. Every such subscriber pairs its delta subscription with `onWsReconnect(wsClient, <its existing refetch>)` ([ws-reconnect.ts](../../../packages/admin/src/shared/ws-reconnect.ts)) — a reconnect re-reads from the server instead of trusting the gap. Current consumers: file tree (`use-file-tree.ts` → `loadFileTree`, silent replace), editor open tabs (`editor-panel.tsx` → `refreshActiveTab`), git decorations, Source Control panel + history graph, skills sidebar, agent-management list, agent session-chat panel, the session-list bus and the preview-extension list (`state-handlers.ts`).

`everConnected` seeds from `client.connected`, which makes "reconnect" mean the same thing for both mount timings: a panel mounting on an already-open socket treats the next `_connected` as a reconnect, while a page-load mount does **not** fire on its first `_connected` (the subscriber's own mount fetch already covered it — firing would be a pure double-pull).

## Background session dispatch

When the user starts a new session (or switches tabs) while a sub-agent is still running: see [background-dispatch.md](background-dispatch.md).
