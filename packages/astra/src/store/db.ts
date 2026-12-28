import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import Database from 'better-sqlite3';

/** Bump when the table layout changes; `PRAGMA user_version` is the marker that tells our file from a foreign one. */
export const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS session (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  parent_id TEXT,
  slug TEXT NOT NULL,
  directory TEXT NOT NULL,
  title TEXT NOT NULL,
  agent TEXT,
  model TEXT,
  version TEXT NOT NULL,
  metadata TEXT,
  permission TEXT,
  summary TEXT,
  time_created INTEGER NOT NULL,
  time_updated INTEGER NOT NULL,
  time_compacting INTEGER,
  time_archived INTEGER
);
CREATE INDEX IF NOT EXISTS session_parent_idx ON session (parent_id);
CREATE INDEX IF NOT EXISTS session_directory_idx ON session (directory);

CREATE TABLE IF NOT EXISTS message (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES session (id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  time_created INTEGER NOT NULL,
  info TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS message_session_idx ON message (session_id, id);

CREATE TABLE IF NOT EXISTS part (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES message (id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES session (id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  time_created INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS part_message_idx ON part (message_id, id);
CREATE INDEX IF NOT EXISTS part_session_idx ON part (session_id);

CREATE TABLE IF NOT EXISTS todo (
  session_id TEXT NOT NULL REFERENCES session (id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  content TEXT NOT NULL,
  status TEXT NOT NULL,
  priority TEXT NOT NULL,
  PRIMARY KEY (session_id, position)
);
`;

/**
 * Phase 2 frozen prompt prefix (09 section 4.6). Created on every open with IF NOT EXISTS and NOT part of SCHEMA_VERSION:
 * bumping the version would make every older build quarantine a file that already carries the table, and a v1 file just
 * gains an empty table. Flags off never writes a row.
 */
const PREFIX_SCHEMA = `
CREATE TABLE IF NOT EXISTS session_prefix (
  session_id TEXT PRIMARY KEY REFERENCES session (id) ON DELETE CASCADE,
  system TEXT NOT NULL,
  system_hash TEXT NOT NULL,
  tools_json TEXT NOT NULL,
  tools_hash TEXT NOT NULL,
  env_date TEXT NOT NULL,
  model TEXT NOT NULL,
  agent TEXT NOT NULL,
  anchor TEXT NOT NULL,
  created INTEGER NOT NULL
);
`;

export type Db = Database.Database;

export interface OpenResult {
  db: Db;
  /** Set when an unusable file was moved aside to start fresh. */
  quarantinedTo?: string;
}

class ForeignDatabaseError extends Error {}

function tryOpen(file: string): Db {
  const db = new Database(file);
  try {
    // A garbage file opens "fine" and only fails on the first statement, so every pragma doubles as a probe.
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('busy_timeout = 5000');
    db.pragma('cache_size = -64000');
    db.pragma('foreign_keys = ON');
    db.pragma(`journal_size_limit = ${64 * 1024 * 1024}`);
    const version = db.pragma('user_version', { simple: true }) as number;
    const objects = (db.prepare('SELECT count(*) AS n FROM sqlite_master').get() as { n: number }).n;
    // An old-harness DB is valid SQLite with its own `session` table; IF NOT EXISTS would silently no-op on it.
    if (version === 0 && objects > 0) throw new ForeignDatabaseError('database is not an Astra store');
    if (version > SCHEMA_VERSION) throw new ForeignDatabaseError('database was written by a newer schema');
    if (version < SCHEMA_VERSION) {
      db.exec(SCHEMA);
      db.pragma(`user_version = ${SCHEMA_VERSION}`);
    }
    db.exec(PREFIX_SCHEMA);
    db.prepare('SELECT 1 FROM session LIMIT 1').get();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Move `<file>`, `-wal` and `-shm` into `<dir>/quarantine/<uuid>/`; fall back to deleting if the move fails. */
function quarantine(file: string): string | undefined {
  const target = join(dirname(file), 'quarantine', randomUUID());
  mkdirSync(target, { recursive: true });
  let moved = false;
  for (const suffix of ['', '-wal', '-shm']) {
    const source = file + suffix;
    if (!existsSync(source)) continue;
    try {
      renameSync(source, join(target, basename(source)));
      moved = true;
    } catch {
      rmSync(source, { force: true });
    }
  }
  return moved ? target : undefined;
}

/**
 * Open (creating the directory and file if needed) the store. A file that is corrupt, not an Astra store
 * (for example an old-harness DB) or from a newer schema is quarantined and replaced by a fresh one; this
 * function never throws for a bad file, because the supervisor would restart-loop a crashing server.
 */
export function openDatabase(file: string): OpenResult {
  mkdirSync(dirname(file), { recursive: true });
  try {
    return { db: tryOpen(file) };
  } catch {
    const quarantinedTo = quarantine(file);
    const db = tryOpen(file);
    return quarantinedTo === undefined ? { db } : { db, quarantinedTo };
  }
}
