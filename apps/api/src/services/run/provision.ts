// PROVISIONING — the database the generated app actually talks to, and the
// companion backend that talks to it.
//
// LAZY BY DESIGN. A Neon branch is created only once the model has actually
// written a Drizzle schema, so a static site never leaves an orphan project
// behind. Everything downstream of that treats "the schema verified" and "the
// database is provisioned" as two different facts, because they are: production
// has produced a run where the schema verified on Neon and the DSN never reached
// `.env.local`, and reporting that as provisioned is how an app ships pointing at
// a database it cannot reach.
//
// HOST-SIDE ON PURPOSE. The schema apply and the admin-content provision run
// from core-services, not from inside the container: the sandbox's egress
// allowlist has historically not opened Postgres/5432, and a provisioning step
// that cannot reach the database is a provisioning step that reports success.

import { randomBytes } from 'node:crypto';

import {
  buildBackendPortFreeScript,
  parseFreedPids,
} from '../sandbox/backend-health.js';
import type { DevServerStrategy } from '../sandbox/dev-server.strategy.js';
import {
  applySchemaWithVerification,
  buildAppliedGuardCmd,
  buildSchemaReadCmd,
  reapplySchemaIfChanged,
  verifyMarkerAgainstLiveDb,
  SCHEMA_APPLIED_MARKER,
} from '../sandbox/schema-apply.js';
import { provisionAdminContent } from '../sandbox/admin-content/admin-content-provision.js';
import { buildEnvMergeCommand, envWriteVerified } from '../sandbox/env-file-write.js';
import { buildBackendUrl } from '../../utils/preview-url.util.js';
import { BACKEND_INTERNAL_PORT } from '../sandbox/backend-health.js';
import type { SandboxPipelineService } from '../sandbox/pipeline.service.js';

/**
 * What this module reaches for on the pipeline, and nothing else.
 * A `Pick`, so an undeclared `this.` is a compile error rather than a
 * runtime surprise.
 */
export type ProvisionDeps = Pick<
  SandboxPipelineService,
  | 'adminContentDb'
  | 'config'
  | 'container'
  | 'detectWorkspaceUser'
  | 'launchSupervisedDevServer'
  | 'log'
  | 'makeExec'
  | 'neon'
  | 'reachableHost'
  | 'schemaDb'
  | 'waitForDevServer'
>;

/**
 * The branch DSN already persisted in the workspace's `.env.local`, without a
 * Neon API round-trip. Shared by the admin-content resume fast path and the
 * schema-marker freshness probe (both need "the DSN that's already on disk",
 * never "go ask Neon again"). Returns null when the file has no DSN.
 */
export async function readDsnFromEnvFile(
  deps: ProvisionDeps,
  exec: (cmd: string) => Promise<string>,
  workDir: string,
): Promise<string | null> {
  const dsn = (
    await exec(
      `grep -m1 '^DATABASE_URL=' ${workDir}/.env.local 2>/dev/null | ` +
        `sed "s/^DATABASE_URL=//; s/^'//; s/'$//" || true`,
    ).catch(() => '')
  ).trim();
  return dsn.startsWith('postgres') ? dsn : null;
}

/**
 * Admin-content provisioning for the resume fast path, using the DSN already
 * persisted in the workspace's `.env.local` instead of asking Neon again.
 * Silent no-op when the panel is off or the file carries no DSN.
 */
export async function provisionAdminContentFromEnvFile(
  deps: ProvisionDeps,
  exec: (cmd: string) => Promise<string>,
  projectId: string,
  workDir: string,
): Promise<void> {
  if (!deps.config.adminScaffold.enabled) return;
  const dsn = await readDsnFromEnvFile(deps, exec, workDir);
  if (!dsn) return;
  await provisionAdminContent(
    { enabled: true, projectId, dsn, workDir },
    { exec, db: deps.adminContentDb, log: deps.log },
  ).catch((err: unknown) => {
    deps.log.warn({ err, projectId }, 'admin_content_provision_threw');
    return undefined;
  });
}

/**
 * Apply the generated Drizzle schema to the app's OWN Neon branch and make the
 * branch connection string available to the running dev server.
 *
 * WHY THIS EXISTS: the db_schema agent designs the schema and the engine writes
 * `src/db/schema.ts`, and a per-app Neon branch is created up front
 * (`branchCreateForApp`), but until now NOTHING pushed the schema to that
 * branch. A Neon branch is a copy of its parent, which has none of the app's
 * freshly-designed tables — so every generated Route Handler that queries a
 * table 500s at runtime with `relation "<table>" does not exist`, and the
 * preview looks fine only until you open a DB-backed page. The ENGINE cannot do
 * this itself: its subprocess env SCRUBS `DATABASE_URL` (a platform secret), so
 * `drizzle-kit push` from inside the LLM loop has no DSN. core-services holds
 * the authoritative branch DSN, so it applies the schema here — deterministic,
 * outside the LLM loop, once codegen is done and right before the dev server
 * boots.
 *
 * It also writes the branch DSN into `/app/.env.local` so `next dev` picks it
 * up (Next.js auto-loads `.env.local` from the server cwd), guaranteeing the
 * running app connects to ITS OWN branch regardless of whether the out-of-image
 * entrypoint exports `DATABASE_URL` — which is exactly "the project uses that
 * project's specific keys in the .env".
 *
 * Best-effort + idempotent: a static (no-schema) app is a no-op; an apply failure
 * is logged loudly but never fails the preview boot; re-running is safe.
 *
 * VERIFIED, NOT ASSUMED (FIX-G). The apply is no longer "run drizzle-kit push and
 * believe its exit code". Production produced an app whose Neon branch had ZERO
 * tables while `.vessel-schema-hash` recorded a successful apply, so every resume
 * skipped the push forever and the site looked fine (every loader catches and
 * returns []). The push is now followed by a HOST-SIDE check of
 * `information_schema.tables`, with an offline-DDL + host-side-apply fallback when
 * the tables really are missing, and the resume marker is written ONLY when the
 * check passes. schema-apply.ts holds the mechanism and the full analysis.
 *
 * NOTE (infra): `drizzle-kit push` connects to Neon over Postgres/TLS (5432),
 * whereas the app's runtime `@neondatabase/serverless` driver uses HTTPS (443).
 * If the sandbox egress allowlist does not permit 5432 the in-container push
 * cannot land — which is why the fallback path deliberately runs from
 * core-services (unrestricted egress) instead of retrying inside the container.
 *
 * Returns whether the app is a candidate for the one-time auto-seed; the caller
 * runs that AFTER the dev server is ready (the seed route needs the app running).
 */
export async function provisionAppDatabase(
  deps: ProvisionDeps,
  exec: (cmd: string) => Promise<string>,
  projectId: string,
  workDir: string,
  resume = false,
): Promise<{
  seedPending: boolean;
  /**
   * Whether this app actually ended this call with a REAL, verified database —
   * i.e. a `pgTable` schema exists AND it is confirmed applied to a live Neon
   * branch (or a resume proved the previously-applied schema is still fresh).
   * Surfaced (night3/admin-db-precedence, 2026-08-05) so the post-generation
   * chat message can tell an admin-panel build that never got a real database
   * apart from one that did — see `bootPreviewBestEffort`'s
   * `onDbProvisionOutcome` callback, which is how this reaches
   * `finalizeGeneration` and, from there, the route.
   *
   * As of night3/env-injection-truth this ALSO requires the DSN to be in the
   * app's `.env.local`. A branch with tables the app cannot connect to is not
   * a provisioned database — it is the exact state project 6e418111 shipped in.
   */
  dbProvisioned: boolean;
  /**
   * Did the `.env.local` write for this call actually land?
   *
   * `null` when no write was attempted (no schema, no real Neon branch, or a
   * resume that proved the DSN was already on disk) — those are legitimate
   * no-ops, not failures. `false` is the one value that must never be reported
   * as a successful step: it means the app is holding a database handle it
   * cannot use. `timedStep`'s `ok` reads exactly this.
   */
  envInjected: boolean | null;
}> {
  // Only a DB-backed app has a real Drizzle schema. The web-crud-db template
  // puts it at lib/db/schema.ts; tolerate the src/db/schema.ts convention too.
  // A static site has neither (or no pgTable), so skip the Neon round-trip.
  const hasSchema =
    (
      await exec(
        `if grep -qs 'pgTable' ${workDir}/lib/db/schema.ts ${workDir}/src/db/schema.ts; then echo y; else echo n; fi`,
      )
    ).trim() === 'y';
  if (!hasSchema) return { seedPending: false, dbProvisioned: false, envInjected: null };

  // RESUME: skip the whole Neon round-trip when the schema is unchanged since the
  // last VERIFIED apply AND the branch DSN is already in .env.local (both persist
  // in the project volume). `drizzle-kit push` over Postgres/TLS is a 10-40s
  // network round-trip even when it is a no-op "No changes" diff; a schema hash
  // makes a pure resume free, while a refine that edited the schema (different
  // hash) still re-pushes.
  //
  // The marker is `.vessel-schema-applied`, NOT the old `.vessel-schema-hash`. Every
  // existing `.vessel-schema-hash` was written under the "push exited 0, therefore
  // it applied" rule that this fix exists to kill — production has at least one
  // app whose hash matches its schema while its database has no tables at all, and
  // that file is exactly what makes the condition permanent. Switching the
  // filename makes every already-affected app re-push and re-verify ONCE, then
  // resume free again. See schema-apply.ts.
  //
  // THIS GUARD IS ALSO THE HEAL PATH for every app the sticky-`mv` bug shipped
  // broken (see the env-write block below). Its second condition is
  // `grep -qs '^DATABASE_URL=' .env.local` — so an app whose `.env.local` never
  // received the DSN cannot take the SKIP branch however fresh its schema
  // marker is: the guard says RUN, and the full injection below rewrites the
  // file, now as root and now verified. Nothing needs to be done to those
  // projects by hand; the next resume of each one repairs it. Do not "optimise"
  // this condition away — a marker-only guard would make the damage permanent
  // for exactly the projects that need the repair.
  if (resume) {
    const guard = (
      await exec(
        buildAppliedGuardCmd(
          workDir,
          ['lib/db/schema.ts', 'src/db/schema.ts'],
          `grep -qs '^DATABASE_URL=' .env.local`,
        ),
      )
    ).trim();
    if (guard.endsWith('SKIP')) {
      // TRAIN #22 — Kilnhouse (71466fbe): a marker-hash match proves schema.ts
      // is unchanged; it does NOT prove the live DB ever caught up to it (some
      // historical run stamped the marker without a push that actually landed —
      // see schema-apply.ts's verifyMarkerAgainstLiveDb header). Probe the live
      // DB for the tables/columns schema.ts declares before trusting the skip.
      // Once per resume, only on this fast path, and read-only.
      const dsn = await readDsnFromEnvFile(deps, exec, workDir);
      let freshness: Awaited<ReturnType<typeof verifyMarkerAgainstLiveDb>> | null = null;
      if (dsn) {
        try {
          const source = await exec(
            buildSchemaReadCmd(workDir, ['lib/db/schema.ts', 'src/db/schema.ts']),
          ).catch(() => '');
          freshness = await verifyMarkerAgainstLiveDb(dsn, source, deps.schemaDb);
        } catch (err) {
          deps.log.warn({ err, projectId }, 'schema_marker_freshness_probe_failed');
        }
      }

      if (freshness?.fresh) {
        deps.log.info({ projectId }, 'resume_db_provision_skipped_unchanged_schema');
        // The schema is unchanged, but a refine that only rewrote content/site.json
        // still changed the app's editable SHAPE — so the admin manifest must be
        // reconciled even on this fast path, or new sections would never appear in
        // the panel. The DSN is already on disk (the guard just proved it), so this
        // costs no Neon API round-trip.
        await provisionAdminContentFromEnvFile(deps, exec, projectId, workDir);
        // Already-applied schemas can still have an unseeded database (the seed
        // marker is separate), so let the post-ready seed probe decide.
        // envInjected: true — not a no-op claim. The resume guard above only
        // reaches this branch when `grep -qs '^DATABASE_URL=' .env.local`
        // passed, so the DSN is provably on disk and re-writing it would be
        // pure cost. That grep is also the HEAL for every app broken by the
        // sticky-`mv` bug: without a DATABASE_URL the guard says RUN, and the
        // full (now root-run, now verified) injection below repairs the file.
        return { seedPending: true, dbProvisioned: true, envInjected: true };
      }

      // The marker lied — either the probe found tables/columns genuinely
      // missing, or the probe itself could not run (no DSN on disk, a query
      // that threw). Both fail toward a re-apply, the same "assume changed"
      // convention reapplySchemaIfChanged already uses for its own guard-probe
      // failures: a redundant re-apply is idempotent and cheap; a silent skip
      // of a stale marker is the exact bug this fixes. Falls through below.
      if (freshness && !freshness.fresh) {
        deps.log.warn(
          { projectId, missingTables: freshness.missingTables, missingColumns: freshness.missingColumns },
          'schema_marker_stale_reapplied',
        );
      }
    }
  }

  // Reuse the app's existing Neon branch (branchCreateForApp is idempotent —
  // it lists and returns the matching `app-<projectId>` branch's DSN).
  let neonUrl: string | null = null;
  try {
    neonUrl = await deps.neon.provisionForApp(projectId);
  } catch (err) {
    deps.log.warn({ err, projectId }, 'db_provision_branch_lookup_failed');
    return { seedPending: false, dbProvisioned: false, envInjected: null };
  }
  if (!neonUrl || neonUrl.includes('neon-stub')) {
    // Neon unconfigured (dev/test): the app can't reach a real DB, so there's
    // nothing to push and no DSN worth writing. The scaffold's empty
    // DATABASE_URL stands.
    deps.log.info({ projectId }, 'db_provision_skipped_no_real_branch');
    return { seedPending: false, dbProvisioned: false, envInjected: null };
  }

  // Make the branch DSN available to the running dev server. next dev auto-loads
  // .env.local from its cwd; merge (drop any stale DATABASE_URL/NEON_URL first)
  // so a resume with a rotated DSN refreshes cleanly rather than duplicating.
  // Also inject a stable per-app AUTH_SECRET so the template's lib/auth.ts
  // (HMAC-signed session cookie) works at runtime — it throws without it.
  //
  // ONE OWNER, AND PROVE IT LANDED. Both halves are load bearing, and neither
  // used to be true.
  //
  // The incident: `/app` was mode 1777 — STICKY — and the app-credentials swap
  // (root, at the start of every web build) created `.env.local` root-owned.
  // In a sticky directory `rename(2)` over a file you do not own, in a
  // directory you do not own, is EPERM without CAP_FOWNER, and the sandbox was
  // CapDrop:ALL. This `mv` failed on EVERY DB-backed web generation for three
  // days, silently, leaving `.env.local.next` beside an unchanged
  // `.env.local`: the app rendered, and every database read 500'd.
  //
  // The first fix escalated this one write to root — the only identity that
  // could satisfy the sticky check. T042 removed the condition instead: the
  // agent and the dev server are the SAME uid, `/app` is theirs and is 0755,
  // and no root writer creates files here. There is nothing to rename over and
  // nothing to escalate. Do not reintroduce a root exec in this path.
  //
  // And it is now VERIFIED. `makeExec` discards exit codes, so the old
  // `.catch()` could not fire for a shell failure: `db_provision_envwrite_failed`
  // was unloggable by construction and the step went on to report ok:true.
  // The command re-reads the live file and echoes a marker; no marker means the
  // DSN is not in the app's environment, which is a provisioning FAILURE.
  const authSecret = randomBytes(32).toString('hex');
  const envWrite = buildEnvMergeCommand({
    workDir,
    tempTag: 'dsn',
    set: [
      ['DATABASE_URL', neonUrl],
      ['NEON_URL', neonUrl],
    ],
    // PRESERVE, never rotate: AUTH_SECRET signs the template's session cookie,
    // so a fresh one on each resume logs every user out of their own app.
    preserve: [['AUTH_SECRET', authSecret]],
  });
  const envOut = await exec(envWrite).catch((err: unknown) => {
    deps.log.warn({ err, projectId }, 'db_provision_envwrite_failed');
    return '';
  });
  const envInjected = envWriteVerified(envOut);
  if (!envInjected) {
    // ERROR, not warn: the app has a database it cannot reach. Carrying the
    // command's stderr means the next occurrence names its own errno rather
    // than needing a container to be caught alive.
    deps.log.error(
      { projectId, workDir, out: envOut.slice(-400) },
      'db_provision_envwrite_unverified',
    );
  }

  // Apply the schema to the branch, then PROVE it landed before recording
  // anything. drizzle-kit reads DATABASE_URL from the process env
  // (drizzle.config.ts → process.env.DATABASE_URL), so it is passed inline
  // (drizzle-kit does not load .env.local); --force skips the confirmation the
  // TTY-less exec cannot answer; --no-install keeps npx offline (drizzle-kit
  // ships in the baked template devDeps).
  //
  // Everything past the push — host-side verification against information_schema
  // and, when the push did not actually apply, offline DDL generation + a
  // host-side apply — lives in schema-apply.ts. Read its header for why exit 0
  // was never proof and why the fallback does NOT re-use the in-container path.
  const applied = await applySchemaWithVerification(
    {
      projectId,
      dsn: neonUrl,
      workDir,
      schemaFiles: ['lib/db/schema.ts', 'src/db/schema.ts'],
      migrationsOut: 'lib/db/migrations',
      pushLogPath: '/tmp/db-push.log',
    },
    { exec, db: deps.schemaDb, log: deps.log },
  );

  // ADMIN PANEL (P5 slice 1) — create `md_admin` and seed the app's editable
  // copy into it. Independent of the public-schema outcome above (content lives
  // in its own schema and needs none of the app's tables), gated on the feature
  // flag, and best-effort: a failure means "no admin panel for this app", never a
  // failed generation. The seed is once-only — see admin-content-provision.ts for
  // why re-seeding on a refine would be the worst bug in the feature.
  await provisionAdminContent(
    {
      enabled: deps.config.adminScaffold.enabled,
      projectId,
      dsn: neonUrl,
      workDir,
    },
    { exec, db: deps.adminContentDb, log: deps.log },
  ).catch((err: unknown) => {
    deps.log.warn({ err, projectId }, 'admin_content_provision_threw');
    return undefined;
  });

  // A verified apply is the precondition for seeding: seeding an app whose tables
  // do not exist just produces a confusing 500 in the seed route.
  // BOTH conditions, not just the apply. A verified schema whose DSN never
  // reached `.env.local` is a database the app cannot open: seeding it would
  // 500 in the seed route, and reporting it as provisioned is what let the
  // post-generation summary congratulate a build whose every data page was
  // broken. See the env-write block above.
  const provisioned = applied.status === 'verified' && envInjected;
  return { seedPending: provisioned, dbProvisioned: provisioned, envInjected };
}

/**
 * REFINE GAP (train #17 — Kilnhouse d866ed96). `provisionAppDatabase` above only
 * ever runs BEFORE a refine's model turn — it is the resume boot's job, called
 * from `hydrateAndBootPreview` while the container is still starting up, well
 * before `runRefinementAstra` drives the model against it. A refine that itself
 * edits the schema (e.g. "add a date and time to bookings") therefore has its
 * verified push land against the PRE-edit `schema.ts`; the model's own edit lands
 * on disk afterwards with nothing watching it. Production evidence:
 * `db_provision_push_verified` logged at 16:58:36, the model's last `schema.ts`
 * write at 16:59:18 — the app shipped querying `bookings.booking_date` against a
 * table that was verified before that column existed.
 *
 * Call this ONCE, right after the model's turn completes (and BEFORE the caller
 * reports the refine done), to close the window: it re-hashes the schema file(s)
 * against the `.vessel-schema-applied` marker and only re-pushes when they moved
 * (see `reapplySchemaIfChanged` in schema-apply.ts for the mechanism and why an
 * old/back-compat marker also triggers exactly one re-apply). The DSN is read
 * from the workspace's own `.env.local` rather than re-provisioned from Neon —
 * the resume boot already wrote it and the model has no reason to touch that
 * file.
 *
 * Fail-open: every step is best-effort and every error is logged loudly
 * (`schema_reapply_*`) rather than thrown — a re-apply hiccup must never turn an
 * otherwise-good refine into a failed one.
 */
export async function reapplySchemaAfterModelEdit(
  deps: ProvisionDeps,
  containerId: string,
  projectId: string,
  workDir: string,
): Promise<void> {
  try {
    const user = await deps.detectWorkspaceUser(containerId);
    const exec = deps.makeExec(containerId, user);
    const hasSchema =
      (
        await exec(
          `if grep -qs 'pgTable' ${workDir}/lib/db/schema.ts ${workDir}/src/db/schema.ts; then echo y; else echo n; fi`,
        )
      ).trim() === 'y';
    if (!hasSchema) return;

    const dsn = (
      await exec(
        `grep -m1 '^DATABASE_URL=' ${workDir}/.env.local 2>/dev/null | ` +
          `sed "s/^DATABASE_URL=//; s/^'//; s/'$//" || true`,
      )
    ).trim();
    if (!dsn.startsWith('postgres')) {
      deps.log.warn({ projectId, containerId, workDir }, 'schema_reapply_skipped_no_dsn');
      return;
    }

    await reapplySchemaIfChanged(
      {
        projectId,
        dsn,
        workDir,
        schemaFiles: ['lib/db/schema.ts', 'src/db/schema.ts'],
        migrationsOut: 'lib/db/migrations',
        pushLogPath: '/tmp/db-push-refine.log',
      },
      { exec, db: deps.schemaDb, log: deps.log },
    );
  } catch (err) {
    // Belt-and-braces: reapplySchemaIfChanged already fails open internally, but
    // this wraps the DSN/hasSchema probes too, which can throw on a broken exec.
    deps.log.error({ err, projectId, containerId, workDir }, 'schema_reapply_post_refine_failed_open');
  }
}

/**
 * Boot the companion Node backend, if one was staged (<workDir>/server) — a
 * greenfield full-stack mobile app, or a partial/extend run for either backend
 * pairing (D1). Self-gating on `server/package.json`, so it is a no-op for a
 * project without one and is therefore safe to call unconditionally.
 * Best-effort: everything here is wrapped so a backend failure NEVER stops the
 * app's own preview from coming up.
 *
 * Order matters: the app's API base URL is written into <workDir>/.env FIRST —
 * Expo inlines EXPO_PUBLIC_* and Next.js inlines NEXT_PUBLIC_* at bundle time, so
 * it must exist before the caller launches the dev server. Then the backend's DB
 * is provisioned and the server is booted on :5000 under the in-container
 * supervisor.
 */
/**
 * Write the shared backend's base URL into an app workspace's `.env`, under
 * BOTH public prefixes (Expo inlines EXPO_PUBLIC_*, Next.js inlines
 * NEXT_PUBLIC_*, and the same `server/` is staged beside either kind of app).
 *
 * Split out of `bootMobileBackendBestEffort` because the dual MOBILE lane needs
 * exactly this and nothing else: it must not boot a second server (one :5000
 * per container) but its bundle is useless without the URL.
 *
 * `gateOnServerDir` — when given, the write is skipped unless that directory
 * holds a real backend (`server/package.json`). The dual mobile lane points it
 * at the WEBSITE workspace, so an app in a project with no shared backend is
 * never handed a URL to a server that does not exist.
 */
export async function writeCompanionApiEnv(
  deps: ProvisionDeps,
  exec: (cmd: string) => Promise<string>,
  projectId: string,
  workDir: string,
  backendPort: number | undefined,
  gateOnServerDir?: string,
): Promise<void> {
  if (gateOnServerDir) {
    const present = (
      await exec(`test -f ${gateOnServerDir}/server/package.json && echo y || echo n`).catch(
        () => 'n',
      )
    ).trim();
    if (present !== 'y') return;
  }
  const apiUrl = buildBackendUrl(projectId, backendPort ?? 5000, {
    hostSuffix: deps.config.preview.hostSuffix,
    publicScheme: deps.config.preview.publicScheme,
    previewBaseUrl: deps.config.docker.previewBaseUrl,
    previewHost: deps.config.docker.previewHost,
  });
  await exec(
    `cd ${workDir} && ` +
      `{ grep -vE '^(NEXT|EXPO)_PUBLIC_API_URL=' .env 2>/dev/null || true; } > .env.next && ` +
      `printf 'EXPO_PUBLIC_API_URL=%s\\nNEXT_PUBLIC_API_URL=%s\\n' '${apiUrl}' '${apiUrl}' >> .env.next && ` +
      `mv .env.next .env`,
  ).catch((err: unknown) => deps.log.warn({ err, projectId }, 'mobile_backend_app_envwrite_failed'));
  deps.log.info({ projectId, apiUrl, workDir }, 'mobile_backend_api_url_set');
}

/**
 * Provision the companion mobile backend's database: create/reuse the app's Neon
 * branch (the SAME `app-<projectId>` project the web-db path uses), write
 * server/.env, and push the Drizzle schema. Returns the runtime env for the boot
 * (DATABASE_URL + a stable AUTH_SECRET), or null when there's nothing to
 * provision (no schema / Neon unconfigured). Mirrors provisionAppDatabase.
 *
 * Like the web path, drizzle-kit push connects over Postgres/TLS (5432), so the
 * sandbox egress allowlist must permit the Neon host on 5432 (see the infra rules).
 */
export async function provisionMobileBackend(
  deps: ProvisionDeps,
  exec: (cmd: string) => Promise<string>,
  projectId: string,
  serverDir: string,
  resume: boolean,
): Promise<{ databaseUrl: string; authSecret: string } | null> {
  // A backend the model left as the empty scaffold (no pgTable) still boots and
  // serves /health — skip the Neon round-trip for it.
  const hasSchema =
    (await exec(`if grep -qs 'pgTable' ${serverDir}/src/db/schema.ts; then echo y; else echo n; fi`)).trim() === 'y';
  if (!hasSchema) {
    deps.log.info({ projectId }, 'mobile_backend_no_schema_skip_provision');
    return null;
  }

  // RESUME: skip the Neon round-trip + drizzle push when the schema is unchanged
  // since the last boot AND server/.env already carries the branch DSN (both
  // persist in the project volume). drizzle-kit push over Postgres/TLS is a
  // 10-40s round-trip even for a no-op diff; reuse the persisted DSN + stable
  // AUTH_SECRET so the backend still boots with a working DB. Mirrors the web
  // provisionAppDatabase resume guard.
  // The marker is `.vessel-schema-applied` (written only after a host-side
  // verification proves the tables exist) — NOT the old `.vessel-schema-hash`,
  // which recorded nothing more than "push exited 0". See schema-apply.ts.
  if (resume) {
    const persisted = (
      await exec(
        `cd ${serverDir} && ` +
          `H=$( { cat src/db/schema.ts 2>/dev/null; } | sha256sum | cut -d' ' -f1 ); ` +
          `PREV=$(cat ${SCHEMA_APPLIED_MARKER} 2>/dev/null || echo none); ` +
          `DSN=$(grep -m1 '^DATABASE_URL=' .env 2>/dev/null | sed "s/^DATABASE_URL=//; s/'//g"); ` +
          `SEC=$(grep -m1 '^AUTH_SECRET=' .env 2>/dev/null | sed "s/^AUTH_SECRET=//; s/'//g"); ` +
          `if [ "$H" = "$PREV" ] && [ -n "$DSN" ]; then printf 'SKIP\\n%s\\n%s\\n' "$DSN" "$SEC"; else echo RUN; fi`,
      )
    ).trim();
    if (persisted.startsWith('SKIP')) {
      const lines = persisted.split('\n');
      const databaseUrl = lines[1]?.trim() ?? '';
      const authSecret = lines[2]?.trim() ?? '';
      if (databaseUrl) {
        deps.log.info({ projectId }, 'mobile_backend_provision_skipped_unchanged_schema');
        return { databaseUrl, authSecret };
      }
    }
  }

  let neonUrl: string | null = null;
  try {
    neonUrl = await deps.neon.provisionForApp(projectId);
  } catch (err) {
    deps.log.warn({ err, projectId }, 'mobile_backend_provision_lookup_failed');
    return null;
  }
  if (!neonUrl || neonUrl.includes('neon-stub')) {
    deps.log.info({ projectId }, 'mobile_backend_provision_skipped_no_real_branch');
    return null;
  }

  // Reuse a STABLE per-app AUTH_SECRET across restarts (a rotating one would
  // invalidate every issued Bearer token). Read the existing value from
  // server/.env, else generate one.
  const prevSecret = (
    await exec(
      `grep -m1 '^AUTH_SECRET=' ${serverDir}/.env 2>/dev/null | sed "s/^AUTH_SECRET=//; s/'//g" || true`,
    )
  ).trim();
  const authSecret = /^[0-9a-f]{16,}$/.test(prevSecret) ? prevSecret : randomBytes(32).toString('hex');

  // Write server/.env (single-quoted values so the DSN's ?/&/= survive a later
  // shell source; Neon DSNs never contain a single quote).
  await exec(
    `cd ${serverDir} && ` +
      `printf "DATABASE_URL='%s'\\nNEON_URL='%s'\\nAUTH_SECRET='%s'\\nPORT=5000\\n" ` +
      `'${neonUrl}' '${neonUrl}' '${authSecret}' > .env`,
  ).catch((err: unknown) => deps.log.warn({ err, projectId }, 'mobile_backend_envwrite_failed'));

  // Apply the schema to the branch and VERIFY it landed before recording the
  // resume marker — the companion backend's tables were applied by exactly the
  // same trust-the-exit-code push that left a converted web app with an empty
  // database, so it gets the same host-side verification + offline-DDL fallback.
  // The backend still boots either way (its routes just 500 on a missing table),
  // so this stays best-effort.
  await applySchemaWithVerification(
    {
      projectId,
      dsn: neonUrl,
      workDir: serverDir,
      schemaFiles: ['src/db/schema.ts'],
      migrationsOut: 'src/db/migrations',
      pushLogPath: '/tmp/mobile-backend-dbpush.log',
    },
    { exec, db: deps.schemaDb, log: deps.log },
  );
  return { databaseUrl: neonUrl, authSecret };
}

export async function bootMobileBackendBestEffort(
  deps: ProvisionDeps,
  exec: (cmd: string) => Promise<string>,
  containerId: string,
  projectId: string,
  workDir: string,
  backendPort: number | undefined,
  resume: boolean,
  // D6: true only for a PARTIAL run that generated the backend the user will
  // develop against. A greenfield app's backend stays on the preview lifecycle —
  // promoting every one of them to the long-lived tier is the cost blow-up R2 warns
  // about.
  liveBackendTier = false,
): Promise<void> {
  try {
    const serverDir = `${workDir}/server`;
    const hasBackend =
      (await exec(`test -f ${serverDir}/package.json && echo y || echo n`)).trim() === 'y';
    if (!hasBackend) return;

    // 1. Write the app's API base URL into <workDir>/.env BEFORE the bundler runs.
    // BOTH names: Expo inlines EXPO_PUBLIC_*, Next.js inlines NEXT_PUBLIC_*, and
    // a partial run stages the same `server/` into either kind of repo. Note this
    // file is gitignored in most repos — the PR gets its URL from the committed
    // client module instead (see stagePartialApiClient).
    await writeCompanionApiEnv(deps, exec, projectId, workDir, backendPort);

    // Publish the host-published backend port into the container state so the
    // preview proxy's OPEN `api-<projectId>` lane can route to it (only a mobile
    // app with a backend writes backendPort; the later running-state flip merges,
    // preserving it). Skipped in local dev where there's no api- subdomain anyway.
    if (backendPort !== undefined) {
      await deps.container
        .setState(projectId, { backendPort, backendLane: 'starting' })
        .catch((err: unknown) => deps.log.warn({ err, projectId }, 'mobile_backend_state_write_failed'));
    }

    // D6 — arm the longer-lived tier. Done HERE (not at finalize) because this is
    // the point at which we know a backend exists and has been launched, so an
    // extend run that produced nothing never buys a container days of life. Marked
    // before the readiness probe on purpose: the probe is fire-and-forget below,
    // and the idle reaper's clock starts now.
    if (liveBackendTier) {
      await deps.container.markLiveBackend(projectId);
    }

    // 2. Ensure the backend's node_modules resolves. On resume, /app/server is
    // restored WITHOUT node_modules (dehydrate excludes it), so re-link the baked
    // template — same trick stageMobileBackendTemplate uses at generation.
    await exec(
      `test -e ${serverDir}/node_modules || ` +
        `ln -sfn /opt/resources/templates/mobile-backend/node_modules ${serverDir}/node_modules 2>/dev/null || true`,
    ).catch(() => undefined);

    // 3. Provision the backend DB (Neon) + write server/.env; get the runtime env.
    const dbEnv = await provisionMobileBackend(deps, exec, projectId, serverDir, resume);

    // 4. Boot the backend on :5000 under the supervisor. Run tsx DIRECTLY (not
    // `npm run dev`) so the app's own missing-module heal — which does
    // `pkill -f 'npm run dev'` — can't kill the backend. Inject the DB env inline;
    // single-quoted values keep the DSN's ?/&/= intact.
    //
    // FREE THE PORT FIRST, by socket ownership rather than by argv. The old
    // `pkill -9 -f 'tsx src/index.ts'` here provably could not match the process
    // holding :5000 — tsx re-execs the server as a child with a completely
    // different argv — so a leftover (typically one the model started during a
    // repair turn) survived, and every launch below then EADDRINUSE-looped while
    // the leftover answered the health probe. See buildBackendPortFreeScript.
    const freed = await exec(buildBackendPortFreeScript(BACKEND_INTERNAL_PORT)).catch(() => '');
    const freedPids = parseFreedPids(freed);
    if (freedPids.length > 0) {
      deps.log.info({ projectId, serverDir, freedPids }, 'mobile_backend_port_freed');
    }
    const envPrefix =
      `PORT=${BACKEND_INTERNAL_PORT} ` +
      (dbEnv
        ? `DATABASE_URL='${dbEnv.databaseUrl}' NEON_URL='${dbEnv.databaseUrl}' AUTH_SECRET='${dbEnv.authSecret}' `
        : '');
    const backendStrategy: DevServerStrategy = {
      command: `${envPrefix}CI=1 nohup node_modules/.bin/tsx src/index.ts > ${serverDir}/.backend.log 2>&1 &`,
      cwd: serverDir,
      expectedPort: BACKEND_INTERNAL_PORT,
      label: 'npm-dev',
    };
    await deps.launchSupervisedDevServer(exec, backendStrategy);

    // 5. Confirm it answers on its host-published port (GET / <500), but do NOT
    // block the app preview on it. The backend was already launched (step 4) and
    // the app's EXPO_PUBLIC_API_URL is written (step 1), so Metro can bundle +
    // serve while the backend finishes coming up (the app's apiFetch retries
    // transient unavailability). Awaiting the up-to-90s readiness here needlessly
    // delayed the app preview — worst on resume, where the app waited on the
    // backend before Metro even started.
    //
    // THIS PROBE IS DIAGNOSTIC ONLY, and its `catch` is no longer the last word.
    // It used to be: a backend that never came up produced exactly the warn line
    // below and nothing else, while the generation reported success. The verdict
    // now belongs to `enforceBackendReady`, which runs before Phase 3, repairs
    // what it can, and tells the USER when it cannot. Keep this one for the early
    // timeline in the logs; do not add user-facing behaviour here.
    if (backendPort !== undefined) {
      void deps.waitForDevServer(await deps.reachableHost(containerId), backendPort, {
        maxWaitMs: 90_000,
        checkProcess: async () => exec("ps aux | grep -E '[t]sx|[n]ode' | head -20 || true"),
      })
        .then(() => deps.log.info({ projectId, backendPort }, 'mobile_backend_ready'))
        .catch(async (err: unknown) => {
          const tail = await exec(`tail -30 ${serverDir}/.backend.log 2>/dev/null || true`).catch(() => '');
          deps.log.warn(
            { err, projectId, backendPort, backendLog: tail.slice(-1500) },
            'mobile_backend_not_ready_continuing',
          );
        });
    }
  } catch (err) {
    deps.log.warn({ err, projectId, workDir }, 'mobile_backend_boot_failed_continuing');
  }
}
