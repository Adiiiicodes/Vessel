// Draft / publish / versions / rollback — the transaction semantics.
//
// These assertions are lifted from `admin-runtime/src/lib/api/mock-client.ts`,
// which the runtime's own 101 tests already run against. If this file and that one
// disagree, the panel is lying to the user about what publishing does.

import { describe, it, expect, beforeEach } from 'vitest';

import { AdminContentRepository, isNotProvisionedError } from './admin-content.repository.js';
import { createFakeAdminSql, emptyFakeState, type FakeAdminState } from './__tests__/fake-admin-db.js';
import type { AppManifest, ContentDoc } from './site-content.js';

const USER = 'user-1';

const MANIFEST: AppManifest = {
  manifest_version: 1,
  project_id: 'p1',
  output_type: 'web-db',
  capabilities: ['content', 'publish'],
  pages: [
    {
      route: '/',
      label: 'Home',
      sections: [
        {
          id: 'hero',
          label: 'Hero',
          fields: [
            { key: 'title', type: 'text', label: 'Headline' },
            { key: 'body', type: 'textarea', label: 'Body' },
          ],
        },
      ],
    },
  ],
};

function seededState(): FakeAdminState {
  const state = emptyFakeState();
  const doc: ContentDoc = {
    content_version: 1,
    values: { '/::hero::title': 'Version one', '/::hero::body': 'Body one' },
  };
  state.manifest = MANIFEST;
  state.draft = doc;
  state.draftUpdatedAt = '2026-07-24T08:02:11.000Z';
  state.versions = [
    { version: 1, doc, label: 'Generated', published_at: '2026-07-24T08:00:00.000Z', published_by: USER },
  ];
  state.liveVersion = 1;
  return state;
}

describe('AdminContentRepository', () => {
  let state: FakeAdminState;
  let repo: AdminContentRepository;

  beforeEach(() => {
    state = seededState();
    repo = new AdminContentRepository(createFakeAdminSql(state).sql);
  });

  it('reads the manifest and the draft/live content state', async () => {
    expect(await repo.getManifest()).toEqual(MANIFEST);
    const content = await repo.getContentState();
    expect(content?.liveVersion).toBe(1);
    expect(content?.draft.values['/::hero::title']).toBe('Version one');
    expect(content?.live?.values['/::hero::title']).toBe('Version one');
    expect(content?.draftUpdatedAt).toBe('2026-07-24T08:02:11.000Z');
  });

  it('returns null rather than throwing when the app was never provisioned', async () => {
    state.draft = null;
    state.manifest = null;
    expect(await repo.getManifest()).toBeNull();
    expect(await repo.getContentState()).toBeNull();
  });

  it('recognises a missing md_admin schema as "not provisioned"', async () => {
    state.provisioned = false;
    await expect(repo.getManifest()).rejects.toSatisfy(isNotProvisionedError);
  });

  it('applies ONLY the given paths and leaves the rest of the draft alone', async () => {
    const result = await repo.saveDraft([{ path: '/::hero::title', value: 'Edited' }], USER);
    expect(result.draft.values).toEqual({
      '/::hero::title': 'Edited',
      '/::hero::body': 'Body one',
    });
    expect(state.draft?.values['/::hero::body']).toBe('Body one');
    // The published version is untouched by a draft save.
    expect(state.versions[0]?.doc.values['/::hero::title']).toBe('Version one');
  });

  it('locks the draft inside the transaction it writes in', async () => {
    state.statements = [];
    await repo.saveDraft([{ path: '/::hero::title', value: 'Edited' }], USER);
    const [begin, select] = state.statements;
    expect(begin).toBe('BEGIN');
    expect(select).toContain('FOR UPDATE');
    expect(state.statements.at(-1)).toBe('COMMIT');
  });

  it('publish appends a version AND moves the live pointer, in one transaction', async () => {
    await repo.saveDraft([{ path: '/::hero::title', value: 'Second' }], USER);
    const version = await repo.publish('Launch copy', USER);

    expect(version.version).toBe(2);
    expect(version.label).toBe('Launch copy');
    expect(version.publishedBy).toBe(USER);
    expect(state.liveVersion).toBe(2);
    expect(state.versions).toHaveLength(2);
    expect(state.versions[1]?.doc.values['/::hero::title']).toBe('Second');
    // Version 1 is still exactly what it was.
    expect(state.versions[0]?.doc.values['/::hero::title']).toBe('Version one');
  });

  it('stores a null label when none was given', async () => {
    const version = await repo.publish(null, USER);
    expect(version.label).toBeNull();
  });

  it('lists versions newest first with the live pointer', async () => {
    await repo.publish('Second', USER);
    const result = await repo.listVersions();
    expect(result.versions.map((v) => v.version)).toEqual([2, 1]);
    expect(result.liveVersion).toBe(2);
  });

  it('rollback moves live AND copies that version back into the draft', async () => {
    await repo.saveDraft([{ path: '/::hero::title', value: 'Second' }], USER);
    await repo.publish('Second', USER);

    const result = await repo.rollback(1);
    expect(result.liveVersion).toBe(1);
    expect(result.draft.values['/::hero::title']).toBe('Version one');
    expect(state.draft?.values['/::hero::title']).toBe('Version one');
    // Nothing is deleted, so rolling FORWARD again must work.
    expect(state.versions).toHaveLength(2);
    const forward = await repo.rollback(2);
    expect(forward.liveVersion).toBe(2);
    expect(forward.draft.values['/::hero::title']).toBe('Second');
  });

  it('404s on a version that does not exist, changing nothing', async () => {
    await expect(repo.rollback(99)).rejects.toMatchObject({ statusCode: 404 });
    expect(state.liveVersion).toBe(1);
  });

  it('404s a draft save against an app with no content row', async () => {
    state.draft = null;
    await expect(
      repo.saveDraft([{ path: '/::hero::title', value: 'x' }], USER),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it('inserts the version and moves the pointer inside ONE transaction', async () => {
    // The invariant that matters: a crash between the two would leave the app
    // serving a version its history no longer matches.
    state.statements = [];
    await repo.publish(null, USER);
    const begins = state.statements.filter((s) => s === 'BEGIN');
    expect(begins).toHaveLength(1);
    const order = state.statements;
    const insertAt = order.findIndex((s) => s.includes('INSERT INTO md_admin.content_versions'));
    const pointerAt = order.findIndex((s) => s.includes('SET live_version'));
    expect(insertAt).toBeGreaterThan(order.indexOf('BEGIN'));
    expect(pointerAt).toBeGreaterThan(insertAt);
    expect(order.indexOf('COMMIT')).toBeGreaterThan(pointerAt);
  });

  it('rolls the whole transaction back when a statement inside it fails', async () => {
    const { sql } = createFakeAdminSql(state);
    const failing = {
      query: (text: string, params?: unknown[]) => sql.query(text, params),
      transaction: <T>(fn: (tx: { query: typeof sql.query }) => Promise<T>): Promise<T> =>
        sql.transaction(async (tx) => {
          const result = await fn({
            query: async (text: string, params?: unknown[]) => {
              if (text.includes('SET live_version')) throw new Error('connection lost');
              return tx.query(text, params);
            },
          });
          return result;
        }),
    };
    const repoThatFails = new AdminContentRepository(failing as unknown as typeof sql);
    await expect(repoThatFails.publish(null, USER)).rejects.toThrow('connection lost');
    // No half-published version, no moved pointer.
    expect(state.versions).toHaveLength(1);
    expect(state.liveVersion).toBe(1);
  });
});
