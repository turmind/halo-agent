import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { WebSocketServer } from 'ws'
import path from 'node:path'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))


import { createFileRoutes } from './routes/files.js'
import { createDataPreviewRoutes } from './routes/data-preview.js'
import { createGitRoutes } from './routes/git.js'
import { createAgentConfigRoutes } from './routes/agent-configs.js'
import { createSkillRoutes } from './routes/skills.js'
import { createSettingsRoutes, onSettingsChange } from './routes/settings.js'
import { createEvolutionRoutes } from './routes/evolution.js'
import { createSessionRoutes } from './routes/sessions.js'
import { createSessionArchiveRoutes } from './routes/session-archive.js'
import { createShowRoutes } from './routes/halo-city.js'
import { createMetricsRoutes } from './routes/metrics.js'
import { createCommandRoutes } from './routes/commands.js'
import { createTranscribeProxy, TRANSCRIBE_PATH } from './routes/transcribe-ws.js'
import { createExtBackendRoutes, createExtBackendUpgrade, EXT_BACKEND_PREFIX } from './routes/ext-backend.js'
import { extensionBackends } from './extensions/backend.js'
import { createExtensionNotices } from './extensions/notices.js'
import { getExtension } from './extensions/registry.js'
import { extensionSessionAccess } from './extensions/session-access.js'
import { createJupyterChannels, createJupyterRoutes, JUPYTER_CHANNELS_PATH } from './routes/jupyter.js'
import { createJupyterManager } from './jupyter/manager.js'
import { createUpgradeRouter, type UpgradeHandler } from './ws/upgrade-router.js'
import { commandRegistry } from './commands/index.js'
import { DISPATCH_COMMANDS } from './channels/shared/commands.js'
import { setupWebSocketHandler } from './ws/handler.js'
import { broadcastToWorkspace, setBroadcastWss } from './ws/broadcast.js'
import { SessionManagerRegistry } from './agents/session-manager-registry.js'
import { claimWorkspaceRuntime, releaseWorkspaceRuntime } from './agents/workspace-runtime-lock.js'
import { setRelayRegistry } from './agents/relay.js'
import { createChannelDb, setChannelDb } from './db/channel-db.js'
import { createNodeHub, setNodeHub } from './nodes/hub.js'
import { createNodeRoutes } from './nodes/routes.js'
import { NODE_WS_PATH } from './nodes/protocol.js'
import { createCronDb, setCronDb } from './db/cron-db.js'
import { createRunsDb, setRunsDb, listRunningWorkspaces } from './db/runs-db.js'
import { createA2ADb, setA2ADb } from './db/a2a-db.js'
import { createA2ARoutes } from './a2a/routes.js'
import { createA2APushRoutes, reconcileOpenDispatches, setA2AOutboundRegistry } from './a2a/outbound.js'
import { startPushSender, stopPushSender } from './a2a/push.js'
import { createAgentCoreA2A, type WorkspaceLease } from './a2a/agentcore.js'
import { FRONT_URL_ENV, postToFront } from './a2a/agentcore-notify.js'
import { startCronDaemon, stopCronDaemon, setCronSessionRegistry } from './cron/runner.js'
import { createCronRoutes } from './routes/cron.js'
import { createCronHookRoutes } from './routes/cron-hooks.js'
import { createNotifyRoutes } from './routes/notify.js'
import { initLocalNotify, writeNotifyTokenFile } from './local-notify.js'
import { createExtensionRoutes } from './routes/extensions.js'
import { createUpdateRoutes } from './routes/updates.js'
import { start as startExtensionsWatcher, stop as stopExtensionsWatcher } from './extensions/watcher.js'
import { start as startModelsWatcher, stop as stopModelsWatcher } from './models/watcher.js'
import { createEvoDb, setEvoDb } from './db/evo-db.js'
import { setEvoSpawner, startEvoTicker, stopEvoTicker } from './evolution/ticker.js'
import { startArchiveDaemon, stopArchiveDaemon } from './evolution/archive.js'
import { realEvoSpawner } from './evolution/spawn.js'
import { setEvoSessionRegistry } from './evolution/notify.js'
import { bootChannels, shutdownChannels } from './channels/registry.js'
import { defaultChannelDescriptors } from './channels/descriptors.js'
import { createAuthRoutes, authMiddleware, getTokenFromCookieHeader, isAuthenticated } from './middleware/auth.js'
import { compressResponses } from './middleware/compress.js'
import { initLogger, logAlways } from './logger.js'
import { formatListenBanner } from './listen-banner.js'
import { initObservability, shutdownObservability } from './observability/otel.js'
import { beginShutdown, shellExecsSettled } from './shutdown.js'
import { config, resolveSandboxPaths } from './config.js'
import { initBwrapCheck, getSandboxBackend, sandboxUnavailableWarning, setSandboxHiddenPaths } from './tools/sandbox.js'
import { refreshTemplatesIfOutdated } from './init.js'
import { ensureSshAgent } from './git-ssh.js'

// ------------------------------------------------------------------
// Configuration
// ------------------------------------------------------------------

const PORT = config.server.port

/** App version, surfaced via GET /api/health. In the published bundle this is
 *  replaced with a string literal by esbuild's `define` (see cli's
 *  build-bundle.mjs); under `tsx` dev it's undefined, so fall back to 'dev'. */
const HALO_VERSION = process.env.HALO_VERSION ?? 'dev'

/** Walk up from cwd looking for the monorepo root (pnpm-workspace.yaml). */
function findProjectRoot(): string {
  let dir = process.cwd()
  for (let i = 0; i < 32; i++) {
    if (fs.existsSync(path.join(dir, 'pnpm-workspace.yaml'))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  // Runs before initLogger, so no level filter applies — print only in a
  // source run, where a missing root is a real misconfiguration. A published
  // bundle always lands here; cwd is its normal root.
  if (HALO_VERSION === 'dev') console.log(`[Server] Warning: monorepo root (pnpm-workspace.yaml) not found from ${process.cwd()}, falling back to cwd`)
  return process.cwd()
}

/**
 * Acquire a single-instance lock. On Linux uses flock(1) for an OS-level
 * advisory lock that auto-releases on process exit (even SIGKILL). Falls back
 * to PID-probe on systems without flock (macOS, Windows).
 *
 * flock trick: we open the lock file, pass the fd to `flock -n` via stdio[3].
 * flock acquires the lock on the open file description and exits. The parent
 * still holds a fd to the same description, so the lock persists until the
 * parent process exits and the OS closes all its fds.
 */
function acquireSingleInstanceLock(lockFile: string): void {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true })
  const fd = fs.openSync(lockFile, fs.constants.O_RDWR | fs.constants.O_CREAT, 0o644)

  const result = spawnSync('flock', ['-n', '3'], {
    stdio: ['ignore', 'ignore', 'ignore', fd],
  })
  if (result.error) {
    // flock command not available — fall back to PID probe
    const content = readLockPid(fd)
    if (content > 0 && isProcessAlive(content)) {
      fs.closeSync(fd)
      console.error(`[Server] another halo server is already running (pid ${content}). kill it first.`)
      process.exit(1)
    }
  } else if (result.status !== 0) {
    // flock says the lock is held — but the previous holder might be a
    // dead process whose fds the kernel hasn't reaped yet (rare on Linux,
    // also covers macOS where flock comes from homebrew + the previous
    // server got SIGKILL'd while spinning in a stuck FS event-loop).
    // If the recorded PID is gone, treat the lock as stale, drop it,
    // and continue. Same probe the no-flock fallback uses below.
    const content = readLockPid(fd)
    if (content > 0 && !isProcessAlive(content)) {
      console.warn(`[Server] removing stale server.lock (pid ${content} not running)`)
    } else {
      fs.closeSync(fd)
      console.error(`[Server] another halo server is already running${content > 0 ? ` (pid ${content})` : ''}. kill it first.`)
      process.exit(1)
    }
  }

  fs.ftruncateSync(fd)
  fs.writeSync(fd, String(process.pid))
  fs.fsyncSync(fd)
  // fd intentionally kept open — holds the flock until process exits
}

function readLockPid(fd: number): number {
  try {
    const buf = Buffer.alloc(32)
    const n = fs.readSync(fd, buf, 0, 32, 0)
    return parseInt(buf.subarray(0, n).toString('utf-8').trim(), 10) || 0
  } catch { return 0 }
}

function isProcessAlive(pid: number): boolean {
  // On Windows `process.kill(pid, 0)` only tells us *some* process owns that
  // pid — and Windows recycles pids aggressively (after a reboot the stale
  // server.lock pid is very likely reused by an unrelated process). That made
  // a left-over lock from a previous install falsely read as "Halo still
  // running" and the new server exited 1 ("kill it first"). So on Windows we
  // additionally confirm the pid actually belongs to a node process via
  // tasklist; anything else (or an error) means the lock is stale → not alive.
  if (process.platform === 'win32') {
    try {
      const out = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'], {
        encoding: 'utf-8',
        windowsHide: true,
      })
      if (out.status !== 0 || !out.stdout) return false
      return /"node\.exe"/i.test(out.stdout)
    } catch {
      return false
    }
  }
  try { process.kill(pid, 0); return true } catch { return false }
}

const PROJECT_ROOT = findProjectRoot()
const HALO_HOME = path.join(homedir(), '.halo')

/** Runtime git sha, source builds only. Published bundles already carry the
 *  sha inside HALO_VERSION (build-bundle.mjs stamps `x.y.z-<sha>`); a source
 *  checkout runs plain tsc output where the version is just 'dev', so probe
 *  .git once at boot to let /api/health answer "which commit is deployed?".
 *  Guarded to the monorepo case — PROJECT_ROOT falls back to cwd for bundle
 *  installs, and probing an unrelated user repo there would report a foreign
 *  sha. */
function readGitSha(): string | null {
  if (!fs.existsSync(path.join(PROJECT_ROOT, 'pnpm-workspace.yaml')) || !fs.existsSync(path.join(PROJECT_ROOT, '.git'))) return null
  try {
    const rev = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: PROJECT_ROOT, encoding: 'utf-8' })
    if (rev.status !== 0) return null
    const sha = rev.stdout.trim()
    if (!sha) return null
    const dirty = spawnSync('git', ['status', '--porcelain'], { cwd: PROJECT_ROOT, encoding: 'utf-8' }).stdout.trim().length > 0
    return dirty ? `${sha}-dirty` : sha
  } catch {
    return null
  }
}
const GIT_SHA = readGitSha()

// ~/.halo/ must be initialized via `halo setup` before the server can run.
// First-time seeding only happens through `halo setup` so users / ops have an
// explicit moment when state gets created.
if (!fs.existsSync(path.join(HALO_HOME, 'global', '.template-version'))) {
  process.stderr.write('\x1b[31m[Server] ~/.halo/global/ not initialized. Run `halo setup` first.\x1b[0m\n')
  process.exit(1)
}

// Already-initialized installs do auto-refresh on startup when the bundled
// templates have moved ahead of the on-disk seed (typical case: user just
// `npm upgrade`d). `ensureHaloHome` is idempotent and follows the same
// platform-owned vs user-owned policy as `halo setup`, so user state survives.
// Non-fatal on failure — the server starts with the older seed.
refreshTemplatesIfOutdated(HALO_HOME, 'Server')

// Amazon Bedrock AgentCore A2A runtime mode (`halo agentcore`,
// a2a/agentcore.ts): AgentCore verifies the caller's signed request upstream,
// each runtime session runs in its own microVM, and the only exposed surface
// is /ping + A2A JSON-RPC at `/`. So: no password/JWT gate, no single-instance
// lock, no channels/cron/evo, no admin WS.
const AGENTCORE = config.server.runtimeMode === 'agentcore-a2a'

// HALO_PASSWORD env (plaintext) is a first-class credential, not just a login
// bypass: the Docker/CI flow (`halo setup -y && HALO_PASSWORD=... halo server
// start`) never stores a scrypt hash, so the gate must accept either. The
// login path in middleware/auth.ts already compares env plaintext first.
if (!AGENTCORE && ((!config.server.password && !config.server.passwordEnvPlaintext) || !config.server.jwtSecret)) {
  process.stderr.write('\x1b[31m[Server] admin password not configured. Run `halo setup` to set one, or set the HALO_PASSWORD env.\x1b[0m\n')
  process.exit(1)
}

if (!AGENTCORE) acquireSingleInstanceLock(path.join(HALO_HOME, 'global', 'server.lock'))

// Sanity check: every server-handled command must have a dispatch case, and
// every dispatch case must have a registered descriptor (regardless of type
// — `client` descriptors can still go through dispatch as a server fallback,
// e.g. /help works whether or not the channel intercepts it).
//
// Catches forgotten descriptors / dispatch entries during dev. Cheap, prevents
// the silent "command shows in palette but does nothing" failure mode.
commandRegistry.assertDispatchCommands(DISPATCH_COMMANDS)

// OTel providers first (the logger interceptors forward to the OTel logger
// when export is enabled), then the file logger before any console.log calls.
await initObservability()
initLogger()

await initBwrapCheck()
function applySandboxPaths(): void {
  const { hiddenDirs, hiddenFiles, writableDirs } = resolveSandboxPaths()
  setSandboxHiddenPaths(hiddenDirs, hiddenFiles, writableDirs)
}
applySandboxPaths()
onSettingsChange(applySandboxPaths)
const sandboxWarning = sandboxUnavailableWarning('Server')
if (sandboxWarning) console.warn(sandboxWarning)
else console.log(`[Server] OS sandbox: ${getSandboxBackend() ?? 'NOT available (non-full sessions: no shell_exec, file tools path-checked in-process)'}`)

// Hold one ssh-agent for the process so the built-in terminal and git children
// (both inherit process.env) share it: the user runs `ssh-add` in the terminal,
// the key loads here, push/pull picks it up. halo never sees the passphrase.
ensureSshAgent()

console.log(`[Server] Halo home: ${HALO_HOME}`)

console.log('[Server] Services initialized (ModelRuntime)')

// Auth credentials are loaded lazily from config; nothing to initialize here.
// `halo setup` populates server.password (scrypt hash) and server.jwt_secret.

// ------------------------------------------------------------------
// Create Hono app
// ------------------------------------------------------------------

const app = new Hono()

// CORS: empty `cors_origins` (the default) reflects any origin so the admin /
// TUI can be reached from arbitrary hosts (mobile, tailscale, ngrok, etc.)
// without manual allowlist tweaking. Authentication is the real security
// boundary; CORS isn't.
//
// A non-empty `cors_origins` switches to strict allowlist mode for ops who
// want to lock things down.
//
// `credentials` is tied to that mode, NOT always on: "reflect any Origin +
// Allow-Credentials: true" is the one combination that lets an arbitrary
// site's page make cookie-authenticated calls into a user's halo. Nothing
// halo ships needs it in the default mode — the admin panel is same-origin
// (cookie flows without CORS at all), and the cross-origin consumers
// (halo-city, ACP adapter) authenticate with the `x-token`
// web-channel header, which is *not* a credential in the CORS sense.
// Deployments that genuinely need a cookie to ride cross-origin (e.g. halo
// behind an SSO proxy, frontend on a sibling subdomain sharing the parent
// domain's auth cookie) list that origin in `cors_origins` and get
// credentials back — with a known peer instead of "whoever asked".
//
// Note: `Access-Control-Allow-Origin: *` can't be combined with
// `credentials: true` per the CORS spec, hence reflecting the incoming Origin
// instead of a literal '*' in allowlist mode.
const allowlist = config.server.corsOrigins
app.use('/*', cors({
  origin: allowlist.length > 0
    ? (origin) => (origin && allowlist.includes(origin) ? origin : null)
    : (origin) => origin ?? '*',
  allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  // `x-token` is the documented auth header for the public web API
  // (/api/web/*, /api/show/state). Browser-based custom frontends — e.g.
  // halo-city — are cross-origin to the server, so the header has
  // to be in the CORS allowlist or the preflight strips it.
  allowHeaders: ['Content-Type', 'Authorization', 'x-token'],
  exposeHeaders: ['Content-Length'],
  maxAge: 86400,
  credentials: allowlist.length > 0,
}))

// Response compression (gzip/deflate via Node's global CompressionStream).
// Covers /api/* JSON (multi-MB session archive segments) and the serveStatic
// admin assets below. SSE is safe: hono's compressible content-type regex
// explicitly excludes text/event-stream, and streamSSE sets Transfer-Encoding
// (also skipped). Responses under 1 KiB pass through uncompressed. Not hono's
// compress as-is: its threshold only reads Content-Length, which c.json /
// c.text never set, so every small JSON got gzipped. compressResponses
// probes the length first and adds Vary to 304s (middleware/compress.ts).
app.use('/*', compressResponses(1024))

// Notebook kernels for the ipynb extension (local jupyter server, started on
// demand). Admin-only like the terminal, so not in AgentCore mode.
const jupyter = AGENTCORE ? null : createJupyterManager()

// AgentCore A2A mode serves only its three contract paths (mounted below):
// no /api surface, no auth middleware, no admin frontend — anything else 404s.
if (!AGENTCORE) {
  // Auth middleware — protects API routes
  app.use('/api/*', authMiddleware() as never)

  // ------------------------------------------------------------------
  // Auth routes (public)
  // ------------------------------------------------------------------

  const authRoutes = createAuthRoutes()
  app.route('/api', authRoutes)

  // ------------------------------------------------------------------
  // Health check
  // ------------------------------------------------------------------

  app.get('/api/health', (c) => {
    return c.json({
      status: 'ok',
      timestamp: Date.now(),
      uptime: process.uptime(),
      engine: 'agent',
      version: HALO_VERSION,
      gitSha: GIT_SHA,
      // OS sandbox backing non-full access levels; null → admin locks the
      // access-level selector to Full.
      sandbox: getSandboxBackend(),
    })
  })

  // ------------------------------------------------------------------
  // Mount routes
  // ------------------------------------------------------------------

  const fileRoutes = createFileRoutes()
  app.route('/api', fileRoutes)

  const dataPreviewRoutes = createDataPreviewRoutes()
  app.route('/api', dataPreviewRoutes)

  const gitRoutes = createGitRoutes()
  app.route('/api', gitRoutes)

  const agentConfigRoutes = createAgentConfigRoutes()
  app.route('/api', agentConfigRoutes)

  const skillRoutes = createSkillRoutes()
  app.route('/api', skillRoutes)

  const settingsRoutes = createSettingsRoutes()
  app.route('/api', settingsRoutes)

  const evolutionRoutes = createEvolutionRoutes()
  app.route('/api', evolutionRoutes)

  const cronRoutes = createCronRoutes()
  app.route('/api', cronRoutes)

  // Canvas preview extensions: list / install / uninstall / static assets, plus
  // the root-dir watcher that pushes `extension:changed`. Not in AgentCore mode
  // — that surface has no admin editor.
  const extensionRoutes = createExtensionRoutes()
  app.route('/api', extensionRoutes)
  startExtensionsWatcher()

  // Update checks (newer Halo on npm; installed extensions via update.json) — admin Settings only, so not in AgentCore mode.
  app.route('/api', createUpdateRoutes())

  app.route('/api', createJupyterRoutes(jupyter!))

  // Extension backends: `/api/ext/<id>/*` forwarded to the extension's own
  // on-demand child process (extensions/backend.ts); WS via the upgrade router.
  app.route('/api', createExtBackendRoutes())
}
// Hub-installed provider yamls (~/.halo/global/models.d/): drop the registry
// cache + push `models:changed` on change, so `/extension models` applies live.
startModelsWatcher()

const channelDb = createChannelDb(path.join(HALO_HOME, 'secrets'))
setChannelDb(channelDb)
// Linked machines (`halo-node`): the hub holds the online set in memory and
// forwards node_* calls. AgentCore has no WS surface, so node tools report
// "not available" there, as in the CLI.
const nodeHub = AGENTCORE ? null : createNodeHub({ db: channelDb })
setNodeHub(nodeHub)
// Self-evolution global db. Stash the instance in a module-level singleton
// so dispatcher code (`/note` handler etc.) can reach it without threading
// the handle through every caller.
setEvoDb(createEvoDb(path.join(HALO_HOME, 'global')))
// Cron tasks global db + scheduler. Same singleton pattern as evo —
// dispatcher / runner read the db via getCronDb() rather than receiving
// it via DI.
setCronDb(createCronDb(path.join(HALO_HOME, 'global')))
// Run ledger global db (which sessions the server is mid-run on; see
// agents/run-ledger.ts). Same singleton pattern. AgentCore A2A mode keeps
// it on the workspace instead, opened once the lease is held (a2a/agentcore.ts).
if (!AGENTCORE) setRunsDb(createRunsDb(path.join(HALO_HOME, 'global')))
// Cron dispatchers are registered per-channel by `bootChannels(...)`
// further down (each descriptor's `registerCronDispatcher`). Daemon
// is started after the channels boot so the registry is fully populated
// by the time the first scheduled fire could happen.

// Ticker: every 30s, scan the evo db for pending tasks + dead heartbeats.
// Runs at every level — the level only gates how runs get *enqueued* (L0 =
// manual /note, L1 = also auto on pre-compact), never whether a queued run
// executes. A cheap no-op when the queue is empty. Started here so any
// `running` rows from a previous server process get cleaned up promptly.
setEvoSpawner(realEvoSpawner)
if (!AGENTCORE) {
  startEvoTicker()
  startArchiveDaemon()
}
// Server owns the workspace runtime (holds server.lock) — reconcile
// crash-orphaned sub-sessions when each workspace's manager is first built.
// CLI/TUI registries deliberately omit this so they never disturb a running
// server's sessions on the shared db. Ownership is additionally verified
// per-workspace via `.halo/runtime.lock` (two servers with different
// HALO_HOME can share one workspace — server.lock can't see that), so this
// flag means "reconcile if the workspace claim succeeds", not "always".
// A HALO_BADGE=DEV server shares prod's workspaces and leaves all of this to
// prod: it never claims runtime.lock and runs no boot cleanup (orphan
// reconcile, goal / run-ledger sweeps) — see config.server.ownsWorkspaceRuntimes.
const OWNS_RUNTIMES = config.server.ownsWorkspaceRuntimes
const registry = new SessionManagerRegistry({ reconcileOrphansOnBoot: OWNS_RUNTIMES })
if (!OWNS_RUNTIMES) {
  logAlways('[Server] HALO_BADGE=DEV: workspace runtime.lock left to the owning server — no claim, no boot cleanup')
}
setRelayRegistry(registry)
// Cron runs execute in-process on these managers (getOrCreate on a fire,
// peek for prune / boot recovery). Set before the ledger sweep below: the
// sweep's nudges resume cut-off cron runs, and recoverRuns re-enters them.
setCronSessionRegistry(registry)
// Evo ticker posts the one-line auto-apply notice into the source session.
setEvoSessionRegistry(registry)

// Run ledger eager sweep: build the SessionManager NOW for every workspace
// that has leftover `running_sessions` rows, so its constructor chain
// (runtime.lock claim → orphan reconcile → sweepActiveGoals →
// sweepInterruptedRuns) fires at boot rather than whenever someone next
// opens the workspace — an interrupted root with nobody around is exactly
// the one that must nudge itself. A vanished workspace is skipped and its
// rows stay. A workspace another live server owns is skipped BEFORE the SM
// is built: getOrCreate would cache a non-owner SM for this whole process
// lifetime (never reconciles, never nudges, even after the holder exits),
// whereas skipping keeps the rows and lets the first real touch claim
// normally. claimWorkspaceRuntime is idempotent for our own pid, so the
// constructor's own claim just re-confirms. Non-owner (DEV) servers skip the
// sweep entirely — their ledger is off, so they write no rows to drain.
// AgentCore A2A mode opens its workspace only once the lease is held, and
// that SessionManager's constructor drains the rows itself.
// `halo notify`'s per-boot token, minted before the sweep below can build a
// session: shell_exec notify env and hint key off it. Not in AgentCore.
if (!AGENTCORE) initLocalNotify()

if (OWNS_RUNTIMES && !AGENTCORE) {
  for (const ws of listRunningWorkspaces()) {
    if (!fs.existsSync(path.join(ws, '.halo'))) continue
    if (!claimWorkspaceRuntime(ws)) continue
    try {
      registry.getOrCreate(ws)
    } catch (err) {
      console.error(`[RunLedger] Boot sweep could not open ${ws}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}

if (!AGENTCORE) {
  const sessionRoutes = createSessionRoutes(registry)
  app.route('/api', sessionRoutes)

  // Archived UI-log segments (scroll-up history). Separate router from
  // sessions.ts so the read side of archiving sits next to nothing else.
  const sessionArchiveRoutes = createSessionArchiveRoutes(registry)
  app.route('/api', sessionArchiveRoutes)

  // Halo City world snapshot — authed by token or admin cookie, which the
  // route checks itself, so it's in PUBLIC_PATHS (auth.ts) like /api/web/*.
  const showRoutes = createShowRoutes(registry)
  app.route('/api', showRoutes)

  const metricsRoutes = createMetricsRoutes(registry)
  app.route('/api', metricsRoutes)

  const commandRoutes = createCommandRoutes(commandRegistry, registry)
  app.route('/api', commandRoutes)

  // Boot every registered channel: registers its cron dispatcher, starts
  // long-poll/SSE runners, mounts admin routes. Adding a new channel =
  // add an entry to `defaultChannelDescriptors`; this block stays untouched.
  bootChannels(app, defaultChannelDescriptors, { registry, db: channelDb })
  // Not a channel: linked-machine pairing-token CRUD.
  app.route('/api', createNodeRoutes({ db: channelDb, hub: nodeHub! }))

  // Cron webhook receiver /cron-hooks/:jobId: outside /api/* (the job's
  // secret is its auth, no admin cookie), before serveStatic / the SPA fallback.
  app.route('/', createCronHookRoutes())

  // `halo notify` (POST /api/notify): loopback + the per-boot token file, no
  // admin cookie (PUBLIC_PATHS). Token minted above the boot sweep.
  app.route('/api', createNotifyRoutes({ registry }))

  // Cron daemon runs after channels boot so every cron dispatcher is
  // registered before the first scheduled fire could happen.
  startCronDaemon()
}

// A2A v1.0 (plans/a2a.md): inbound JSON-RPC under /a2a/<home-relative ws path>
// + the outbound push receiver /a2a-push/:id. Both outside /api/* (own token
// auth, no admin cookie) and BEFORE serveStatic / the SPA fallback. AgentCore
// mode mounts its own variant below. The outbox + boot reconcile run on every
// server (incl. dev) — a2a.db is this process's own, not a shared workspace runtime.
if (!AGENTCORE) {
  setA2ADb(createA2ADb(path.join(HALO_HOME, 'global')))
  setA2AOutboundRegistry(registry)
  app.route('/a2a', createA2ARoutes({ registry, ownsRuntimes: OWNS_RUNTIMES }))
  app.route('/', createA2APushRoutes())
  startPushSender()
  reconcileOpenDispatches()
}

// AgentCore A2A runtime: /ping + A2A at `/` on the fixed workspace (the
// contract paths, outside /api — no auth middleware applies). a2a.db, the
// SessionManager and the push sender start once the workspace lease is held
// (a2a/agentcore.ts). No push receiver and no outbound registry: the
// container can't be reached by a remote's webhook, so a2a_send reports
// itself unavailable here.
let agentcoreLease: WorkspaceLease | null = null
if (AGENTCORE) {
  // Lease lost = another runtime session owns the workspace now: exit without
  // the graceful flush, which would write into its workspace.
  const a2aMode = createAgentCoreA2A(registry, config.server.agentcoreWorkspace, () => process.exit(1))
  app.route('/', a2aMode.app)
  agentcoreLease = a2aMode.lease
  console.log(`[Server] AgentCore A2A runtime mode — workspace: ${a2aMode.workspace}, interface: ${config.a2a.publicUrl || '(request origin)'}`)
}

// ------------------------------------------------------------------
// Serve static frontend (Next.js static export)
// ------------------------------------------------------------------

// Frontend resolution priority:
//   1. HALO_FRONTEND_DIR env (explicit override)
//   2. Bundled-package layout: <dist>/../admin-out — used when the cli +
//      server are published together as a single tarball.
//   3. Monorepo sibling-package layout: <server-dist>/../../admin/out —
//      server is at packages/server/dist/, admin/out is at packages/admin/out/.
//   4. PROJECT_ROOT-relative (legacy fallback for when launched from inside repo)
function resolveFrontendDir(): string {
  if (process.env.HALO_FRONTEND_DIR) return path.resolve(process.env.HALO_FRONTEND_DIR)
  const bundled = path.resolve(__dirname, '..', 'admin-out')
  if (fs.existsSync(path.join(bundled, 'index.html'))) return bundled
  const sibling = path.resolve(__dirname, '..', '..', 'admin', 'out')
  if (fs.existsSync(path.join(sibling, 'index.html'))) return sibling
  return path.resolve(PROJECT_ROOT, 'packages', 'admin', 'out')
}
const FRONTEND_DIR = resolveFrontendDir()

if (!AGENTCORE) {
  app.use('/*', serveStatic({
    root: path.relative(process.cwd(), FRONTEND_DIR),
    // Next's `/_next/static/` files are content-hashed (under a buildId dir),
    // so they can be cached forever. Only on a found file — the SPA fallback
    // below must stay uncached, or a missing chunk caches index.html as js.
    // `c.res.headers`, not `c.header`: node-server 1.x called onFound after
    // the body was built (2.x calls it before), so only c.res (merged into
    // the result by compose) lands on both.
    onFound: (_path, c) => {
      if (c.req.path.startsWith('/_next/static/')) c.res.headers.set('Cache-Control', 'public, max-age=31536000, immutable')
    },
  }))

  // SPA fallback: serve index.html for any non-API route that didn't match a static file
  app.get('/*', (c) => {
    // A missing hashed asset (an old tab asking for another build's chunk)
    // must 404, not get index.html as a 200: a CDN caches that 200 for its
    // default TTL, and the chunk stays broken there after switching back.
    if (c.req.path.startsWith('/_next/static/')) return c.notFound()
    const indexPath = path.join(FRONTEND_DIR, 'index.html')
    try {
      const html = fs.readFileSync(indexPath, 'utf-8')
      return c.html(html)
    } catch {
      return c.text('Frontend not built. Run: cd packages/admin && npx next build', 503)
    }
  })
}

// ------------------------------------------------------------------
// Global error handler
// ------------------------------------------------------------------

app.onError((err, c) => {
  console.log(`[Server] Unhandled error: ${err.message}`)
  return c.json({ error: err.message }, 500)
})

// ------------------------------------------------------------------
// Start server with WebSocket support
// ------------------------------------------------------------------

const extensionNotices = AGENTCORE ? null : createExtensionNotices({
  access: extensionSessionAccess,
  backends: extensionBackends,
  lookup: getExtension,
  broadcast: broadcastToWorkspace,
})
const extensionSubscriptions: Array<() => void> = []
if (extensionNotices) {
  extensionSubscriptions.push(
    extensionBackends.onMessage(extensionNotices.handleMessage),
    extensionSessionAccess.subscribe(({ extensionId, generation, message }) => {
      extensionBackends.sendToGeneration(extensionId, generation, message)
      if (message.type === 'halo:caller:revoked') extensionNotices.revokeBinding(extensionId, generation, message.bindingId)
    }),
    extensionBackends.onExit((id, generation) => {
      extensionSessionAccess.dropBackendGeneration(id, generation)
      extensionNotices.dropBackendGeneration(id, generation)
    }),
  )
}

// Session-dirs worker (a2a/agentcore-front.ts): reachable only through the
// front's proxy, so loopback only; it tells the front it is up (push, no probe).
const AGENTCORE_WORKER = AGENTCORE && !!process.env[FRONT_URL_ENV]
const server = serve({
  fetch: app.fetch,
  port: PORT,
  ...(AGENTCORE_WORKER ? { hostname: '127.0.0.1' } : {}),
}, (info) => {
  if (!AGENTCORE) {
    // serve() creates an HTTP listener; choose its loopback family, never the
    // public/reverse-proxy URL or configured port (which may have been zero).
    const host = info.family === 'IPv6' ? '[::1]' : '127.0.0.1'
    extensionSessionAccess.start({ baseUrl: `http://${host}:${info.port}` })
    try { writeNotifyTokenFile(`http://${host}:${info.port}`) }
    catch (err) { console.error(`[Notify] could not write the token file: ${err instanceof Error ? err.message : String(err)}`) }
  }
  if (AGENTCORE_WORKER) void postToFront('/ready', {})
  // Always shown (stderr, whatever the log level): without it a foreground
  // `halo server start` prints nothing at the default `warn` and the user
  // can't tell it came up. AgentCore's microVM is only reached through
  // AgentCore, so the network-exposure advice (2nd line) doesn't apply there.
  const lines = formatListenBanner(info.address, info.port, HALO_VERSION)
  for (const line of AGENTCORE ? lines.slice(0, 1) : lines) logAlways(line)
})

// noServer: handshakes reach it through the `upgrade` router below.
// permessage-deflate: subscribe snapshots of a long session run to MBs of JSON
// (~4x smaller at level 1). Level 1 keeps the CPU cost low (~15 ms per 2 MB),
// and the 1 KB threshold leaves stream deltas raw. Memory per connection is
// ~300 KB of zlib state (256 KB deflate + 32 KB inflate window at the defaults),
// allocated on the first compressed frame. Admin connections are a handful,
// so context takeover stays on: ws only reset()s the stream under
// serverNoContextTakeover, it doesn't free it, so that would cost ratio and
// save no memory.
const wss = new WebSocketServer({
  noServer: true,
  perMessageDeflate: { zlibDeflateOptions: { level: 1 }, threshold: 1024 },
  verifyClient: (info, callback) => {
    // Authenticate WebSocket connections via cookie
    const token = getTokenFromCookieHeader(info.req.headers.cookie)
    if (isAuthenticated(token)) {
      callback(true)
    } else {
      callback(false, 401, 'Unauthorized')
    }
  },
})

// AgentCore mode has no admin WS (broadcast() no-ops while unset).
if (extensionNotices) {
  setupWebSocketHandler({
    wss, registry, extensionNotices,
    acceptAdminInput: (projectId, sessionId) => extensionSessionAccess.acceptAdminInput(projectId, sessionId),
  })
  // Make `wss` reachable from non-handler code (evo wrapper, cron runner,
  // admin route mutations) so they can `broadcast({ type, ... })` without
  // having to thread the handle through every call site.
  setBroadcastWss(wss)
}

// Extension transcription proxy — needs installed extensions + per-extension
// settings, neither of which exists in AgentCore mode.
const transcribe = AGENTCORE ? null : createTranscribeProxy()
const jupyterChannels = jupyter ? createJupyterChannels(jupyter) : null

// AgentCore mode has no WS surface: every upgrade gets the router's 400.
const upgradeRoutes = new Map<string, UpgradeHandler>(AGENTCORE ? [] : [
  ['/ws', (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req))],
])
if (transcribe) upgradeRoutes.set(TRANSCRIBE_PATH, transcribe.handleUpgrade)
if (jupyterChannels) upgradeRoutes.set(JUPYTER_CHANNELS_PATH, jupyterChannels.handleUpgrade)
if (nodeHub) upgradeRoutes.set(NODE_WS_PATH, nodeHub.handleUpgrade)
;(server as import('node:http').Server).on('upgrade', createUpgradeRouter(upgradeRoutes, AGENTCORE ? [] : [[EXT_BACKEND_PREFIX, createExtBackendUpgrade()]]))

// ------------------------------------------------------------------
// Graceful shutdown
// ------------------------------------------------------------------

async function gracefulShutdown(signal: string): Promise<void> {
  // First: from here on no shell_exec starts a command and no turn makes a
  // new model call (runs are not ended — the ledger nudges them next boot).
  beginShutdown()
  console.log(`[Server] Received ${signal}, shutting down gracefully...`)

  stopEvoTicker()
  stopArchiveDaemon()
  stopExtensionsWatcher()
  // Revoke while IPC and Admin sockets still exist, then detach all hooks.
  extensionSessionAccess.close()
  extensionNotices?.close()
  for (const unsubscribe of extensionSubscriptions.splice(0)) unsubscribe()
  stopModelsWatcher()
  // Before channels drain: the 10s reconcile poll would otherwise rebuild
  // schedules (and fire new runs) while we're mid-shutdown.
  stopCronDaemon()
  // No new A2A push attempts once shutdown starts; unsent rows stay in the
  // outbox (their lease expires) and the next boot sends them.
  stopPushSender()

  // Drain every booted channel via its descriptor's optional `shutdown`.
  // Errors are logged per-channel inside shutdownChannels — never thrown.
  await shutdownChannels()

  wss.clients.forEach((client) => {
    client.close(1001, 'Server shutting down')
  })
  wss.close()
  // Machines see 1001 and reconnect once the server is back.
  nodeHub?.close()
  transcribe?.close()
  // Stops the jupyter server and with it every kernel (bounded to 5s).
  jupyterChannels?.close()
  await jupyter?.stop()
  // Extension backend children (bounded; they also exit when our IPC closes).
  await extensionBackends.close()

  if (server && typeof (server as import('node:http').Server).close === 'function') {
    (server as import('node:http').Server).close()
  }

  // Land unpersisted UI logs and the raw logs of running sessions with them
  // (pending 500ms debounces would die with the process; runs are NOT ended —
  // the ledger nudges them next boot).
  const landAll = (): void => {
    for (const { workspacePath, sm } of registry.list()) {
      try { sm.landForShutdown() } catch (err) { console.error(`[Server] landForShutdown failed for ${workspacePath}: ${err instanceof Error ? err.message : String(err)}`) }
    }
  }
  landAll()

  console.log('[Server] Shutdown complete')
  // Flush buffered spans / metrics / log records (bounded to 3s) so the
  // shutdown line above and any in-flight turn spans reach the collector.
  await shutdownObservability()
  // A command the stop cut off lands its result once its group is gone
  // (immediate under systemd, which signals the whole cgroup); bounded so
  // one that ignores SIGTERM can't hold up the exit.
  await shellExecsSettled(1000)
  // Runs kept going through the awaits above (and may still finish a turn,
  // even run its finally) — land what they wrote since; a no-op when nothing
  // changed.
  landAll()
  // Only now, after the last workspace write: drop our workspace runtime
  // claims so a later boot never mistakes a recycled pid for a live holder
  // (only our own pid goes), and stop the lease — the next runtime session
  // may take over from here.
  for (const { workspacePath } of registry.list()) releaseWorkspaceRuntime(workspacePath)
  agentcoreLease?.stop()
  process.exit(0)
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'))
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'))

process.on('unhandledRejection', (reason) => {
  console.log(`[Server] Unhandled rejection: ${reason}`)
})

/**
 * An uncaught exception means some code path unwound past every handler —
 * locks half-taken, files half-written, in-memory session state possibly
 * inconsistent. Continuing to serve from that state is worse than dying: the
 * db is the source of truth and every daemon (cron / evo ticker / channels)
 * reconciles from it on boot, so a restart is a full recovery while a zombie
 * process silently corrupts.
 *
 * So: log (synchronously flushed by logger.ts's appendFileSync), then exit
 * non-zero and let the supervisor restart us — systemd (`Restart=on-failure`
 * in the unit documented in dev/deploy.md, which fires exactly on a non-zero
 * exit) or Docker's restart policy. Without a supervisor (`halo server start`
 * run bare) it's a hard stop with the stack in
 * ~/.halo/global/logs/server.log — a visible failure the user restarts,
 * rather than a wedged server answering requests from corrupt state.
 *
 * The 100ms delay is only to let already-queued stdout/WS frames drain; no
 * further work is scheduled.
 */
process.on('uncaughtException', (err) => {
  console.error(`[Server] Uncaught exception — exiting: ${err.message}`)
  console.error(err.stack)
  setTimeout(() => process.exit(1), 100)
})
