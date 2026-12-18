import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { registerChatHandlers } from '../src/shared/ws-handlers/chat-handlers'
import { registerStateHandlers } from '../src/shared/ws-handlers/state-handlers'
import { useChatStore } from '../src/features/chat/chat-store'
import { restoreTabs, openTab, getLoadedStore } from '../src/features/chat/chat-tabs'
import { wsClient } from '../src/shared/ws-client'
import { useProjectStore } from '../src/shared/stores/project-store'
import { registerFaceIframe } from '../src/features/editor/face-bridge'
import { getScreenBridge, WEB_SCREEN_ID, CAPTURE_MARKER, type WebScreen } from '../src/features/chat/web-capture'
import { en } from '../src/shared/i18n/en'
import type { WsClient } from '../src/shared/ws-client-types'

/**
 * Contract: on `chat:complete`, chat-handlers acts on the `<<<SHOW: …>>>` /
 * `<<<CAPTURE>>>` markers of the round that just finished — every main
 * assistant bubble of it, not only the last. A round spans several: an
 * interjection splits the streaming bubble (chat-store placeAroundStreaming,
 * mirroring the server's flushCompletedAssistantMessage) and the queued
 * message is answered in a follow-up bubble before the one complete. Each
 * marker fires once, in order; history loaded via setMessages never fires.
 * Only the tab on screen acts: a background tab's round is still taken
 * (reset), but grabs no screen frame and drives no face.
 *
 * Drives the real registered handlers through a fake WsClient (same shape as
 * listener-released-resubscribe.test.ts); SHOW is observed at the face
 * bridge's postMessage.
 */

type Handler = (data: Record<string, unknown>) => void

function makeFakeWsClient(): { client: WsClient; emit: (type: string, data?: Record<string, unknown>) => void; sent: object[] } {
  const handlers = new Map<string, Handler[]>()
  const sent: object[] = []
  const client = {
    on(type: string, handler: Handler) {
      const list = handlers.get(type) ?? []
      list.push(handler)
      handlers.set(type, list)
      return () => {
        const cur = handlers.get(type) ?? []
        handlers.set(type, cur.filter((h) => h !== handler))
      }
    },
    send(message: object) {
      sent.push(message)
    },
  } as unknown as WsClient
  return {
    client,
    emit: (type, data = {}) => (handlers.get(type) ?? []).forEach((h) => h(data)),
    sent,
  }
}

let emit: (type: string, data?: Record<string, unknown>) => void
let sent: object[]
let cleanups: Array<() => void>
const postMessage = vi.fn()

/** Payloads forwarded to the face preview, in call order. */
function faceCalls(): string[] {
  return postMessage.mock.calls.map((c) => (c[0] as { haloFace: string }).haloFace)
}

const flush = () => new Promise((r) => setTimeout(r, 0))

beforeEach(() => {
  vi.spyOn(console, 'debug').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  postMessage.mockClear()
  useChatStore.getState().clear()
  useChatStore.getState().setSessionId('sess_markers')
  const fake = makeFakeWsClient()
  emit = fake.emit
  sent = fake.sent
  cleanups = [
    registerChatHandlers(fake.client),
    registerStateHandlers(fake.client),
    registerFaceIframe({ contentWindow: { postMessage } } as unknown as HTMLIFrameElement),
  ]
})

afterEach(() => {
  cleanups.forEach((fn) => fn())
  useChatStore.getState().setScreenSource(null)
  useChatStore.getState().setCameraSource(null)
  delete (window as unknown as { haloCapture?: unknown }).haloCapture
  delete (window as unknown as { haloCamera?: unknown }).haloCamera
  useProjectStore.setState({ activeProject: null, folderPath: '', projects: [] })
  vi.restoreAllMocks()
})

describe('chat:complete markers cover the whole round', () => {
  it.each(['readonly', 'workspace'] as const)('never forwards %s SHOW code, even after access changes', (level) => {
    emit('state:snapshot', { snapshot: { sessionId: 'sess_markers', accessLevel: level, recentMessages: [] } })
    emit('chat:stream', { text: 'hello <<<SHOW: self.say("hello"); parent.document.title = "changed" >>>', turnId: 'restricted' })
    emit('chat:complete')
    expect(faceCalls()).toEqual([])

    // A restricted round is consumed, not left to fire after an upgrade.
    useChatStore.getState().setAccessLevel('full')
    emit('chat:complete')
    expect(faceCalls()).toEqual([])
    emit('chat:stream', { text: '<<<SHOW: self.voice("clip.mp3") >>>', turnId: 'full' })
    emit('chat:complete')
    expect(faceCalls()).toEqual(['self.voice("clip.mp3")'])
  })

  it('SHOW markers from every bubble of the round fire once, in order', () => {
    // use-chat's optimistic placeholder; the reply streams a SHOW.
    useChatStore.getState().addMessage({ id: 'S', role: 'assistant', content: '', streaming: true })
    emit('chat:stream', { text: 'hi <<<SHOW: self.say("A") >>>', turnId: 't1' })
    // The user interjects (use-chat local echo): the bubble splits, the head
    // holding A settles above the row and a fresh slot streams below it.
    useChatStore.getState().addMessage({ id: 'U', role: 'user', content: 'wait' })
    emit('chat:stream', { text: ' ok <<<SHOW: self.say("B") >>>', turnId: 't1' })
    // The next model call (usage rotated the turnId) opens its own bubble.
    emit('chat:stream', { text: 'next <<<SHOW: self.say("C") >>>', turnId: 't2' })
    // The queued message is answered as a follow-up of the same run.
    emit('chat:followup', {})
    emit('chat:stream', { text: 'answer <<<SHOW: self.say("D") >>>', turnId: 't3' })

    emit('chat:complete')
    expect(faceCalls()).toEqual(['self.say("A")', 'self.say("B")', 'self.say("C")', 'self.say("D")'])

    // A duplicate complete (queue-drain batch boundary) fires nothing again.
    emit('chat:complete')
    expect(faceCalls()).toHaveLength(4)
  })

  it('history loaded via setMessages never fires — only the new round does', () => {
    useChatStore.getState().setMessages([
      { id: 'h_u', role: 'user', content: 'show me', timestamp: 1 },
      { id: 'h_a', role: 'assistant', content: 'sure <<<SHOW: self.say("OLD") >>>', timestamp: 2 },
    ])
    // A complete that brought no reply of its own must not reach back into
    // the loaded log.
    emit('chat:complete')
    expect(faceCalls()).toEqual([])

    useChatStore.getState().addMessage({ id: 'u2', role: 'user', content: 'again' })
    useChatStore.getState().addMessage({ id: 'P', role: 'assistant', content: '', streaming: true })
    emit('chat:stream', { text: '<<<SHOW: self.say("NEW") >>>', turnId: 't1' })
    emit('chat:complete')
    expect(faceCalls()).toEqual(['self.say("NEW")'])
  })

  it('a CAPTURE in the split-off head triggers one grab + send for the round', async () => {
    const grab = vi.fn(async () => 'B64')
    ;(window as unknown as { haloCapture?: unknown }).haloCapture = { grab }
    useProjectStore.getState().openFolder('/ws/markers')
    useChatStore.getState().setScreenSource({ id: 'win1', name: 'Editor' })

    useChatStore.getState().addMessage({ id: 'S', role: 'assistant', content: '', streaming: true })
    emit('chat:stream', { text: 'let me look <<<CAPTURE>>>', turnId: 't1' })
    useChatStore.getState().addMessage({ id: 'U', role: 'user', content: 'wait' })
    emit('chat:stream', { text: ' done', turnId: 't1' })

    emit('chat:complete')
    await flush()
    expect(grab).toHaveBeenCalledTimes(1)
    expect(grab).toHaveBeenCalledWith('win1')
    expect(sent).toEqual([expect.objectContaining({ type: 'chat', sessionId: 'sess_markers', message: '[Screenshot of "Editor"]' })])

    // The next complete settles the capture's own reply — no second grab.
    emit('chat:complete')
    await flush()
    expect(grab).toHaveBeenCalledTimes(1)
    expect(sent).toHaveLength(1)
  })
})

describe('chat:complete CAPTURE in a plain browser (web screen share)', () => {
  /** No desktop bridge; the browser has getDisplayMedia → the web bridge
   *  serves the frame. Its grab is stubbed (web-capture.test covers it). */
  function bindWebShare(frame: string | null) {
    Object.defineProperty(navigator, 'mediaDevices', { value: { getDisplayMedia: vi.fn() }, configurable: true })
    const grab = vi.spyOn(getScreenBridge() as WebScreen, 'grab').mockResolvedValue(frame)
    useProjectStore.getState().openFolder('/ws/markers-web')
    useChatStore.getState().setScreenSource({ id: WEB_SCREEN_ID, name: 'Entire screen' })
    useChatStore.getState().addMessage({ id: 'S', role: 'assistant', content: '', streaming: true })
    emit('chat:stream', { text: 'let me look <<<CAPTURE>>>', turnId: 't1' })
    return grab
  }

  afterEach(() => {
    Object.defineProperty(navigator, 'mediaDevices', { value: undefined, configurable: true })
  })

  it('grabs the shared screen and sends one image message', async () => {
    const grab = bindWebShare('WEB64')
    emit('chat:complete')
    await flush()
    expect(grab).toHaveBeenCalledTimes(1)
    expect(sent).toEqual([expect.objectContaining({
      type: 'chat',
      sessionId: 'sess_markers',
      message: '[Screenshot of "Entire screen"]',
      images: [{ data: 'WEB64', mimeType: 'image/jpeg' }],
    })])
  })

  it('a failed grab sends the web fail note instead of an image', async () => {
    bindWebShare(null)
    emit('chat:complete')
    await flush()
    expect(sent).toHaveLength(1)
    const msg = sent[0] as { message: string; images?: unknown }
    expect(msg.message).toBe('[Could not capture the shared screen — sharing may have stopped, or the shared window is minimized. Ask the user to check, then request the capture again.]')
    expect(msg.images).toBeUndefined()
    const bubble = useChatStore.getState().messages.filter((m) => m.role === 'user').at(-1)
    expect(bubble?.content).toBe(en['capture.webFailNote'].replace('{name}', 'Entire screen'))
    expect(bubble?.localImages).toBeUndefined()
  })
})

describe('chat:complete CAPTURE with screen + camera both bound', () => {
  /** Desktop bridges for both (simplest to stub); the frames are fixed strings
   *  so the sent images show which source answered. */
  function bindBoth(opts: { screenFrame?: string | null; cameraFrame?: string | null } = {}) {
    const grab = vi.fn(async () => opts.screenFrame === undefined ? 'SCR' : opts.screenFrame)
    const snap = vi.fn(async () => opts.cameraFrame === undefined ? 'CAM' : opts.cameraFrame)
    Object.assign(window, { haloCapture: { grab }, haloCamera: { snap } })
    useProjectStore.getState().openFolder('/ws/markers-both')
    useChatStore.getState().setScreenSource({ id: 'win1', name: 'Editor' })
    useChatStore.getState().setCameraSource({ id: 'cam1', name: 'Front' })
    useChatStore.getState().addMessage({ id: 'S', role: 'assistant', content: '', streaming: true })
    return { grab, snap }
  }
  type Sent = { message: string; images?: Array<{ data: string }> }
  const lastBubble = () => useChatStore.getState().messages.filter((m) => m.role === 'user').at(-1)

  it(':screen sends only the screenshot', async () => {
    const { grab, snap } = bindBoth()
    emit('chat:stream', { text: 'looking <<<CAPTURE:screen>>>', turnId: 't1' })
    emit('chat:complete')
    await flush()
    expect(grab).toHaveBeenCalledWith('win1')
    expect(snap).not.toHaveBeenCalled()
    expect(sent).toHaveLength(1)
    expect((sent[0] as Sent).message).toBe('[Screenshot of "Editor"]')
    expect((sent[0] as Sent).images?.map((i) => i.data)).toEqual(['SCR'])
  })

  it(':camera sends only the photo, from the bound device', async () => {
    const { grab, snap } = bindBoth()
    emit('chat:stream', { text: '<<<CAPTURE:camera>>>', turnId: 't1' })
    emit('chat:complete')
    await flush()
    expect(grab).not.toHaveBeenCalled()
    expect(snap).toHaveBeenCalledWith('cam1')
    expect((sent[0] as Sent).message).toBe('[Photo from the camera]')
    expect((sent[0] as Sent).images?.map((i) => i.data)).toEqual(['CAM'])
  })

  it('a bare marker sends both in one message, screen first', async () => {
    bindBoth()
    emit('chat:stream', { text: '<<<CAPTURE>>>', turnId: 't1' })
    emit('chat:complete')
    await flush()
    expect(sent).toHaveLength(1)
    expect((sent[0] as Sent).message).toBe('[Screenshot of "Editor"]\n[Photo from the camera]')
    expect((sent[0] as Sent).images?.map((i) => i.data)).toEqual(['SCR', 'CAM'])
    expect(lastBubble()?.content).toBe('[📷 Editor]\n[📷 Front]')
    expect(lastBubble()?.localImages).toEqual(['data:image/jpeg;base64,SCR', 'data:image/jpeg;base64,CAM'])
  })

  it(':screen and :camera across the round\'s bubbles are unioned — still one send', async () => {
    const { grab, snap } = bindBoth()
    emit('chat:stream', { text: 'first <<<CAPTURE:camera>>>', turnId: 't1' })
    emit('chat:stream', { text: 'then <<<CAPTURE:screen>>>', turnId: 't2' })
    emit('chat:complete')
    await flush()
    expect(grab).toHaveBeenCalledTimes(1)
    expect(snap).toHaveBeenCalledTimes(1)
    expect(sent).toHaveLength(1)
    expect((sent[0] as Sent).images?.map((i) => i.data)).toEqual(['SCR', 'CAM'])
  })

  it('a failed source contributes its fail note; the other\'s frame still goes', async () => {
    bindBoth({ screenFrame: null })
    emit('chat:stream', { text: '<<<CAPTURE>>>', turnId: 't1' })
    emit('chat:complete')
    await flush()
    const msg = sent[0] as Sent
    expect(msg.message.split('\n')[0]).toMatch(/^\[Could not capture "Editor"/)
    expect(msg.message.split('\n')[1]).toBe('[Photo from the camera]')
    expect(msg.images?.map((i) => i.data)).toEqual(['CAM'])
    expect(lastBubble()?.content).toBe(`${en['capture.failNote'].replace('{name}', 'Editor')}\n[📷 Front]`)
    expect(lastBubble()?.localImages).toEqual(['data:image/jpeg;base64,CAM'])
  })

  it('the shared CAPTURE_MARKER (message-list strips with it) covers every variant, nothing else', () => {
    const text = 'a <<<CAPTURE>>> b <<<CAPTURE:screen>>> c <<<CAPTURE:camera>>> d <<<CAPTURE:mic>>>'
    expect([...text.matchAll(CAPTURE_MARKER)].map((m) => m[1] ?? '')).toEqual(['', 'screen', 'camera'])
    expect(text.replace(CAPTURE_MARKER, '')).toBe('a  b  c  d <<<CAPTURE:mic>>>')
  })

  it('asking for an unbound source falls back to what is bound', async () => {
    const snap = vi.fn(async () => 'CAM')
    Object.assign(window, { haloCamera: { snap } })
    useProjectStore.getState().openFolder('/ws/markers-fallback')
    useChatStore.getState().setCameraSource({ id: 'cam1', name: 'Front' })
    useChatStore.getState().addMessage({ id: 'S', role: 'assistant', content: '', streaming: true })
    emit('chat:stream', { text: '<<<CAPTURE:screen>>>', turnId: 't1' })
    emit('chat:complete')
    await flush()
    expect(snap).toHaveBeenCalledTimes(1)
    expect((sent[0] as Sent).images?.map((i) => i.data)).toEqual(['CAM'])
  })
})

describe('chat:complete markers act only for the tab on screen', () => {
  it('waits for the subscribed tab access snapshot, not its default full selector', () => {
    vi.spyOn(wsClient, 'send').mockImplementation(() => {})
    useProjectStore.getState().openFolder('/ws/markers-loading')
    restoreTabs('/ws/markers-loading')
    openTab('sess_loading')
    emit('chat:stream', { sessionId: 'sess_loading', text: '<<<SHOW: self.say("EARLY") >>>', turnId: 'early' })
    emit('chat:complete', { sessionId: 'sess_loading' })
    expect(faceCalls()).toEqual([])

    emit('state:snapshot', { snapshot: { sessionId: 'sess_loading', accessLevel: null, recentMessages: [] } })
    emit('chat:complete', { sessionId: 'sess_loading' })
    expect(faceCalls()).toEqual([])
    emit('chat:stream', { sessionId: 'sess_loading', text: '<<<SHOW: self.say("FULL") >>>', turnId: 'full' })
    emit('chat:complete', { sessionId: 'sess_loading' })
    expect(faceCalls()).toEqual(['self.say("FULL")'])
  })

  it('a background tab takes its round but neither drives the face nor captures', async () => {
    vi.spyOn(wsClient, 'send').mockImplementation(() => {}) // chat-tabs' subscribes
    const grab = vi.fn(async () => 'B64')
    ;(window as unknown as { haloCapture?: unknown }).haloCapture = { grab }
    useProjectStore.getState().openFolder('/ws/markers-bg')
    restoreTabs('/ws/markers-bg')
    openTab('sess_bg')
    useChatStore.getState().setScreenSource({ id: 'win1', name: 'Editor' })
    getLoadedStore('sess_bg')!.getState().addMessage({ id: 'B', role: 'assistant', content: '', streaming: true })
    openTab('sess_front')

    emit('chat:stream', { sessionId: 'sess_bg', text: 'bg <<<SHOW: self.say("BG") >>> <<<CAPTURE>>>', turnId: 't1' })
    emit('chat:complete', { sessionId: 'sess_bg' })
    await flush()

    expect(faceCalls()).toEqual([])
    expect(grab).not.toHaveBeenCalled()
    expect(sent).toEqual([])
    // The round was taken: showing the tab later replays nothing.
    openTab('sess_bg')
    emit('chat:complete', { sessionId: 'sess_bg' })
    expect(faceCalls()).toEqual([])
  })
})
