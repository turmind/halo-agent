import { isCompactStartNotice } from '@turmind/halo-core/protocol'
import type { WsClient } from '../ws-client-types'
import type { ChatMessage } from '@/shared/types'
import { noteLinkDrop, forEachChatStore, getActiveChatStore, type ChatStoreApi } from '@/features/chat/chat-store'
import { focusSessionTab, getLoadedStore, storeForFrame, useChatTabs } from '@/features/chat/chat-tabs'
import { getScreenBridge, getCameraBridge, CAPTURE_MARKER } from '@/features/chat/web-capture'
import { useProjectStore } from '@/shared/stores/project-store'
import { generateId } from '@/shared/utils'
import { postToFace, onFaceSnap, pushFaceAck, faceRoundSettled } from '@/features/editor/face-bridge'
import { en } from '@/shared/i18n/en'
import { zh } from '@/shared/i18n/zh'

/** Marker the LLM emits to drive its visual "face" (see `self` skill +
 *  `.halo/canvas/self.html`). The payload between the markers is a line of
 *  face JS, forwarded VERBATIM to the open preview — Halo never parses it.
 *  Non-greedy dot-all because payloads legitimately contain `>`, `(`, and
 *  newlines (e.g. `self.play([{...}])`). Global: a reply may carry several. */
const SHOW_MARKER = /<<<SHOW:([\s\S]*?)>>>/g

/** Text of the image message a `self.snap()` frame is sent back as. */
const FACE_SNAP_TEXT = '[Face snapshot]'

/** The tab whose last round drove the face (set when its markers fire). */
let faceRoundStore: ChatStoreApi | null = null

/**
 * On turn completion, forward the `<<<SHOW: …>>>` payloads of the round's
 * replies to the live face preview, in log order. takeRoundReplies hands each
 * bubble out once, so every marker fires exactly once — the duplicate
 * `chat:complete`s of a queue drain find nothing new. Sends nothing back over
 * WS, so it can never cause a loop. If no face preview is open the post is a
 * harmless no-op (empty registry).
 */
function maybeHandleShow(replies: ChatMessage[]): void {
  for (const reply of replies) {
    for (const m of reply.content.matchAll(SHOW_MARKER)) {
      const payload = m[1].trim()
      if (payload) postToFace(payload)
    }
  }
}

type CaptureKind = 'screen' | 'camera'

/**
 * Which of the bound sources (`bound`, screen first) a round's capture markers
 * ask for: the union over every marker of every reply, a bare `<<<CAPTURE>>>`
 * meaning all bound sources. Narrowed to what is bound; if that leaves nothing
 * (it asked for one that isn't on) every bound source is sent instead, so a
 * request never goes unanswered. [] when the round has no marker.
 */
function requestedCaptures(replies: ChatMessage[], bound: CaptureKind[]): CaptureKind[] {
  const asked = new Set<CaptureKind>()
  let marked = false
  for (const reply of replies) {
    for (const m of reply.content.matchAll(CAPTURE_MARKER)) {
      marked = true
      if (m[1]) asked.add(m[1] as CaptureKind)
      else for (const k of bound) asked.add(k)
    }
  }
  if (!marked) return []
  const hit = bound.filter((k) => asked.has(k))
  return hit.length > 0 ? hit : bound
}

/**
 * On turn completion, if any of the round's replies contains a capture marker
 * and a source is bound, grab a frame of each requested source (screen and/or
 * camera — desktop shell bridge, else the browser's, web-capture) and send them
 * back as ONE new image message so the LLM can see them — once per round.
 * Best-effort: a failed source (no bridge, window closed, sharing stopped, grab
 * error) contributes a short text note instead of its image, never throws.
 */
async function maybeHandleCapture(wsClient: WsClient, tabStore: ChatStoreApi, replies: ChatMessage[]): Promise<void> {
  const store = tabStore.getState()
  const screenSource = store.screenSource
  const cameraSource = store.cameraSource
  const screen = screenSource ? getScreenBridge() : undefined
  const camera = cameraSource ? getCameraBridge() : undefined
  const bound: CaptureKind[] = []
  if (screen) bound.push('screen')
  if (camera) bound.push('camera')
  const kinds = requestedCaptures(replies, bound)
  if (kinds.length === 0) return

  const project = useProjectStore.getState().activeProject
  const sessionId = store.sessionId
  if (!project || !sessionId) return

  // Same ack/resend protection as use-chat's dispatchMessage — this is a real
  // chat send and must not vanish into a zombie socket either.
  const clientMsgId = generateId()

  // Non-React module: no useT(); read the provider's persisted lang cache (i18n/context.tsx) and pick the dict directly.
  const dict = typeof localStorage !== 'undefined' && localStorage.getItem('halo_lang') === 'zh' ? zh : en

  // The reply goes through raw wsClient.send (not use-chat's dispatchMessage),
  // so the capture instruction is NOT re-injected on it — that's what stops a
  // capture loop. We still echo a user bubble + streaming slot so the UI shows
  // the round-trip, mirroring dispatchMessage. All paths are JPEG: camera via
  // getUserMedia→canvas (quality 0.85), desktop screen via
  // NativeImage.toJPEG(85), browser screen via the live share→canvas (0.85).
  const mimeType = 'image/jpeg'
  const shots = await Promise.all(kinds.map(async (kind) => {
    const source = kind === 'camera' ? cameraSource! : screenSource!
    let base64: string | null = null
    try {
      // For the camera, source.id holds the chosen deviceId ('' = default); pass
      // it through so multi-camera machines snap the camera the user picked.
      base64 = kind === 'camera' ? await camera!.snap(source.id || undefined) : await screen!.grab(source.id)
    } catch {
      base64 = null
    }
    if (base64) {
      return { base64, note: `[📷 ${source.name}]`, msg: kind === 'camera' ? `[Photo from the camera]` : `[Screenshot of "${source.name}"]` }
    }
    const failNote = dict[kind === 'camera' ? 'capture.cameraFailNote' : screen?.web ? 'capture.webFailNote' : 'capture.failNote'].replace('{name}', source.name)
    const failMsg = kind === 'camera'
      ? `[Could not take a photo from the camera — it may be in use by another app, or camera permission was revoked. Ask the user to check, then request the capture again.]`
      : screen?.web
        ? `[Could not capture the shared screen — sharing may have stopped, or the shared window is minimized. Ask the user to check, then request the capture again.]`
        : `[Could not capture "${source.name}" — it was likely occluded/minimized long enough that macOS purged its rendered frame (came back blank/black). Ask the user to briefly bring that window to the foreground, then request the capture again.]`
    return { base64: null, note: failNote, msg: failMsg }
  }))
  const frames = shots.flatMap((s) => (s.base64 ? [s.base64] : []))

  store.addMessage({
    id: generateId(),
    role: 'user',
    content: shots.map((s) => s.note).join('\n'),
    timestamp: Date.now(),
    clientMsgId,
    // Show the captured frames inline on the bubble so the user can see exactly
    // what was sent to the model (the server-saved copy only appears after the
    // next snapshot, so without this the bubble would be text-only).
    ...(frames.length > 0 ? { localImages: frames.map((b) => `data:${mimeType};base64,${b}`) } : {}),
  })
  store.addMessage({
    id: generateId(),
    role: 'assistant',
    content: '',
    timestamp: Date.now(),
    streaming: true,
  })

  const agentId = store.selectedAgentId
  wsClient.send({
    type: 'chat',
    sessionId,
    projectId: project.id,
    message: shots.map((s) => s.msg).join('\n'),
    clientMsgId,
    ...(agentId !== 'default' ? { agentId } : {}),
    ...(frames.length > 0 ? { images: frames.map((data) => ({ data, mimeType })) } : {}),
  })
}

/**
 * A `self.snap()` frame from the face (face-bridge has already applied the
 * one-per-round / no-chain gate) → send it to the session on screen as an
 * image message. Same raw `wsClient.send` path as maybeHandleCapture, so the
 * `[Face open: …]` line and receipts are NOT re-injected on it. Returns false
 * (and records why) when there's no session to send it to.
 */
function sendFaceSnap(wsClient: WsClient, data: string, mimeType: string): boolean {
  const project = useProjectStore.getState().activeProject
  const tabStore = getActiveChatStore()
  // The snap belongs to the round whose markers drove the face; if the user
  // has since switched chat tabs, it must not land in the other session.
  if (faceRoundStore && faceRoundStore !== tabStore) { pushFaceAck('snap skipped (tab switched)'); return false }
  const store = tabStore.getState()
  const sessionId = store.sessionId
  if (!project || !sessionId) { pushFaceAck('snap skipped (no session)'); return false }
  const clientMsgId = generateId()
  store.addMessage({
    id: generateId(),
    role: 'user',
    content: FACE_SNAP_TEXT,
    timestamp: Date.now(),
    clientMsgId,
    localImages: [`data:${mimeType};base64,${data}`],
  })
  if (!store.messages.some((m) => m.streaming && m.role === 'assistant' && !m.taskId)) {
    store.addMessage({ id: generateId(), role: 'assistant', content: '', timestamp: Date.now(), streaming: true })
  }
  const agentId = store.selectedAgentId
  wsClient.send({
    type: 'chat',
    sessionId,
    projectId: project.id,
    message: FACE_SNAP_TEXT,
    clientMsgId,
    ...(agentId !== 'default' ? { agentId } : {}),
    images: [{ data, mimeType }],
  })
  return true
}

export function registerChatHandlers(wsClient: WsClient): () => void {
  const unsubs: Array<() => void> = []

  unsubs.push(onFaceSnap((data, mimeType) => sendFaceSnap(wsClient, data, mimeType)))

  // ws-client gave up on a chat (no server ack after all retries): mark the
  // user bubble red + converge its placeholder so the loss is visible.
  // Every handler below routes by the frame's `sessionId` (chat-tabs
  // storeForFrame): into the tab holding that session, background ones
  // included, or — for a frame without one — the tab on screen.

  unsubs.push(
    wsClient.on('_chat_send_failed', (data) => {
      const msg = data as { clientMsgId?: string }
      // The send could have come from any tab; ids are unique, so only the
      // one holding the bubble changes.
      if (msg.clientMsgId) forEachChatStore((s) => s.getState().markChatSendFailed(msg.clientMsgId!))
    }),
  )

  // Streaming-placeholder watchdog. An empty placeholder whose events never
  // arrive (turn lost to a dead connection in a way the ack path doesn't
  // cover — e.g. server restarted mid-turn) would otherwise show "Thinking…"
  // forever AND block state-handlers' snapshot replace on reconnect (the R4
  // amplifier in .halo/tmp/idle-reconnect-msg-loss.md). Time-based by nature
  // (it detects the *absence* of events), so an interval — not push — is the
  // right shape here. Gated on a link drop (see noteLinkDrop) so healthy
  // turns with long pre-first-token silence are never falsely converged;
  // the sweep exits on a cheap `some()` when nothing qualifies.
  unsubs.push(wsClient.on('_disconnected', () => noteLinkDrop()))
  const watchdog = setInterval(() => {
    forEachChatStore((s) => s.getState().convergeStaleStreaming())
  }, 5_000)
  unsubs.push(() => clearInterval(watchdog))

  // Text frames are root-only on the wire (sub-agent text isn't sent, see
  // design/ws.md) — hence the root task scope (`undefined`) below.
  unsubs.push(
    wsClient.on('chat:thinking', (msg) => {
      storeForFrame(msg.sessionId)?.getState().appendThinking(msg.text, msg.agentName, undefined, msg.turnId)
    }),
  )

  unsubs.push(
    wsClient.on('chat:stream', (msg) => {
      storeForFrame(msg.sessionId)?.getState().updateLastAssistant(msg.text, msg.agentName, undefined, msg.turnId)
    }),
  )

  unsubs.push(
    wsClient.on('chat:discard', (msg) => {
      storeForFrame(msg.sessionId)?.getState().discardTurnText(msg.turnId)
    }),
  )

  unsubs.push(
    wsClient.on('chat:complete', (msg) => {
      const tabStore = storeForFrame(msg.sessionId)
      if (!tabStore) return
      const store = tabStore.getState()
      store.completeAgentStreaming(undefined, undefined, msg.batchBoundary)
      // Every main bubble this round produced, now settled — not just the
      // last: an interjection split, a turnId split or a queued follow-up
      // each leave earlier bubbles whose markers must fire too.
      // Taken on every tab (it resets the round); the markers only act for
      // the tab on screen — a background session must not grab a screen
      // frame or drive the face the user is looking at.
      const replies = store.takeRoundReplies()
      if (tabStore !== getActiveChatStore()) return
      // After the reply settles, check for a capture request marker. Fire and
      // forget — never let a capture failure break the completion handler.
      void maybeHandleCapture(wsClient, tabStore, replies)
      // SHOW is arbitrary JS in the admin-origin face, not a sandboxed tool.
      // Restricted sessions must never gain admin authority through a marker.
      // Still consume their round above, so changing access cannot replay it.
      // A newly subscribed tab defaults to full until its snapshot arrives.
      // Cross-client level changes still need server-stamped per-round access;
      // the selector/snapshot cache cannot attest to another client's run.
      const loading = useChatTabs.getState().tabs.some((tab) => tab.store === tabStore && tab.loading)
      if (!loading && store.accessLevel === 'full') {
        // A round with replies opens a fresh one-snap budget (face-bridge).
        if (replies.length > 0) { faceRoundSettled(); faceRoundStore = tabStore }
        maybeHandleShow(replies)
      }
    }),
  )

  unsubs.push(
    wsClient.on('chat:stopped', (msg) => {
      storeForFrame(msg.sessionId)?.getState().completeAgentStreaming()
    }),
  )

  unsubs.push(
    // Server-side errors (model call failed, command failed, agent crashed, …)
    // arrive as `{type: 'error', error, agentName?, taskId?}`. Without this
    // handler the message is dropped on the floor and the UI sits in
    // "thinking…" forever — the user has to refresh to see anything.
    wsClient.on('error', (msg) => {
      const store = storeForFrame(msg.sessionId)?.getState()
      if (!store) return
      // A `code`-carrying frame is an expected refusal the server phrased for the
      // user (e.g. `archived` from exchange:delete) — show it as-is; an `Error:`
      // prefix would make a normal limit look like a crash.
      const text = msg.code
        ? (msg.error ?? '')
        : msg.error ? `Error: ${msg.error}` : 'An unknown error occurred.'
      store.addMessage({
        id: generateId(),
        role: 'system',
        content: text,
        timestamp: Date.now(),
        agentName: msg.agentName,
      })
      // Only flip streaming off when the error belongs to the main task —
      // sub-task errors keep the parent's stream alive.
      if (!msg.taskId) store.completeAgentStreaming(msg.agentName)
    }),
  )

  unsubs.push(
    wsClient.on('chat:followup', (msg) => {
      const store = storeForFrame(msg.sessionId)?.getState()
      if (!store) return
      if (msg.replay) {
        // Reattach replay (server ws/handler.ts): the server is about to
        // re-send the ENTIRE in-flight turn as replay-flagged events. Our
        // locally-held partial copy of that turn — possibly intact (the
        // snapshot-replace was skipped while streaming) — would duplicate the
        // streamed text if the replay appended onto it. Reset to the settled
        // log stashed from the reattach snapshot and rebuild from the replay.
        const settled = store.takeReplaySnapshot()
        if (settled) {
          store.setMessages(settled)
        } else {
          // No matching snapshot stash (shouldn't happen — the reattach
          // snapshot precedes the replay on the same socket): fall back to
          // live behavior; toolUseId dedup still protects tool rows.
          store.completeAgentStreaming(msg.agentName)
        }
      } else {
        store.completeAgentStreaming(msg.agentName)
      }
      store.addMessage({
        id: generateId(),
        role: 'assistant',
        content: '',
        timestamp: Date.now(),
        streaming: true,
        agentName: msg.agentName,
      })
    }),
  )

  unsubs.push(
    wsClient.on('chat:user', (msg) => {
      storeForFrame(msg.sessionId)?.getState().addMessage({
        id: generateId(),
        role: 'user',
        content: msg.text,
        timestamp: Date.now(),
      })
    }),
  )

  unsubs.push(
    wsClient.on('chat:usage', (msg) => {
      // Token accounting, not news — no unread dot.
      const store = storeForFrame(msg.sessionId, false)?.getState()
      if (!store) return
      store.setTokenUsage(msg.contextTokens, msg.outputTokens)
      if (msg.usage) {
        store.addMessage({
          type: 'usage',
          role: 'system',
          content: `[Usage] in=${msg.usage.inputTokens} out=${msg.usage.outputTokens} cache=${msg.usage.cacheReadInputTokens}`,
          usage: msg.usage,
          turnId: msg.turnId,
          modelId: msg.modelId,
        })
      }
    }),
  )

  unsubs.push(
    // A command that moved to another session (`/goal create`, `/session
    // new <args>` — the server's switchTo) or a chat the goal overlay
    // re-routed. The server has already added the target to this
    // connection's subscriptions; open it in its own tab (or focus the one
    // showing it) — the source tab stays as it was. A newly loaded tab still
    // subscribes, for the disk-seeded snapshot: a session with a transcript
    // (G after /goal create or resume) renders its history, not a blank tab.
    wsClient.on('session:switched', (msg) => {
      if (!msg.sessionId) return
      // A re-routed chat: its optimistic bubble in the source tab would spin
      // forever — the message landed in the target's log instead.
      if (msg.clientMsgId && msg.fromSessionId) {
        getLoadedStore(msg.fromSessionId)?.getState().dropOptimisticSend(msg.clientMsgId)
      }
      const toSubscribe = focusSessionTab(msg.sessionId)
      const project = useProjectStore.getState().activeProject
      if (toSubscribe && project) {
        wsClient.send({ type: 'subscribe', sessionId: toSubscribe, projectId: project.id })
      }
    }),
  )

  unsubs.push(
    wsClient.on('session:compacted', (msg) => {
      const tabStore = storeForFrame(msg.sessionId)
      if (!tabStore) return
      const text = msg.message ?? 'Context compacted'
      const store = tabStore.getState()
      store.setCompacting(false)
      clearCompactingFallback(tabStore)
      store.setTokenUsage(msg.contextTokens ?? 0, store.outputTokens)
      store.addMessage({
        id: generateId(),
        role: 'system',
        content: text,
        timestamp: Date.now(),
      })
    }),
  )

  // Fallback timer that force-clears `isCompacting` if neither
  // `session:compacted` nor `compact:done` arrives within 60s. The
  // backend always emits one of those after a compact run, but a WS
  // reconnect or an event-processor edge case can drop the close
  // signal and leave the token ring spinning forever. 60s is well
  // above a normal compact LLM call (5-15s); if a real compact takes
  // longer the visual just goes back early — harmless. One timer per
  // tab: several tabs can compact at once.
  const compactingFallbackTimers = new Map<ChatStoreApi, ReturnType<typeof setTimeout>>()
  function scheduleCompactingFallback(store: ChatStoreApi) {
    clearCompactingFallback(store)
    compactingFallbackTimers.set(store, setTimeout(() => {
      compactingFallbackTimers.delete(store)
      store.getState().setCompacting(false)
    }, 60_000))
  }
  function clearCompactingFallback(store: ChatStoreApi) {
    const timer = compactingFallbackTimers.get(store)
    if (timer === undefined) return
    clearTimeout(timer)
    compactingFallbackTimers.delete(store)
  }
  unsubs.push(() => {
    for (const timer of compactingFallbackTimers.values()) clearTimeout(timer)
    compactingFallbackTimers.clear()
  })

  unsubs.push(
    wsClient.on('chat:system', (msg) => {
      const tabStore = storeForFrame(msg.sessionId)
      if (!tabStore) return
      const store = tabStore.getState()
      // Auto-compact (the path that fires when the running turn crosses
      // `compressAt`) emits its preflight notice as a `chat:system` event
      // rather than the `compact:progress` channel that manual /compact
      // uses, so the token-ring's blue/pulsing state never lit up and the
      // user could keep clicking on it. Latch isCompacting=true here on
      // the root-scope preflight (taskId undefined) so the ring updates
      // and `canCompact` gates further clicks.
      //
      // Also rewrite the displayed text when the server's in-memory
      // `lastContextTokens` is 0 (happens when a session is restored
      // from disk before the next usage event lands — server's manual
      // /compact path falls back to that 0). The frontend's running
      // `contextTokens` (from chat:usage) is the more accurate value
      // at this moment, so swap it in for the user-facing string.
      // The notice is worded in the server's language, so only the number is
      // replaced: `(0K` / `（0K`.
      let text = msg.text
      const compactStart = isCompactStartNotice({ content: text, compactStart: msg.compactStart })
      if (!msg.taskId && compactStart) {
        store.setCompacting(true)
        scheduleCompactingFallback(tabStore)
        const ctxTokens = tabStore.getState().contextTokens
        if (ctxTokens > 0) {
          text = text.replace(/([(（])0K/, `$1~${Math.round(ctxTokens / 1000)}K`)
        }
      }
      store.addMessage({
        id: generateId(),
        role: 'system',
        content: text,
        timestamp: Date.now(),
        // taskId routes the notification into the right exchange — without
        // it sub-agent compaction notices ("Compacting context…", etc.) leak
        // into the root conversation flow.
        taskId: msg.taskId,
        agentName: msg.agentName,
        ...(compactStart ? { compactStart } : {}),
      })
    }),
  )

  unsubs.push(
    wsClient.on('chat:queued', (msg) => {
      storeForFrame(msg.sessionId)?.getState().addMessage({
        id: generateId(),
        role: 'system',
        content: msg.message ?? 'Message queued.',
        timestamp: Date.now(),
        queuedNotice: true,
      })
    }),
  )

  // Manual /compact emits these via `onProgress` (handler.ts), in this
  // sequence: started → summarizing → done. The first two flip the ring
  // immediately, before the `chat:system` preflight even arrives — without
  // them the ring relied solely on that notice (`compactStart`), which races with
  // the LLM call and felt like "/compact 没效果" when the compact finished
  // in <1s.
  // State flips, not news — no unread dot. (`compact:progress` isn't in the
  // typed frame union, hence the loose `on(type: string)` overload.)
  for (const evt of ['compact:progress', 'compact:started', 'compact:summarizing']) {
    unsubs.push(
      wsClient.on(evt, (data) => {
        const tabStore = storeForFrame((data as { sessionId?: string | null }).sessionId, false)
        if (!tabStore) return
        tabStore.getState().setCompacting(true)
        scheduleCompactingFallback(tabStore)
      }),
    )
  }

  unsubs.push(
    wsClient.on('compact:done', (msg) => {
      const tabStore = storeForFrame(msg.sessionId, false)
      if (!tabStore) return
      tabStore.getState().setCompacting(false)
      clearCompactingFallback(tabStore)
    }),
  )

  return () => unsubs.forEach((fn) => fn())
}
