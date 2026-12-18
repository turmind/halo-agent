/**
 * Owner-only (0600) mode for a credential-bearing sqlite db and its WAL / SHM
 * sidecars — cron.db (webhook secrets), a2a.db (push tokens). The dir they
 * sit in (~/.halo/global) keeps its mode: extensions / docs / skills under it
 * are read as they are. Call before opening: a missing db is created 0600
 * (sqlite gives the sidecars it creates the db file's mode), and an existing
 * install's files are tightened on the next open.
 */
import fs from 'node:fs'

export function restrictDbFileMode(dbPath: string): void {
  // Create-only: an existing file is never opened here, so an open that would
  // fail fails in `new Database` exactly as before.
  try { fs.closeSync(fs.openSync(dbPath, 'wx', 0o600)) } catch { /* exists, or the open below reports it */ }
  for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try { fs.chmodSync(p, 0o600) } catch { /* sidecar not there (yet), or not ours */ }
  }
}
