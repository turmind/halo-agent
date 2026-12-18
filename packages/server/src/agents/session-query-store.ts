import { internalSessionsDb, type HaloDb } from '../db/index.js'
import { agentSessions } from '../db/schema.js'
import { eq, and, isNull, desc, lt, gte, inArray } from 'drizzle-orm'
import type { SessionInfo, SessionTreeNode } from './session-manager.js'
import { isInternalAgent, sessionMetaDb } from '../sessions/session-store.js'

/**
 * Surface that SessionQueryStore needs from SessionManager. The manager exposes
 * all three structurally, so it passes `this` to the constructor. Status
 * derivation is the only reason the in-memory session map is here: a session
 * with a live `promise` reads as `running` even before its row's `stoppedAt`
 * is written. Everything else is pure SQLite + projection.
 */
export interface SessionQueryStoreHost {
  readonly workspaceRoot: string
  getDb(): HaloDb
  /** In-memory active session (if loaded) — `promise !== null` ⇒ status 'running'. */
  getSession(id: string): { promise: Promise<string> | null } | undefined
}

/**
 * SessionQueryStore — read-only session metadata queries and the
 * row → SessionInfo / SessionTreeNode projection. Carved out of SessionManager
 * (the second cluster after SessionUIStore); it touches SQLite + the in-memory
 * map only to read, never to mutate, so it has no state of its own.
 */
export class SessionQueryStore {
  private db: HaloDb

  constructor(private host: SessionQueryStoreHost) {
    this.db = host.getDb()
  }

  /**
   * List sessions, paginated, with all filters pushed down to SQL.
   *
   *   - `parentId === undefined` → no parent filter (any depth)
   *   - `parentId === null`      → top-level only (`parent_id IS NULL`)
   *   - `parentId === '<id>'`    → direct children of that session
   *   - `prefix`                 → channel scope (id range query, uses pk index)
   *   - `cursor` (epoch ms)      → keyset pagination on `updated_at`
   *   - `limit`                  → page size; default 50
   *
   * Returns `nextCursor` set to the last row's `updated_at` when there are
   * more rows past this page (computed via fetch-N+1). Callers that don't
   * care about pagination can ignore it.
   *
   * Why range query for prefix instead of `LIKE 'wx_user_%'`: sqlite LIKE
   * with leading `_` (a single-char wildcard) doesn't always pick up the
   * pk index, and prefix strings legitimately contain `_`. `id >= prefix
   * AND id < prefix + '￿'` is unambiguous and index-friendly.
   */
  listSessions(opts?: {
    parentId?: string | null
    prefix?: string
    /** When true, exclude sub-agent sessions (parent_id IS NULL). Used by
     *  channel `/list` / `/switch` to show only the user's own root
     *  conversations. */
    rootOnly?: boolean
    includeArchived?: boolean
    /** Exact `description` match (one of) — a channel owner record, see
     *  CommandContext.ownsSession. Filtered in SQL, before order + limit. */
    descriptions?: readonly string[]
    limit?: number
    cursor?: number
  }): { sessions: SessionInfo[]; nextCursor: number | null } {
    const limit = Math.max(1, Math.min(500, opts?.limit ?? 50))

    const conditions = [] as Array<ReturnType<typeof eq>>
    if (opts?.parentId === null) conditions.push(isNull(agentSessions.parentId) as never)
    else if (typeof opts?.parentId === 'string') conditions.push(eq(agentSessions.parentId, opts.parentId))

    if (opts?.prefix) {
      conditions.push(gte(agentSessions.id, opts.prefix) as never)
      conditions.push(lt(agentSessions.id, opts.prefix + '￿') as never)
    }
    // Caller opt-in: keep only root sessions (parent_id IS NULL). Channel
    // `/list` / `/switch` set this so the user's session list shows their
    // own conversations, not the internal sub-agents those conversations
    // spawn. Other callers that want all matching rows (including subs)
    // simply omit it — the prefix range-scan still works as before.
    if (opts?.rootOnly) {
      conditions.push(isNull(agentSessions.parentId) as never)
    }
    if (opts?.descriptions) conditions.push(inArray(agentSessions.description, [...opts.descriptions]) as never)

    if (!opts?.includeArchived) conditions.push(isNull(agentSessions.archivedAt) as never)

    if (typeof opts?.cursor === 'number') {
      conditions.push(lt(agentSessions.updatedAt, opts.cursor) as never)
    }

    // Fetch limit+1 so we can tell whether more pages exist without a
    // second COUNT query. Drop the extra row before mapping.
    const rows = this.db.select().from(agentSessions)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(agentSessions.updatedAt))
      .limit(limit + 1)
      .all()

    const hasMore = rows.length > limit
    const page = hasMore ? rows.slice(0, limit) : rows
    const nextCursor = hasMore ? page[page.length - 1].updatedAt : null

    const activeParents = this.computeActiveParents(page.map((r) => r.id))
    return {
      sessions: page.map((row) => this.toSessionInfo(row, activeParents)),
      nextCursor,
    }
  }

  /**
   * One-shot batched lookup: which of the given session ids have at least
   * one live child (non-stopped, non-archived). Replaces the per-row
   * "select active child" subquery that `toSessionInfo` would otherwise
   * fire N times for an N-row listing. Single SQL with `parent_id IN
   * (...)` against the `idx_agent_sessions_parent_id` index — typical
   * page (30 ids) finishes in well under 1ms.
   */
  private computeActiveParents(ids: string[]): Set<string> {
    if (ids.length === 0) return new Set()
    const rows = this.db.select({ parentId: agentSessions.parentId })
      .from(agentSessions)
      .where(and(
        inArray(agentSessions.parentId, ids),
        isNull(agentSessions.stoppedAt),
        isNull(agentSessions.archivedAt),
      ))
      .all()
    const out = new Set<string>()
    for (const r of rows) {
      if (r.parentId !== null) out.add(r.parentId)
    }
    return out
  }

  /**
   * Return every descendant of any session in `rootIds` (transitive — children,
   * grandchildren, etc.). One SQL query per root, using the hierarchical id
   * format `root>child>grandchild` and a keyset range scan on the pk index.
   *
   * Used by the admin sidebar to build full session trees in one shot
   * without recursive lazy-loading. For the typical N=30 page size, this
   * is 30 indexed range scans — orders of magnitude cheaper than
   * `select all from agent_sessions` and 0 round-trips per expand.
   */
  listDescendants(rootIds: string[], opts?: { includeArchived?: boolean }): SessionInfo[] {
    if (rootIds.length === 0) return []
    // Collect every descendant row first, then resolve status for all
    // of them in one batched activeParents query — avoids the N+1
    // subquery the per-row toSessionInfo would otherwise fire.
    const allRows: Array<typeof agentSessions.$inferSelect> = []
    for (const rootId of rootIds) {
      const conditions = [
        gte(agentSessions.id, rootId + '>'),
        lt(agentSessions.id, rootId + '>￿'),
      ]
      if (!opts?.includeArchived) conditions.push(isNull(agentSessions.archivedAt))
      const rows = this.db.select().from(agentSessions)
        .where(and(...conditions))
        .orderBy(desc(agentSessions.updatedAt))
        .all()
      allRows.push(...rows)
    }
    const activeParents = this.computeActiveParents(allRows.map((r) => r.id))
    return allRows.map((r) => this.toSessionInfo(r, activeParents))
  }

  /** Every descendant id of `rootId` (any depth, archived included) in one
   *  range query — ids are path-encoded (`parent>child>grandchild`, see
   *  SessionManager.createSession), so the `rootId>` prefix range IS the
   *  subtree. Replaces the per-level `WHERE parent_id = ?` recursion that
   *  cost one select per node. */
  listDescendantIds(rootId: string): string[] {
    return this.db.select({ id: agentSessions.id }).from(agentSessions)
      .where(and(gte(agentSessions.id, rootId + '>'), lt(agentSessions.id, rootId + '>￿')))
      .all()
      .map((r) => r.id)
  }

  /**
   * Find the most-recent session whose id starts with the given prefix.
   *
   * Hot path: every inbound channel message calls `findActiveSessionId`,
   * which used to pull the entire `agent_sessions` table into memory and
   * filter by string prefix. Replaced with this single-row keyset query
   * — at N=10000 it's roughly four orders of magnitude cheaper.
   */
  findLatestByPrefix(prefix: string, opts?: { descriptions?: readonly string[] }): SessionInfo | null {
    // Channel handlers (wechat / telegram / web / etc.) call this to find a
    // user's "current" root session by per-user prefix (e.g. `wx_<uid>_`).
    // Sub-agent session ids are hierarchical (`<root>>sid_xxx`) and share
    // the parent's prefix, so a plain range-scan would return the latest
    // sub-agent as "the user's active session" — routing the user's next
    // message into a sub-agent's conversation. Filter on `parent_id IS NULL`
    // to keep only root sessions; that's the semantic source of truth, the
    // `>`-in-id pattern is just an implementation detail.
    const row = this.db.select().from(agentSessions)
      .where(and(
        gte(agentSessions.id, prefix),
        lt(agentSessions.id, prefix + '￿'),
        isNull(agentSessions.parentId),
        isNull(agentSessions.archivedAt),
        // Owner record (CommandContext.ownsSession): filtered before the
        // order + limit, so another identity under the same prefix can't hide it.
        opts?.descriptions ? inArray(agentSessions.description, [...opts.descriptions]) : undefined,
      ))
      .orderBy(desc(agentSessions.createdAt))
      .limit(1)
      .get()
    return row ? this.toSessionInfo(row) : null
  }

  /** Look up a single session by ID. */
  getSessionById(sessionId: string): SessionInfo | null {
    const row = this.db.select().from(agentSessions)
      .where(eq(agentSessions.id, sessionId)).get()
    if (row) return this.toSessionInfo(row)
    // Internal-agent sessions keep their row in the global internal-sessions
    // db (their workspace may be an evo sandbox that's gone). Surface it as an
    // idle session so callers checking "does this session exist?" before
    // resume/createSession see them.
    const internal = internalSessionsDb().select().from(agentSessions)
      .where(eq(agentSessions.id, sessionId)).get()
    if (!internal) return null
    return {
      id: sessionId,
      parentId: null,
      agentId: internal.agentId,
      agentName: internal.agentName || internal.agentId,
      description: internal.description || internal.title || '',
      status: 'idle',
      accessLevel: null,
      workingDir: null,
      goalSessionId: null,
      createdAt: internal.createdAt,
      updatedAt: internal.updatedAt,
      stoppedAt: null,
      archivedAt: null,
      title: internal.title ?? null,
      exchangeCount: internal.exchangeCount,
      contextTokens: internal.contextTokens,
      totalOutputTokens: internal.totalOutputTokens,
    }
  }

  /**
   * Build the full session tree rooted at `rootId` (its direct + transitive
   * children). Includes archived sessions for completeness — callers that want
   * a live-only view should filter on `status` themselves.
   *
   * Returns null if `rootId` is unknown.
   */
  getSessionTree(rootId: string): SessionTreeNode | null {
    const root = this.getSessionById(rootId)
    if (!root) return null
    const build = (parent: SessionInfo): SessionTreeNode => {
      // No limit here intentionally — getSessionTree is used by archive /
      // delete cascades, which must enumerate every descendant. A practical
      // cap of 10k per parent is plenty: sub-agent fan-out beyond that is
      // an unrelated bug.
      const { sessions: children } = this.listSessions({
        parentId: parent.id,
        includeArchived: true,
        limit: 10_000,
      })
      return {
        id: parent.id,
        agentName: parent.agentName,
        status: parent.status,
        archived: parent.archivedAt != null,
        createdAt: parent.createdAt,
        description: parent.description,
        children: children.map(build),
      }
    }
    return build(root)
  }

  /**
   * `activeParents` is an optional pre-computed set of session ids that
   * have at least one non-stopped, non-archived child. List callers
   * (`listSessions`, `listDescendants`) build this set with one batched
   * SQL query for the entire page so per-row status resolution avoids
   * the N+1 child-lookup. Single-row callers (`getSessionById`,
   * `findLatestByPrefix`) omit it and fall back to the per-row query —
   * negligible at N=1.
   */
  private toSessionInfo(
    row: typeof agentSessions.$inferSelect,
    activeParents?: Set<string>,
  ): SessionInfo {
    const inMemory = this.host.getSession(row.id)
    let status: 'running' | 'idle' | 'stopped'
    if (row.stoppedAt) {
      status = 'stopped'
    } else if (inMemory?.promise !== null && inMemory?.promise !== undefined) {
      status = 'running'
    } else if (activeParents) {
      status = activeParents.has(row.id) ? 'running' : 'idle'
    } else {
      const activeChild = this.db.select({ id: agentSessions.id }).from(agentSessions)
        .where(and(eq(agentSessions.parentId, row.id), isNull(agentSessions.stoppedAt), isNull(agentSessions.archivedAt)))
        .get()
      status = activeChild ? 'running' : 'idle'
    }
    // An internal session's metadata lives in the global db (sessionMetaDb):
    // its workspace row only carries the lifecycle columns.
    const meta = isInternalAgent(row.agentId)
      ? sessionMetaDb(this.db, row.agentId).select().from(agentSessions).where(eq(agentSessions.id, row.id)).get() ?? row
      : row
    return {
      id: row.id,
      parentId: row.parentId,
      agentId: row.agentId,
      agentName: row.agentName || row.agentId,
      description: row.description ?? '',
      status,
      accessLevel: (row.accessLevel as 'readonly' | 'workspace' | 'full' | null | undefined) ?? null,
      workingDir: row.workingDir || null,
      goalSessionId: row.goalSessionId ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      stoppedAt: row.stoppedAt,
      archivedAt: row.archivedAt,
      title: meta.title ?? null,
      exchangeCount: meta.exchangeCount ?? null,
      contextTokens: meta.contextTokens ?? null,
      totalOutputTokens: meta.totalOutputTokens ?? null,
    }
  }
}
