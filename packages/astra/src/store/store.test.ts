import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newMessageId, newPartId } from '../ids/index.js';
import { openStore, worktreeRelativePath, type AssistantMessage, type Store, type TextPart, type UserMessage } from './index.js';

let dir: string;
let open: Store[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'astra-store-'));
  open = [];
});

afterEach(() => {
  for (const store of open) {
    try {
      store.close();
    } catch {
      // already closed
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

function openAt(file: string): Store {
  const { store } = openStore(file);
  open.push(store);
  return store;
}

function user(sessionID: string, id = newMessageId()): UserMessage {
  return { id, sessionID, role: 'user', time: { created: Date.now() }, agent: 'build', model: { providerID: 'deepseek', modelID: 'v4' } };
}

function assistant(sessionID: string, parentID: string, cost: number, input: number): AssistantMessage {
  return {
    id: newMessageId(),
    sessionID,
    role: 'assistant',
    time: { created: Date.now() },
    parentID,
    modelID: 'v4',
    providerID: 'deepseek',
    mode: 'build',
    agent: 'build',
    path: { cwd: '/app', root: '/' },
    cost,
    tokens: { input, output: 2, reasoning: 1, cache: { read: 3, write: 4 } },
  };
}

function text(sessionID: string, messageID: string, value: string): TextPart {
  return { id: newPartId(), sessionID, messageID, type: 'text', text: value };
}

describe('store', () => {
  it('creates the missing directory, uses WAL and creates sessions with default titles', () => {
    const file = join(dir, 'nested', 'deeper', 'astra.db');
    const store = openAt(file);
    expect(store.db.pragma('journal_mode', { simple: true })).toBe('wal');
    const session = store.createSession({ directory: '/app' });
    expect(session.id).toMatch(/^ses_/);
    expect(session.title).toMatch(/^New session - \d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
    expect(session.projectID).toBe('global');
    expect(session.version).toBe('local');
    expect(session.slug).toMatch(/^[a-z]+-[a-z]+$/);
    expect(session.path).toBe('app');
    expect(worktreeRelativePath('/')).toBe('');
    const child = store.createSession({ directory: '/app', parentID: session.id });
    expect(child.title).toMatch(/^Child session - /);
    expect(child.parentID).toBe(session.id);
    expect(store.getSession(session.id)).toEqual(session);
    expect(store.getSession('ses_missing')).toBeUndefined();
  });

  it('lists newest session first and filters by directory', () => {
    const store = openAt(join(dir, 'a.db'));
    const first = store.createSession({ directory: '/a' });
    const second = store.createSession({ directory: '/b' });
    expect(store.listSessions().map((s) => s.id)).toEqual([second.id, first.id]);
    expect(store.listSessions({ directory: '/a' }).map((s) => s.id)).toEqual([first.id]);
  });

  it('returns messages ascending by id with their parts ordered, and upserts in place', () => {
    const store = openAt(join(dir, 'a.db'));
    const s = store.createSession({ directory: '/app' });
    const u = user(s.id);
    const a = assistant(s.id, u.id, 0, 5);
    store.upsertMessage(a);
    store.upsertMessage(u); // insertion order differs from id order on purpose
    const p1 = text(s.id, u.id, 'one');
    const p2 = text(s.id, u.id, 'two');
    store.upsertPart(p2);
    store.upsertPart(p1);
    const listed = store.listMessages(s.id);
    expect(listed.map((m) => m.info.id)).toEqual([u.id, a.id].sort());
    const userEntry = listed.find((m) => m.info.id === u.id);
    expect(userEntry?.parts.map((p) => (p.type === 'text' ? p.text : ''))).toEqual(['one', 'two']);

    store.upsertPart({ ...p1, text: 'one updated' });
    store.upsertMessage({ ...a, finish: 'stop' });
    const again = store.getMessage(s.id, a.id);
    expect(again?.info).toMatchObject({ finish: 'stop' });
    expect(store.listMessages(s.id)).toHaveLength(2);
    expect(store.getMessage(s.id, u.id)?.parts[0]).toMatchObject({ text: 'one updated' });
    expect(store.getMessage('ses_other', u.id)).toBeUndefined();
  });

  it('aggregates cost and tokens of assistant messages onto the session', () => {
    const store = openAt(join(dir, 'a.db'));
    const s = store.createSession({ directory: '/app' });
    const u = user(s.id);
    store.upsertMessage(u);
    for (const [cost, input] of [[0.5, 10], [0.25, 20]] as const) {
      const a = assistant(s.id, u.id, cost, input);
      store.upsertMessage(a);
      // session cost is the running sum of step-finish part costs (the old harness's order of addition)
      store.upsertPart({ id: newPartId(), messageID: a.id, sessionID: s.id, type: 'step-finish', reason: 'stop', cost, tokens: a.tokens });
    }
    const info = store.requireSession(s.id);
    expect(info.cost).toBeCloseTo(0.75);
    expect(info.tokens).toEqual({ input: 30, output: 4, reasoning: 2, cache: { read: 6, write: 8 } });
  });

  it('patches sessions, persists across reopen, and deletes with descendants', () => {
    const file = join(dir, 'a.db');
    let store = openAt(file);
    const s = store.createSession({ directory: '/app' });
    const child = store.createSession({ directory: '/app', parentID: s.id });
    store.upsertMessage(user(child.id));
    store.setTodos(s.id, [{ content: 'a', status: 'pending', priority: 'high' }]);
    store.patchSession(s.id, { title: 'renamed', compacting: 5 });
    store.close();

    store = openAt(file);
    expect(store.requireSession(s.id)).toMatchObject({ title: 'renamed', time: { compacting: 5 } });
    expect(store.getTodos(s.id)).toEqual([{ content: 'a', status: 'pending', priority: 'high' }]);
    store.patchSession(s.id, { compacting: null });
    expect(store.requireSession(s.id).time.compacting).toBeUndefined();
    expect(store.deleteSession(s.id)?.id).toBe(s.id);
    expect(store.getSession(child.id)).toBeUndefined();
    expect(store.listMessages(child.id)).toEqual([]);
    expect(store.getTodos(s.id)).toEqual([]);
    expect(store.deleteSession(s.id)).toBeUndefined();
  });

  it('serialises work through the process-wide append lock, even after a failure', async () => {
    const store = openAt(join(dir, 'a.db'));
    const order: string[] = [];
    const slow = store.appendLock.run(async () => {
      await new Promise((r) => setTimeout(r, 30));
      order.push('slow');
    });
    const failing = store.appendLock.run(() => {
      order.push('failing');
      throw new Error('boom');
    });
    const fast = store.appendLock.run(() => {
      order.push('fast');
    });
    await expect(failing).rejects.toThrow('boom');
    await Promise.all([slow, fast]);
    expect(order).toEqual(['slow', 'failing', 'fast']);
  });

  it('quarantines a corrupt file and starts fresh instead of crashing', () => {
    const file = join(dir, 'engine', 'astra.db');
    mkdirSync(join(dir, 'engine'));
    writeFileSync(file, new Uint8Array(4096).fill(0x61));
    writeFileSync(file + '-wal', 'junk');
    const { store, quarantinedTo } = openStore(file);
    open.push(store);
    expect(quarantinedTo).toBeDefined();
    expect(readdirSync(quarantinedTo as string)).toContain('astra.db');
    expect(store.listSessions()).toEqual([]);
    expect(store.createSession({ directory: '/app' }).id).toMatch(/^ses_/);
  });

  it('quarantines an old-harness database that already has a session table', () => {
    const file = join(dir, 'legacy-engine.db');
    const old = new Database(file);
    old.exec('CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT); INSERT INTO session VALUES (\'ses_old\', \'p\');');
    old.close();
    const { store, quarantinedTo } = openStore(file);
    open.push(store);
    expect(quarantinedTo).toBeDefined();
    expect(store.getSession('ses_old')).toBeUndefined();
    store.createSession({ directory: '/app' });
    const moved = new Database(join(quarantinedTo as string, 'legacy-engine.db'), { readonly: true });
    expect(moved.prepare('SELECT count(*) AS n FROM session').get()).toEqual({ n: 1 });
    moved.close();
  });

  it('does not quarantine a healthy store on reopen', () => {
    const file = join(dir, 'a.db');
    const first = openAt(file);
    const s = first.createSession({ directory: '/app' });
    first.close();
    const { store, quarantinedTo } = openStore(file);
    open.push(store);
    expect(quarantinedTo).toBeUndefined();
    expect(store.getSession(s.id)).toBeDefined();
    expect(existsSync(join(dir, 'quarantine'))).toBe(false);
  });
});

describe('session_prefix (Phase 2 frozen prefix)', () => {
  const row = (sessionID: string): Parameters<Store['setPrefix']>[0] => ({
    sessionID,
    system: 'system text',
    systemHash: 'h1',
    toolsJson: '[{"id":"read"}]',
    toolsHash: 'h2',
    envDate: 'Sun Mar 01 2026',
    model: 'deepseek/v4',
    agent: 'build',
    anchor: 'msg_1',
    created: 1,
  });

  it('round-trips a row, replaces it, survives a reopen and is removed with its session', () => {
    const file = join(dir, 'astra.db');
    let store = openAt(file);
    const session = store.createSession({ directory: '/app' });
    expect(store.getPrefix(session.id)).toBeUndefined();
    store.setPrefix(row(session.id));
    store.setPrefix({ ...row(session.id), system: 'refrozen' });
    store.close();
    store = openAt(file);
    expect(store.getPrefix(session.id)).toEqual({ ...row(session.id), system: 'refrozen' });
    store.deleteSession(session.id);
    expect(store.getPrefix(session.id)).toBeUndefined();
  });

  it('opens a database written before the table existed: sessions and messages load, the table appears, nothing is quarantined', () => {
    const file = join(dir, 'astra.db');
    const first = openAt(file);
    const session = first.createSession({ directory: '/app' });
    first.upsertMessage(user(session.id));
    first.close();
    const raw = new Database(file);
    raw.exec('DROP TABLE session_prefix');
    expect(raw.pragma('user_version', { simple: true })).toBe(1); // the schema version did not move
    raw.close();
    const { store, quarantinedTo } = openStore(file);
    open.push(store);
    expect(quarantinedTo).toBeUndefined();
    expect(store.listMessages(session.id)).toHaveLength(1);
    store.setPrefix(row(session.id));
    expect(store.getPrefix(session.id)?.system).toBe('system text');
  });
});
