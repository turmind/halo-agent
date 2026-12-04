import type { SessionMeta } from '@/shared/components/session-list-dropdown'

/**
 * Folding a stateless cron job's per-run root sessions into one list group
 * (Explorer chat session list + the phone's session sheet). Pure — the
 * React side (job labels, open state, live status) lives in session-list.
 */

/** A cron job as the grouping needs it (GET /api/cron/jobs). */
export interface CronJobLabel {
  id: string
  label: string | null
}

export interface SessionGroup {
  /** The runs' shared id prefix (`<job session id>`) — also the open-state key. */
  key: string
  /** The job's label, else its id; a job that is gone → the prefix. */
  label: string
  /** Newest first (updatedAt, like the list). */
  sessions: SessionMeta[]
}

export type SessionItem =
  | { kind: 'session'; session: SessionMeta }
  | { kind: 'group'; group: SessionGroup }

/** How far a run suffix's time may sit from the session's createdAt: the
 *  runner stamps the id at fire time and creates the session moments later. */
const RUN_SUFFIX_SLACK_MS = 60 * 60 * 1000

/** The job prefix of a stateless cron run's session id, else null. The id is
 *  `perRunSessionId` (server cron/runner.ts): the job's own session id plus
 *  `-<base36 fire ms>`. The suffix has no `-`, so dropping the last segment
 *  is exactly the `<job prefix>-` match for a known job — and the fallback
 *  for a job that is gone. Either way the suffix must decode to a time near
 *  createdAt, so a stateful id with a trailing segment (`cron-real-advisor-
 *  daily`, a job id `cron-<ts>-<rand>`) never reads as a run. */
export function cronRunPrefix(s: Pick<SessionMeta, 'id' | 'createdAt'>): string | null {
  if (!s.id.startsWith('cron-')) return null
  const dash = s.id.lastIndexOf('-')
  // `cron-<x>-<suffix>`: the prefix is more than the bare `cron`.
  if (dash < 6) return null
  const suffix = s.id.slice(dash + 1)
  if (!/^[0-9a-z]+$/.test(suffix)) return null
  if (Math.abs(s.createdAt - parseInt(suffix, 36)) > RUN_SUFFIX_SLACK_MS) return null
  return s.id.slice(0, dash)
}

/** The list's rows: per-run sessions of one job become a group once there are
 *  two or more of them; everything else (a lone run, a stateful job's session,
 *  plain sessions) stays a row. A group sits where its newest session was. */
export function groupCronRuns(sessions: SessionMeta[], jobs: CronJobLabel[]): SessionItem[] {
  // A job's runs are prefixed with its own session id — `effectiveSessionId`
  // without a picked session: the id, `cron-` added when it lacks one.
  const jobByPrefix = new Map(jobs.map((j) => [j.id.startsWith('cron-') ? j.id : `cron-${j.id}`, j]))
  const runsByKey = new Map<string, SessionMeta[]>()
  const keyOf = new Map<string, string>()
  for (const s of sessions) {
    const key = cronRunPrefix(s)
    if (!key) continue
    keyOf.set(s.id, key)
    const runs = runsByKey.get(key)
    if (runs) runs.push(s)
    else runsByKey.set(key, [s])
  }
  for (const runs of runsByKey.values()) runs.sort((a, b) => b.updatedAt - a.updatedAt)

  const items: SessionItem[] = []
  for (const s of sessions) {
    const key = keyOf.get(s.id)
    const runs = key ? runsByKey.get(key) : undefined
    if (!key || !runs || runs.length < 2) {
      items.push({ kind: 'session', session: s })
      continue
    }
    if (runs[0] !== s) continue
    const job = jobByPrefix.get(key)
    items.push({ kind: 'group', group: { key, label: job ? job.label || job.id : key, sessions: runs } })
  }
  return items
}

export type SessionStatus = 'busy' | 'unread' | 'idle'

/** One status for a row or a group: busy (a loaded tab streams) wins over
 *  unread, unread over idle — a group shows its loudest session's. */
export function sessionStatus(members: { busy: boolean; unread: boolean }[]): SessionStatus {
  return members.some((m) => m.busy) ? 'busy' : members.some((m) => m.unread) ? 'unread' : 'idle'
}
