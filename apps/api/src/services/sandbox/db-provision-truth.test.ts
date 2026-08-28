// `provision_app_db` must not say ok when the app cannot reach its database.
//
// PRODUCTION, project 6e418111 / generation 7cd4b65c (2026-08-05). The pipeline
// logged `preview_step provision_app_db ok:true`, `db_provision_host_ddl_verified`
// (11 DDL statements, 5 tables) and `admin_content_seeded` (49 fields). The
// delivered site rendered — and every data page said "We could not load the menu
// right now", because `/app/.env.local` never received `DATABASE_URL`. Its mtime
// was still the credentials swap from 28 minutes earlier, and a complete
// `/app/.env.local.next` sat beside it, never renamed into place.
//
// Three things had to be true for that to reach a user, and each has a block here:
//
//   1. THE RENAME COULD NOT SUCCEED. `/app` was mode 1777 (STICKY) and
//      `.env.local` was created by the ROOT credentials swap on every web build.
//      The provisioning write ran as the workspace user, whose rename over a
//      root-owned file in a sticky directory it does not own is EPERM —
//      CAP_FOWNER was dropped. Deterministic, and failing on every DB-backed web
//      generation for three days.
//      **T042 removed this condition entirely**: /app has one owner and is mode
//      0755, and the container holds CAP_CHOWN + CAP_FOWNER. There is no
//      root-owned file to rename over. Causes 2 and 3 below are unaffected and
//      are what these tests still protect.
//   2. NOTHING CHECKED. `makeExec` returns stdout+stderr and never inspects the
//      exit code, so the write's `.catch` could not fire for a shell failure and
//      the step reported success regardless.
//   3. IT LOOKED LIKE A RACE. `generation_terminal` was logged at the end of the
//      ENGINE phase, so the ordinary Phase-3 preview boot ran six seconds after
//      the line everyone greps to decide a run is over.
//
// The tests drive `provisionAppDatabase` directly through fake execs, using the
// same `Object.create(prototype)` isolation as the other pipeline unit tests:
// what matters is WHICH exec runs the write and what the method concludes when
// that write does not verify.

import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SandboxPipelineService } from './pipeline.service.js';
import { ENV_WRITE_VERIFIED_MARKER } from './env-file-write.js';

const { applySpy, adminContentSpy } = vi.hoisted(() => ({
  applySpy: vi.fn(),
  adminContentSpy: vi.fn(),
}));

vi.mock('./schema-apply.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./schema-apply.js')>()),
  applySchemaWithVerification: applySpy,
}));
vi.mock('./admin-content/admin-content-provision.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./admin-content/admin-content-provision.js')>()),
  provisionAdminContent: adminContentSpy,
}));

const DSN = 'postgresql://u:p@ep-x.aws.neon.tech/neondb?sslmode=require';

/** The exact stderr a sticky-directory rename produces for a foreign-owned file. */
const EPERM = "mv: cannot move '.env.local.next.dsn.41' to '.env.local': Permission denied\n";

type Exec = (cmd: string) => Promise<string>;

interface Harness {
  svc: SandboxPipelineService;
  /** Commands the WORKSPACE-user exec saw. */
  userCmds: string[];
  /** Commands the ROOT exec saw. */
  userExec: Exec;
  log: { warn: Mock; error: Mock; info: Mock };
}

/**
 * A service whose Neon branch lookup and schema apply both succeed, so the only
 * variable left is the env write.
 *
 * `envWriteLands` reproduces the two states seen in production: the marker
 * (healthy) or mv's EPERM with no marker (every web generation since 2026-08-02).
 */
function harness(opts: { envWriteLands: boolean; hasSchema?: boolean }): Harness {
  const userCmds: string[] = [];
  const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };

  const run = (cmd: string, seen: string[]): string => {
    seen.push(cmd);
    if (cmd.includes('pgTable')) return (opts.hasSchema ?? true) ? 'y\n' : 'n\n';
    if (cmd.includes('mv -f "$T" .env.local')) {
      return opts.envWriteLands ? `${ENV_WRITE_VERIFIED_MARKER}\n` : EPERM;
    }
    return '';
  };

  const userExec: Exec = (cmd) => Promise.resolve(run(cmd, userCmds));

  const svc = Object.create(SandboxPipelineService.prototype) as SandboxPipelineService;
  Object.assign(svc, {
    log,
    config: { adminScaffold: { enabled: false } },
    neon: { provisionForApp: vi.fn().mockResolvedValue(DSN) },
    schemaDb: {},
    adminContentDb: {},
  });

  return { svc, userCmds, userExec, log };
}

/** `provisionAppDatabase` is private; the test drives it by its real signature. */
type Provision = (
  exec: Exec,
  projectId: string,
  workDir: string,
  resume?: boolean,
) => Promise<{ seedPending: boolean; dbProvisioned: boolean; envInjected: boolean | null }>;

const provision = (h: Harness): Provision =>
  (h.svc as unknown as { provisionAppDatabase: Provision }).provisionAppDatabase.bind(h.svc);

beforeEach(() => {
  applySpy.mockReset().mockResolvedValue({ status: 'verified' });
  adminContentSpy.mockReset().mockResolvedValue(undefined);
});

// T042 REMOVED THE CAUSE, so the workaround went with it.
//
// The incident above needed /app to be root-owned and STICKY: the workspace user
// could not rename over a root-owned `.env.local`, and CAP_FOWNER was dropped.
// The fix at the time was to escalate this one write to a root exec. /app now
// has a single owner and is mode 0755, so there is no root-owned file to rename
// over and nothing to escalate — the block below pins the simpler contract, and
// the two blocks after it (which check the write actually LANDED) are unchanged
// and still the real protection.
describe('provisionAppDatabase — the env write runs as the workspace owner', () => {
  it('sends the .env.local write to the workspace exec', async () => {
    const h = harness({ envWriteLands: true });
    await provision(h)(h.userExec, 'p1', '/app');

    expect(h.userCmds.some((c) => c.includes('mv -f "$T" .env.local'))).toBe(true);
  });

  it('runs the schema work on that same user', async () => {
    const h = harness({ envWriteLands: true });
    await provision(h)(h.userExec, 'p1', '/app');

    expect(h.userCmds.some((c) => c.includes('pgTable'))).toBe(true);
  });

  it('takes no root exec at all — checked in the source', () => {
    // Once the parameter is gone there is no runtime surface left to assert on:
    // a reintroduced escalation would be a NEW argument, and a test that only
    // drives the current signature cannot see it. So pin it where it is visible,
    // the same way preview-chmod-exec-identity.test.ts does.
    const src = readFileSync(
      fileURLToPath(new URL('./pipeline.service.ts', import.meta.url)),
      'utf8',
    );
    // Public since T100: the boot phase in run/ stands on it.
    const at = src.indexOf('async provisionAppDatabase(');
    expect(at, 'provisionAppDatabase should still exist').toBeGreaterThan(-1);
    const sig = src.slice(at, src.indexOf('): Promise<{', at));
    expect(sig).not.toContain('rootExec');
  });

  it('stages at a writer-unique path so the credentials swap cannot collide', async () => {
    // Still load-bearing: two writers racing on `.env.local.next` would clobber
    // each other regardless of who owns the directory.
    const h = harness({ envWriteLands: true });
    await provision(h)(h.userExec, 'p1', '/app');

    const write = h.userCmds.find((c) => c.includes('mv -f "$T" .env.local')) as string;
    expect(write).toContain('.env.local.next.dsn.$$');
    expect(write).not.toContain('mv .env.local.next .env.local');
  });
});

describe('provisionAppDatabase — a verified schema is not a provisioned database', () => {
  it('reports NOT provisioned when the DSN never reached .env.local', async () => {
    // Production's exact combination: schema verified on Neon, env write refused.
    const h = harness({ envWriteLands: false });
    const r = await provision(h)(h.userExec, 'p1', '/app');

    expect(applySpy).toHaveBeenCalled(); // the Neon side genuinely succeeded
    expect(r.envInjected).toBe(false);
    expect(r.dbProvisioned).toBe(false);
  });

  it('does not queue the auto-seed for a database the app cannot open', async () => {
    // Seeding through the app's own route needs the app to hold the DSN; without
    // it the seed is just a confusing 500.
    const h = harness({ envWriteLands: false });
    const r = await provision(h)(h.userExec, 'p1', '/app');
    expect(r.seedPending).toBe(false);
  });

  it('logs the failure at ERROR, carrying the shell error that caused it', async () => {
    // `db_provision_envwrite_failed` was unloggable by construction — makeExec
    // discards exit codes, so the old `.catch` could never fire. The errno in the
    // log is what makes the next occurrence diagnosable without catching a
    // container alive.
    const h = harness({ envWriteLands: false });
    await provision(h)(h.userExec, 'p1', '/app');

    const calls = h.log.error.mock.calls as Array<[{ out?: string }, string]>;
    const call = calls.find((c) => c[1] === 'db_provision_envwrite_unverified');
    expect(call).toBeDefined();
    expect(String(call?.[0]?.out)).toContain('Permission denied');
  });

  it('reports provisioned when the schema applied AND the DSN landed', async () => {
    const h = harness({ envWriteLands: true });
    const r = await provision(h)(h.userExec, 'p1', '/app');
    expect(r).toEqual({ seedPending: true, dbProvisioned: true, envInjected: true });
  });

  it('reports NOT provisioned when the DSN landed but the schema did not apply', async () => {
    applySpy.mockResolvedValue({ status: 'failed' });
    const h = harness({ envWriteLands: true });
    const r = await provision(h)(h.userExec, 'p1', '/app');
    expect(r.dbProvisioned).toBe(false);
  });

  it('distinguishes "no write was needed" from "the write failed"', async () => {
    // A static app has no schema and no DSN to write. That is envInjected: null —
    // NOT false, which is the value that marks the step failed.
    const h = harness({ envWriteLands: true, hasSchema: false });
    const r = await provision(h)(h.userExec, 'p1', '/app');
    expect(r.envInjected).toBeNull();
    expect(r.dbProvisioned).toBe(false);
  });
});

describe('provisionAppDatabase — the heal path for already-broken projects', () => {
  it('re-runs the full injection on resume when .env.local has no DATABASE_URL', async () => {
    // This is how every app shipped broken by the sticky-mv bug repairs itself:
    // the resume guard requires the DSN to be ON DISK, so a file missing it can
    // never take the SKIP branch however fresh the schema marker is.
    const h = harness({ envWriteLands: true });
    // The guard command answers RUN, which is what a container whose .env.local
    // lacks DATABASE_URL produces.
    const userExec: Exec = (cmd) => {
      h.userCmds.push(cmd);
      if (cmd.includes('pgTable')) return Promise.resolve('y\n');
      if (cmd.includes('echo SKIP')) return Promise.resolve('RUN\n');
      // Since T042 the env write lands on THIS exec rather than a root one, so
      // the stand-in has to answer it the way the harness does.
      if (cmd.includes('mv -f "$T" .env.local')) {
        return Promise.resolve(`${ENV_WRITE_VERIFIED_MARKER}\n`);
      }
      return Promise.resolve('');
    };

    const r = await provision(h)(userExec, 'p1', '/app', true);

    const guard = h.userCmds.find((c) => c.includes('echo SKIP')) as string;
    expect(guard).toContain(`grep -qs '^DATABASE_URL=' .env.local`);
    expect(h.userCmds.some((c) => c.includes('mv -f "$T" .env.local'))).toBe(true);
    expect(r.dbProvisioned).toBe(true);
    expect(r.envInjected).toBe(true);
  });

  it('the resume guard tests the DSN on disk, not just the schema marker', async () => {
    // Pinning the condition itself: dropping it would make the damage permanent
    // for exactly the projects that need repairing.
    const h = harness({ envWriteLands: true });
    await provision(h)(h.userExec, 'p1', '/app', true);
    const guard = h.userCmds.find((c) => c.includes('echo SKIP')) as string;
    expect(guard).toContain('.vessel-schema-applied');
    expect(guard).toContain(`grep -qs '^DATABASE_URL=' .env.local`);
  });
});
