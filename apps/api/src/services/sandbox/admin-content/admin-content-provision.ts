// Provision `md_admin` in a generated app's OWN database — and SEED IT ONLY ONCE.
//
// THE BUG THIS FILE EXISTS TO PREVENT. A refine run rewrites `content/site.json`.
// If provisioning re-seeded from it, every refine would overwrite the copy the
// owner published from the admin panel — the single most damaging bug this feature
// could have (IMPLEMENTATION-PLAN §3 / R3). So the rule is absolute:
//
//   content_versions is EMPTY   → first run: seed draft + version 1 + live = 1.
//   content_versions is NOT     → later run: update the MANIFEST (the app's shape
//                                 changed) and add ONLY the newly declared fields
//                                 to the draft. Published versions, the live
//                                 pointer and every existing value are untouched;
//                                 fields the new generation dropped stay in the doc
//                                 as orphans (see reconcileDoc).
//
// Shape follows schema-apply.ts deliberately: command builders + an injected
// database port, so the orchestration is unit-testable with no live Postgres, and
// the real path runs HOST-SIDE (core-services has unrestricted egress; the
// sandbox's allowlist may not open 5432).
//
// Best-effort throughout. An app with no valid content file simply has no admin
// panel — never a failed generation, never a broken panel.

import {
  deriveManifest,
  flattenSiteContent,
  isContentDoc,
  parseSiteContent,
  reconcileDoc,
  type AppManifest,
  type ContentDoc,
} from './site-content.js';
import { DDL_STATEMENTS, SQL } from './admin-content.sql.js';
import { withAdminSql, type AdminSql } from './admin-sql.js';

/** Where the content contract lives inside a generated app. */
export const SITE_CONTENT_FILE = 'content/site.json';
/** Where the derived manifest is written so it ships in the zip / GitHub push (§2.2). */
export const APP_MANIFEST_FILE = 'app.manifest.json';
/** Bound what we are willing to read out of a container. */
export const MAX_SITE_CONTENT_BYTES = 512 * 1024;

/**
 * Read the content file out of the container between fences, because an exec
 * returns merged stdout+stderr and a missing file must be distinguishable from an
 * empty one. stderr is discarded for the same reason as buildSchemaReadCmd.
 */
export function buildSiteContentReadCmd(workDir: string, file: string = SITE_CONTENT_FILE): string {
  return (
    `cd ${workDir} && ` +
    `if [ -f ${file} ]; then echo "__CONTENT_BEGIN"; cat ${file} 2>/dev/null; echo "__CONTENT_END"; ` +
    `else echo "__CONTENT_ABSENT"; fi`
  );
}

/** Write the derived manifest into the workspace so it ships with the artifact. */
export function buildManifestWriteCmd(
  workDir: string,
  manifestJson: string,
  file: string = APP_MANIFEST_FILE,
): string {
  // Single-quoted heredoc: no shell expansion inside the JSON at all.
  return `cd ${workDir} && cat > ${file} <<'__MD_MANIFEST__'\n${manifestJson}\n__MD_MANIFEST__`;
}

export type SiteContentRead =
  | { status: 'absent' }
  | { status: 'unreadable' }
  | { status: 'found'; text: string };

export function parseFencedSiteContent(out: string): SiteContentRead {
  if (/__CONTENT_ABSENT/.test(out)) return { status: 'absent' };
  const start = out.indexOf('__CONTENT_BEGIN');
  const end = out.indexOf('__CONTENT_END');
  if (start === -1 || end === -1 || end < start) return { status: 'unreadable' };
  const text = out.slice(start + '__CONTENT_BEGIN'.length, end).trim();
  if (text.length === 0 || text.length > MAX_SITE_CONTENT_BYTES) return { status: 'unreadable' };
  return { status: 'found', text };
}

// ─── The database side ───────────────────────────────────────────────────────

export interface AdminContentDb {
  /** Idempotent `CREATE ... IF NOT EXISTS` for the whole `md_admin` schema. */
  ensureSchema(dsn: string): Promise<void>;
  /** How many published versions exist — the whole seed-once decision. */
  countVersions(dsn: string): Promise<number>;
  /** First run: draft + version 1 + live pointer + manifest, in one transaction. */
  seed(dsn: string, args: { doc: ContentDoc; manifest: AppManifest; by: string | null }): Promise<void>;
  /**
   * Later runs: replace the manifest and ADD only newly declared fields to the
   * draft. The merge happens inside the transaction, against the draft locked
   * `FOR UPDATE`, so a concurrent panel edit can neither be lost nor overwritten.
   */
  reconcile(
    dsn: string,
    args: { incoming: ContentDoc; manifest: AppManifest },
  ): Promise<{ added: string[]; orphaned: string[] }>;
}

/** The real implementation — one host-side connection per operation. */
export function createAdminContentDb(): AdminContentDb {
  return {
    async ensureSchema(dsn) {
      await withAdminSql(dsn, async (sql) => {
        for (const statement of DDL_STATEMENTS) await sql.query(statement);
      });
    },
    async countVersions(dsn) {
      return withAdminSql(dsn, async (sql) => {
        const counted = await sql.query<{ versions: number }>(SQL.countVersions);
        return Number(counted[0]?.versions ?? 0);
      });
    },
    async seed(dsn, { doc, manifest, by }) {
      await withAdminSql(dsn, (sql) =>
        sql.transaction(async (tx) => {
          await tx.query(SQL.insertVersion, [1, JSON.stringify(doc), 'Generated', by]);
          await tx.query(SQL.insertDraftIfAbsent, [JSON.stringify(doc), by]);
          await tx.query(SQL.insertStateIfAbsent, [1]);
          await tx.query(SQL.upsertManifest, [JSON.stringify(manifest)]);
        }),
      );
    },
    async reconcile(dsn, { incoming, manifest }) {
      return withAdminSql(dsn, (sql) => reconcileInTransaction(sql, incoming, manifest));
    },
  };
}

/** Shared by the real db and its test double, so both prove the same merge. */
export async function reconcileInTransaction(
  sql: AdminSql,
  incoming: ContentDoc,
  manifest: AppManifest,
): Promise<{ added: string[]; orphaned: string[] }> {
  return sql.transaction(async (tx) => {
    await tx.query(SQL.upsertManifest, [JSON.stringify(manifest)]);
    // The draft can be missing even when versions exist (a partially provisioned
    // app); seeding it with the incoming doc makes the merge below a no-op then.
    await tx.query(SQL.insertDraftIfAbsent, [JSON.stringify(incoming), null]);
    const rows = await tx.query<{ doc: unknown }>(SQL.selectDraftDocForUpdate);
    const current = rows[0]?.doc;
    const existing = isContentDoc(current)
      ? current
      : { content_version: incoming.content_version, values: {} };
    const merged = reconcileDoc(existing, incoming);
    await tx.query(SQL.updateDraft, [JSON.stringify(merged.doc), null]);
    return { added: merged.added, orphaned: merged.orphaned };
  });
}

// ─── Orchestration ───────────────────────────────────────────────────────────

export interface AdminContentProvisionLog {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
}

export interface AdminContentProvisionDeps {
  /** In-container exec (returns merged stdout+stderr, never an exit code). */
  exec: (cmd: string) => Promise<string>;
  db: AdminContentDb;
  log: AdminContentProvisionLog;
}

export interface AdminContentProvisionOptions {
  /** `config.adminScaffold.enabled`. Off ⇒ nothing happens at all. */
  enabled: boolean;
  projectId: string;
  dsn: string;
  workDir: string;
  /** Recorded as `published_by` on the generated version. */
  userId?: string | null;
}

export type AdminContentProvisionStatus =
  | 'seeded'
  | 'reconciled'
  | 'skipped_flag_off'
  | 'skipped_no_content_file'
  | 'skipped_invalid_content'
  | 'failed';

export interface AdminContentProvisionResult {
  status: AdminContentProvisionStatus;
  /** Fields the reconcile added to the draft (empty on a first-run seed). */
  added: string[];
  /** Fields this generation no longer declares but which stay in the doc. */
  orphaned: string[];
  fields: number;
}

const NOTHING = { added: [] as string[], orphaned: [] as string[], fields: 0 };

/**
 * Create `md_admin`, seed it from the app's content file the FIRST time, and
 * reconcile (never overwrite) on every run after that.
 */
export async function provisionAdminContent(
  opts: AdminContentProvisionOptions,
  deps: AdminContentProvisionDeps,
): Promise<AdminContentProvisionResult> {
  const { enabled, projectId, dsn, workDir } = opts;
  const { exec, db, log } = deps;
  if (!enabled) return { status: 'skipped_flag_off', ...NOTHING };

  const read = parseFencedSiteContent(
    await exec(buildSiteContentReadCmd(workDir)).catch(() => '__CONTENT_ABSENT'),
  );
  if (read.status !== 'found') {
    // A generation that ignored the content contract (or an app type that has no
    // contract) gets no panel. Logged, never fatal — plan R1's graceful degrade.
    log.info({ projectId, workDir, read: read.status }, 'admin_content_no_contract_skipped');
    return { status: 'skipped_no_content_file', ...NOTHING };
  }

  const parsed = parseSiteContent(read.text);
  if (!parsed.ok) {
    log.warn({ projectId, errors: parsed.errors.slice(0, 5) }, 'admin_content_invalid_skipped');
    return { status: 'skipped_invalid_content', ...NOTHING };
  }

  const incoming = flattenSiteContent(parsed.value);
  const manifest = deriveManifest(parsed.value, projectId);
  const fields = Object.keys(incoming.values).length;

  // Ship the manifest inside the workspace too, so it lands in the downloadable
  // zip and any GitHub push (spec §2.2). Never fatal: the authoritative copy is
  // the row written below, because containers get reaped and the panel must work
  // without one.
  await exec(buildManifestWriteCmd(workDir, JSON.stringify(manifest, null, 2))).catch(
    (err: unknown) => log.warn({ err, projectId }, 'admin_manifest_write_failed'),
  );

  try {
    await db.ensureSchema(dsn);
    const versions = await db.countVersions(dsn);

    if (versions === 0) {
      await db.seed(dsn, { doc: incoming, manifest, by: opts.userId ?? null });
      log.info({ projectId, fields }, 'admin_content_seeded');
      return { status: 'seeded', ...NOTHING, fields };
    }

    // ALREADY PUBLISHED — the user's words win over the generator's.
    const merged = await db.reconcile(dsn, { incoming, manifest });
    log.info(
      { projectId, versions, added: merged.added.length, orphaned: merged.orphaned.length },
      'admin_content_reconciled',
    );
    return { status: 'reconciled', added: merged.added, orphaned: merged.orphaned, fields };
  } catch (err) {
    log.warn({ err, projectId }, 'admin_content_provision_failed');
    return { status: 'failed', ...NOTHING, fields };
  }
}
