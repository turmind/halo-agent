import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { eq } from 'drizzle-orm'
import { createChannelDb, setChannelDb, type ChannelDb } from '../src/db/channel-db.js'
import { insertAccount } from '../src/channels/shared/accounts.js'
import { updateAccount, getAccount } from '../src/channels/web/accounts.js'
import { clearFailures } from '../src/middleware/brute-force.js'
import { createWebRoutes } from '../src/routes/web.js'
import { canAddressSession, createWebChannel, type WebChannel } from '../src/channels/web/handler.js'
import { SessionManagerRegistry } from '../src/agents/session-manager-registry.js'
import { agentSessions } from '../src/db/schema.js'

/**
 * Web-channel session ownership (Continuum scan, 2026-12):
 *
 *   - Forged hierarchical ids. Session logs are named by the id's leaf
 *     (session-store fileSegment), so a readonly token that created a ROOT
 *     `web_<me>_x><victimId>` passed the prefix-only gate and read / wrote the
 *     victim's `<victimId>.ui.jsonl`. A `>` id is now addressable only when its
 *     row really is the child of the id minus its leaf, and no root is ever
 *     created under a `>` id. Real child sessions keep working.
 *   - Implicit active session. getActiveSessionId passed a hardcoded `'full'`,
 *     so an override set by `/session switch` while the token was full kept
 *     pointing at a foreign session after the admin downgraded the token.
 */

let tmp: string
let ws: string
let db: ChannelDb

const FULL_TOKEN = 'tok-full'
const RO_TOKEN = 'tok-readonly'
const SW_TOKEN = 'tok-switcher'
const TEST_IP = 'unknown'
const TOKEN_BUCKET = 'web-token'

const registry = new SessionManagerRegistry()
let channel: WebChannel
const app = () => createWebRoutes({ db, channel })
const sm = () => registry.getOrCreate(ws)

function seedRow(id: string, createdAt: number, parentId: string | null = null): void {
  sm().getDb().insert(agentSessions).values({
    id, parentId, agentId: 'default', agentName: 'Default',
    description: '', workingDir: null, accessLevel: null,
    createdAt, updatedAt: createdAt, stoppedAt: null, archivedAt: null,
  }).run()
}

const rowExists = (id: string) => !!sm().getDb().select().from(agentSessions).where(eq(agentSessions.id, id)).get()

const chat = (token: string, body: Record<string, unknown>) =>
  app().request(`/web/chat?token=${token}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

const history = (token: string, sessionId?: string) =>
  app().request(`/web/history?token=${token}${sessionId ? `&sessionId=${encodeURIComponent(sessionId)}` : ''}`)

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'halo-web-ownership-'))
  ws = path.join(tmp, 'workspace')
  fs.mkdirSync(path.join(ws, '.halo', 'agents', 'default'), { recursive: true })
  fs.writeFileSync(path.join(ws, '.halo', 'agents', 'default', 'agent.yaml'), [
    'name: Default',
    'model:',
    '  provider: anthropic',
    '  id: claude-opus-4-8',
    '  endpoint: https://api.anthropic.com',
    'tools: [file_read]',
  ].join('\n'))
  db = createChannelDb(path.join(tmp, 'secrets'))
  setChannelDb(db)
  const seed = (accountId: string, token: string, accessLevel: 'full' | 'readonly') =>
    insertAccount(db, { accountId, channelType: 'web', workspacePath: ws, accessLevel, enabled: 1, config: { token } })
  seed('full1', FULL_TOKEN, 'full')
  seed('ro1', RO_TOKEN, 'readonly')
  seed('sw1', SW_TOKEN, 'full')
  channel = createWebChannel({ registry, db })

  seedRow('web_victim_abc', 1000)
  seedRow('web_ro1_root', 2000)
  seedRow('web_ro1_root>sid_child', 2100, 'web_ro1_root')
  // A forged root that slipped in before the fix: own prefix, `>` in the id,
  // but no parent — it must not be addressable either.
  seedRow('web_ro1_x>web_victim_abc', 2200)
})

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

beforeEach(() => {
  clearFailures(TOKEN_BUCKET, TEST_IP)
})

describe('forged hierarchical session ids', () => {
  it('a readonly token cannot create a root aliasing another session\'s leaf', async () => {
    const forged = 'web_ro1_y>web_victim_abc'
    const res = await chat(RO_TOKEN, { message: 'hi', sessionId: forged })
    expect(res.status).toBe(403)
    expect(rowExists(forged)).toBe(false)
  })

  it('an existing forged root (no parent) is refused on history', async () => {
    expect((await history(RO_TOKEN, 'web_ro1_x>web_victim_abc')).status).toBe(403)
  })

  it('a real child session of the token\'s own root is still addressable', async () => {
    const res = await history(RO_TOKEN, 'web_ro1_root>sid_child')
    expect(res.status).toBe(200)
    expect(((await res.json()) as { sessionId: string }).sessionId).toBe('web_ro1_root>sid_child')
    expect((await history(RO_TOKEN, 'web_ro1_root')).status).toBe(200)
  })

  it('a full token can still read any child, but never mints a root under a `>` id', async () => {
    expect((await history(FULL_TOKEN, 'web_ro1_root>sid_child')).status).toBe(200)
    const forged = 'sid_any>web_victim_abc'
    const res = await chat(FULL_TOKEN, { message: 'hi', sessionId: forged })
    expect(res.status).toBe(200)
    expect(await res.text()).toMatch(/"type":"error".*Invalid session id/)
    expect(rowExists(forged)).toBe(false)
  })

  it('canAddressSession: child row must hang off the id minus its leaf', () => {
    const ro = getAccount(db, 'ro1')!
    expect(canAddressSession(ro, 'web_ro1_root')).toBe(true)
    expect(canAddressSession(ro, 'web_ro1_root>sid_child')).toBe(true)
    expect(canAddressSession(ro, 'web_ro1_x>web_victim_abc')).toBe(false)
    expect(canAddressSession(ro, 'web_ro1_root>unknown')).toBe(false)
    expect(canAddressSession(ro, 'web_victim_abc')).toBe(false)
  })
})

describe('implicit active session follows the account\'s current access level', () => {
  it('an override set while full stops pointing at a foreign session after a downgrade', async () => {
    seedRow('web_sw1_own', 3000)
    seedRow('sid_foreign', 9000) // newest root → index 1 in a full `/session list`
    const sw = await chat(SW_TOKEN, { message: '/session switch 1' })
    expect(await sw.text()).toContain('"sessionId":"sid_foreign"')
    const before = (await (await history(SW_TOKEN)).json()) as { sessionId: string | null }
    expect(before.sessionId).toBe('sid_foreign')

    updateAccount(db, 'sw1', { accessLevel: 'readonly' })
    const after = (await (await history(SW_TOKEN)).json()) as { sessionId: string | null }
    expect(after.sessionId).toBe('web_sw1_own')

    // The foreign override was discarded, not just skipped: an upgrade back
    // to full does not silently revive it.
    updateAccount(db, 'sw1', { accessLevel: 'full' })
    const revived = (await (await history(SW_TOKEN)).json()) as { sessionId: string | null }
    expect(revived.sessionId).toBe('web_sw1_own')
  })
})
