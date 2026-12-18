import { Hono, type Context } from 'hono'
import { streamSSE } from 'hono/streaming'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { imageMimeFromExt } from '@turmind/halo-core'
import type { ChannelDb } from '../db/channel-db.js'
import { canAddressSession, sseData, type WebChannel } from '../channels/web/handler.js'
import {
  deleteAccount, getAccount, insertAccount, listAccounts, updateAccount,
} from '../channels/web/accounts.js'
import type { WebAccount } from '../channels/web/types.js'
import { ACCOUNT_ACCESS_LEVELS } from '../channels/shared/accounts.js'
import { accountBodyError, accountListFields, accountPatchFromBody, type AccountPatchBody } from './channel-accounts.js'
import { resolveTokenAuth, tokenAuthJsonError } from '../middleware/web-token.js'
import { isHiddenHostPath, isHiddenWorkspacePath } from '../tools/sandbox.js'
import { isSafeIdSegment } from './workspace-path.js'

/** A proxy in front of halo (CloudFront, nginx) cuts an SSE response that
 *  stays silent past its idle timeout — and a long tool call emits nothing.
 *  An SSE comment line keeps bytes flowing; every SSE parser skips it. */
const SSE_KEEPALIVE_MS = 15_000

/** Pipe `chunks` into an SSE response with a keepalive comment every
 *  SSE_KEEPALIVE_MS; the timer dies with the stream. A throw out of `chunks`
 *  (e.g. sendUserMessage on a session whose 1.x conversion failed) ends the
 *  stream with an `error` event — the channel's own shape — instead of a bare
 *  close the client can't tell from a finished reply. */
function streamWithKeepalive(c: Context, chunks: () => AsyncGenerator<string, void, unknown>): Response {
  return streamSSE(c, async (stream) => {
    const timer = setInterval(() => { void stream.write(': keepalive\n\n') }, SSE_KEEPALIVE_MS)
    try {
      for await (const chunk of chunks()) {
        await stream.write(chunk)
      }
    } catch (err) {
      console.error('[WebChannel] SSE stream failed:', err)
      if (!c.req.raw.signal.aborted) {
        await stream.write(sseData({ type: 'error', error: err instanceof Error ? err.message : String(err) }))
      }
    } finally {
      clearInterval(timer)
    }
  })
}

/** An epoch-ms query param (`cursor`, `since`): absent or empty → undefined,
 *  digits only → the number, anything else (`0x10`, `1e3`, `-1`) → null. */
function epochParam(raw: string | undefined): number | undefined | null {
  if (raw === undefined || raw === '') return undefined
  return /^\d+$/.test(raw) ? Number(raw) : null
}

export function createWebRoutes(deps: { db: ChannelDb; channel: WebChannel }) {
  const { db, channel } = deps
  const app = new Hono()

  // ── Admin CRUD (protected by auth middleware on /api/*) ──

  app.get('/web/accounts', (c) => {
    const accounts = listAccounts(db).map((acc) => ({
      ...accountListFields(acc),
      token: acc.token,
    }))
    return c.json({ accounts })
  })

  app.post('/web/accounts', async (c) => {
    const body = await c.req.json().catch(() => ({})) as {
      workspacePath?: string
      label?: string
      accessLevel?: 'full' | 'workspace' | 'readonly' | 'observer'
      language?: string
    }
    if (!body.workspacePath) return c.json({ error: 'workspacePath required' }, 400)
    // Web is the one channel where `observer` is legal — halo-city / metrics
    // tokens are minted here.
    const bodyError = accountBodyError(body, ACCOUNT_ACCESS_LEVELS)
    if (bodyError) return c.json({ error: bodyError }, 400)

    const accountId = crypto.randomUUID().slice(0, 8)
    const token = crypto.randomBytes(24).toString('base64url')

    insertAccount(db, {
      accountId,
      token,
      workspacePath: body.workspacePath,
      label: body.label,
      accessLevel: body.accessLevel,
      language: body.language,
    })

    return c.json({ accountId, token, workspacePath: body.workspacePath })
  })

  app.patch('/web/accounts/:id', async (c) => {
    const id = c.req.param('id')
    const existing = getAccount(db, id)
    if (!existing) return c.json({ error: 'not found' }, 404)
    const body = await c.req.json().catch(() => ({})) as AccountPatchBody
    const bodyError = accountBodyError(body, ACCOUNT_ACCESS_LEVELS)
    if (bodyError) return c.json({ error: bodyError }, 400)
    updateAccount(db, id, accountPatchFromBody(body))
    return c.json({ ok: true })
  })

  app.delete('/web/accounts/:id', async (c) => {
    const id = c.req.param('id')
    deleteAccount(db, id)
    return c.json({ ok: true })
  })

  // ── Public endpoints (token-authenticated, no cookie auth) ──

  // Optional per-request overrides — used by external integrations (ACP
  // adapter, future server-to-server callers) so a single token can drive
  // multiple workspaces / sessions concurrently. A plain browser client doesn't
  // pass these and continues to use the account-level defaults.
  //
  // `workspace` override is only honored for full-access tokens (gate is
  // inside web/handler.ts). `sessionId` opts a request out of the
  // account's "active session" pointer entirely.
  function readOverrides(c: Context) {
    const ws = c.req.query('workspace') || c.req.header('x-workspace')
    const sid = c.req.query('sessionId') || c.req.header('x-session-id')
    const ag = c.req.query('agentId') || c.req.header('x-agent-id')
    const opts: { workspace?: string; sessionId?: string; agentId?: string } = {}
    if (ws) opts.workspace = ws
    if (sid) opts.sessionId = sid
    if (ag) opts.agentId = ag
    return opts
  }

  /**
   * Authenticate a token-bearing public web request. Wraps the shared
   * `resolveTokenAuth` (token parsing + account lookup + brute-force
   * bookkeeping — see middleware/web-token.ts) into this surface's JSON
   * error shape. Every public token route (chat / sessions / stop /
   * history / subscribe / file) goes through it so the lockout state is consistent
   * across them.
   */
  function authToken(c: Context): { ok: true; token: string; account: WebAccount } | { ok: false; response: Response } {
    const auth = resolveTokenAuth(c, db)
    if (!auth.ok) return { ok: false, response: tokenAuthJsonError(c, auth.reason) }
    return auth
  }

  /** 400 when the `sessionId` override isn't a safe id segment, 403 when a
   *  non-full token names a session outside its own prefix (see
   *  canAddressSession); null = allowed. Runs before the channel call so
   *  chat/subscribe can refuse with a status instead of an SSE error event.
   *
   *  The shape check comes first: an unknown id is created verbatim and its
   *  leaf segment becomes the session file name (session-store fileSegment →
   *  path.join), so `web_<acct>_/../../x` passes the prefix gate and writes
   *  outside the sessions dir. */
  function sessionOverrideError(c: Context, account: WebAccount, sessionId: string | undefined): Response | null {
    if (!sessionId) return null
    if (!isSafeIdSegment(sessionId)) return c.json({ error: 'Invalid session id' }, 400)
    if (!canAddressSession(account, sessionId)) {
      return c.json({ error: 'session not owned by this token' }, 403)
    }
    return null
  }

  app.post('/web/chat', async (c) => {
    const auth = authToken(c)
    if (!auth.ok) return auth.response
    const { token } = auth

    const body = await c.req.json().catch(() => ({})) as {
      message?: string
      images?: Array<{ data: string; mimeType: string }>
      workspace?: string
      sessionId?: string
      agentId?: string
    }
    if (!body.message && (!body.images || body.images.length === 0)) {
      return c.json({ error: 'message or images required' }, 400)
    }

    // Body overrides query/header — POST is the natural place to put
    // them, headers are a fallback for callers that prefer them.
    const headerOpts = readOverrides(c)
    const opts = {
      workspace: body.workspace ?? headerOpts.workspace,
      sessionId: body.sessionId ?? headerOpts.sessionId,
      agentId: body.agentId ?? headerOpts.agentId,
    }
    const denied = sessionOverrideError(c, auth.account, opts.sessionId)
    if (denied) return denied
    return streamWithKeepalive(c, () => channel.handleMessage(token, body.message ?? '', body.images, opts, c.req.raw.signal))
  })

  // Mints a root session in the token's own namespace and returns its id.
  // The ACP adapter calls this from `session/new` (see handler
  // `createSession`). No `sessionId` override here by definition.
  app.post('/web/sessions', async (c) => {
    const auth = authToken(c)
    if (!auth.ok) return auth.response

    const body = await c.req.json().catch(() => ({})) as { workspace?: string; agentId?: string }
    const headerOpts = readOverrides(c)
    const result = await channel.createSession(auth.token, {
      workspace: body.workspace ?? headerOpts.workspace,
      agentId: body.agentId ?? headerOpts.agentId,
    })
    if (!result.ok) return c.json({ error: result.error }, 403)
    return c.json({ sessionId: result.sessionId })
  })

  // One page of the token's own root sessions, newest first — backs ACP
  // `session/list` (see handler `listSessions`). `cursor` = the previous
  // page's `nextCursor`.
  app.get('/web/sessions', (c) => {
    const auth = authToken(c)
    if (!auth.ok) return auth.response

    const cursor = epochParam(c.req.query('cursor'))
    if (cursor === null) return c.json({ error: 'Invalid cursor' }, 400)
    const result = channel.listSessions(auth.token, { workspace: readOverrides(c).workspace, cursor })
    if (!result.ok) return c.json({ error: result.error }, 403)
    return c.json({ workspace: result.workspace, sessions: result.sessions, nextCursor: result.nextCursor })
  })

  app.post('/web/stop', async (c) => {
    const auth = authToken(c)
    if (!auth.ok) return auth.response

    const opts = readOverrides(c)
    const denied = sessionOverrideError(c, auth.account, opts.sessionId)
    if (denied) return denied
    const stopped = await channel.handleStop(auth.token, opts)
    return c.json({ stopped })
  })

  app.get('/web/history', (c) => {
    const auth = authToken(c)
    if (!auth.ok) return auth.response

    const overrides = readOverrides(c)
    const denied = sessionOverrideError(c, auth.account, overrides.sessionId)
    if (denied) return denied
    const since = epochParam(c.req.query('since'))
    if (since === null) return c.json({ error: 'Invalid since' }, 400)
    const result = channel.getHistory(auth.token, { ...overrides, since })
    if (!result) {
      // When the caller asked for a specific sessionId and we got null
      // back, treat as 404 (the session doesn't exist in this workspace
      // for this token). Without this distinction, ACP `session/load`
      // can't tell "no such session" from "exists but empty".
      if (overrides.sessionId) return c.json({ error: 'session not found' }, 404)
      return c.json({ messages: [], sessionId: null, running: false })
    }
    return c.json(result)
  })

  app.get('/web/subscribe', async (c) => {
    const auth = authToken(c)
    if (!auth.ok) return auth.response

    const abortController = new AbortController()
    c.req.raw.signal.addEventListener('abort', () => abortController.abort())

    const opts = readOverrides(c)
    const denied = sessionOverrideError(c, auth.account, opts.sessionId)
    if (denied) return denied
    return streamWithKeepalive(c, () => channel.subscribe(auth.token, abortController.signal, opts))
  })

  app.get('/web/file', async (c) => {
    const auth = authToken(c)
    if (!auth.ok) return auth.response
    const account = auth.account

    const filePath = c.req.query('path')
    if (!filePath) return c.json({ error: 'path required' }, 400)

    const path = await import('node:path')
    const resolved = path.default.resolve(account.workspacePath, filePath)

    // Prevent path traversal outside workspace. Match on a path-segment
    // boundary, not a raw string prefix — otherwise a sibling dir whose name
    // starts with the workspace name (e.g. `/ws-secret` vs `/ws`) passes
    // startsWith and escapes the sandbox.
    const root = path.default.resolve(account.workspacePath)
    if (resolved !== root && !resolved.startsWith(root + path.default.sep)) {
      return c.json({ error: 'path traversal not allowed' }, 403)
    }

    // The lexical check above doesn't follow symlinks — a link inside the
    // workspace pointing outside (ws/escape -> /etc) passes startsWith yet
    // readFileSync reads out of bounds. Resolve symlinks and re-check against
    // the realpath'd root (same pattern as halo-city.ts / assertPathAllowed).
    let real: string
    let realRoot: string
    try {
      real = fs.realpathSync(resolved)
      realRoot = fs.realpathSync(root)
    } catch {
      // ENOENT — target (or root) doesn't exist.
      return c.json({ error: 'file not found' }, 404)
    }
    if (real !== realRoot && !real.startsWith(realRoot + path.default.sep)) {
      return c.json({ error: 'path traversal not allowed' }, 403)
    }
    // Workspace runtime state (.halo/sessions, halo.db, logs, evo) is hidden
    // for EVERY access level — same table the tool sandbox enforces
    // (isHiddenWorkspacePath). Without it any token on this workspace could
    // read other users' transcripts via ?path=.halo/sessions/<agent>/<sid>.json.
    if (isHiddenWorkspacePath(real, realRoot) || isHiddenHostPath(real)) {
      return c.json({ error: 'path is not accessible' }, 403)
    }

    const stat = fs.statSync(real)
    if (stat.isDirectory()) return c.json({ error: 'cannot serve directory' }, 400)

    const ext = path.default.extname(real).toLowerCase()
    // Images come from core's shared table (so a new format lands here too);
    // this route additionally serves the handful of non-image types the web
    // chat renders inline.
    const nonImageMimes: Record<string, string> = {
      '.mp4': 'video/mp4', '.webm': 'video/webm',
      '.pdf': 'application/pdf', '.txt': 'text/plain',
    }
    const contentType = imageMimeFromExt(ext) || nonImageMimes[ext] || 'application/octet-stream'
    const fileName = path.default.basename(resolved)
    const data = fs.readFileSync(real)

    c.header('content-type', contentType)
    c.header('content-disposition', `inline; filename="${fileName}"`)
    // A top-level SVG must not execute with the admin origin's authority.
    // Keep same-origin resource loading, including behind cookie-auth proxies.
    if (contentType === 'image/svg+xml') {
      c.header('content-security-policy', "sandbox allow-same-origin; script-src 'none'")
      c.header('x-content-type-options', 'nosniff')
    }
    return c.body(data)
  })

  return app
}
