// A fake `md_admin` database for the admin-panel tests.
//
// It implements the EXACT statements exported by admin-content.sql.ts, keyed by
// identity rather than by regex, so a typo or a semantic drift in the production
// SQL surfaces as "unexpected SQL" instead of quietly passing. Transactions snapshot
// and restore, so a failed transaction really does leave no trace — which is what
// makes the publish/rollback assertions meaningful.
//
// The semantics it must reproduce are specified by
// `admin-runtime/src/lib/api/mock-client.ts` (the executable spec).

import { SQL } from '../admin-content.sql.js';
import type { AdminSql, AdminSqlClient, SqlRow } from '../admin-sql.js';
import type { AppManifest, ContentDoc } from '../site-content.js';

export interface FakeVersionRow {
  version: number;
  doc: ContentDoc;
  label: string | null;
  published_at: string;
  published_by: string | null;
}

export interface FakeAdminState {
  manifest: AppManifest | null;
  draft: ContentDoc | null;
  draftUpdatedAt: string | null;
  draftUpdatedBy: string | null;
  versions: FakeVersionRow[];
  liveVersion: number | null;
  /** Simulate an app whose database has no md_admin schema at all. */
  provisioned: boolean;
  /** Every statement issued, in order — for asserting transaction shape. */
  statements: string[];
}

export function emptyFakeState(): FakeAdminState {
  return {
    manifest: null,
    draft: null,
    draftUpdatedAt: null,
    draftUpdatedBy: null,
    versions: [],
    liveVersion: null,
    provisioned: true,
    statements: [],
  };
}

function undefinedTable(): Error {
  return Object.assign(new Error('relation "md_admin.content_draft" does not exist'), {
    code: '42P01',
  });
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

let clock = 0;
function nextTimestamp(): string {
  clock += 1000;
  return new Date(Date.UTC(2026, 6, 26) + clock).toISOString();
}

export function createFakeAdminSql(state: FakeAdminState = emptyFakeState()): {
  sql: AdminSql;
  state: FakeAdminState;
} {
  const run = (text: string, params: unknown[] = []): SqlRow[] => {
    state.statements.push(text);
    if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') return [];
    if (!state.provisioned) throw undefinedTable();

    switch (text) {
      case SQL.selectManifest:
        return state.manifest ? [{ manifest: clone(state.manifest) }] : [];

      case SQL.selectDraftDoc:
        return state.draft
          ? [{ doc: clone(state.draft), updated_at: state.draftUpdatedAt }]
          : [];

      case SQL.selectDraftDocForUpdate:
        return state.draft ? [{ doc: clone(state.draft) }] : [];

      case SQL.selectLive: {
        const live = state.versions.find((v) => v.version === state.liveVersion);
        return [{ live_version: state.liveVersion, doc: live ? clone(live.doc) : null }];
      }

      case SQL.selectVersionDoc: {
        const found = state.versions.find((v) => v.version === Number(params[0]));
        return found ? [{ doc: clone(found.doc) }] : [];
      }

      case SQL.listVersions:
        return [...state.versions]
          .sort((a, b) => b.version - a.version)
          .map((v) => ({
            version: v.version,
            label: v.label,
            published_at: v.published_at,
            published_by: v.published_by,
          }));

      case SQL.nextVersion:
        return [{ next: state.versions.reduce((max, v) => Math.max(max, v.version), 0) + 1 }];

      case SQL.insertVersion: {
        const version = Number(params[0]);
        if (state.versions.some((v) => v.version === version)) {
          throw Object.assign(new Error('duplicate key'), { code: '23505' });
        }
        const row: FakeVersionRow = {
          version,
          doc: JSON.parse(String(params[1])) as ContentDoc,
          label: (params[2] as string | null) ?? null,
          published_at: nextTimestamp(),
          published_by: (params[3] as string | null) ?? null,
        };
        state.versions.push(row);
        return [
          {
            version: row.version,
            label: row.label,
            published_at: row.published_at,
            published_by: row.published_by,
          },
        ];
      }

      case SQL.insertDraftIfAbsent:
        if (!state.draft) {
          state.draft = JSON.parse(String(params[0])) as ContentDoc;
          state.draftUpdatedAt = nextTimestamp();
          state.draftUpdatedBy = (params[1] as string | null) ?? null;
        }
        return [];

      case SQL.insertStateIfAbsent:
        if (state.liveVersion === null) state.liveVersion = Number(params[0]);
        return [];

      case SQL.upsertManifest:
        state.manifest = JSON.parse(String(params[0])) as AppManifest;
        return [];

      case SQL.updateDraft: {
        state.draft = JSON.parse(String(params[0])) as ContentDoc;
        state.draftUpdatedAt = nextTimestamp();
        state.draftUpdatedBy = (params[1] as string | null) ?? null;
        return [{ updated_at: state.draftUpdatedAt }];
      }

      case SQL.updateLiveVersion:
        state.liveVersion = Number(params[0]);
        return [];

      default:
        throw new Error(`unexpected SQL: ${text}`);
    }
  };

  const client: AdminSqlClient = {
    query: <T extends SqlRow = SqlRow>(text: string, params?: unknown[]): Promise<T[]> =>
      Promise.resolve(run(text, params) as T[]),
  };

  return {
    sql: {
      query: <T extends SqlRow = SqlRow>(text: string, params?: unknown[]): Promise<T[]> =>
        client.query<T>(text, params),
      transaction: async <T>(fn: (tx: AdminSqlClient) => Promise<T>): Promise<T> => {
        await client.query('BEGIN');
        // A real transaction leaves nothing behind when it fails; so does this.
        const snapshot = {
          manifest: clone(state.manifest),
          draft: clone(state.draft),
          draftUpdatedAt: state.draftUpdatedAt,
          draftUpdatedBy: state.draftUpdatedBy,
          versions: clone(state.versions),
          liveVersion: state.liveVersion,
        };
        try {
          const result = await fn(client);
          await client.query('COMMIT');
          return result;
        } catch (err) {
          Object.assign(state, snapshot);
          await client.query('ROLLBACK');
          throw err;
        }
      },
    },
    state,
  };
}
