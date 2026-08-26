// Every SQL statement the admin panel runs against a generated app's OWN Neon
// database, in one place.
//
// WHY A DEDICATED SCHEMA (`md_admin`) AND NOT `public`:
//   • `drizzle-kit push --force` (pipeline.service.ts) manages `public` only, so a
//     later regeneration can never drop these tables;
//   • the Data & Records viewer introspects `nspname = 'public'` only
//     (dbviewer/introspection.ts), so the user never sees platform plumbing in
//     their own CRUD screens;
//   • it rides the app's existing DSN — one connection path, already resolvable
//     from outside the container (dbviewer/neon-dsn.resolver.ts).
//
// The statements are exported as named constants rather than inlined so the
// repository tests can drive a fake pg that keys on statement identity — the fake
// then reproduces real publish/rollback semantics instead of stubbing them.

export const ADMIN_SCHEMA = 'md_admin';

/**
 * Idempotent DDL. `content_versions.version` is an explicit integer, not a
 * serial: publish computes `max(version) + 1` inside its transaction so the
 * numbering is gap-free and a rollback followed by a re-publish is predictable.
 * Two concurrent publishes collide on the primary key — content editing is a
 * single-owner, low-QPS surface, so a loud 409 beats a silent gap.
 */
export const DDL_STATEMENTS: readonly string[] = [
  `CREATE SCHEMA IF NOT EXISTS ${ADMIN_SCHEMA}`,
  `CREATE TABLE IF NOT EXISTS ${ADMIN_SCHEMA}.content_versions (
     version      integer PRIMARY KEY,
     doc          jsonb NOT NULL,
     label        text,
     published_at timestamptz NOT NULL DEFAULT now(),
     published_by text
   )`,
  `CREATE TABLE IF NOT EXISTS ${ADMIN_SCHEMA}.content_draft (
     id         integer PRIMARY KEY CHECK (id = 1),
     doc        jsonb NOT NULL,
     updated_at timestamptz NOT NULL DEFAULT now(),
     updated_by text
   )`,
  `CREATE TABLE IF NOT EXISTS ${ADMIN_SCHEMA}.content_state (
     id           integer PRIMARY KEY CHECK (id = 1),
     live_version integer REFERENCES ${ADMIN_SCHEMA}.content_versions(version)
   )`,
  // The manifest lives beside the content it describes so the panel works with no
  // container running and no platform-side row: one DSN answers "what can be
  // edited" and "what is it set to" together, and a regeneration updates both in
  // the same place.
  `CREATE TABLE IF NOT EXISTS ${ADMIN_SCHEMA}.app_manifest (
     id         integer PRIMARY KEY CHECK (id = 1),
     manifest   jsonb NOT NULL,
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
];

export const SQL = {
  /** Provisioning: how much of the content state already exists. */
  countVersions: `SELECT count(*)::int AS versions FROM ${ADMIN_SCHEMA}.content_versions`,
  selectDraftDoc: `SELECT doc, updated_at FROM ${ADMIN_SCHEMA}.content_draft WHERE id = 1`,
  selectDraftDocForUpdate: `SELECT doc FROM ${ADMIN_SCHEMA}.content_draft WHERE id = 1 FOR UPDATE`,
  selectLive: `SELECT s.live_version AS live_version, v.doc AS doc
                 FROM ${ADMIN_SCHEMA}.content_state s
                 LEFT JOIN ${ADMIN_SCHEMA}.content_versions v ON v.version = s.live_version
                WHERE s.id = 1`,
  selectManifest: `SELECT manifest FROM ${ADMIN_SCHEMA}.app_manifest WHERE id = 1`,
  selectVersionDoc: `SELECT doc FROM ${ADMIN_SCHEMA}.content_versions WHERE version = $1`,
  listVersions: `SELECT version, label, published_at, published_by
                   FROM ${ADMIN_SCHEMA}.content_versions
                  ORDER BY version DESC`,
  nextVersion: `SELECT COALESCE(max(version), 0) + 1 AS next FROM ${ADMIN_SCHEMA}.content_versions`,

  insertVersion: `INSERT INTO ${ADMIN_SCHEMA}.content_versions (version, doc, label, published_by)
                  VALUES ($1, $2::jsonb, $3, $4)
                  RETURNING version, label, published_at, published_by`,
  /** Seed only: nothing is overwritten if a row already exists. */
  insertDraftIfAbsent: `INSERT INTO ${ADMIN_SCHEMA}.content_draft (id, doc, updated_by)
                        VALUES (1, $1::jsonb, $2)
                        ON CONFLICT (id) DO NOTHING`,
  insertStateIfAbsent: `INSERT INTO ${ADMIN_SCHEMA}.content_state (id, live_version)
                        VALUES (1, $1)
                        ON CONFLICT (id) DO NOTHING`,
  upsertManifest: `INSERT INTO ${ADMIN_SCHEMA}.app_manifest (id, manifest, updated_at)
                   VALUES (1, $1::jsonb, now())
                   ON CONFLICT (id) DO UPDATE SET manifest = EXCLUDED.manifest, updated_at = now()`,

  updateDraft: `UPDATE ${ADMIN_SCHEMA}.content_draft
                   SET doc = $1::jsonb, updated_at = now(), updated_by = $2
                 WHERE id = 1
             RETURNING updated_at`,
  updateLiveVersion: `UPDATE ${ADMIN_SCHEMA}.content_state SET live_version = $1 WHERE id = 1`,
} as const;

export const BEGIN = 'BEGIN';
export const COMMIT = 'COMMIT';
export const ROLLBACK = 'ROLLBACK';
