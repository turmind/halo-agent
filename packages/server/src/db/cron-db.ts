/**
 * Cron tasks global db.
 *
 * Lives at `~/.halo/global/cron.db`. Holds the cross-workspace cron task
 * queue (jobs + run history). Jobs are the user-defined schedules; runs
 * are the per-execution audit trail (status, log path, timing).
 *
 * Lifecycle:
 *   cron_jobs:  enabled (cron schedule active) | disabled (paused)
 *   cron_runs:  running → succeeded | failed | timeout; skipped (never ran)
 *
 * Job execution itself happens in `cron/runner.ts` (its own fire timers +
 * the server's SessionManager, in-process). DB only persists state.
 */
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { sqliteTable, text, integer } from 'drizzle-orm/sqlite-core'
import path from 'node:path'
import fs from 'node:fs'
import { runMigrations, addColumnIfMissing, type Migration } from './migrate.js'
import { restrictDbFileMode } from './file-mode.js'

export const cronJobs = sqliteTable('cron_jobs', {
  id: text('id').primaryKey(),
  /** Human label shown in UI. Optional — auto-generated from schedule + agent if unset. */
  label: text('label'),
  /** Workspace path the cli runs against. Must exist when the schedule fires;
   *  if missing, the run is recorded as failed with a clear reason. */
  workspacePath: text('workspace_path').notNull(),
  /** Agent id the cli invokes (e.g. 'default', 'executor', or a workspace-defined one). */
  agentId: text('agent_id').notNull(),
  /** The natural-language prompt the cli runs with. */
  userPrompt: text('user_prompt').notNull(),
  /** Standard 5- or 6-field cron expression. croner handles both.
   *  For at-mode (one-shot) jobs this is empty — `runAt` carries the
   *  fire time and `enabled` flips to 0 after the run completes. */
  schedule: text('schedule').notNull(),
  /** One-shot fire time (epoch ms). When set, the runner schedules a
   *  one-time croner from `new Date(runAt)` instead of parsing `schedule`,
   *  and finalize() flips `enabled` to 0 so it doesn't re-fire on reload.
   *  Mutually exclusive with `schedule` — exactly one is set per job. */
  runAt: integer('run_at'),
  /** IANA timezone name; null = host timezone. */
  timezone: text('timezone'),
  /** Non-null = a webhook job: fired by `POST /cron-hooks/<id>` (HMAC
   *  `X-Hub-Signature-256` or `Authorization: Bearer` with this secret), never
   *  by a timer — `schedule` is '' and `runAt` NULL. Stored in clear: HMAC
   *  verification needs it (plans/cron-in-process.md Q3). */
  webhookSecret: text('webhook_secret'),
  /** Max wall-clock seconds a single cron run may take (a server restart
   *  included) before the runner stops its session. NULL = default 3600
   *  (runner.ts RUN_TIMEOUT_SEC). Range 60–21600,
   *  enforced at the write points (REST routes / skill helper). */
  timeoutSec: integer('timeout_sec'),
  /** Root session id the job runs in. NULL = the job's own session (id =
   *  the job id; `cron-<id>` for a custom id without that prefix). A
   *  stateful job's agent is fixed once its session exists; to change it,
   *  delete that session or switch the job to a new session every run
   *  (`stateless`) — enforced at the write points. */
  sessionId: text('session_id'),
  /** Folder the run focuses on (workspace-relative, NULL = workspace root),
   *  applied to the session on every run — same semantics as a
   *  sub-agent's working_dir. Validated (inside the workspace, existing
   *  directory) at the write points and again at fire time. */
  workingDir: text('working_dir'),
  /** 1 = a fresh root session every run (`cron-<id>-<base36 ms>`, recorded on
   *  the run row); 0 = one stable session. Mutually exclusive with
   *  `sessionId` at the write points. */
  stateless: integer('stateless').notNull().default(0),
  /** Active window (epoch ms, null = unbounded) — recurring jobs only.
   *  The schedule fires only inside `[activeFrom, activeUntil)`; fires
   *  outside it are skipped silently (no cron_runs row). "Pause until X"
   *  = push activeFrom to X. Past activeUntil the job stays enabled (so it
   *  can be extended later) but is not scheduled. Run-now ignores the
   *  window. Set together with `runAt` is rejected at the write points. */
  activeFrom: integer('active_from'),
  activeUntil: integer('active_until'),
  /** JSON array of `{channelType, accountId}` records. Cron output (final
   *  assistant text) is dispatched to each one. Empty array = log only. */
  targets: text('targets').notNull().default('[]'),
  enabled: integer('enabled').notNull().default(1),
  /** Cached terminal status of the last run for quick list rendering. */
  lastRunStatus: text('last_run_status'),
  lastRunAt: integer('last_run_at'),
  lastRunId: text('last_run_id'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
})

export const cronRuns = sqliteTable('cron_runs', {
  id: text('id').primaryKey(),
  jobId: text('job_id').notNull(),
  /** 'manual' for run-now button; 'scheduled' for croner-fired; 'webhook'
   *  for a run started by webhook events (cron_events.run_id names them). */
  triggerKind: text('trigger_kind').notNull(),
  status: text('status').notNull(),
  startedAt: integer('started_at').notNull(),
  completedAt: integer('completed_at'),
  /** The run's final reply (+ `ℹ️` notice lines) — what gets sent to channels. */
  output: text('output'),
  /** Exit code of a cli-child run (rows from before in-process cron: 0 =
   *  success, 124 = timeout). NULL on in-process runs — `status` says it. */
  exitCode: integer('exit_code'),
  /** Free-form error/diagnostic. */
  failureReason: text('failure_reason'),
  /** Path to a cli-child run's log file (stdout+stderr tee) at
   *  `~/.halo/global/logs/cron/<runId>.log`. NULL on in-process runs: the
   *  session is the log. */
  logPath: text('log_path'),
  /** Per-target dispatch outcomes — JSON array of `{channelType, accountId, ok, error?}`.
   *  Lets the UI show "sent to telegram (1234), wechat failed: no chatId". */
  dispatchResults: text('dispatch_results'),
  /** OS pid of a cli-child run (builds before in-process cron). Lets boot
   *  recovery (cron/runner.ts recoverRuns, legacy branch) identify and reap a
   *  previous server generation's still-running cli — identity is re-verified
   *  against the process command line before any kill, so a reused pid is
   *  never killed by mistake. NULL on in-process runs. */
  pid: integer('pid'),
  /** Session this run ran in. Boot recovery reads its `reply_to` (and a
   *  legacy cli's fingerprint) — a stateless job's per-run id can't be
   *  re-derived from the job row. NULL on skipped rows and rows from before
   *  the column. */
  sessionId: text('session_id'),
  /** Workspace the run fired against (the job's at fire time) — where a
   *  stateless run's session lives, even after the job moves workspace or is
   *  deleted. NULL on rows from before the column whose job was already gone
   *  (deleteRuns falls back to the job row). */
  workspacePath: text('workspace_path'),
})

/** One webhook delivery. pending (received, not yet in a run) → injected
 *  (handed to run `run_id`'s session, `stamp` = its UI row / raw turn key) →
 *  done | failed with that run's outcome. Deduped per job on `delivery_id`. */
export const cronEvents = sqliteTable('cron_events', {
  id: text('id').primaryKey(),
  jobId: text('job_id').notNull(),
  /** X-GitHub-Delivery / Idempotency-Key / X-Request-Id, else sha256(body). */
  deliveryId: text('delivery_id').notNull(),
  /** X-GitHub-Event / X-Gitlab-Event — display only. */
  eventType: text('event_type'),
  receivedAt: integer('received_at').notNull(),
  state: text('state').notNull(),
  runId: text('run_id'),
  sessionId: text('session_id'),
  stamp: text('stamp'),
  /** The request body as received (utf-8). */
  payload: text('payload').notNull(),
})

const CREATE_SQL = `
CREATE TABLE IF NOT EXISTS cron_jobs (
  id              TEXT PRIMARY KEY,
  label           TEXT,
  workspace_path  TEXT NOT NULL,
  agent_id        TEXT NOT NULL,
  user_prompt     TEXT NOT NULL,
  schedule        TEXT NOT NULL,
  run_at          INTEGER,
  timezone        TEXT,
  webhook_secret  TEXT,
  timeout_sec     INTEGER,
  session_id      TEXT,
  working_dir     TEXT,
  stateless       INTEGER NOT NULL DEFAULT 0,
  active_from     INTEGER,
  active_until    INTEGER,
  targets         TEXT NOT NULL DEFAULT '[]',
  enabled         INTEGER NOT NULL DEFAULT 1,
  last_run_status TEXT,
  last_run_at     INTEGER,
  last_run_id     TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cron_jobs_enabled ON cron_jobs(enabled);
CREATE INDEX IF NOT EXISTS idx_cron_jobs_workspace ON cron_jobs(workspace_path);

CREATE TABLE IF NOT EXISTS cron_runs (
  id               TEXT PRIMARY KEY,
  job_id           TEXT NOT NULL,
  trigger_kind     TEXT NOT NULL,
  status           TEXT NOT NULL,
  started_at       INTEGER NOT NULL,
  completed_at     INTEGER,
  output           TEXT,
  exit_code        INTEGER,
  failure_reason   TEXT,
  log_path         TEXT,
  dispatch_results TEXT,
  pid              INTEGER,
  session_id       TEXT,
  workspace_path   TEXT
);
CREATE INDEX IF NOT EXISTS idx_cron_runs_job ON cron_runs(job_id, started_at);
CREATE INDEX IF NOT EXISTS idx_cron_runs_status ON cron_runs(status);

CREATE TABLE IF NOT EXISTS cron_events (
  id          TEXT PRIMARY KEY,
  job_id      TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  event_type  TEXT,
  received_at INTEGER NOT NULL,
  state       TEXT NOT NULL,
  run_id      TEXT,
  session_id  TEXT,
  stamp       TEXT,
  payload     TEXT NOT NULL,
  UNIQUE(job_id, delivery_id)
);
CREATE INDEX IF NOT EXISTS idx_cron_events_job ON cron_events(job_id, state);
CREATE INDEX IF NOT EXISTS idx_cron_events_run ON cron_events(run_id);
`

/** Ordered cron.db migrations (see migrate.ts). CREATE_SQL must always
 *  describe the full current shape; append a slot here for existing dbs. */
export const CRON_MIGRATIONS: Migration[] = [
  // v1: columns that pre-dated their features — `run_at` (at-mode one-shot
  // jobs), `timeout_sec` (per-job cli timeout), `cron_runs.pid` (orphan sweep).
  (s) => {
    addColumnIfMissing(s, 'cron_jobs', 'run_at', 'INTEGER')
    addColumnIfMissing(s, 'cron_jobs', 'timeout_sec', 'INTEGER')
    addColumnIfMissing(s, 'cron_runs', 'pid', 'INTEGER')
  },
  // v2: `session_id` — run the job in a chosen root session instead of cron-<jobId>.
  (s) => addColumnIfMissing(s, 'cron_jobs', 'session_id', 'TEXT'),
  // v3: `active_from` / `active_until` — recurring-job active window. Old
  // rows stay NULL = unbounded, same behaviour as before.
  (s) => {
    addColumnIfMissing(s, 'cron_jobs', 'active_from', 'INTEGER')
    addColumnIfMissing(s, 'cron_jobs', 'active_until', 'INTEGER')
  },
  // v4: the default session dropped its doubled prefix (`cron-<jobId>` →
  // the `cron-…` job id itself, runner.ts effectiveSessionId). Pin every job
  // that ever spawned a cli — so its history already lives in `cron-cron-…`
  // — to that session: a finished run (last_run_id), or a non-skipped run row
  // without one (first run still in flight across this upgrade's restart, or
  // an orphan an earlier sweep marked failed). The in-flight case matters:
  // the orphan sweep must fingerprint the orphan's `-s cron-cron-…`. Jobs
  // that never spawned take the new rule.
  (s) => s.exec(`
    UPDATE cron_jobs SET session_id = 'cron-' || id
    WHERE session_id IS NULL AND id LIKE 'cron-%'
      AND (last_run_id IS NOT NULL
        OR EXISTS (SELECT 1 FROM cron_runs WHERE cron_runs.job_id = cron_jobs.id AND cron_runs.status != 'skipped'))
  `),
  // v5: `working_dir` (job folder → `halo cli --dir`), `stateless` (fresh
  // session every run), `cron_runs.session_id` (the session a run used).
  (s) => {
    addColumnIfMissing(s, 'cron_jobs', 'working_dir', 'TEXT')
    addColumnIfMissing(s, 'cron_jobs', 'stateless', 'INTEGER NOT NULL DEFAULT 0')
    addColumnIfMissing(s, 'cron_runs', 'session_id', 'TEXT')
  },
  // v6: `cron_runs.workspace_path` — the workspace a run's session is in.
  // Backfilled from the job row; runs of an already-deleted job stay NULL.
  (s) => {
    addColumnIfMissing(s, 'cron_runs', 'workspace_path', 'TEXT')
    s.exec(`
      UPDATE cron_runs SET workspace_path = (SELECT workspace_path FROM cron_jobs WHERE cron_jobs.id = cron_runs.job_id)
      WHERE workspace_path IS NULL
    `)
  },
  // v7: webhook jobs — `webhook_secret` + the `cron_events` table (CREATE_SQL
  // already made it; the IF NOT EXISTS there covers an existing db).
  (s) => addColumnIfMissing(s, 'cron_jobs', 'webhook_secret', 'TEXT'),
]

export function createCronDb(globalDir: string) {
  fs.mkdirSync(globalDir, { recursive: true })
  const dbPath = path.join(globalDir, 'cron.db')
  // cron_jobs.webhook_secret authorizes /cron-hooks deliveries.
  restrictDbFileMode(dbPath)
  const sqlite = new Database(dbPath)
  sqlite.pragma('journal_mode = WAL')
  sqlite.exec(CREATE_SQL)
  runMigrations(sqlite, CRON_MIGRATIONS)
  return drizzle(sqlite, { schema: { cronJobs, cronRuns, cronEvents } })
}

export type CronDb = ReturnType<typeof createCronDb>

let _cronDb: CronDb | null = null
export function setCronDb(db: CronDb): void { _cronDb = db }
export function getCronDb(): CronDb {
  if (!_cronDb) throw new Error('[cron-db] getCronDb() called before setCronDb()')
  return _cronDb
}
