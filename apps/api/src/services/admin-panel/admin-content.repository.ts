// Draft / publish / versions / rollback against ONE app's `md_admin` schema.
//
// `admin-runtime/src/lib/api/mock-client.ts` is the executable specification for
// this file; the semantics it implements in memory are exactly what the SQL below
// must reproduce:
//   • saveDraft applies ONLY the given paths and leaves the rest of the doc alone;
//   • publish inserts the draft as a NEW version AND moves the live pointer, in one
//     transaction;
//   • rollback(N) moves the live pointer to N AND copies N's doc back into the
//     draft, in one transaction — nothing is ever deleted, so rolling forward again
//     works.
//
// Every write is one transaction on one connection (see admin-sql.ts). Content
// edits cost NO credits: there is deliberately no deductCreditsForAction anywhere
// in this path.

import { AppError } from '@vessel/shared';
import { SQL } from './admin-content.sql.js';
import type { AdminSql, AdminSqlClient } from './admin-sql.js';
import {
  isAppManifest,
  isContentDoc,
  type AppManifest,
  type ContentDoc,
  type FieldPath,
} from './site-content.js';

export interface FieldChange {
  path: FieldPath;
  value: string;
}

export interface ContentVersionDto {
  version: number;
  label: string | null;
  publishedAt: string;
  publishedBy: string | null;
}

export interface ContentStateDto {
  draft: ContentDoc;
  live: ContentDoc | null;
  liveVersion: number | null;
  draftUpdatedAt: string | null;
}

/** Postgres SQLSTATEs that mean "this app was never provisioned for the panel". */
const NOT_PROVISIONED_CODES = new Set([
  '42P01', // undefined_table
  '3F000', // invalid_schema_name
]);

export function isNotProvisionedError(err: unknown): boolean {
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' && NOT_PROVISIONED_CODES.has(code);
}

const EMPTY_DOC: ContentDoc = { content_version: 1, values: {} };

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return value;
  return new Date(0).toISOString();
}

function asDoc(value: unknown): ContentDoc | null {
  return isContentDoc(value) ? value : null;
}

function notFound(message: string): AppError {
  return new AppError(message, { code: 'NOT_FOUND', statusCode: 404 });
}

export class AdminContentRepository {
  constructor(private readonly sql: AdminSql) {}

  /** The manifest the panel renders itself from, or null when unprovisioned. */
  async getManifest(): Promise<AppManifest | null> {
    const rows = await this.sql.query<{ manifest: unknown }>(SQL.selectManifest);
    const manifest = rows[0]?.manifest;
    return isAppManifest(manifest) ? manifest : null;
  }

  /** Draft + live + the live version number, in the runtime's exact shape. */
  async getContentState(): Promise<ContentStateDto | null> {
    const draftRows = await this.sql.query<{ doc: unknown; updated_at: unknown }>(SQL.selectDraftDoc);
    const draftRow = draftRows[0];
    if (!draftRow) return null;
    const draft = asDoc(draftRow.doc);
    if (!draft) return null;

    const liveRows = await this.sql.query<{ live_version: unknown; doc: unknown }>(SQL.selectLive);
    const liveRow = liveRows[0];
    const liveVersion =
      typeof liveRow?.live_version === 'number' ? liveRow.live_version : null;

    return {
      draft,
      live: liveVersion === null ? null : asDoc(liveRow?.doc),
      liveVersion,
      draftUpdatedAt: draftRow.updated_at ? toIso(draftRow.updated_at) : null,
    };
  }

  /**
   * Apply field-level changes to the draft. The doc is read `FOR UPDATE` inside
   * the transaction so two concurrent saves cannot lose one another's fields —
   * the panel sends only what changed, and a read-modify-write outside a lock
   * would silently drop the loser's edits.
   */
  async saveDraft(
    changes: FieldChange[],
    userId: string,
  ): Promise<{ draft: ContentDoc; updatedAt: string }> {
    return this.sql.transaction(async (tx) => {
      const current = await this.lockedDraft(tx);
      const values = { ...current.values };
      for (const change of changes) values[change.path] = change.value;
      const draft: ContentDoc = { content_version: current.content_version, values };
      const rows = await tx.query<{ updated_at: unknown }>(SQL.updateDraft, [
        JSON.stringify(draft),
        userId,
      ]);
      return { draft, updatedAt: toIso(rows[0]?.updated_at ?? new Date()) };
    });
  }

  /** Draft → a new version, and the live pointer moves to it. One transaction. */
  async publish(label: string | null, userId: string): Promise<ContentVersionDto> {
    return this.sql.transaction(async (tx) => {
      const draft = await this.lockedDraft(tx);
      const nextRows = await tx.query<{ next: unknown }>(SQL.nextVersion);
      const next = Number(nextRows[0]?.next ?? 1);
      const inserted = await tx.query<{
        version: number;
        label: string | null;
        published_at: unknown;
        published_by: string | null;
      }>(SQL.insertVersion, [next, JSON.stringify(draft), label, userId]);
      const row = inserted[0];
      if (!row) throw new AppError('Publish failed', { code: 'PUBLISH_FAILED', statusCode: 500 });
      // The state row exists from provisioning; the insert-if-absent keeps a
      // partially provisioned app from silently publishing into nothing.
      await tx.query(SQL.insertStateIfAbsent, [next]);
      await tx.query(SQL.updateLiveVersion, [next]);
      return {
        version: row.version,
        label: row.label,
        publishedAt: toIso(row.published_at),
        publishedBy: row.published_by,
      };
    });
  }

  /** Newest first — the order the panel renders. */
  async listVersions(): Promise<{ versions: ContentVersionDto[]; liveVersion: number | null }> {
    const rows = await this.sql.query<{
      version: number;
      label: string | null;
      published_at: unknown;
      published_by: string | null;
    }>(SQL.listVersions);
    const liveRows = await this.sql.query<{ live_version: unknown }>(SQL.selectLive);
    const liveVersion =
      typeof liveRows[0]?.live_version === 'number' ? liveRows[0].live_version : null;
    return {
      versions: rows.map((row) => ({
        version: row.version,
        label: row.label,
        publishedAt: toIso(row.published_at),
        publishedBy: row.published_by,
      })),
      liveVersion,
    };
  }

  /**
   * Point live at `version` AND copy that version's doc back into the draft, in
   * one transaction. Nothing is deleted, so the version just rolled away from can
   * be rolled back to again.
   */
  async rollback(version: number): Promise<{ liveVersion: number; draft: ContentDoc }> {
    return this.sql.transaction(async (tx) => {
      const rows = await tx.query<{ doc: unknown }>(SQL.selectVersionDoc, [version]);
      const doc = asDoc(rows[0]?.doc);
      if (!doc) throw notFound(`Version ${version} not found`);
      await tx.query(SQL.insertStateIfAbsent, [version]);
      await tx.query(SQL.updateLiveVersion, [version]);
      await tx.query(SQL.updateDraft, [JSON.stringify(doc), null]);
      return { liveVersion: version, draft: doc };
    });
  }

  /** The draft, locked for the rest of the transaction. */
  private async lockedDraft(tx: AdminSqlClient): Promise<ContentDoc> {
    const rows = await tx.query<{ doc: unknown }>(SQL.selectDraftDocForUpdate);
    if (rows.length === 0) throw notFound('This app has no editable content yet');
    return asDoc(rows[0]?.doc) ?? EMPTY_DOC;
  }
}
