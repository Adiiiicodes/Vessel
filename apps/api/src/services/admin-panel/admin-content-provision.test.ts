// md_admin provisioning — the seed-once guard is the whole point.
//
// The fake AdminContentDb below keeps the same state the real tables do
// (versions / draft / live / manifest) and the reconcile path runs the REAL
// `reconcileInTransaction` over a fake AdminSql that keys on the exported SQL
// constants, so "a refine must not clobber published copy" is proven against the
// actual statements the production code issues.

import { describe, it, expect, vi, type Mock } from 'vitest';

import {
  buildManifestWriteCmd,
  buildSiteContentReadCmd,
  parseFencedSiteContent,
  provisionAdminContent,
  reconcileInTransaction,
  type AdminContentDb,
} from './admin-content-provision.js';
import { SQL } from './admin-content.sql.js';
import type { AdminSql, AdminSqlClient, SqlRow } from './admin-sql.js';
import type { AppManifest, ContentDoc } from './site-content.js';

// ── Fixtures ─────────────────────────────────────────────────────────────────

const SITE_JSON = JSON.stringify({
  content_version: 1,
  pages: [
    {
      route: '/',
      label: 'Home',
      sections: [
        {
          id: 'hero',
          label: 'Hero',
          fields: [
            { key: 'title', type: 'text', label: 'Headline', value: 'Generated headline' },
            { key: 'body', type: 'textarea', label: 'Body', value: 'Generated body' },
          ],
        },
      ],
    },
  ],
});

/** site.json with one extra field and different generated copy. */
const SITE_JSON_REGENERATED = JSON.stringify({
  content_version: 2,
  pages: [
    {
      route: '/',
      label: 'Home',
      sections: [
        {
          id: 'hero',
          label: 'Hero',
          fields: [
            { key: 'title', type: 'text', label: 'Headline', value: 'REGENERATED headline' },
            { key: 'body', type: 'textarea', label: 'Body', value: 'REGENERATED body' },
            { key: 'cta', type: 'text', label: 'Button', value: 'Buy now' },
          ],
        },
      ],
    },
  ],
});

function fencedExec(text: string): Mock<[cmd: string], Promise<string>> {
  return vi.fn((cmd: string) => {
    if (cmd.includes('__CONTENT_BEGIN')) {
      return Promise.resolve(`__CONTENT_BEGIN\n${text}\n__CONTENT_END`);
    }
    return Promise.resolve('');
  });
}

function silentLog(): { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> } {
  return { info: vi.fn(), warn: vi.fn() };
}

// ── A fake that behaves like the real tables ─────────────────────────────────

interface FakeState {
  schemaCreated: boolean;
  versions: Map<number, ContentDoc>;
  draft: ContentDoc | null;
  live: number | null;
  manifest: AppManifest | null;
}

/**
 * An AdminSql whose statements act on `state`. Only the statements the reconcile
 * path issues are implemented; anything else throws so a silent typo in the
 * production SQL cannot pass as success.
 */
function fakeSql(state: FakeState): AdminSql {
  const run = async (text: string, params: unknown[] = []): Promise<SqlRow[]> => {
    switch (text) {
      case 'BEGIN':
      case 'COMMIT':
      case 'ROLLBACK':
        return [];
      case SQL.upsertManifest:
        state.manifest = JSON.parse(String(params[0])) as AppManifest;
        return [];
      case SQL.insertDraftIfAbsent:
        if (!state.draft) state.draft = JSON.parse(String(params[0])) as ContentDoc;
        return [];
      case SQL.selectDraftDocForUpdate:
        return state.draft ? [{ doc: state.draft }] : [];
      case SQL.updateDraft:
        state.draft = JSON.parse(String(params[0])) as ContentDoc;
        return [{ updated_at: '2026-07-26T00:00:00.000Z' }];
      default:
        throw new Error(`unexpected SQL: ${text}`);
    }
  };
  const client: AdminSqlClient = {
    query: <T extends SqlRow = SqlRow>(text: string, params?: unknown[]): Promise<T[]> =>
      run(text, params) as unknown as Promise<T[]>,
  };
  return {
    query: <T extends SqlRow = SqlRow>(text: string, params?: unknown[]): Promise<T[]> =>
      client.query<T>(text, params),
    transaction: (fn) => fn(client),
  };
}

function fakeDb(state: FakeState): AdminContentDb {
  return {
    ensureSchema: async () => {
      state.schemaCreated = true;
    },
    countVersions: async () => state.versions.size,
    seed: async (_dsn, { doc, manifest }) => {
      state.versions.set(1, doc);
      state.draft = doc;
      state.live = 1;
      state.manifest = manifest;
    },
    reconcile: async (_dsn, { incoming, manifest }) =>
      reconcileInTransaction(fakeSql(state), incoming, manifest),
  };
}

function emptyState(): FakeState {
  return { schemaCreated: false, versions: new Map(), draft: null, live: null, manifest: null };
}

const OPTS = { enabled: true, projectId: 'p1', dsn: 'postgres://x/y', workDir: '/app' };

// ── Command builders ─────────────────────────────────────────────────────────

describe('command builders', () => {
  it('reads content/site.json between fences and distinguishes absent from empty', () => {
    const cmd = buildSiteContentReadCmd('/app');
    expect(cmd).toContain('cd /app');
    expect(cmd).toContain('content/site.json');
    expect(cmd).toContain('__CONTENT_ABSENT');

    expect(parseFencedSiteContent('__CONTENT_ABSENT')).toEqual({ status: 'absent' });
    expect(parseFencedSiteContent('nothing useful')).toEqual({ status: 'unreadable' });
    expect(parseFencedSiteContent('__CONTENT_BEGIN\n{"a":1}\n__CONTENT_END')).toEqual({
      status: 'found',
      text: '{"a":1}',
    });
    // Present but empty is unreadable, not "found with empty text".
    expect(parseFencedSiteContent('__CONTENT_BEGIN\n\n__CONTENT_END')).toEqual({
      status: 'unreadable',
    });
  });

  it('writes the manifest with a quoted heredoc so JSON is never shell-expanded', () => {
    const cmd = buildManifestWriteCmd('/app', '{"$not":"expanded"}');
    expect(cmd).toContain("<<'__MD_MANIFEST__'");
    expect(cmd).toContain('app.manifest.json');
    expect(cmd).toContain('{"$not":"expanded"}');
  });
});

// ── The guard ────────────────────────────────────────────────────────────────

describe('provisionAdminContent', () => {
  it('does nothing at all when the feature flag is off', async () => {
    const exec = fencedExec(SITE_JSON);
    const state = emptyState();
    const result = await provisionAdminContent(
      { ...OPTS, enabled: false },
      { exec, db: fakeDb(state), log: silentLog() },
    );
    expect(result.status).toBe('skipped_flag_off');
    expect(exec).not.toHaveBeenCalled();
    expect(state.schemaCreated).toBe(false);
  });

  it('is a no-op for an app with no content file (a non-contract generation)', async () => {
    const state = emptyState();
    const result = await provisionAdminContent(OPTS, {
      exec: () => Promise.resolve('__CONTENT_ABSENT'),
      db: fakeDb(state),
      log: silentLog(),
    });
    expect(result.status).toBe('skipped_no_content_file');
    expect(state.schemaCreated).toBe(false);
  });

  it('is a no-op — never a throw — when the content file is invalid', async () => {
    const state = emptyState();
    const log = silentLog();
    const result = await provisionAdminContent(OPTS, {
      exec: fencedExec('{"pages":[]}'),
      db: fakeDb(state),
      log,
    });
    expect(result.status).toBe('skipped_invalid_content');
    expect(state.schemaCreated).toBe(false);
    expect(log.warn).toHaveBeenCalled();
  });

  it('seeds draft + version 1 + live pointer + manifest on the first run', async () => {
    const state = emptyState();
    const result = await provisionAdminContent(OPTS, {
      exec: fencedExec(SITE_JSON),
      db: fakeDb(state),
      log: silentLog(),
    });
    expect(result.status).toBe('seeded');
    expect(result.fields).toBe(2);
    expect(state.schemaCreated).toBe(true);
    expect(state.live).toBe(1);
    expect(state.versions.get(1)?.values).toEqual({
      '/::hero::title': 'Generated headline',
      '/::hero::body': 'Generated body',
    });
    expect(state.draft?.values['/::hero::title']).toBe('Generated headline');
    expect(state.manifest?.project_id).toBe('p1');
    expect(state.manifest?.manifest_version).toBe(1);
  });

  it('writes app.manifest.json into the workspace so it ships with the artifact', async () => {
    const exec = fencedExec(SITE_JSON);
    await provisionAdminContent(OPTS, { exec, db: fakeDb(emptyState()), log: silentLog() });
    const wrote = exec.mock.calls.map(([cmd]) => cmd).find((cmd) => cmd.includes('app.manifest.json'));
    expect(wrote).toBeDefined();
    expect(wrote).toContain('"manifest_version": 1');
    expect(wrote).toContain('"project_id": "p1"');
  });

  it('running twice on the same content does not touch the published version', async () => {
    const state = emptyState();
    const deps = { exec: fencedExec(SITE_JSON), db: fakeDb(state), log: silentLog() };
    await provisionAdminContent(OPTS, deps);
    const second = await provisionAdminContent(OPTS, deps);
    expect(second.status).toBe('reconciled');
    expect(second.added).toEqual([]);
    expect(state.versions.size).toBe(1);
    expect(state.live).toBe(1);
  });

  it('a REFINE never overwrites published copy — it only adds new fields', async () => {
    const state = emptyState();
    // First generation, then the owner edits and publishes.
    await provisionAdminContent(OPTS, {
      exec: fencedExec(SITE_JSON),
      db: fakeDb(state),
      log: silentLog(),
    });
    state.draft = {
      content_version: 1,
      values: { '/::hero::title': 'OWNER EDIT', '/::hero::body': 'Generated body' },
    };
    state.versions.set(2, state.draft);
    state.live = 2;

    const result = await provisionAdminContent(OPTS, {
      exec: fencedExec(SITE_JSON_REGENERATED),
      db: fakeDb(state),
      log: silentLog(),
    });

    expect(result.status).toBe('reconciled');
    expect(result.added).toEqual(['/::hero::cta']);
    // The owner's headline survived; the regenerated one did NOT win.
    expect(state.draft.values['/::hero::title']).toBe('OWNER EDIT');
    expect(state.draft.values['/::hero::cta']).toBe('Buy now');
    // Published history and the live pointer are untouched.
    expect(state.versions.get(2)?.values['/::hero::title']).toBe('OWNER EDIT');
    expect(state.live).toBe(2);
    // The manifest DID move on — the panel must offer the new field.
    expect(state.manifest?.pages[0]?.sections[0]?.fields.map((f) => f.key)).toEqual([
      'title',
      'body',
      'cta',
    ]);
  });

  it('retains a field the new generation dropped instead of deleting the value', async () => {
    const state = emptyState();
    await provisionAdminContent(OPTS, {
      exec: fencedExec(SITE_JSON_REGENERATED),
      db: fakeDb(state),
      log: silentLog(),
    });
    const result = await provisionAdminContent(OPTS, {
      exec: fencedExec(SITE_JSON),
      db: fakeDb(state),
      log: silentLog(),
    });
    expect(result.orphaned).toEqual(['/::hero::cta']);
    expect(state.draft?.values['/::hero::cta']).toBe('Buy now');
  });

  it('reports failure without throwing when the database is unreachable', async () => {
    const log = silentLog();
    const broken: AdminContentDb = {
      ensureSchema: () => Promise.reject(new Error('ECONNREFUSED')),
      countVersions: () => Promise.resolve(0),
      seed: () => Promise.resolve(),
      reconcile: () => Promise.resolve({ added: [], orphaned: [] }),
    };
    const result = await provisionAdminContent(OPTS, {
      exec: fencedExec(SITE_JSON),
      db: broken,
      log,
    });
    expect(result.status).toBe('failed');
    expect(log.warn).toHaveBeenCalled();
  });
});
