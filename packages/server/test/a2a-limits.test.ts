import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import http from 'node:http'
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { Hono } from 'hono'
import { policyRequest, policyGetBuffer } from '../src/a2a/http.js'
import { createA2ARoutes } from '../src/a2a/routes.js'
import type { A2AStrategies } from '../src/a2a/exposure.js'
import type { SessionManagerRegistry } from '../src/agents/session-manager-registry.js'

/**
 * A2A size / time limits that must hold against a slow or oversized peer:
 *  - egress (http.ts): `timeoutMs` is an absolute deadline, not an idle timer —
 *    a webhook trickling bytes can't hold a push sender slot past it.
 *  - inbound JSON-RPC (routes.ts): the 16 MB body cap is enforced while the
 *    body streams in, before it is buffered.
 */

describe('egress: absolute request deadline', () => {
  let server: http.Server
  let base = ''
  beforeAll(async () => {
    mkdirSync(join(homedir(), '.halo', 'secrets'), { recursive: true })
    writeFileSync(join(homedir(), '.halo', 'secrets', 'settings.yaml'), 'general:\n  a2a:\n    url_allowlist: 127.0.0.0/8\n')
    server = http.createServer((req, res) => {
      req.resume()
      if (req.url === '/fast') { res.writeHead(200); res.end('ok'); return }
      // A byte every 100 ms: never idle long enough for a socket idle timer.
      res.writeHead(200)
      const t = setInterval(() => res.write('x'), 100)
      res.on('close', () => clearInterval(t))
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterAll(async () => {
    rmSync(join(homedir(), '.halo', 'secrets', 'settings.yaml'), { force: true })
    server.closeAllConnections()
    await new Promise<void>((r) => server.close(() => r()))
  })

  it('a trickling POST (push webhook path) fails at timeoutMs', async () => {
    const t0 = Date.now()
    await expect(policyRequest(`${base}/slow`, { method: 'POST', body: '{}', timeoutMs: 500 })).rejects.toThrow(/timeout after 500ms/)
    expect(Date.now() - t0).toBeLessThan(2000)
  })

  it('a trickling GET (inbound image url path) fails at timeoutMs', async () => {
    await expect(policyGetBuffer(`${base}/slow`, { timeoutMs: 400, maxBytes: 1024 * 1024 })).rejects.toThrow(/timeout after 400ms/)
  })

  it('a prompt answer still resolves', async () => {
    const res = await policyRequest(`${base}/fast`, { method: 'POST', body: '{}', timeoutMs: 500 })
    expect(res).toMatchObject({ status: 200, body: 'ok' })
  })
})

describe('inbound JSON-RPC: body cap while streaming', () => {
  const MAX = 16 * 1024 * 1024
  let app: Hono
  let server: http.Server
  let port = 0
  beforeEach(async () => {
    const strategies: A2AStrategies = {
      authenticate: () => ({ ok: true, caller: { accountId: 'acc', label: 'acc', accessLevel: 'full' }, workspace: '/w' }),
      interfaceUrl: () => 'http://h/a2a/x/',
    }
    // A request that passes the cap reaches the method table; this one fails
    // there (no such method) without needing a SessionManager.
    const registry = { getOrCreate: () => ({}) } as unknown as SessionManagerRegistry
    app = new Hono()
    app.route('/a2a', createA2ARoutes({ registry, strategies, ownsRuntimes: true }))
    const { getRequestListener } = await import('@hono/node-server')
    server = http.createServer(getRequestListener(app.fetch))
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    port = (server.address() as AddressInfo).port
  })
  afterEach(async () => {
    server.closeAllConnections()
    await new Promise<void>((r) => server.close(() => r()))
  })

  const post = (headers: Record<string, string>, write: (req: http.ClientRequest) => void) =>
    new Promise<{ status: number; body: string; sent: number }>((resolve, reject) => {
      let sent = 0
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/a2a/x', headers: { 'content-type': 'application/json', 'a2a-version': '1.0', ...headers } }, (res) => {
        let body = ''
        res.on('data', (c) => { body += c })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body, sent }))
      })
      req.on('error', reject)
      const orig = req.write.bind(req) as (c: string | Buffer) => boolean
      ;(req as unknown as { write: (c: string | Buffer) => boolean }).write = (c) => { sent += c.length; return orig(c) }
      write(req)
    })

  it('a Content-Length over 16 MB is refused unread', async () => {
    const res = await post({ 'content-length': String(MAX + 1) }, (req) => { req.write('{'); setTimeout(() => req.destroy(), 1000) })
    expect(JSON.parse(res.body)).toMatchObject({ error: { code: -32600, message: 'request too large' } })
    expect(res.sent).toBe(1)
  })

  it('a chunked body is cut off once it passes 16 MB', async () => {
    const chunk = Buffer.alloc(1024 * 1024, 0x20)
    const res = await post({ 'transfer-encoding': 'chunked' }, (req) => {
      let n = 0
      const pump = () => {
        while (n < 40) {
          n++
          if (!req.write(chunk)) { req.once('drain', pump); return }
        }
        req.end()
      }
      req.on('response', () => { n = 40 })
      pump()
    })
    expect(JSON.parse(res.body)).toMatchObject({ error: { code: -32600, message: 'request too large' } })
  })

  it('a body under the cap is still parsed as JSON-RPC', async () => {
    const res = await app.request('/a2a/x', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'NoSuchMethod', params: { pad: 'x'.repeat(1024 * 1024) } }),
    })
    expect(await res.json()).toMatchObject({ id: 7, error: { code: -32601 } })
  })

  it('a chunked body under the cap is parsed too', async () => {
    const res = await post({ 'transfer-encoding': 'chunked' }, (req) => {
      req.write('{"jsonrpc":"2.0","id":8,')
      req.end('"method":"NoSuchMethod"}')
    })
    expect(JSON.parse(res.body)).toMatchObject({ id: 8, error: { code: -32601 } })
  })
})
