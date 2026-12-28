import { newSessionId } from '../ids/index.js';
import { openDatabase, type Db } from './db.js';
import { Mutex } from './mutex.js';
import type {
  JsonRecord,
  MessageInfo,
  MessageWithParts,
  Part,
  PermissionRule,
  SessionInfo,
  SessionModel,
  Todo,
} from './model.js';

/** Reported in session info. The old harness reports "local" when run from source. */
export const SESSION_VERSION = 'local';
/** Git detection is dropped (no snapshots), so every session belongs to the "global" project. */
export const GLOBAL_PROJECT_ID = 'global';

const PARENT_TITLE_PREFIX = 'New session - ';
const CHILD_TITLE_PREFIX = 'Child session - ';

const ADJECTIVES = ['brave', 'calm', 'clever', 'cosmic', 'crisp', 'eager', 'gentle', 'happy', 'jolly', 'kind', 'lucky', 'quick', 'quiet', 'swift', 'witty'];
const NOUNS = ['cabin', 'canyon', 'circuit', 'comet', 'eagle', 'harbor', 'island', 'lagoon', 'meadow', 'otter', 'panda', 'river', 'rocket', 'tiger', 'wolf'];

function pick(list: string[]): string {
  return list[Math.floor(Math.random() * list.length)] ?? 'swift';
}

export interface CreateSessionInput {
  id?: string;
  directory: string;
  parentID?: string;
  title?: string;
  agent?: string;
  model?: SessionModel;
  metadata?: JsonRecord;
  permission?: PermissionRule[];
}

export interface SessionPatch {
  title?: string;
  agent?: string;
  model?: SessionModel;
  metadata?: JsonRecord;
  permission?: PermissionRule[];
  summary?: { additions: number; deletions: number; files: number };
  /** `null` clears. */
  compacting?: number | null;
  archived?: number | null;
}

interface SessionRow {
  id: string;
  project_id: string;
  parent_id: string | null;
  slug: string;
  directory: string;
  title: string;
  agent: string | null;
  model: string | null;
  version: string;
  metadata: string | null;
  permission: string | null;
  summary: string | null;
  time_created: number;
  time_updated: number;
  time_compacting: number | null;
  time_archived: number | null;
}

interface UsageRow {
  cost: number | null;
  input: number | null;
  output: number | null;
  reasoning: number | null;
  cache_read: number | null;
  cache_write: number | null;
}

const USAGE_SQL = `SELECT
  SUM(json_extract(info, '$.cost')) AS cost,
  SUM(json_extract(info, '$.tokens.input')) AS input,
  SUM(json_extract(info, '$.tokens.output')) AS output,
  SUM(json_extract(info, '$.tokens.reasoning')) AS reasoning,
  SUM(json_extract(info, '$.tokens.cache.read')) AS cache_read,
  SUM(json_extract(info, '$.tokens.cache.write')) AS cache_write
FROM message WHERE session_id = ? AND role = 'assistant'`;

const STEP_COST_SQL = `SELECT json_extract(data, '$.cost') AS cost FROM part WHERE session_id = ? AND type = 'step-finish' ORDER BY id`;

/** The frozen request prefix of one session (prefix/frozen.ts builds it). */
export interface SessionPrefixRow {
  sessionID: string;
  system: string;
  systemHash: string;
  /** JSON of `[{id, description, jsonSchema}]` in the order the first build-class step had them */
  toolsJson: string;
  toolsHash: string;
  /** the `Today's date:` value inside `system` at freeze time */
  envDate: string;
  /** `providerID/modelID` the prefix was built for; a different model re-freezes (breaker 8) */
  model: string;
  /** the agent whose persona is in `system` */
  agent: string;
  /** id of the last message at freeze time; overlay markers before it are stale */
  anchor: string;
  created: number;
}

export class Store {
  /** Serialise message/part appends across ALL sessions: `await store.appendLock.run(async () => ...)`. */
  readonly appendLock = new Mutex();

  constructor(readonly db: Db) {}

  close(): void {
    this.db.close();
  }

  // ---- sessions ----

  createSession(input: CreateSessionInput): SessionInfo {
    const now = Date.now();
    const id = input.id ?? newSessionId();
    const title = input.title ?? (input.parentID ? CHILD_TITLE_PREFIX : PARENT_TITLE_PREFIX) + new Date(now).toISOString();
    this.db
      .prepare(
        `INSERT INTO session (id, project_id, parent_id, slug, directory, title, agent, model, version, metadata, permission, time_created, time_updated)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        GLOBAL_PROJECT_ID,
        input.parentID ?? null,
        `${pick(ADJECTIVES)}-${pick(NOUNS)}`,
        input.directory,
        title,
        input.agent ?? null,
        input.model ? JSON.stringify(input.model) : null,
        SESSION_VERSION,
        input.metadata ? JSON.stringify(input.metadata) : null,
        input.permission ? JSON.stringify(input.permission) : null,
        now,
        now,
      );
    return this.requireSession(id);
  }

  getSession(id: string): SessionInfo | undefined {
    const row = this.db.prepare('SELECT * FROM session WHERE id = ?').get(id) as SessionRow | undefined;
    if (!row) return undefined;
    const usage = this.db.prepare(USAGE_SQL).get(id) as UsageRow;
    // The old harness kept `session.cost` as a running `cost + stepCost` in step-finish order, which differs in the last
    // float digits from SQLite's SUM (compensated in newer SQLite) over per-message totals.
    let cost = 0;
    for (const part of this.db.prepare(STEP_COST_SQL).iterate(id) as Iterable<{ cost: number | null }>) cost += part.cost ?? 0;
    return rowToSession(row, { ...usage, cost });
  }

  requireSession(id: string): SessionInfo {
    const session = this.getSession(id);
    if (!session) throw new Error(`Session not found: ${id}`);
    return session;
  }

  /** Sessions, newest first (ids sort descending), optionally filtered. */
  listSessions(filter: { directory?: string; parentID?: string; roots?: boolean } = {}): SessionInfo[] {
    const where: string[] = [];
    const args: string[] = [];
    if (filter.directory !== undefined) {
      where.push('directory = ?');
      args.push(filter.directory);
    }
    if (filter.parentID !== undefined) {
      where.push('parent_id = ?');
      args.push(filter.parentID);
    }
    if (filter.roots) where.push('parent_id IS NULL');
    const sql = `SELECT id FROM session ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id`;
    const ids = this.db.prepare(sql).all(...args) as { id: string }[];
    return ids.flatMap(({ id }) => this.getSession(id) ?? []);
  }

  listChildren(parentID: string): SessionInfo[] {
    return this.listSessions({ parentID });
  }

  patchSession(id: string, patch: SessionPatch): SessionInfo {
    const sets: string[] = ['time_updated = ?'];
    const args: (string | number | null)[] = [Date.now()];
    const set = (column: string, value: string | number | null): void => {
      sets.push(`${column} = ?`);
      args.push(value);
    };
    if (patch.title !== undefined) set('title', patch.title);
    if (patch.agent !== undefined) set('agent', patch.agent);
    if (patch.model !== undefined) set('model', JSON.stringify(patch.model));
    if (patch.metadata !== undefined) set('metadata', JSON.stringify(patch.metadata));
    if (patch.permission !== undefined) set('permission', JSON.stringify(patch.permission));
    if (patch.summary !== undefined) set('summary', JSON.stringify(patch.summary));
    if (patch.compacting !== undefined) set('time_compacting', patch.compacting);
    if (patch.archived !== undefined) set('time_archived', patch.archived);
    const result = this.db.prepare(`UPDATE session SET ${sets.join(', ')} WHERE id = ?`).run(...args, id);
    if (result.changes === 0) throw new Error(`Session not found: ${id}`);
    return this.requireSession(id);
  }

  /** Delete a session, its descendants, messages, parts and todos. Returns the deleted root, if it existed. */
  deleteSession(id: string): SessionInfo | undefined {
    const root = this.getSession(id);
    if (!root) return undefined;
    this.db.transaction(() => this.deleteSessionRow(id))();
    return root;
  }

  private deleteSessionRow(id: string): void {
    for (const child of this.listChildren(id)) this.deleteSessionRow(child.id);
    this.db.prepare('DELETE FROM session WHERE id = ?').run(id);
  }

  // ---- frozen prompt prefix (Phase 2, flag cacheStable) ----

  getPrefix(sessionID: string): SessionPrefixRow | undefined {
    const row = this.db.prepare('SELECT * FROM session_prefix WHERE session_id = ?').get(sessionID) as
      | { session_id: string; system: string; system_hash: string; tools_json: string; tools_hash: string; env_date: string; model: string; agent: string; anchor: string; created: number }
      | undefined;
    if (!row) return undefined;
    return {
      sessionID: row.session_id,
      system: row.system,
      systemHash: row.system_hash,
      toolsJson: row.tools_json,
      toolsHash: row.tools_hash,
      envDate: row.env_date,
      model: row.model,
      agent: row.agent,
      anchor: row.anchor,
      created: row.created,
    };
  }

  setPrefix(row: SessionPrefixRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO session_prefix (session_id, system, system_hash, tools_json, tools_hash, env_date, model, agent, anchor, created)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(row.sessionID, row.system, row.systemHash, row.toolsJson, row.toolsHash, row.envDate, row.model, row.agent, row.anchor, row.created);
  }

  // ---- messages and parts (ordered by id; callers hold `appendLock` around read-then-write sequences) ----

  upsertMessage(info: MessageInfo): void {
    this.db
      .prepare(
        `INSERT INTO message (id, session_id, role, time_created, info) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET info = excluded.info, role = excluded.role`,
      )
      .run(info.id, info.sessionID, info.role, info.time.created, JSON.stringify(info));
  }

  upsertPart(part: Part): void {
    this.db
      .prepare(
        `INSERT INTO part (id, message_id, session_id, type, time_created, data) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET data = excluded.data, type = excluded.type`,
      )
      .run(part.id, part.messageID, part.sessionID, part.type, Date.now(), JSON.stringify(part));
  }

  getMessage(sessionID: string, messageID: string): MessageWithParts | undefined {
    const row = this.db.prepare('SELECT info FROM message WHERE id = ? AND session_id = ?').get(messageID, sessionID) as
      | { info: string }
      | undefined;
    if (!row) return undefined;
    const parts = this.db.prepare('SELECT data FROM part WHERE message_id = ? ORDER BY id').all(messageID) as { data: string }[];
    return { info: JSON.parse(row.info) as MessageInfo, parts: parts.map((p) => JSON.parse(p.data) as Part) };
  }

  /** Every message of a session with its parts, ascending by id. Two queries, grouped in memory. */
  listMessages(sessionID: string): MessageWithParts[] {
    const messages = this.db.prepare('SELECT id, info FROM message WHERE session_id = ? ORDER BY id').all(sessionID) as {
      id: string;
      info: string;
    }[];
    const partRows = this.db.prepare('SELECT message_id, data FROM part WHERE session_id = ? ORDER BY id').all(sessionID) as {
      message_id: string;
      data: string;
    }[];
    const byMessage = new Map<string, Part[]>();
    for (const row of partRows) {
      const list = byMessage.get(row.message_id) ?? [];
      list.push(JSON.parse(row.data) as Part);
      byMessage.set(row.message_id, list);
    }
    return messages.map((m) => ({ info: JSON.parse(m.info) as MessageInfo, parts: byMessage.get(m.id) ?? [] }));
  }

  deleteMessage(sessionID: string, messageID: string): boolean {
    return this.db.prepare('DELETE FROM message WHERE id = ? AND session_id = ?').run(messageID, sessionID).changes > 0;
  }

  deletePart(sessionID: string, partID: string): boolean {
    return this.db.prepare('DELETE FROM part WHERE id = ? AND session_id = ?').run(partID, sessionID).changes > 0;
  }

  // ---- todos ----

  getTodos(sessionID: string): Todo[] {
    return this.db
      .prepare('SELECT content, status, priority FROM todo WHERE session_id = ? ORDER BY position')
      .all(sessionID) as Todo[];
  }

  setTodos(sessionID: string, todos: Todo[]): void {
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM todo WHERE session_id = ?').run(sessionID);
      const insert = this.db.prepare('INSERT INTO todo (session_id, position, content, status, priority) VALUES (?, ?, ?, ?, ?)');
      todos.forEach((todo, position) => insert.run(sessionID, position, todo.content, todo.status, todo.priority));
    });
    tx();
  }
}

/** Captured behaviour (07 section 5): `path` is the directory relative to the "/" worktree, absent when empty. */
export function worktreeRelativePath(directory: string): string {
  return directory.replace(/\\/g, '/').replace(/^([A-Za-z]:)?\/+/, '').replace(/\/+$/, '');
}

function rowToSession(row: SessionRow, usage: UsageRow): SessionInfo {
  const info: SessionInfo = {
    id: row.id,
    slug: row.slug,
    projectID: row.project_id,
    directory: row.directory,
    title: row.title,
    version: row.version,
    cost: usage.cost ?? 0,
    tokens: {
      input: usage.input ?? 0,
      output: usage.output ?? 0,
      reasoning: usage.reasoning ?? 0,
      cache: { read: usage.cache_read ?? 0, write: usage.cache_write ?? 0 },
    },
    time: { created: row.time_created, updated: row.time_updated },
  };
  const relative = worktreeRelativePath(row.directory);
  if (relative) info.path = relative;
  if (row.parent_id !== null) info.parentID = row.parent_id;
  if (row.agent !== null) info.agent = row.agent;
  if (row.model !== null) info.model = JSON.parse(row.model) as SessionModel;
  if (row.metadata !== null) info.metadata = JSON.parse(row.metadata) as JsonRecord;
  if (row.permission !== null) info.permission = JSON.parse(row.permission) as PermissionRule[];
  if (row.summary != null) info.summary = JSON.parse(row.summary) as NonNullable<SessionInfo['summary']>;
  if (row.time_compacting !== null) info.time.compacting = row.time_compacting;
  if (row.time_archived !== null) info.time.archived = row.time_archived;
  return info;
}

export interface OpenedStore {
  store: Store;
  /** Set when an unusable file was moved aside. */
  quarantinedTo?: string;
}

export function openStore(file: string): OpenedStore {
  const { db, quarantinedTo } = openDatabase(file);
  const store = new Store(db);
  return quarantinedTo === undefined ? { store } : { store, quarantinedTo };
}
