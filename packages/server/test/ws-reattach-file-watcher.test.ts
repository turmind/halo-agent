import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type Server } from 'node:http'
import { WebSocketServer, WebSocket } from 'ws'
import { setupWebSocketHandler } from '../src/ws/handler.js'
import { SessionManagerRegistry } from '../src/agents/session-manager-registry.js'
import { agentSessions } from '../src/db/schema.js'

/**
 * Contract: a reconnect's `subscribe` puts the new socket back on the
 * workspace's file watcher, whichever branch of handleSubscribe it takes.
 *
 * The reconnect case: the admin's chat tab on screen is a root whose
 * sub-sessions are still running (secretary → workers). Closing the old
 * socket takes it off the WatcherPool and stashes the root as a detached
 * session (active work in its tree). The reconnect sends one `subscribe` for
 * that root, which goes down the reattach branch, and that branch used to
 * return before `watchers.attach`. The new socket then got no `file:changed`
 * at all, so the Sessions tab stopped refreshing a sub-session's transcript
 * (and the Explorer tree, editor reloads, git decorations) until a chat or a
 * plain subscribe re-attached it.
 *
 * Real handler, real WatcherPool, real @parcel/watcher on a tmp workspace.
 */

const ROOT = 'reattach-root'
const SUB = `${ROOT}>sid_reattach_sub`
// attach() starts the native subscribe without awaiting it.
const ARM_WAIT = 800

let workspace: string
let http: Server
let wss: WebSocketServer
let registry: SessionManagerRegistry
let port: number
let sockets: WebSocket[] = []

function connect(): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`)
    sockets.push(ws)
    ws.once('open', () => resolve(ws))
    ws.once('error', reject)
  })
}

/** `subscribe` and wait for its state:snapshot. */
function subscribe(ws: WebSocket, sessionId: string): Promise<void> {
  return new Promise((resolve) => {
    const onMsg = (raw: Buffer) => {
      const msg = JSON.parse(raw.toString('utf-8')) as { type?: string; snapshot?: { sessionId?: string } }
      if (msg.type === 'state:snapshot' && msg.snapshot?.sessionId === sessionId) {
        ws.off('message', onMsg)
        resolve()
      }
    }
    ws.on('message', onMsg)
    ws.send(JSON.stringify({ type: 'subscribe', sessionId, projectId: workspace }))
  })
}

/** Resolves true once a `file:changed` for `relPath` arrives, false on timeout. */
function fileChanged(ws: WebSocket, relPath: string, timeoutMs = 3000): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => { ws.off('message', onMsg); resolve(false) }, timeoutMs)
    const onMsg = (raw: Buffer) => {
      const msg = JSON.parse(raw.toString('utf-8')) as { type?: string; path?: string }
      if (msg.type === 'file:changed' && msg.path === relPath) {
        clearTimeout(timer)
        ws.off('message', onMsg)
        resolve(true)
      }
    }
    ws.on('message', onMsg)
  })
}

/** The sub-session's in-memory entry, as a running turn leaves it — what
 *  hasActiveWorkInTree(ROOT) reads. */
function sessionsMap(): Map<string, unknown> {
  return (registry.getOrCreate(workspace) as unknown as { sessions: Map<string, unknown> }).sessions
}

beforeEach(async () => {
  sockets = []
  workspace = mkdtempSync(join(tmpdir(), 'halo-ws-reattach-'))
  registry = new SessionManagerRegistry()
  registry.getOrCreate(workspace).getDb().insert(agentSessions).values({
    id: ROOT, parentId: null, agentId: 'default', agentName: 'Default',
    description: '', workingDir: null, accessLevel: null,
    createdAt: 1000, updatedAt: 1000, stoppedAt: null, archivedAt: null,
  }).run()
  mkdirSync(join(workspace, '.halo', 'sessions', 'default'), { recursive: true })

  http = createServer()
  wss = new WebSocketServer({ server: http, path: '/ws' })
  setupWebSocketHandler({ wss, registry })
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  port = (http.address() as { port: number }).port
})

afterEach(async () => {
  // Idle tree first, so the closes below don't park another detached entry
  // (module-level map, 5-min grace timer) for this test's root.
  sessionsMap().delete(SUB)
  for (const ws of sockets) ws.terminate()
  wss.close()
  await new Promise<void>((resolve) => { http.close(() => resolve()) })
  rmSync(workspace, { recursive: true, force: true })
})

describe('reconnect while a sub-session runs', () => {
  it('control — idle tree: the plain subscribe path attaches the new socket', async () => {
    const before = await connect()
    await subscribe(before, ROOT)
    await new Promise<void>((resolve) => { before.once('close', () => resolve()); before.close() })
    await new Promise((r) => setTimeout(r, 100))

    const after = await connect()
    await subscribe(after, ROOT)
    await new Promise((r) => setTimeout(r, ARM_WAIT))

    const rel = '.halo/sessions/default/sid_reattach_sub.ui.jsonl'
    const seen = fileChanged(after, rel)
    writeFileSync(join(workspace, rel), '{"t":"add","id":"m1","m":{"id":"m1","role":"user","content":"hi","timestamp":1}}\n')
    expect(await seen).toBe(true)
  }, 15_000)

  it('the reattached socket receives file:changed for the sub-session log', async () => {
    const before = await connect()
    await subscribe(before, ROOT)
    sessionsMap().set(SUB, { promise: Promise.resolve(), isCompacting: false, messageQueue: [] })

    // The link drops: the server detaches the socket and stashes ROOT.
    await new Promise<void>((resolve) => { before.once('close', () => resolve()); before.close() })
    await new Promise((r) => setTimeout(r, 100))

    // Reconnect: use-websocket's one `subscribe` for the tab on screen.
    const after = await connect()
    await subscribe(after, ROOT)
    await new Promise((r) => setTimeout(r, ARM_WAIT))

    const rel = '.halo/sessions/default/sid_reattach_sub.ui.jsonl'
    const seen = fileChanged(after, rel)
    writeFileSync(join(workspace, rel), '{"t":"add","id":"m1","m":{"id":"m1","role":"user","content":"hi","timestamp":1}}\n')
    expect(await seen).toBe(true)
  }, 15_000)
})
