import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { Hono } from 'hono'
import { WebSocket, WebSocketServer } from 'ws'

let home: string
let configPath: string
let savedConfig: string
let mtime = Date.now()
let auth: typeof import('../src/middleware/auth.js')
let bruteForce: typeof import('../src/middleware/brute-force.js')
let app: Hono
let cookie: string
let socketServer: WebSocketServer
let server: http.Server
let wsUrl: string
const password = 'testpass1'
const originalHome = process.env.HOME
const originalPassword = process.env.HALO_PASSWORD

function writeConfig(content: string) {
  fs.writeFileSync(configPath, content)
  mtime += 1000
  fs.utimesSync(configPath, mtime / 1000, mtime / 1000)
}

function login(body: unknown = { password }) {
  return app.request('/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
}

async function ticket(withCookie = cookie, headers: Record<string, string> = {}) {
  const response = await app.request('/api/auth/ws-ticket', {
    method: 'POST', headers: { Cookie: withCookie, ...headers },
  })
  return { response, body: await response.json() as { ticket?: string } }
}

function handshake(proof?: string, headers: Record<string, string> = { Cookie: cookie }): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsUrl}${proof ? `?ticket=${encodeURIComponent(proof)}` : ''}`, { headers })
    ws.on('error', reject)
    ws.once('open', () => { ws.close(); resolve(101) })
    ws.once('unexpected-response', (_req, res) => {
      res.resume()
      ws.on('error', () => {})
      ws.close()
      resolve(res.statusCode!)
    })
  })
}

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'halo-auth-boundaries-'))
  process.env.HOME = home
  delete process.env.HALO_PASSWORD
  const hash = await import('../src/middleware/password-hash.js')
  const setup = await import('../src/setup-config.js')
  setup.updateConfigLeaves({
    'server.password': await hash.hashPassword(password),
    'server.jwt_secret': hash.generateJwtSecret(),
  })
  configPath = path.join(home, '.halo/secrets/config.yaml')
  savedConfig = fs.readFileSync(configPath, 'utf8')
  auth = await import('../src/middleware/auth.js')
  bruteForce = await import('../src/middleware/brute-force.js')
  app = new Hono()
  app.use('/api/*', auth.authMiddleware())
  app.route('/api', auth.createAuthRoutes())
  app.all('/api/protected', (c) => c.json({ ok: true }))
  // These paths own non-cookie auth; metadata must not intercept them.
  app.post('/api/web/chat', (c) => c.json({ tokenRoute: true }))
  app.post('/api/ext/viewer/rpc', (c) => c.json({ bearerRoute: true }))
  const response = await login()
  expect(response.status).toBe(200)
  cookie = response.headers.get('set-cookie')!.split(';')[0]
  server = http.createServer()
  socketServer = new WebSocketServer({ server, path: '/ws', verifyClient: auth.verifyAdminWebSocket })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  wsUrl = `ws://127.0.0.1:${(server.address() as { port: number }).port}/ws`
})

beforeEach(() => {
  writeConfig(savedConfig)
  bruteForce.clearFailures('admin-login', 'unknown')
  delete process.env.HALO_PASSWORD
})

afterEach(() => vi.useRealTimers())

afterAll(async () => {
  for (const ws of socketServer.clients) ws.terminate()
  await new Promise<void>((resolve) => socketServer.close(() => resolve()))
  await new Promise<void>((resolve) => server.close(() => resolve()))
  fs.rmSync(home, { recursive: true, force: true })
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalPassword === undefined) delete process.env.HALO_PASSWORD
  else process.env.HALO_PASSWORD = originalPassword
})

describe('runtime credential loss fails closed', () => {
  it.each(['empty', 'invalid YAML', 'missing', 'blank password'])('%s config denies cookie gates until repaired', async (kind) => {
    const { body } = await ticket()
    if (kind === 'missing') fs.unlinkSync(configPath)
    else if (kind === 'blank password') writeConfig('server:\n  password:\n    value: ""\n')
    else writeConfig(kind === 'empty' ? '' : 'server: [\n')
    expect(auth.isAuthDisabled()).toBe(true)
    expect(auth.isAuthenticated(undefined)).toBe(false)
    expect(auth.isAuthenticated('invalid')).toBe(false)
    expect(auth.isAuthenticated(auth.getTokenFromCookieHeader(cookie))).toBe(false)
    expect((await app.request('/api/protected', { headers: { Cookie: cookie } })).status).toBe(401)
    expect((await app.request('/api/auth/check', { headers: { Cookie: cookie } })).status).toBe(401)
    expect((await ticket()).response.status).toBe(401)
    expect(await handshake(body.ticket)).toBe(401)
    expect((await login()).status).toBe(401)
    writeConfig(savedConfig)
    expect(auth.isAuthenticated(auth.getTokenFromCookieHeader(cookie))).toBe(true)
  })

  it('preserves HALO_PASSWORD login without a stored hash, but still requires a cookie', async () => {
    writeConfig('')
    process.env.HALO_PASSWORD = password
    expect(auth.isAuthDisabled()).toBe(false)
    expect(auth.isAuthenticated(undefined)).toBe(false)
    expect((await login()).status).toBe(200)
    expect(auth.isAuthenticated(auth.getTokenFromCookieHeader(cookie))).toBe(true)
  })
})

describe('concurrent login budget', () => {
  it.each(['scrypt', 'environment'])('reserves all five attempts before awaits (%s)', async (mode) => {
    if (mode === 'environment') process.env.HALO_PASSWORD = password
    const statuses = await Promise.all(Array.from({ length: 20 }, async () => (await login({ password: 'wrong' })).status))
    expect(statuses.filter((s) => s === 401)).toHaveLength(5)
    expect(statuses.filter((s) => s === 429)).toHaveLength(15)
    expect((await login()).status).toBe(429)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 15 * 60_000 + 1)
    expect((await login()).status).toBe(200)
  })

  it('reserves slots even while request bodies are still arriving', async () => {
    const bodies: ReadableStreamDefaultController<Uint8Array>[] = []
    const pending = Array.from({ length: 5 }, () => app.request(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: new ReadableStream<Uint8Array>({ start(controller) { bodies.push(controller) } }),
      duplex: 'half',
    } as RequestInit)))
    try {
      expect((await login({ password: 'wrong' })).status).toBe(429)
    } finally {
      for (const body of bodies) {
        body.enqueue(new TextEncoder().encode('{"password":"wrong"}'))
        body.close()
      }
      expect((await Promise.all(pending)).map((res) => res.status)).toEqual([401, 401, 401, 401, 401])
    }
  })

  it('counts malformed attempts once and clears the budget on successful login', async () => {
    for (const body of [null, {}, { password: 123 }, { password: false }]) {
      expect((await login(body)).status).toBe(401)
    }
    expect((await login()).status).toBe(200)
    for (let i = 0; i < 5; i++) expect((await login({})).status).toBe(401)
    expect((await login({})).status).toBe(429)
  })
})

describe('cookie mutation provenance', () => {
  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('%s rejects same-site and cross-site metadata even for plain text JSON', async (method) => {
    for (const site of ['same-site', 'cross-site', 'unexpected', '']) {
      const response = await app.request('/api/protected', {
        method, headers: { Cookie: cookie, 'Sec-Fetch-Site': site, 'Content-Type': 'text/plain' }, body: '{}',
      })
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ error: 'Cross-origin request denied' })
    }
  })

  it.each(['same-origin', 'none', undefined])('allows %s metadata without an Origin/Host comparison', async (site) => {
    const headers: Record<string, string> = { Cookie: cookie, Origin: 'https://public.example', Host: 'internal:9527' }
    if (site !== undefined) headers['Sec-Fetch-Site'] = site
    expect((await app.request('/api/protected', { method: 'POST', headers })).status).toBe(200)
  })

  it.each(['GET', 'HEAD', 'OPTIONS'])('preserves safe method %s', async (method) => {
    expect((await app.request('/api/protected', {
      method, headers: { Cookie: cookie, 'Sec-Fetch-Site': 'same-site' },
    })).status).toBe(200)
  })

  it('leaves web-token and extension bearer validation to their routes', async () => {
    for (const route of ['/api/web/chat', '/api/ext/viewer/rpc']) {
      expect((await app.request(route, {
        method: 'POST', headers: { 'Sec-Fetch-Site': 'cross-site', 'x-token': 'token', Authorization: 'Bearer token' },
      })).status).toBe(200)
    }
  })
})

describe('admin WS ticket', () => {
  it('requires cookie plus ticket; permits missing metadata and rewritten proxy hosts', async () => {
    const { response, body } = await ticket(cookie, { 'Sec-Fetch-Site': 'same-origin' })
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await handshake()).toBe(401)
    expect(await handshake(body.ticket, {})).toBe(401)
    expect(await handshake(body.ticket, { Cookie: cookie, Origin: 'https://public.example', Host: 'internal:9527' })).toBe(101)
    expect(await handshake(body.ticket, { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' })).toBe(101)
    expect(auth.isAuthenticated(body.ticket)).toBe(false)
  })

  it('rejects contrary metadata on issuance and upgrade', async () => {
    const { body } = await ticket()
    for (const site of ['same-site', 'cross-site']) {
      expect((await ticket(cookie, { 'Sec-Fetch-Site': site })).response.status).toBe(403)
      expect(await handshake(body.ticket, { Cookie: cookie, 'Sec-Fetch-Site': site })).toBe(403)
    }
    expect(await handshake(body.ticket, { Cookie: cookie, 'Sec-Fetch-Site': 'none' })).toBe(403)
    expect((await ticket('')).response.status).toBe(401)
  })

  it('rejects tampering, wrong scope, expired tickets, and another valid cookie', async () => {
    const { body } = await ticket()
    expect(await handshake(body.ticket + 'changed')).toBe(401)
    expect(await handshake(auth.mintScopedToken('ext', 60))).toBe(401)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 2000)
    const otherCookie = (await login()).headers.get('set-cookie')!.split(';')[0]
    expect(await handshake(body.ticket, { Cookie: otherCookie })).toBe(401)
    vi.setSystemTime(Date.now() + 60_000)
    expect(await handshake(body.ticket)).toBe(401)
    expect(await handshake((await ticket()).body.ticket)).toBe(101)
  })

  it('binds to the refreshed cookie, not the stale incoming one', async () => {
    const { config } = await import('../src/config.js')
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + (config.auth.refreshAfter + 1) * 1000)
    const { response, body } = await ticket()
    const refreshed = response.headers.get('set-cookie')!.split(';')[0]
    expect(refreshed).not.toBe(cookie)
    expect(await handshake(body.ticket, { Cookie: refreshed })).toBe(101)
    expect(await handshake(body.ticket)).toBe(401)
  })
})
