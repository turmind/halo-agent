import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { createDb, HALO_MIGRATIONS } from '../src/db/index.js'
import { createCronDb, CRON_MIGRATIONS } from '../src/db/cron-db.js'
import { createA2ADb, A2A_MIGRATIONS } from '../src/db/a2a-db.js'
import { runMigrations } from '../src/db/migrate.js'
import { rawSqlite } from '../src/db/raw-sqlite.js'

/**
 * `PRAGMA user_version` + ordered migration list (db/migrate.ts):
 *   - fresh db: schema.sql is already complete, v1 no-ops, stamp = list length
 *   - legacy db (user_version 0, missing columns): v1 adds them, stamp = list length
 *   - each slot runs exactly once, in its own transaction (a throw rolls it back)
 *   - a db stamped by a newer halo is tolerated (warn + continue), never rewound
 */

const AGENT_SESSION_COLS = [
  'working_dir', 'access_level', 'goal', 'goal_session_id', 'reply_to',
  'title', 'exchange_count', 'context_tokens', 'total_output_tokens', 'output', 'last_activity_at',
]

function userVersion(s: Database.Database): number {
  return s.pragma('user_version', { simple: true }) as number
}

function columnNames(s: Database.Database, table: string): string[] {
  return (s.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name)
}

function indexNames(s: Database.Database): string[] {
  return (s.prepare(`SELECT name FROM sqlite_master WHERE type='index'`).all() as Array<{ name: string }>).map((r) => r.name)
}

function withTmpDir(prefix: string, fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  try {
    fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

describe('halo.db migrations', () => {
  it('fresh createDb stamps user_version and has every column', () => {
    withTmpDir('halo-db-fresh-', (dir) => {
      const raw = rawSqlite(createDb(dir))
      try {
        expect(userVersion(raw)).toBe(HALO_MIGRATIONS.length)
        const cols = columnNames(raw, 'agent_sessions')
        for (const col of AGENT_SESSION_COLS) expect(cols, col).toContain(col)
      } finally {
        raw.close()
      }
    })
  })

  it('legacy db (user_version 0, pre-ALTER columns only) is brought to the current shape', () => {
    withTmpDir('halo-db-legacy-', (dir) => {
      const legacy = new Database(path.join(dir, 'halo.db'))
      legacy.exec(`
        CREATE TABLE agent_sessions (
          id TEXT PRIMARY KEY,
          parent_id TEXT,
          agent_id TEXT NOT NULL,
          agent_name TEXT NOT NULL DEFAULT '',
          description TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          stopped_at INTEGER,
          archived_at INTEGER
        )
      `)
      expect(userVersion(legacy)).toBe(0)
      legacy.close()

      const raw = rawSqlite(createDb(dir))
      try {
        const cols = columnNames(raw, 'agent_sessions')
        for (const col of AGENT_SESSION_COLS) expect(cols, col).toContain(col)
        const indexes = indexNames(raw)
        expect(indexes).toContain('idx_agent_sessions_updated_at')
        expect(indexes).toContain('idx_agent_sessions_parent_id')
        expect(userVersion(raw)).toBe(HALO_MIGRATIONS.length)
      } finally {
        raw.close()
      }
    })
  })

  it("v1-stamped db: disabled_items is rebuilt to admit scope 'extension', rows kept", () => {
    withTmpDir('halo-db-disabled-', (dir) => {
      const old = new Database(path.join(dir, 'halo.db'))
      old.exec(`
        CREATE TABLE disabled_items (
          item_type TEXT NOT NULL CHECK(item_type IN ('agent', 'skill')),
          item_id TEXT NOT NULL,
          scope TEXT NOT NULL CHECK(scope IN ('global', 'workspace')),
          disabled_at INTEGER NOT NULL,
          PRIMARY KEY (item_type, item_id, scope)
        );
        INSERT INTO disabled_items VALUES ('skill', 'foo', 'global', 1);
      `)
      old.pragma('user_version = 1')
      old.close()

      const raw = rawSqlite(createDb(dir))
      try {
        expect(userVersion(raw)).toBe(HALO_MIGRATIONS.length)
        raw.prepare(`INSERT INTO disabled_items VALUES ('skill', 'bar', 'extension', 2)`).run()
        const rows = raw.prepare(`SELECT item_id, scope FROM disabled_items ORDER BY item_id`).all()
        expect(rows).toEqual([{ item_id: 'bar', scope: 'extension' }, { item_id: 'foo', scope: 'global' }])
        expect(() => raw.prepare(`INSERT INTO disabled_items VALUES ('skill', 'baz', 'nope', 3)`).run()).toThrow(/CHECK/)
      } finally {
        raw.close()
      }
    })
  })
})

describe('runMigrations', () => {
  it('runs each slot exactly once and stamps user_version', () => {
    const s = new Database(':memory:')
    const m1 = vi.fn()
    const m2 = vi.fn()

    runMigrations(s, [m1, m2])
    expect(m1).toHaveBeenCalledTimes(1)
    expect(m2).toHaveBeenCalledTimes(1)
    expect(userVersion(s)).toBe(2)

    runMigrations(s, [m1, m2])
    expect(m1).toHaveBeenCalledTimes(1)
    expect(m2).toHaveBeenCalledTimes(1)
    expect(userVersion(s)).toBe(2)
    s.close()
  })

  it('a throwing slot rolls back its own work and leaves the stamp at the last good slot', () => {
    const s = new Database(':memory:')
    const ok = vi.fn()
    const boom = (db: Database.Database) => {
      db.exec('CREATE TABLE t(x)')
      throw new Error('boom')
    }

    expect(() => runMigrations(s, [ok, boom])).toThrow('boom')
    expect(ok).toHaveBeenCalledTimes(1)
    expect(userVersion(s)).toBe(1)
    const tables = (s.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as Array<{ name: string }>).map((r) => r.name)
    expect(tables).not.toContain('t')
    s.close()
  })

  it('tolerates a db stamped by a newer build: warns, runs nothing, does not throw', () => {
    const s = new Database(':memory:')
    s.pragma('user_version = 99')
    const m1 = vi.fn()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(() => runMigrations(s, [m1])).not.toThrow()
      expect(m1).not.toHaveBeenCalled()
      expect(userVersion(s)).toBe(99)
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
      s.close()
    }
  })
})

describe('cron.db migrations', () => {
  it('fresh createCronDb stamps user_version', () => {
    withTmpDir('halo-cron-db-fresh-', (dir) => {
      const raw = rawSqlite(createCronDb(dir))
      try {
        expect(userVersion(raw)).toBe(CRON_MIGRATIONS.length)
      } finally {
        raw.close()
      }
    })
  })
})

describe('a2a.db migrations', () => {
  it('fresh createA2ADb: CREATE_SQL alone has result_files, stamp = list length', () => {
    withTmpDir('halo-a2a-db-fresh-', (dir) => {
      const db = createA2ADb(dir)
      try {
        expect(columnNames(db, 'a2a_tasks')).toContain('result_files')
        expect(userVersion(db)).toBe(A2A_MIGRATIONS.length)
      } finally {
        db.close()
      }
    })
  })

  it('legacy db (user_version 0, no result_files) gains the column', () => {
    withTmpDir('halo-a2a-db-legacy-', (dir) => {
      const legacy = new Database(path.join(dir, 'a2a.db'))
      legacy.exec(`CREATE TABLE a2a_tasks (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, context_id TEXT NOT NULL, account_id TEXT NOT NULL,
        message_id TEXT, state TEXT NOT NULL, status_text TEXT, error_kind TEXT, result TEXT, interim_seq INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`)
      legacy.close()
      const db = createA2ADb(dir)
      try {
        expect(columnNames(db, 'a2a_tasks')).toContain('result_files')
        expect(userVersion(db)).toBe(A2A_MIGRATIONS.length)
      } finally {
        db.close()
      }
    })
  })
})

// cron.db (webhook secrets) and a2a.db (push tokens) are owner-only, sidecars
// included — fresh, and tightened on an existing install's next open.
describe.skipIf(process.platform === 'win32')('credential db file modes', () => {
  const mode = (p: string) => fs.statSync(p).mode & 0o777
  const cases = [
    ['cron.db', (dir: string) => rawSqlite(createCronDb(dir))],
    ['a2a.db', (dir: string) => createA2ADb(dir)],
  ] as const

  for (const [name, open] of cases) {
    it(`${name}: created 0600, WAL / SHM too`, () => {
      withTmpDir('halo-db-mode-fresh-', (dir) => {
        const db = open(dir)
        try {
          db.exec('CREATE TABLE IF NOT EXISTS t (a)'); db.exec('INSERT INTO t VALUES (1)')
          for (const f of [name, `${name}-wal`, `${name}-shm`]) expect([f, mode(path.join(dir, f))]).toEqual([f, 0o600])
        } finally { db.close() }
      })
    })

    it(`${name}: an existing 0644 db and sidecars are tightened`, () => {
      withTmpDir('halo-db-mode-legacy-', (dir) => {
        fs.chmodSync(dir, 0o755)
        const legacy = new Database(path.join(dir, name))
        legacy.pragma('journal_mode = WAL')
        legacy.exec('CREATE TABLE t (a)'); legacy.exec('INSERT INTO t VALUES (1)')
        for (const f of [name, `${name}-wal`, `${name}-shm`]) fs.chmodSync(path.join(dir, f), 0o644)
        const db = open(dir)
        try {
          for (const f of [name, `${name}-wal`, `${name}-shm`]) expect([f, mode(path.join(dir, f))]).toEqual([f, 0o600])
          // The directory itself is left as it was.
          expect(mode(dir)).toBe(0o755)
        } finally { db.close(); legacy.close() }
      })
    })
  }
})
