# Slack Channel — Design

Let the user talk to Halo from Slack, sharing the same workspace + sessions as the web and other channels.

## Architecture

```
                       ┌── ws/ (web channel)             ─┐
                       ├── channels/telegram/             │
Halo server (9527) ──┤── channels/wechat/              ├── SessionManager
                       └── channels/slack/ (Socket Mode)  ─┘    (per workspace, via Registry)
                               ↕ wss:// long-connect
                           Slack API
```

All channels are peers — each one is a subscriber + caller against SessionManager. Slack uses Socket Mode (long-lived wss:// connection, no public webhook) instead of HTTP polling or webhooks.

## Data model

### Workspace ↔ Bot mapping

One bot (= one Slack app install) is bound to one workspace. A workspace can bind multiple bots.

### Session strategy

- **DMs: one Slack user → one ongoing session** (keyed by DM channel id, preserved across messages)
- **Channels/groups: each thread → one session** (thread root message or explicit thread_ts anchors the session)
- Session ID format: `slack_<channelId>:<rootTs>_<createdAtBase36>` (e.g. `slack_C0123:1700.0_m1abc`)
- Sessions live under the bot's bound workspace and use the highest-priority agent (falls back to `default` only when none exists)
- The web side sees these sessions in the session list (labelled `Slack: <channelId>/<threadTs>`)
- Access level inherited from the bot account

### Access level

Each account carries `accessLevel: 'full' | 'workspace' | 'readonly'` (default `readonly`). Same semantics as WeChat / Telegram — `readonly` runs tools in a read-only bwrap sandbox, `workspace` runs tools in a read-write sandbox confined to the workspace, `full` is unrestricted.

### Storage

Slack bot accounts are stored in the unified channel DB: `~/.halo/secrets/channels/channels.db`, table `channel_accounts` with `channel_type = 'slack'`. See [storage.md](storage.md#channel_accounts) for the full schema.

Slack-specific config JSON fields: `botToken`, `appToken`, `botUserId`, `teamId`, `lastActiveChatId`.

- `botToken` (xoxb-…) — used for outbound API calls (chat.postMessage, files.upload, etc.)
- `appToken` (xapp-…) — app-level token for Socket Mode; traded once for a wss:// URL
- `botUserId` — the bot's own user id; fetched via `auth.test` at install to detect @-mentions
- `teamId` — workspace id (preserved for analytics / symmetry)
- `lastActiveChatId` — runtime cache of the most recent inbound thread (format: `<channelId>:<threadTs>` or just `<channelId>` for DMs), written by `rememberLastActiveChat()` in `channels/shared/accounts.ts` with a per-process hash so unchanged values never touch the db. Not consumed by cron dispatch (see below).

### Proactive sending (cron)

The slack cron-dispatcher (`channels/slack/cron-dispatcher.ts`) registers itself with `cron/dispatcher.ts`'s registry at boot and **requires an explicit `chatId`** (format: `D0123` for a DM, `C0123` for a channel, `C0123:1700.0` for a thread):

- Cron jobs created from inside a Slack chat via the `cron` skill auto-pin the current chat as `chatId`.
- Admin-UI cron jobs that don't specify a target run silently — nothing is pushed; the result is in the run history and the job's session.
- Slack has no "fan out to whitelist" model; every push needs an explicit destination.

## Modules

Files: `packages/server/src/channels/slack/`

- `types.ts` — SlackAccount, SlackSocketEnvelope, SlackMessageEvent interfaces
- `accounts.ts` — DAL (thin wrapper over `channels/shared/accounts.ts` for Slack-specific mappings)
- `handler.ts` — Socket Mode connection + event routing, mention filtering; session resolution + per-thread listener/route bookkeeping come from `channels/shared/inbound.ts` (`InboundBridge` / `deliverInbound` / `dispatchChannelCommand`)
- `event-adapter.ts` — AgentSessionEvent → Slack messages (buffer + flush on `complete`; split at 35k chars)
- `api.ts` — HTTP client (auth.test / openSocketModeConnection / chat.postMessage / files.upload / files.download / searchSlackTargets)
- `cron-dispatcher.ts` — CronDispatcher registration; requires an explicit Slack chatId per dispatch

Routes: `packages/server/src/routes/slack.ts`

- `POST /api/slack/accounts` — register a bot (validates token via `auth.test`)
- `GET /api/slack/accounts` — list bots
- `PATCH /api/slack/accounts/:id` — update config (enable/disable, label, access level)
- `DELETE /api/slack/accounts/:id` — remove + stop Socket Mode

## Connection model (Socket Mode)

1. User registers a bot via the API (provides botToken + appToken + workspace)
2. Server calls `auth.test` to validate; stores account; starts the Socket Mode runner
3. Socket Mode runner opens a wss:// connection by POSTing to `apps.connections.open` with the appToken
4. Slack returns a wss:// URL (valid for ~30 minutes); server opens a WebSocket to it
5. Slack begins sending event envelopes over the socket
6. On `disconnect` envelope or connection close, server reconnects with exponential backoff (capped at 30s)
7. On graceful shutdown, all sockets are closed

Unlike Telegram (grammy polling) or WeChat (HTTP long-poll), Socket Mode eliminates polling entirely — Slack pushes events to us over a persistent wss:// connection.

## Event flow

### Inbound (socket envelopes)

1. Socket receives a `SlackSocketEnvelope` (wrapper around the actual Events API event)
2. Handler acks the envelope_id within ~3s (Slack requires this)
3. Handler checks envelope type:
   - `hello` — reset reconnect backoff
   - `disconnect` — Slack rotating the URL, close and reconnect
   - `events_api` — dispatch the wrapped event
4. Extract the event payload (must be `event_callback` with `type: 'message'` or `app_mention'`)
5. Replay check: if `event_id` already processed, skip (bounded 2k-entry LRU)
6. Mention filter: decide if we should respond
   - DMs → always respond
   - Channels/groups → require explicit `<@botUserId>` mention every time (thread context preserves state, so mentioning 6 chars per turn is acceptable; prevents bystander spam)
   - Drop if subtype is bot_message / message_changed / message_deleted
7. Strip the `<@botUserId>` mention prefix from the text
8. (DMs only) Check if text is a slash command (starts with `/` or `!`); if so, dispatch via `channels/shared/commands.ts` and return early
9. Download and ingest any attached files (save images + files to workspace media store; images base64'd for vision)
10. Hand off to `deliverInbound` ([shared skeleton](telegram.md#shared-inbound-skeleton)): resolve or create the session for this {channel, thread}, send a busy hint if needed, refresh the reply route `{channelId, replyTs}`, attach the `SlackResponder` listener once (torn down on `stopAccount` via `bridge.closeAll()`), then queue the user message with SessionManager

### Outbound (SlackResponder)

1. SessionManager emits AgentSessionEvent stream chunks
2. SlackResponder buffers only chunks flagged `final` (the turn's wrap-up text; pre-tool-call filler is dropped) until `complete` event
3. On `complete` (Slack doesn't set `splitMidStream`, so the buffer is never flushed early at the limit):
   - Split at the 35k-char limit, at a paragraph boundary if possible, via the shared `splitText` (`channels/shared/chunk.ts`; Slack hard-caps messages at ~40k)
   - Extract `MEDIA: <path>` markers (sent as native file uploads)
   - Convert CommonMark → Slack's mrkdwn format
   - Post as a single message (or series of messages if split)
   - This fires on **any** `complete`; the responder ignores its `batchBoundary` flag, so a multi-round queue drain posts each merged turn as its own message rather than one blob (see [session.md](session.md#message-queue-and-drain))
4. Errors (`❌ …`) and system notices (`ℹ️ …`) flush immediately (don't wait for complete)
5. Sub-agent events (taskId set) are dropped (visible in web UI only)

**Chunk sends are serialized per responder.** One `flushBuffer` can produce
several chunks in a single synchronous loop, and each chunk is a separate
`chat.postMessage` call. Those calls used to be fired without awaiting the
previous one, so Slack could accept them out of order and a long reply arrived
scrambled (audit A-L3). Each responder now keeps a `sendTail` promise chain and
appends every chunk to it, so chunk *n+1* only goes out after *n* settles; a
rejected link is absorbed (`dispatchChunk` logs its own send failures) so one
bad send can't stall the rest of the reply. The buffer + chain live in the
shared `ChunkedResponder` (`channels/shared/responder.ts`), which slack / feishu
/ wecom / wechat / telegram extend with their own limit and formatter.

`close()` therefore returns that drain promise, and `InboundBridge` keeps the
session's reply route registered until it settles before deleting it — including
on the `stopAccount` / `closeAll()` path, which for the same reason has no
blanket `routes.clear()`. Previously the route was dropped the moment the agent
turn returned, so the tail of a split reply had nowhere to send and was silently
dropped.

## Account binding & session keying

### DM sessions

DM channels have a stable channel_id (`D…`). A message in a DM stays in the same session regardless of turn count. Session prefix: `slack_${channelId}:dm_`.

### Channel / group / thread sessions

A mention on a top-level message starts a thread and creates a session keyed by that message's `ts`. Replies inside that thread reuse the same `thread_ts`, so they map to the same session and preserve context. Session prefix: `slack_${channelId}:${rootTs}_`.

### Session resolution

`handleInbound()` hands the message to `deliverInbound` (`channels/shared/inbound.ts`), which calls `getOrCreateChannelSession`:
1. Build the session prefix with `buildSessionPrefixForThread(channelId, rootTs)` (see above; `rootTs` is `dm` for DMs); the override key is `${userId}@${channelId}:${rootTs}`
2. `findActiveSessionId` (`channels/shared/commands.ts`): honour the per-user activeOverrides entry (set by `!session switch` in DMs), else the latest session under the prefix
3. If none found, create one with ID `${prefix}${Date.now().toString(36)}` on the workspace's default agent and store it in activeOverrides (`setOverrideOnCreate`)

**Reply route after a restart.** Routes and listeners are in-memory, so `startAccount` calls `restoreReplyRoute()`: it reads `lastActiveChatId` (`<channelId>:<rootTs>`) and re-wires the latest existing session under that prefix via `restoreChannelRoute` (no session is created), so a turn that resumes on its own after a restart still reaches Slack. Only that one conversation per account is restored; other threads re-wire on their next inbound message.

## Cron-dispatcher role

Slack cron-dispatcher plugs into the unified cron/dispatcher.ts registry. At fire time:

1. Retrieve the Slack account (must be enabled)
2. Parse the target's `chatId` (format: `D…`, `C…`, or `C…:thread_ts`)
3. Split the text with `splitText(text, SLACK_TEXT_LIMIT)` (35 000 chars, exported from `event-adapter.ts`, the same limit as chat replies), run each chunk through `formatForSlack`, and call `postMessage()` for each in order with the chatId (and threadTs if present). A failed chunk stops the text send.
4. Return dispatch result: one row for the text (`ok`, or `chunk i/n: <error>`), then one row per `MEDIA:` upload. Uploads still run after a text failure.

If no explicit chatId is provided, dispatch fails with a clear message. This prevents silent failures in a shared-bot scenario where the "last messager" might be unrelated to whoever set up the cron.

## SessionManager integration

Slack channel is a peer with all other channels. The handler:

1. Calls `registry.getOrCreate(workspacePath)` to get the SessionManager for the bound workspace
2. Registers a `SlackResponder` listener on the session via the shared `InboundBridge` (`ensureListener` → `sm.registerEventListener`); the responder reads its `{channelId, replyTs}` route lazily at send time, so a thread that later receives a message from elsewhere can't get stale replies
3. Calls `sm.sendUserMessage(sessionId, agentInput, images?, accessLevel)` to queue inbound messages
4. Calls `sm.isSessionCompacting(sessionId)` / `sm.isSessionRunning(sessionId)` to report status (via the shared `busyHint`)

The registry caches SessionManager instances by workspace path, so multiple bots in the same workspace share the same SessionManager and can coexist in the same sessions (each runs their own responder listener).

## Slash commands (DMs only)

Slack's native client intercepts any message starting with `/`, never delivering it to the bot. Halo works around this by accepting `!cmd` as an alias on the way in and rewriting `!cmd` back to `/cmd` in help text on the way out (via `slashToBang()`).

Only available in DMs (to avoid noise in channels where threads are already bounded sessions):

| Command | Purpose |
|---|---|
| `!session new` | Create a new session; old ones accessible via `!session list` + `!session switch` |
| `!session list` | List recent sessions (newest first, up to 20) |
| `!session switch <index>` | Switch active session |
| `!session stop` | Abort running task |
| `!session compact` | Compress context |
| `!ws info` | Show workspace; `!ws switch <path>` changes it (full access only) |
| `!help` | List commands |

Channels/groups have no slash commands — a thread's context is already preserved, so creating a new session per thread is the design.

## Media support

### Inbound

Text, images (base64 attached to agent input for vision), files. Files are downloaded via the bot token and saved to the workspace media store. The token goes only to Slack's file host: `downloadFile` (`api.ts`) requires https and the exact host `files.slack.com`. A remote file whose `url_private` is the app-supplied `external_url` on another host is not fetched: a `[Slack] skipping file download …` log line, and the agent gets the usual `[文件下载失败 …]` note.

### Outbound

The agent runtime produces `MEDIA: <path>` markers. SlackResponder:
- Intercepts the markers and calls `uploadFile()` for each one
- Blocks sandbox violation for non-`full` accounts (files must be under workspace or /tmp — `isMediaPathAllowed(path, workspace, accessLevel)`; `full` accounts may send any readable path). A block throws inside the same try as the upload (`sendMediaOrReport` in `channels/shared/media.ts`), so it surfaces as the `handler.upload_failed` text below
- Falls back to error text if upload fails

Outbound media uses Slack's v2 upload flow (getUploadURLExternal → signed PUT → completeUploadExternal).

## Scope and out-of-scope

Supported: DMs + channels + private channels + group DMs; text + images + files; threads; per-session access level; slash commands in DMs; media ingest + send; Socket Mode.

Not supported: interactive messages (blocks/buttons/callbacks), slash commands in channels (existing thread-per-topic design suffices), rich formatting beyond mrkdwn.

## References

Slack-specific paths:

- `packages/server/src/channels/slack/handler.ts` `connect()` (inside `startSlackChannel()`) — Socket Mode setup
- `packages/server/src/channels/slack/handler.ts` `handleInbound()` — event dispatch
- `packages/server/src/channels/slack/handler.ts` `buildSessionPrefixForThread()` + `packages/server/src/channels/shared/inbound.ts` `deliverInbound()` / `getOrCreateChannelSession()` — session keying + resolution
- `packages/server/src/channels/slack/api.ts` `openSocketModeConnection()` — fetch wss:// URL
- `packages/server/src/channels/slack/cron-dispatcher.ts` `dispatch()` — cron push logic
- `packages/server/src/channels/shared/responder.ts` — `ChunkedResponder.dispatchChunk()` buffer flush + media extraction (`slack/event-adapter.ts` supplies the 35k limit + `formatForSlack`)
