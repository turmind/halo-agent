/**
 * JWT-based password authentication middleware.
 *
 * Credentials live in `~/.halo/secrets/config.yaml`:
 *   - `server.password.value` — scrypt hash (set by `halo setup`)
 *   - `server.jwt_secret.value` — random base64 key signing JWTs
 *
 * Login compares the user's plaintext against the stored hash; on success
 * we issue an HS256 JWT signed with `jwt_secret`. Rotating `jwt_secret`
 * (which `halo setup` does on password change) invalidates every existing
 * cookie atomically.
 */
import { Hono, type Context } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import crypto from 'node:crypto'
import { config } from '../config.js'
import { hashPassword, verifyPassword } from './password-hash.js'
import { updateConfigLeaves } from '../setup-config.js'

// ---------- Config ----------

const TOKEN_MAX_AGE = config.auth.tokenMaxAge
const REFRESH_AFTER = config.auth.refreshAfter
const COOKIE_NAME = 'halo_token'

// ---------- Credential accessors ----------

/** Stored scrypt hash. Empty string means "not set up" — the server should
 *  refuse to start in that state, so by the time this is called we expect
 *  a real value. */
function passwordHash(): string {
  return config.server.password ?? ''
}

/** Plaintext bypass via `HALO_PASSWORD` env. When set, the auth check
 *  short-circuits scrypt and compares plaintext directly. The env is
 *  expected to come from a secret store (k8s secret, docker env, systemd
 *  EnvironmentFile, etc.) so plaintext-in-memory is acceptable. */
function passwordEnvPlaintext(): string | null {
  return config.server.passwordEnvPlaintext
}

function jwtSecret(): Buffer {
  const secret = config.server.jwtSecret ?? ''
  if (!secret) {
    // Hard fail: callers shouldn't reach here. Throw so we crash loud rather
    // than sign with a known/empty key.
    throw new Error('jwt_secret missing — run `halo setup` to initialize')
  }
  return Buffer.from(secret, 'base64')
}

// ---------- JWT helpers (HMAC-SHA256, no deps) ----------

function base64url(data: Buffer | string): string {
  const buf = typeof data === 'string' ? Buffer.from(data) : data
  return buf.toString('base64url')
}

function jwtSign(payload: Record<string, unknown>): string {
  const header = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const body = base64url(JSON.stringify(payload))
  const sig = crypto.createHmac('sha256', jwtSecret()).update(`${header}.${body}`).digest()
  return `${header}.${body}.${base64url(sig)}`
}

function jwtVerify(token: string): Record<string, unknown> | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  const [header, body, sig] = parts
  let secret: Buffer
  try { secret = jwtSecret() } catch { return null }
  const expected = base64url(
    crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest(),
  )
  if (sig !== expected) return null
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString()) as Record<string, unknown>
    if (typeof payload.exp === 'number' && Date.now() / 1000 > payload.exp) return null
    return payload
  } catch {
    return null
  }
}

function createToken(): string {
  const now = Math.floor(Date.now() / 1000)
  return jwtSign({ iat: now, exp: now + TOKEN_MAX_AGE })
}

/** Constant-time string compare. Pads the shorter side to match length so
 *  an attacker can't infer secret length from response timing — short-circuit
 *  on length mismatch leaks that bit. */
function constantTimeEqualString(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf-8')
  const bb = Buffer.from(b, 'utf-8')
  const max = Math.max(ab.length, bb.length)
  const ap = Buffer.alloc(max); ab.copy(ap)
  const bp = Buffer.alloc(max); bb.copy(bp)
  const eq = crypto.timingSafeEqual(ap, bp)
  return eq && ab.length === bb.length
}

function validateToken(token: string | undefined): Record<string, unknown> | null {
  // The live config may be emptied or fail to parse after startup. Missing
  // credentials must deny every cookie gate, never switch auth off.
  if (!token || isAuthDisabled()) return null
  const payload = jwtVerify(token)
  // Scoped tokens (mintScopedToken) travel in URLs and server logs; they must
  // never pass as the admin cookie. isAuthenticated (WS upgrade) shares this.
  if (payload?.scope) return null
  return payload
}

/** Sign a short-lived token that is valid ONLY for `verifyScopedToken(scope)`
 *  — never as the admin cookie (validateToken refuses any `scope` payload).
 *  Used for extension asset URLs, which a sandboxed opaque-origin iframe
 *  fetches without cookies. */
export function mintScopedToken(scope: string, maxAgeSec: number): string {
  const now = Math.floor(Date.now() / 1000)
  return jwtSign({ scope, iat: now, exp: now + maxAgeSec })
}

export function verifyScopedToken(token: string | undefined, scope: string): boolean {
  if (!token) return false
  const payload = jwtVerify(token)
  return payload !== null && payload.scope === scope
}

function shouldRefresh(payload: Record<string, unknown>): boolean {
  const iat = payload.iat as number | undefined
  if (!iat) return true
  return Date.now() / 1000 - iat > REFRESH_AFTER
}

// ---------- Public helpers ----------

/** True when no password is configured at all (system not yet set up).
 *  This state denies authentication, both at startup and after config reload. */
export function isAuthDisabled(): boolean {
  return passwordHash().length === 0 && passwordEnvPlaintext() == null
}

export function isAuthenticated(cookie: string | undefined): boolean {
  return validateToken(cookie) !== null
}

export function getTokenFromCookieHeader(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader) return undefined
  const match = cookieHeader.match(new RegExp(`(?:^|;\\s*)${COOKIE_NAME}=([^;]+)`))
  return match?.[1]
}

/** Proof that the client could read a cookie-authenticated REST response.
 *  Binding to the cookie means a ticket in a proxy log is not a credential. */
function cookieBinding(token: string): string {
  return crypto.createHash('sha256').update(token).digest('base64url')
}

export const verifyAdminWebSocket: import('ws').VerifyClientCallbackAsync = (info, callback) => {
  const fetchSite = info.req.headers['sec-fetch-site']
  // WS metadata is absent in some browsers; the ticket still proves access
  // without comparing Origin to Host (which proxies can rewrite).
  if (fetchSite !== undefined && fetchSite !== 'same-origin') {
    callback(false, 403, 'Cross-origin request denied')
    return
  }
  const token = getTokenFromCookieHeader(info.req.headers.cookie)
  const ticket = new URL(info.req.url ?? '/', 'http://localhost').searchParams.get('ticket')
  const proof = ticket ? jwtVerify(ticket) : null
  if (!token || !isAuthenticated(token) || proof?.scope !== 'admin-ws'
    || typeof proof.exp !== 'number' || proof.exp <= Date.now() / 1000
    || proof.cookie !== cookieBinding(token)) {
    callback(false, 401, 'Unauthorized')
    return
  }
  callback(true)
}

// ---------- Set cookie helper ----------

function setTokenCookie(c: Parameters<typeof setCookie>[0], token: string): void {
  setCookie(c, COOKIE_NAME, token, {
    path: '/',
    // WS upgrade requests carry cookies on the underlying HTTP handshake;
    // the server reads them via the Cookie header, never via JS — so the
    // cookie can stay httpOnly to avoid XSS exfiltration.
    httpOnly: true,
    maxAge: TOKEN_MAX_AGE,
    sameSite: 'Lax',
  })
}

// ---------- Brute-force protection ----------
// Shared 5-strikes-in-15-min counter; see middleware/brute-force.ts.
// We use the 'admin-login' bucket here so this surface's lockouts are
// independent of the web-channel token bucket (different threat models).
import { getClientIp, isLockedOut as _isLockedOut, recordFailure as _recordFailure, clearFailures as _clearFailures } from './brute-force.js'

const ADMIN_LOGIN_BUCKET = 'admin-login'
const isLockedOut = (ip: string) => _isLockedOut(ADMIN_LOGIN_BUCKET, ip)
const recordFailure = (ip: string) => _recordFailure(ADMIN_LOGIN_BUCKET, ip)
const clearFailures = (ip: string) => _clearFailures(ADMIN_LOGIN_BUCKET, ip)

// ---------- Routes ----------

export function createAuthRoutes() {
  const app = new Hono<{ Variables: { adminToken: string } }>()

  // Login
  app.post('/auth/login', async (c) => {
    const ip = getClientIp(c)
    if (isLockedOut(ip)) {
      return c.json({ error: 'Too many attempts, try again later' }, 429)
    }
    // Reserve synchronously, before reading the body OR verifying scrypt:
    // concurrent requests must not all pass the same remaining budget.
    recordFailure(ip)

    const body = await c.req.json<{ password?: unknown } | null>().catch(() => null)
    if (typeof body?.password !== 'string' || !body.password) {
      return c.json({ error: 'Invalid password' }, 401)
    }
    // HALO_PASSWORD env (plaintext) takes precedence over the scrypt hash
    // in config.yaml. This lets ops bypass `halo setup` for ephemeral /
    // container deployments. The hash is still used for the persistent path.
    const envPlain = passwordEnvPlaintext()
    const ok = envPlain != null
      ? constantTimeEqualString(body.password, envPlain)
      : await verifyPassword(body.password, passwordHash())

    if (!ok) {
      return c.json({ error: 'Invalid password' }, 401)
    }

    clearFailures(ip)
    const token = createToken()
    setTokenCookie(c, token)
    return c.json({ ok: true })
  })

  // Check if authenticated. Also carries the HALO_BADGE env (`badge`) —
  // this is the admin's first request (pre-login included), so a dev tab
  // can brand its favicon/title at runtime without a new endpoint or poll.
  app.get('/auth/check', (c) => {
    const token = getCookie(c, COOKIE_NAME)
    const payload = validateToken(token)
    if (payload) {
      if (shouldRefresh(payload)) {
        const newToken = createToken()
        setTokenCookie(c, newToken)
      }
      return c.json({ authenticated: true, badge: config.server.badge, goalModeEnabled: config.goalModeEnabled })
    }
    return c.json({ authenticated: false, badge: config.server.badge }, 401)
  })

  // authMiddleware supplies the effective cookie, including any refresh.
  // Never cache this response: a ticket is scoped to this browser's cookie.
  app.post('/auth/ws-ticket', (c) => {
    c.header('Cache-Control', 'no-store')
    const token = c.get('adminToken')
    if (!token) return c.json({ error: 'Unauthorized' }, 401)
    const now = Math.floor(Date.now() / 1000)
    const ticket = jwtSign({ scope: 'admin-ws', cookie: cookieBinding(token), iat: now, exp: now + 60 })
    return c.json({ ticket })
  })

  // Logout
  app.post('/auth/logout', (c) => {
    setCookie(c, COOKIE_NAME, '', { path: '/', maxAge: 0 })
    return c.json({ ok: true })
  })

  // Change password. NOT in PUBLIC_PATHS — authMiddleware has already
  // validated the JWT cookie by the time this handler runs. Writes the new
  // scrypt hash through the same setup-config writer `halo setup` uses, so
  // the on-disk format stays identical and setup remains compatible.
  //
  // jwt_secret is deliberately left untouched: it's independent of the
  // password, so existing sessions (including the one making this request)
  // stay valid. `halo setup` rotates it for a global re-login; here we don't.
  app.post('/auth/change-password', async (c) => {
    const body = await c.req.json<{ oldPassword?: string; newPassword?: string }>()
      .catch(() => ({} as { oldPassword?: string; newPassword?: string }))
    const oldPassword = typeof body.oldPassword === 'string' ? body.oldPassword : ''
    const newPassword = typeof body.newPassword === 'string' ? body.newPassword : ''

    // HALO_PASSWORD env overrides the stored hash at login (see /auth/login),
    // so rewriting config.yaml while the env is set would change nothing —
    // reject loudly instead of reporting a success that doesn't take effect.
    if (passwordEnvPlaintext() != null) {
      return c.json({ error: 'Password is managed by the HALO_PASSWORD environment variable' }, 400)
    }

    if (!(await verifyPassword(oldPassword, passwordHash()))) {
      return c.json({ error: 'Incorrect current password' }, 401)
    }

    const weak = passwordStrengthError(newPassword)
    if (weak) return c.json({ error: weak }, 400)

    if (newPassword === oldPassword) {
      return c.json({ error: 'New password must differ from the current password' }, 400)
    }

    updateConfigLeaves({ 'server.password': await hashPassword(newPassword) })
    // config.server.password re-reads config.yaml on mtime change, so the
    // new hash is live for the next login without a restart.
    return c.json({ ok: true })
  })

  return app
}

/** Strength rule for change-password: ≥8 chars with at least one letter and
 *  one digit. Client mirrors this for live feedback; this is authoritative.
 *  Returns the rejection reason, or null when acceptable. */
function passwordStrengthError(pw: string): string | null {
  if (pw.length < 8) return 'Password must be at least 8 characters'
  if (!/[A-Za-z]/.test(pw)) return 'Password must contain at least one letter'
  if (!/[0-9]/.test(pw)) return 'Password must contain at least one digit'
  return null
}

// ---------- Middleware ----------

const PUBLIC_PATHS = ['/api/auth/login', '/api/auth/check', '/api/auth/logout', '/api/health', '/api/web/chat', '/api/web/sessions', '/api/web/stop', '/api/web/history', '/api/web/subscribe', '/api/web/file', '/api/show/state', '/api/show/session', '/api/metrics', '/api/notify']

/** Extension asset requests: `/api/extensions/<id>/<version>/<token>/<asset…>`
 *  (≥ 4 segments after /extensions/). They come from the admin's sandboxed
 *  extension iframe; routes/extensions.ts checks the scoped token in the path
 *  instead of the cookie (the iframe started out as an opaque origin whose
 *  subresource fetches carry no cookie — see that file's header). The shape
 *  doesn't overlap list (0 segments), install / token / `:id` (1 segment). */
const EXTENSION_ASSET_PATH = /^\/api\/extensions\/[^/]+\/[^/]+\/[^/]+\/./

export function authMiddleware() {
  return async (c: Context, next: () => Promise<void>) => {
    const path = c.req.path

    if (PUBLIC_PATHS.some((p) => path === p || path.startsWith(p + '?'))) {
      return next()
    }
    if (EXTENSION_ASSET_PATH.test(path)) {
      return next()
    }
    // This exact subtree owns cookie OR session-bearer validation. Do not
    // delegate /extensions (assets/settings) or any other API to that key.
    if (/^\/api\/ext\/[a-z0-9][a-z0-9_-]{0,63}(?:\/|$)/.test(path)) return next()

    let token = getCookie(c, COOKIE_NAME)
    const payload = validateToken(token)

    if (!payload) {
      if (!path.startsWith('/api/')) {
        return next()
      }
      return c.json({ error: 'Unauthorized' }, 401)
    }

    // Lax cookies still ride same-site cross-origin requests (e.g. another
    // localhost port). Missing metadata stays allowed for proxy compatibility;
    // Origin/Host is not a reliable fallback behind Host-rewriting proxies.
    const fetchSite = c.req.header('sec-fetch-site')
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)
      && fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
      return c.json({ error: 'Cross-origin request denied' }, 403)
    }

    if (shouldRefresh(payload)) {
      token = createToken()
      setTokenCookie(c, token)
    }
    c.set('adminToken', token)

    return next()
  }
}
