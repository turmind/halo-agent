import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BaseMessage } from '@wecom/aibot-node-sdk'
import { SessionManager } from '../src/agents/session-manager.js'
import { createChannelDb, type ChannelDb } from '../src/db/channel-db.js'
import { InboundBridge, deliverInbound } from '../src/channels/shared/inbound.js'
import { dispatchCommand, findActiveSessionId, type CommandContext } from '../src/channels/shared/commands.js'
import { pickConversation, ownedByLabel } from '../src/channels/wecom/handler.js'
import { sessionPrefix } from '../src/channels/shared/session-prefix.js'
import { agentSessions } from '../src/db/schema.js'

/**
 * WeCom conversation identity (Continuum scan, 2026-12). Session keys are
 * `normalizeWecomId(userid)` (lossy: `zhang.san` ≡ `zhang-san`) inside a
 * `_`-delimited prefix (`wecom_zhang_` is a string prefix of every
 * `wecom_zhang_san_…`), so the prefix alone let one user land in, list and
 * switch into another user's session. Ownership is now the session row's
 * description — `WeCom: <raw userid>` / `WeCom group: <raw chatid>`, written
 * by every WeCom session create since the channel shipped — so existing
 * sessions keep resolving with no id rewrite or migration.
 *
 * Driven through the real shared seam (`deliverInbound`, `dispatchCommand`)
 * with the real `pickConversation`; sessions are compacting in-memory stubs
 * so `sendUserMessage` queues and no model runtime is built.
 */

let ws: string
let secretsDir: string
let sm: SessionManager
let channelDb: ChannelDb

const msg = (userid: string): BaseMessage => ({ msgid: 'm1', aibotid: 'bot', chattype: 'single', from: { userid }, msgtype: 'text' })

function seed(id: string, createdAt: number, description: string): void {
  sm.getDb().insert(agentSessions).values({
    id, parentId: null, agentId: 'default', agentName: 'Default',
    description, workingDir: null, accessLevel: null,
    createdAt, updatedAt: createdAt, stoppedAt: null, archivedAt: null,
  }).run()
  const stub = { accessLevel: null, isCompacting: true, promise: null, messageQueue: [] as Array<{ text: string }> }
  ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, stub)
}

/** `n` sessions of another identity under the same prefix, all newer (by
 *  createdAt AND updatedAt) than anything the owner has. */
function seedOthers(prefix: string, description: string, n: number): void {
  const rows = Array.from({ length: n }, (_, i) => ({
    id: `${prefix}${String(i).padStart(4, '0')}`, parentId: null, agentId: 'default', agentName: 'Default',
    description, workingDir: null, accessLevel: null,
    createdAt: 10_000 + i, updatedAt: 10_000 + i, stoppedAt: null, archivedAt: null,
  }))
  for (let i = 0; i < rows.length; i += 100) sm.getDb().insert(agentSessions).values(rows.slice(i, i + 100)).run()
}

/** One single-chat text through the shared tail, with the args wecom's
 *  handleInbound passes. */
function deliver(userid: string, overrides: Map<string, string>, accessLevel: 'full' | 'readonly' = 'readonly'): Promise<string> {
  const conv = pickConversation(msg(userid))
  const bridge = new InboundBridge<{ chatId: string }>({
    channel: 'wecom',
    makeResponder: () => ({ handle() {}, close: async () => {} }) as never,
  })
  return deliverInbound({
    sm, db: channelDb, accountId: 'wc-acc', bridge,
    chatKey: conv.chatKey,
    tagKey: conv.chatKey,
    sessionPrefix: sessionPrefix('wecom', conv.key),
    ownsSession: ownedByLabel(conv.label),
    activeOverrides: overrides,
    accountAccessLevel: accessLevel,
    workspacePath: ws,
    sessionLabel: conv.label,
    route: { chatId: conv.chatId },
    lang: 'en',
    sendHint: async () => {},
    uiText: 'hi', agentText: 'hi', userTag: conv.userid,
  })
}

function cmdCtx(userid: string, overrides: Map<string, string>): CommandContext {
  const conv = pickConversation(msg(userid))
  return {
    sm, userId: conv.chatKey, sessionPrefix: sessionPrefix('wecom', conv.key), ownsSession: ownedByLabel(conv.label),
    accessLevel: 'readonly', channelLabel: conv.label, activeOverrides: overrides, workspacePath: ws, lang: 'en',
  }
}

beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), 'halo-wecom-identity-ws-'))
  secretsDir = mkdtempSync(join(tmpdir(), 'halo-wecom-identity-db-'))
  sm = new SessionManager(ws)
  channelDb = createChannelDb(secretsDir)
})

afterEach(() => {
  rmSync(ws, { recursive: true, force: true })
  rmSync(secretsDir, { recursive: true, force: true })
})

describe('colliding WeCom userids stay separated', () => {
  it('prefix-related ids: zhang never lands in zhang_san\'s newer session', async () => {
    seed('wecom_zhang_1', 1000, 'WeCom: zhang')
    seed('wecom_zhang_san_2', 2000, 'WeCom: zhang_san')
    expect(await deliver('zhang', new Map())).toBe('wecom_zhang_1')
    expect(await deliver('zhang_san', new Map())).toBe('wecom_zhang_san_2')
  })

  it('ids that fold to one key (zhang.san / zhang-san) resolve to their own sessions', async () => {
    seed('wecom_zhang-san_1', 1000, 'WeCom: zhang-san')
    seed('wecom_zhang-san_2', 2000, 'WeCom: zhang.san')
    expect(await deliver('zhang-san', new Map())).toBe('wecom_zhang-san_1')
    expect(await deliver('zhang.san', new Map())).toBe('wecom_zhang-san_2')
  })

  it('a full account is separated too (the fallback lookup is the same)', async () => {
    seed('wecom_zhang_1', 1000, 'WeCom: zhang')
    seed('wecom_zhang_san_2', 2000, 'WeCom: zhang_san')
    expect(await deliver('zhang', new Map(), 'full')).toBe('wecom_zhang_1')
  })

  it('/session list and switch show only the caller\'s own sessions', async () => {
    seed('wecom_zhang_1', 1000, 'WeCom: zhang')
    seed('wecom_zhang_san_2', 2000, 'WeCom: zhang_san')
    const overrides = new Map<string, string>()
    const list = await dispatchCommand(cmdCtx('zhang', overrides), '/session', 'list')
    expect(list?.text.match(/^\D*\d+\. /gm)?.length).toBe(1)
    expect((await dispatchCommand(cmdCtx('zhang', overrides), '/session', 'switch 2'))?.switchTo).toBeUndefined()
    expect((await dispatchCommand(cmdCtx('zhang', overrides), '/session', 'switch 1'))?.switchTo).toBe('wecom_zhang_1')
  })

  it('an override naming another user\'s session under the same prefix is dropped', () => {
    seed('wecom_zhang_1', 1000, 'WeCom: zhang')
    seed('wecom_zhang_san_2', 2000, 'WeCom: zhang_san')
    const overrides = new Map([['zhang', 'wecom_zhang_san_2']])
    const ctx = cmdCtx('zhang', overrides)
    expect(findActiveSessionId(sm, ctx.userId, ctx.sessionPrefix, overrides, 'readonly', ctx.ownsSession)).toBe('wecom_zhang_1')
    expect(overrides.has('zhang')).toBe(false)
  })
})

// The owner record is filtered in SQL before order + limit: a busier user
// under an overlapping prefix (`ann_` ⊂ `ann_lee_`) can't push the owner's
// sessions out of the 50-row list page or the latest-session lookup.
describe('a busier prefix-overlapping user never hides the owner\'s sessions', () => {
  for (const n of [60, 520]) {
    it(`${n} newer sessions of ann_lee: ann still lists, finds and reuses her own`, async () => {
      seed('wecom_ann_own', 1000, 'WeCom: ann')
      seedOthers('wecom_ann_lee_', 'WeCom: ann_lee', n)

      const list = await dispatchCommand(cmdCtx('ann', new Map()), '/session', 'list')
      expect(list?.text.match(/^\D*\d+\. /gm)?.length).toBe(1)
      expect((await dispatchCommand(cmdCtx('ann', new Map()), '/session', 'switch 1'))?.switchTo).toBe('wecom_ann_own')

      const ctx = cmdCtx('ann', new Map())
      expect(findActiveSessionId(sm, ctx.userId, ctx.sessionPrefix, new Map(), 'readonly', ctx.ownsSession)).toBe('wecom_ann_own')
      expect(await deliver('ann', new Map())).toBe('wecom_ann_own')
      expect(sm.listSessions({ prefix: 'wecom_ann_', descriptions: ['WeCom: ann'] }).sessions).toHaveLength(1)
    })
  }
})

describe('legacy WeCom sessions keep resolving', () => {
  it('a pre-upgrade single-chat session (normalized key, raw id in its description) is reused, not replaced', async () => {
    seed('wecom_a-b-c_m1', 1000, 'WeCom: a@b.c')
    expect(await deliver('a@b.c', new Map())).toBe('wecom_a-b-c_m1')
    expect(sm.listSessions({ prefix: 'wecom_' }).sessions).toHaveLength(1)
  })

  it('a pre-upgrade group session resolves by its chatid label', () => {
    seed('wecom_wr-grp-1_m1', 1000, 'WeCom group: wr.grp@1')
    const conv = pickConversation({ ...msg('bob'), chattype: 'group', chatid: 'wr.grp@1' })
    expect(conv.label).toBe('WeCom group: wr.grp@1')
    expect(findActiveSessionId(sm, conv.chatKey, sessionPrefix('wecom', conv.key), new Map(), 'readonly', ownedByLabel(conv.label))).toBe('wecom_wr-grp-1_m1')
  })
})
