import { describe, it, expect } from 'vitest'
import { cronRunPrefix, groupCronRuns, sessionStatus, type SessionItem } from '../src/features/chat/session-groups'
import type { SessionMeta } from '../src/shared/components/session-list-dropdown'

/**
 * Contract: the Explorer chat session list folds a stateless cron job's
 * per-run root sessions (`<job session id>-<base36 fire ms>`, server
 * `perRunSessionId`) into one group once there are two or more; a lone run, a
 * stateful job's session and plain sessions stay rows. A group sits where its
 * newest session was, holds its runs newest first, and is titled by the job's
 * label (its id when unlabeled, the id prefix when the job is gone). Its
 * status is its loudest session's.
 */

const T0 = 1796344200000

/** A per-run session of `prefix`, fired at `at`, last active at `updated`. */
function run(prefix: string, at: number, updated = at + 90_000): SessionMeta {
  return session(`${prefix}-${at.toString(36)}`, at + 2, updated)
}

function session(id: string, createdAt: number, updatedAt = createdAt): SessionMeta {
  return { id, agentId: 'default', agentName: 'Default', title: id, createdAt, updatedAt, exchangeCount: 1 }
}

/** The list's server order: updatedAt desc. */
const byUpdated = (list: SessionMeta[]) => [...list].sort((a, b) => b.updatedAt - a.updatedAt)

const shape = (items: SessionItem[]) => items.map((i) => i.kind === 'session' ? i.session.id : `[${i.group.label}: ${i.group.sessions.map((s) => s.id).join(', ')}]`)

const DAY = 86_400_000

describe('cronRunPrefix', () => {
  it('drops the base36 fire time of a per-run id, job ids with dashes included', () => {
    const s = run('cron-59f4ba16-6zbsz8', T0)
    expect(s.id).toBe(`cron-59f4ba16-6zbsz8-${T0.toString(36)}`)
    expect(cronRunPrefix(s)).toBe('cron-59f4ba16-6zbsz8')
  })

  it('a stateful job session or a custom id with a trailing segment is not a run', () => {
    // The job's own session = the job id `cron-<ts36>-<rand>`: the rand isn't a time.
    expect(cronRunPrefix(session('cron-59f4ba16-6zbsz8', T0))).toBeNull()
    expect(cronRunPrefix(session('cron-real-advisor-daily', T0))).toBeNull()
    expect(cronRunPrefix(session('cron-cron-05ae7c66d-astock1', T0))).toBeNull()
    expect(cronRunPrefix(session('sid_mx8fx1y5_5hok2w', T0))).toBeNull()
    // A base36 suffix that decodes to a time far from createdAt.
    expect(cronRunPrefix(session(`cron-x-${(T0 - 2 * DAY).toString(36)}`, T0))).toBeNull()
  })
})

describe('groupCronRuns', () => {
  const jobs = [
    { id: 'cron-59f4ba16-6zbsz8', label: '08:30美股补拉' },
    { id: 'cron-274a1473-uyspld', label: null },
    { id: 'nightly', label: 'Nightly' },
  ]

  it('groups a known job\'s runs by its id prefix, titled by its label (id when unlabeled)', () => {
    const list = byUpdated([
      run('cron-59f4ba16-6zbsz8', T0), run('cron-59f4ba16-6zbsz8', T0 + DAY),
      run('cron-274a1473-uyspld', T0), run('cron-274a1473-uyspld', T0 + 2 * DAY),
      // A custom job id without the prefix runs under `cron-<id>`.
      run('cron-nightly', T0 - DAY), run('cron-nightly', T0 - 2 * DAY),
    ])
    const groups = groupCronRuns(list, jobs).flatMap((i) => (i.kind === 'group' ? [i.group] : []))
    expect(groups.map((g) => [g.key, g.label, g.sessions.length])).toEqual([
      ['cron-274a1473-uyspld', 'cron-274a1473-uyspld', 2],
      ['cron-59f4ba16-6zbsz8', '08:30美股补拉', 2],
      ['cron-nightly', 'Nightly', 2],
    ])
  })

  it('a job that is gone still groups by the id prefix, titled by it', () => {
    const items = groupCronRuns(byUpdated([run('cron-gone-abc', T0), run('cron-gone-abc', T0 + DAY)]), jobs)
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ kind: 'group', group: { key: 'cron-gone-abc', label: 'cron-gone-abc' } })
  })

  it('a lone run stays a plain row', () => {
    const lone = run('cron-59f4ba16-6zbsz8', T0)
    expect(groupCronRuns([lone, session('a', T0)], jobs)).toEqual([
      { kind: 'session', session: lone },
      { kind: 'session', session: session('a', T0) },
    ])
  })

  it('stateful job sessions and plain sessions are left as they are', () => {
    const list = byUpdated([
      session('cron-59f4ba16-6zbsz8', T0, T0 + 5),
      session('cron-cron-05ae7c66d-astock1', T0, T0 + 4),
      session('cron-real-advisor-daily', T0, T0 + 3),
      session('sid_a', T0, T0 + 2),
    ])
    expect(groupCronRuns(list, jobs)).toEqual(list.map((s) => ({ kind: 'session', session: s })))
  })

  it('a group takes its newest session\'s place; its runs are newest first', () => {
    const p = 'cron-59f4ba16-6zbsz8'
    const list = byUpdated([
      session('plain-new', T0, T0 + 3 * DAY),
      run(p, T0 + 2 * DAY),
      session('plain-mid', T0, T0 + DAY + 100_000),
      run(p, T0 + DAY),
      run(p, T0),
      session('plain-old', T0 - DAY),
    ])
    expect(shape(groupCronRuns(list, jobs))).toEqual([
      'plain-new',
      `[08:30美股补拉: ${p}-${(T0 + 2 * DAY).toString(36)}, ${p}-${(T0 + DAY).toString(36)}, ${p}-${T0.toString(36)}]`,
      'plain-mid',
      'plain-old',
    ])
  })

  it('places the group by its newest run even when the list is out of order', () => {
    const p = 'cron-59f4ba16-6zbsz8'
    const older = run(p, T0)
    const newer = run(p, T0 + DAY)
    const items = groupCronRuns([older, session('plain', T0, T0 + DAY), newer], jobs)
    expect(shape(items)).toEqual(['plain', `[08:30美股补拉: ${newer.id}, ${older.id}]`])
  })
})

describe('sessionStatus', () => {
  it('busy wins over unread, unread over idle — a group shows its loudest run', () => {
    const idle = { busy: false, unread: false }
    expect(sessionStatus([idle, idle])).toBe('idle')
    expect(sessionStatus([idle, { busy: false, unread: true }])).toBe('unread')
    expect(sessionStatus([{ busy: false, unread: true }, idle, { busy: true, unread: false }])).toBe('busy')
    expect(sessionStatus([])).toBe('idle')
  })
})
