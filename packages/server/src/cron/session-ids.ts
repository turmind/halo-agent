/** The session ids cron runs in. Pure, no runner state: SessionManager reads
 *  them too, and cron/runner.ts (which re-exports them) registers the relay
 *  cron door when it loads. */

/** The session a job runs in: the picked root session, else its own —
 *  the job id itself (generated ids are already `cron-<ts>-<rand>`), or
 *  `cron-<id>` for a custom id without the prefix. Jobs that ran under the
 *  old always-prefix rule were pinned to their `cron-cron-…` session by
 *  CRON_MIGRATIONS v4, so their history continues. The one copy of this
 *  rule: the REST list returns it as `effectiveSessionId` for the admin. */
export function effectiveSessionId(job: { id: string; sessionId: string | null }): string {
  return job.sessionId ?? (job.id.startsWith('cron-') ? job.id : `cron-${job.id}`)
}

/** A stateless job's session for one fire: the job's own id (same no-double-
 *  prefix rule) plus a base36 ms suffix — a fresh root session every run. */
export function perRunSessionId(job: { id: string }, now = Date.now()): string {
  return `${effectiveSessionId({ id: job.id, sessionId: null })}-${now.toString(36)}`
}

/** Slack between a fire's start (the id suffix) and its session row's
 *  createdAt — same window as the admin's cronRunPrefix (session-groups.ts). */
const RUN_SUFFIX_SLACK_MS = 60 * 60 * 1000

/** Is this root session a stateless fire's, from its id and row alone? A
 *  perRunSessionId is `cron-<x>-<base36 fire ms>`, created right at that
 *  time; a stateful job's id with a trailing segment (`cron-<ts>-<rand>`)
 *  never decodes near its createdAt. */
export function isPerRunSessionId(id: string, createdAt: number): boolean {
  if (!id.startsWith('cron-')) return false
  const dash = id.lastIndexOf('-')
  if (dash < 6) return false
  const suffix = id.slice(dash + 1)
  return /^[0-9a-z]+$/.test(suffix) && Math.abs(createdAt - parseInt(suffix, 36)) <= RUN_SUFFIX_SLACK_MS
}
