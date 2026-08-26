-- APK build tracking (A6 — on-demand APK via a dedicated build worker).
--
-- DELIVERABLE / INTEGRATION NOTE: this file lives here because file ownership
-- for A6 is scoped to src/services/apk/**. To apply it, COPY (or move) it to
--     migrations/036_create_apk_builds.sql
-- so the repo's numeric-prefixed migration runner picks it up. It is written to
-- run standalone and is idempotent (IF NOT EXISTS) so re-running is safe.

CREATE TABLE IF NOT EXISTS apk_builds (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id    UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id       UUID NOT NULL REFERENCES users(id)    ON DELETE CASCADE,
  status        TEXT NOT NULL DEFAULT 'queued'
                CHECK (status IN ('queued','building','uploading','ready','failed')),
  apk_key       TEXT,            -- object-store key once uploaded (apk/<user>/<project>/<build>.apk)
  size_bytes    BIGINT,          -- apk size, set on success
  error         TEXT,            -- failure message, set on failure
  container_id  TEXT,            -- the builder container (for tail/cancel/cleanup)
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at    TIMESTAMPTZ,
  finished_at   TIMESTAMPTZ
);

-- At most one in-flight build per project (mirrors the one-live-container-per
-- -project partial index pattern). A concurrent second start hits this and the
-- repository maps the 23505 to a 409.
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_active_apk_build_per_project
  ON apk_builds (project_id)
  WHERE status IN ('queued','building','uploading');

-- Fast "latest build for this project" lookups (status poll + download).
CREATE INDEX IF NOT EXISTS idx_apk_builds_project_recent
  ON apk_builds (project_id, created_at DESC);
