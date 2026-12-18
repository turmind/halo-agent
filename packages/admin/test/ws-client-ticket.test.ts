import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

class FakeWebSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  static sockets: FakeWebSocket[] = []
  readyState = FakeWebSocket.CONNECTING
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  sent: string[] = []
  constructor(public url: string) { FakeWebSocket.sockets.push(this) }
  open() { this.readyState = FakeWebSocket.OPEN; this.onopen?.() }
  close() { this.readyState = FakeWebSocket.CLOSED; this.onclose?.() }
  send(message: string) { this.sent.push(message) }
  receive(message: unknown) { this.onmessage?.({ data: JSON.stringify(message) }) }
}

let client: typeof import('../src/shared/ws-client')['wsClient']
const fetchMock = vi.fn<typeof fetch>()
let unsubscribe: Array<() => void> = []
const response = (ticket = 'ticket-1', status = 200) => new Response(JSON.stringify({ ticket }), { status })

beforeEach(async () => {
  vi.useFakeTimers()
  vi.resetModules()
  FakeWebSocket.sockets = []
  fetchMock.mockReset().mockResolvedValue(response())
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('WebSocket', FakeWebSocket)
  client = (await import('../src/shared/ws-client')).wsClient
})

afterEach(() => {
  client.disconnect()
  for (const off of unsubscribe) off()
  unsubscribe = []
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('WS ticket acquisition and reconnect', () => {
  it('gets a cookie-authenticated ticket before opening; queues and flushes frames as before', async () => {
    const connected = vi.fn()
    unsubscribe.push(client.on('_connected', connected))
    client.send({ type: 'subscribe', projectId: '/workspace', sessionId: 'root' })
    const connecting = client.connect('wss://public.example/ws')
    expect(FakeWebSocket.sockets).toHaveLength(0)
    await connecting
    expect(fetchMock).toHaveBeenCalledWith('/api/auth/ws-ticket', expect.objectContaining({
      method: 'POST', credentials: 'include', cache: 'no-store', signal: expect.any(AbortSignal),
    }))
    const socket = FakeWebSocket.sockets[0]
    expect(socket.url).toBe('wss://public.example/ws?ticket=ticket-1')
    socket.open()
    expect(client.connected).toBe(true)
    expect(connected).toHaveBeenCalledTimes(1)
    expect(socket.sent.map((s) => JSON.parse(s))).toContainEqual({ type: 'subscribe', projectId: '/workspace', sessionId: 'root' })
  })

  it('fetches a fresh ticket on reconnect and preserves chat ack/resend', async () => {
    fetchMock.mockReset().mockResolvedValueOnce(response('first')).mockResolvedValueOnce(response('second'))
    await client.connect()
    const first = FakeWebSocket.sockets[0]
    first.open()
    client.send({ type: 'chat', projectId: '/workspace', sessionId: 'root', message: 'hello', clientMsgId: 'message-1' })
    first.close()
    await vi.advanceTimersByTimeAsync(1000)
    const second = FakeWebSocket.sockets[1]
    expect(new URL(second.url).searchParams.get('ticket')).toBe('second')
    second.open()
    expect(second.sent.map((s) => JSON.parse(s))).toContainEqual(expect.objectContaining({ clientMsgId: 'message-1' }))
    second.receive({ type: 'chat:ack', clientMsgId: 'message-1' })
    await vi.advanceTimersByTimeAsync(5000)
    expect(client.connected).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('returns to login on ticket 401 without retrying', async () => {
    const expired = vi.fn()
    unsubscribe.push(client.on('_auth_expired', expired))
    fetchMock.mockResolvedValue(response('', 401))
    await client.connect()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(expired).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(FakeWebSocket.sockets).toHaveLength(0)
  })

  it.each(['network', 'http'])('retries transient %s failures with existing backoff', async (kind) => {
    fetchMock.mockReset()
    if (kind === 'network') fetchMock.mockRejectedValueOnce(new Error('offline'))
    else fetchMock.mockResolvedValueOnce(response('', 503))
    fetchMock.mockResolvedValueOnce(response('recovered'))
    await client.connect()
    await vi.advanceTimersByTimeAsync(1000)
    expect(FakeWebSocket.sockets).toHaveLength(1)
    expect(new URL(FakeWebSocket.sockets[0].url).searchParams.get('ticket')).toBe('recovered')
  })

  it('deduplicates ticket requests and ignores a late response after disconnect/reconnect', async () => {
    let finish!: (response: Response) => void
    fetchMock.mockReset().mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
      .mockResolvedValueOnce(response('current'))
    const oldConnect = client.connect()
    await client.connect()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const signal = fetchMock.mock.calls[0][1]!.signal!
    client.disconnect()
    expect(signal.aborted).toBe(true)
    await client.connect()
    finish(response('old'))
    await oldConnect
    expect(FakeWebSocket.sockets).toHaveLength(1)
    expect(new URL(FakeWebSocket.sockets[0].url).searchParams.get('ticket')).toBe('current')
  })

  it('bounds a stalled ticket fetch and retries instead of getting stuck connecting', async () => {
    fetchMock.mockReset().mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(new Error('timeout')))
    })).mockResolvedValueOnce(response('after-timeout'))
    const connecting = client.connect()
    await vi.advanceTimersByTimeAsync(10_000)
    await connecting
    await vi.advanceTimersByTimeAsync(1000)
    expect(FakeWebSocket.sockets).toHaveLength(1)
    expect(new URL(FakeWebSocket.sockets[0].url).searchParams.get('ticket')).toBe('after-timeout')
  })

  it('keeps the auth-check fallback when a ticketed handshake itself fails', async () => {
    const expired = vi.fn()
    unsubscribe.push(client.on('_auth_expired', expired))
    fetchMock.mockReset().mockResolvedValueOnce(response()).mockResolvedValueOnce(response('', 401))
    await client.connect()
    FakeWebSocket.sockets[0].close()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenLastCalledWith('/api/auth/check', { credentials: 'include' })
    expect(expired).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(FakeWebSocket.sockets).toHaveLength(1)
  })
})
