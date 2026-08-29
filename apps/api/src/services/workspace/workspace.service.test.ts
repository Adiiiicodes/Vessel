// Creating a workspace: what is refused, what is written, what the caller is
// told before any of it has happened, and what happens when the container never
// boots. (T105, split into `begin`/`provision` by T108.)
//
// No database and no Docker here on purpose. Every one of these cases is a
// decision the service makes BEFORE it claims a container — which template,
// which engine, which `kind`, whether the caller is still inside their hourly
// budget — and each one of them costs two to four minutes of wall clock to
// exercise against the real substrate. The live half of T105 (six templates,
// each staged and booted and its preview fetched) is in `.agent/logs.md`; this
// is the half that can run on every commit.

import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';
import type { Pool } from 'pg';

import {
  CREATE_LIMIT_MAX,
  CREATE_LIMIT_WINDOW_SECONDS,
  WorkspaceCreateError,
  WorkspaceService,
  checkCreateBudget,
  firstTurnPrompt,
  type CreateLimiterRedis,
  type ProvisionResult,
  type ResolvedPlan,
  type WorkspaceProvisioner,
} from './workspace.service.js';
import type { WorkspaceImportAnalysis } from '../ingestion/import-analysis.js';

const WORKSPACE_ID = '11111111-1111-4111-8111-111111111111';
const THREAD_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = '33333333-3333-4333-8333-333333333333';
const TEAM_ID = '44444444-4444-4444-8444-444444444444';

/** The row the create statement returns. */
const createdRow = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  workspace_id: WORKSPACE_ID,
  title: 'Blank web app',
  status: 'ready',
  kind: 'template',
  template: 'web-blank',
  engine: 'web',
  team_id: null,
  root_path: '/app',
  run_config: { devCommand: 'npm run dev', ports: [] },
  created_at: new Date('2026-08-29T10:00:00Z'),
  thread_id: THREAD_ID,
  ...over,
});

const okProvision = (over: Partial<ProvisionResult> = {}): ProvisionResult => ({
  containerId: 'c1',
  containerIp: '172.31.0.9',
  previewPort: 8100,
  claimMs: 10,
  stageMs: 20,
  bootMs: 30,
  ...over,
});

/**
 * The stubs, and every mock typed as a PROPERTY rather than a method.
 *
 * `CreateLimiterRedis` declares its three commands with method syntax, so a
 * bare `expect(redis.incr)` is an unbound-method reference the lint rule
 * refuses — correctly, in production code. Here the mocks are plain function
 * properties, which is both what they are and what makes them assertable.
 */
interface Harness {
  service: WorkspaceService;
  query: Mock<[string, (unknown[] | undefined)?], Promise<{ rows: Record<string, unknown>[] }>>;
  provision: Mock<[], Promise<ProvisionResult>>;
  redis: {
    counts: Map<string, number>;
    expires: string[];
    incr: Mock<[string], Promise<number>>;
    pttl: Mock<[string], Promise<number>>;
    expire: Mock<[string], Promise<number>>;
  };
  log: { info: Mock; warn: Mock; error: Mock };
}

function harness(opts: { row?: Record<string, unknown>; member?: boolean } = {}): Harness {
  const counts = new Map<string, number>();
  const expires: string[] = [];
  const redis = {
    counts,
    expires,
    // The return types are annotated, not inferred: without them `pttl` is
    // typed `Promise<900000 | -1>` and stops matching the declared mock.
    incr: vi.fn(async (key: string): Promise<number> => {
      const next = (counts.get(key) ?? 0) + 1;
      counts.set(key, next);
      return next;
    }),
    // -1 = "the key exists and has no TTL", which is what a crash between the
    // INCR and the EXPIRE leaves behind. The limiter must repair it.
    pttl: vi.fn(
      async (key: string): Promise<number> => (expires.includes(key) ? 900_000 : -1),
    ),
    expire: vi.fn(async (key: string): Promise<number> => {
      expires.push(key);
      return 1;
    }),
  };

  const query = vi.fn(async (sql: string, _params?: unknown[]) => {
    if (sql.includes('FROM team_members')) {
      return { rows: opts.member === false ? [] : [{ one: 1 }] };
    }
    if (sql.includes('INSERT INTO workspaces')) {
      return { rows: [opts.row ?? createdRow()] };
    }
    return { rows: [] };
  });

  const provision = vi.fn(async () => okProvision());
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  const service = new WorkspaceService({
    db: { query } as unknown as Pool,
    redis,
    log,
    pipeline: { provisionDevWorkspace: provision } as unknown as WorkspaceProvisioner,
  });

  return { service, query, provision, redis, log };
}

const failsWith = async (
  fn: () => Promise<unknown>,
  code: string,
  status: number,
): Promise<void> => {
  await expect(fn()).rejects.toMatchObject({ code, statusCode: status });
};

// ─── what is refused ─────────────────────────────────────────────────────────

describe('WorkspaceService.plan', () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });

  // T105 refused this kind outright with `import_not_supported`, naming the path
  // that would carry it. This is that path, and what is left to refuse is an
  // import with nothing to import — which is a different code, and a 400 the
  // caller can act on rather than a feature announcement.
  it('refuses an import with no repository to import', () => {
    expect(() => h.service.plan({ userId: USER_ID, kind: 'import' })).toThrow(
      WorkspaceCreateError,
    );
    try {
      h.service.plan({ userId: USER_ID, kind: 'import' });
    } catch (err) {
      expect((err as WorkspaceCreateError).code).toBe('missing_source');
      expect((err as WorkspaceCreateError).statusCode).toBe(400);
    }
  });

  it('refuses a template that is not in the catalogue', () => {
    expect(() =>
      h.service.plan({ userId: USER_ID, kind: 'template', template: 'web-blankk' }),
    ).toThrow(/unknown|one of/i);
    expect(() => h.service.plan({ userId: USER_ID, kind: 'template' })).toThrow();
  });

  // No single template stages the two trees a dual workspace needs, so accepting
  // this would write an `engine` the workspace does not have.
  it('refuses a target the chosen template cannot serve', () => {
    expect(() =>
      h.service.plan({
        userId: USER_ID,
        kind: 'template',
        template: 'web-blank',
        target: 'mobile',
      }),
    ).toThrow(/targets web/);
    expect(() =>
      h.service.plan({
        userId: USER_ID,
        kind: 'template',
        template: 'mobile-expo',
        target: 'both',
      }),
    ).toThrow(/two staged trees/);
  });

  it('refuses a brief that is empty or absurd', () => {
    expect(() => h.service.plan({ userId: USER_ID, kind: 'brief', brief: '   ' })).toThrow(
      /required/,
    );
    expect(() =>
      h.service.plan({ userId: USER_ID, kind: 'brief', brief: 'x'.repeat(100_001) }),
    ).toThrow(/at most/);
  });

  it('routes a brief through the heuristic and records the engine that follows', () => {
    const plan = h.service.plan({
      userId: USER_ID,
      kind: 'brief',
      brief: 'an iPhone app for tracking runs',
    });
    expect(plan.template).toBe('mobile-expo');
    expect(plan.engine).toBe('mobile');
    // A brief workspace's CODE comes out of the pipeline like any other
    // generated one, whatever template it starts from — see `dbKindFor`.
    expect(plan.dbKind).toBe('generated');
  });

  it('keeps an explicit template on a brief, and still refuses an unknown one', () => {
    expect(
      h.service.plan({
        userId: USER_ID,
        kind: 'brief',
        brief: 'a 3D product tour',
        template: 'web-dashboard',
      }).template,
    ).toBe('web-dashboard');
    expect(() =>
      h.service.plan({ userId: USER_ID, kind: 'brief', brief: 'x', template: 'nope' }),
    ).toThrow();
  });

  it('names the workspace from the request, the template, or the brief — in that order', () => {
    expect(
      h.service.plan({ userId: USER_ID, kind: 'template', template: 'web-blank', name: ' Shop ' })
        .title,
    ).toBe('Shop');
    expect(
      h.service.plan({ userId: USER_ID, kind: 'template', template: 'web-blank' }).title,
    ).toBe('Blank web app');
    expect(
      h.service.plan({ userId: USER_ID, kind: 'brief', brief: 'A recipe box. With photos.' })
        .title,
    ).toBe('A recipe box');
  });
});

// ─── the budget ──────────────────────────────────────────────────────────────

describe('checkCreateBudget', () => {
  it('is a FIXED window: only the request that opens it sets the expiry', async () => {
    const h = harness();
    for (let i = 0; i < CREATE_LIMIT_MAX + 3; i++) {
      await checkCreateBudget(h.redis, USER_ID);
    }
    // Once for the first call. Every later call sees a live TTL and must not
    // touch it — a limiter that re-expires on each refusal can never let a
    // retrying client out, which is the defect T053b/T102 fixed for the auth
    // limiter and which this shape exists not to reintroduce.
    expect(h.redis.expire).toHaveBeenCalledTimes(1);
    expect(h.redis.expire).toHaveBeenCalledWith(
      `rl:workspace-create:${USER_ID}`,
      CREATE_LIMIT_WINDOW_SECONDS,
    );
  });

  it('repairs a counter that lost its TTL', async () => {
    // Held as its own const, not read back off the object: the interface
    // declares `expire` with method syntax, and `expect(redis.expire)` is then
    // an unbound-method reference.
    const expire = vi.fn(async () => 1);
    const redis: CreateLimiterRedis = {
      incr: vi.fn(async () => 4),
      pttl: vi.fn(async () => -1),
      expire,
    };
    const r = await checkCreateBudget(redis, USER_ID);
    expect(expire).toHaveBeenCalledOnce();
    expect(r.allowed).toBe(true);
  });

  it('refuses past the cap and never advises a zero-second retry', async () => {
    const redis: CreateLimiterRedis = {
      incr: vi.fn(async () => CREATE_LIMIT_MAX + 1),
      pttl: vi.fn(async () => 120),
      expire: vi.fn(async () => 1),
    };
    const r = await checkCreateBudget(redis, USER_ID);
    expect(r.allowed).toBe(false);
    expect(r.remaining).toBe(0);
    expect(r.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });

  it('keys the counter per user, not per address', async () => {
    const h = harness();
    await checkCreateBudget(h.redis, 'user-a');
    await checkCreateBudget(h.redis, 'user-b');
    expect(h.redis.counts.get('rl:workspace-create:user-a')).toBe(1);
    expect(h.redis.counts.get('rl:workspace-create:user-b')).toBe(1);
  });
});

// ─── what is written ─────────────────────────────────────────────────────────

describe('WorkspaceService.create', () => {
  it('writes the workspace and its first thread in ONE statement', async () => {
    const h = harness();
    const out = await h.service.create({
      userId: USER_ID,
      kind: 'template',
      template: 'web-blank',
    });

    const insert = h.query.mock.calls.find((c) => String(c[0]).includes('INSERT INTO workspaces'));
    expect(insert).toBeDefined();
    const [sql, params] = insert as [string, unknown[] | undefined];
    if (!params) throw new Error('the insert should carry bound parameters');
    // A workspace with no thread is a workspace the agent panel cannot open,
    // and two statements can leave one behind.
    expect(sql).toMatch(/INSERT INTO threads/);
    expect(params[0]).toBe(USER_ID);
    expect(params[2]).toBe('web');
    expect(params[3]).toBe('template');
    expect(params[4]).toBe('web-blank');
    expect(JSON.parse(params[5] as string)).toMatchObject({
      devCommand: 'npm run dev',
      ports: [{ name: 'web', port: 3000, visibility: 'private' }],
    });
    expect(params[6]).toBeNull();

    expect(out.thread.id).toBe(THREAD_ID);
    expect(out.workspace.id).toBe(WORKSPACE_ID);
    expect(out.firstRun).toBe('not_applicable');
    expect(out.run).toBeNull();
  });

  it('hands the chosen template to the provisioner, not the pipeline default', async () => {
    const h = harness({ row: createdRow({ template: 'mobile-expo', engine: 'mobile' }) });
    await h.service.create({ userId: USER_ID, kind: 'template', template: 'mobile-expo' });
    expect(h.provision).toHaveBeenCalledWith(WORKSPACE_ID, USER_ID, {
      template: 'mobile-expo',
      engine: 'mobile',
    });
  });

  it('refuses a team the caller is not in, as a 404', async () => {
    const h = harness({ member: false });
    await failsWith(
      () =>
        h.service.create({
          userId: USER_ID,
          kind: 'template',
          template: 'web-blank',
          teamId: TEAM_ID,
        }),
      'team_not_found',
      404,
    );
    // Nothing was written and no container was claimed.
    expect(h.provision).not.toHaveBeenCalled();
    expect(h.query.mock.calls.some((c) => String(c[0]).includes('INSERT'))).toBe(false);
  });

  it('spends no budget on a request it was going to refuse anyway', async () => {
    const h = harness();
    // An import with no `source` is refused in `plan`, before Redis is touched.
    await expect(
      h.service.create({ userId: USER_ID, kind: 'import' }),
    ).rejects.toBeInstanceOf(WorkspaceCreateError);
    expect(h.redis.incr).not.toHaveBeenCalled();
  });

  it('refuses past the hourly cap with a Retry-After the caller can act on', async () => {
    const h = harness();
    for (let i = 0; i < CREATE_LIMIT_MAX; i++) {
      await h.service.create({ userId: USER_ID, kind: 'template', template: 'web-blank' });
    }
    try {
      await h.service.create({ userId: USER_ID, kind: 'template', template: 'web-blank' });
      throw new Error('expected a refusal');
    } catch (err) {
      const e = err as WorkspaceCreateError;
      expect(e.code).toBe('workspace_create_rate_limited');
      expect(e.statusCode).toBe(429);
      expect(e.retryAfterSeconds).toBeGreaterThan(0);
    }
    expect(h.provision).toHaveBeenCalledTimes(CREATE_LIMIT_MAX);
  });

  // A cost guard, not a security control — the membership gates are the
  // security control — so Redis being down must not make the product unusable.
  it('fails open when the counter cannot be read, and says so', async () => {
    const h = harness();
    h.redis.incr = vi.fn(async (_key: string): Promise<number> => {
      throw new Error('redis down');
    });
    await expect(
      h.service.create({ userId: USER_ID, kind: 'template', template: 'web-blank' }),
    ).resolves.toMatchObject({ workspace: { id: WORKSPACE_ID } });
    expect(h.log.warn).toHaveBeenCalledWith(
      expect.anything(),
      'workspace_create_budget_check_failed',
    );
  });

  // ── the database note ──────────────────────────────────────────────────────

  it('reports no database for a template that never wanted one', async () => {
    const h = harness();
    h.provision.mockResolvedValue(okProvision({ dbProvisioned: false }));
    const out = await h.service.create({
      userId: USER_ID,
      kind: 'template',
      template: 'web-blank',
    });
    // `provisionAppDatabase` answers `false` for a schema-less app simply
    // because there was nothing to do. Repeating that as "unprovisioned" would
    // read as a failure on a workspace that is exactly as it should be.
    expect(out.database).toBe('none');
  });

  // NEON_API_KEY is optional in development. `web-crud-db` still stages and
  // still boots without it — the app just shows empty data — so this is a note
  // on a successful create, not a failure.
  it('reports an unprovisioned database rather than failing the create', async () => {
    const h = harness({ row: createdRow({ template: 'web-crud-db' }) });
    h.provision.mockResolvedValue(okProvision({ dbProvisioned: false }));
    const out = await h.service.create({
      userId: USER_ID,
      kind: 'template',
      template: 'web-crud-db',
    });
    expect(out.database).toBe('unprovisioned');
    expect(out.workspace.id).toBe(WORKSPACE_ID);
    expect(h.log.warn).toHaveBeenCalledWith(
      expect.anything(),
      'workspace_create_database_unprovisioned',
    );
  });

  it('reports a provisioned database when Neon really answered', async () => {
    const h = harness({ row: createdRow({ template: 'web-crud-db' }) });
    h.provision.mockResolvedValue(okProvision({ dbProvisioned: true }));
    const out = await h.service.create({
      userId: USER_ID,
      kind: 'template',
      template: 'web-crud-db',
    });
    expect(out.database).toBe('provisioned');
  });

  // ── the boot that did not happen ───────────────────────────────────────────

  it('keeps the row and marks it failed when the container never boots', async () => {
    const h = harness();
    h.provision.mockRejectedValue(new Error('warm pool exhausted'));
    try {
      await h.service.create({ userId: USER_ID, kind: 'template', template: 'web-blank' });
      throw new Error('expected a failure');
    } catch (err) {
      const e = err as WorkspaceCreateError;
      expect(e.code).toBe('provision_failed');
      // The caller learns WHICH workspace is broken, so it can be deleted.
      expect(e.workspaceId).toBe(WORKSPACE_ID);
    }
    const update = h.query.mock.calls.find((c) => String(c[0]).includes('UPDATE workspaces'));
    expect(update).toBeDefined();
    // Deleting the row would take the `project_containers` reference with it and
    // leave a claimed warm container nothing can find.
    expect(String(update?.[0])).toMatch(/status = 'failed'/);
    expect(String(update?.[0])).toMatch(/workspace_not_bootable_generation_failed/);
  });

  // ── the brief's first run ──────────────────────────────────────────────────

  it('starts the first run through the caller-supplied starter', async () => {
    const h = harness({ row: createdRow({ kind: 'generated', template: 'web-crud-db' }) });
    const startFirstRun = vi.fn(async () => ({ status: 'started' as const, runId: 'run-1' }));
    const out = await h.service.create({
      userId: USER_ID,
      kind: 'brief',
      brief: 'a CRUD app for tracking inventory',
      startFirstRun,
    });
    expect(startFirstRun).toHaveBeenCalledWith({
      threadId: THREAD_ID,
      workspaceId: WORKSPACE_ID,
      prompt: 'a CRUD app for tracking inventory',
    });
    expect(out.run).toEqual({ id: 'run-1' });
    expect(out.firstRun).toBe('started');
  });

  // The workspace is real and boots either way. Saying `deferred` is what stops
  // a client waiting for a run that was never opened.
  it('still creates the workspace when the turns route is not in the build', async () => {
    const h = harness({ row: createdRow({ kind: 'generated' }) });
    const out = await h.service.create({
      userId: USER_ID,
      kind: 'brief',
      brief: 'a landing page',
      startFirstRun: async () => ({ status: 'deferred', detail: 'not registered' }),
    });
    expect(out.firstRun).toBe('deferred');
    expect(out.run).toBeNull();
    expect(out.workspace.id).toBe(WORKSPACE_ID);
    expect(h.log.warn).toHaveBeenCalledWith(
      expect.anything(),
      'workspace_create_first_run_not_started',
    );
  });

  it('defers when no starter was supplied at all', async () => {
    const h = harness({ row: createdRow({ kind: 'generated' }) });
    const out = await h.service.create({
      userId: USER_ID,
      kind: 'brief',
      brief: 'a landing page',
    });
    expect(out.firstRun).toBe('deferred');
  });

  it('never starts a run for a template workspace', async () => {
    const h = harness();
    const startFirstRun = vi.fn();
    await h.service.create({
      userId: USER_ID,
      kind: 'template',
      template: 'web-blank',
      startFirstRun,
    });
    expect(startFirstRun).not.toHaveBeenCalled();
  });
});

// ─── what the caller is told before the container exists ─────────────────────
//
// The half of the create that now answers the request. `begin` does everything
// that can be decided without a container and stops; `provision` is the part
// nobody waits for. The cases below are the ones that would otherwise only be
// visible in a two-minute live run.

describe('WorkspaceService.begin', () => {
  it('answers with an id and a thread without claiming anything', async () => {
    const h = harness();
    const begun = await h.service.begin({
      userId: USER_ID,
      kind: 'template',
      template: 'web-blank',
    });

    expect(begun.workspace.id).toBe(WORKSPACE_ID);
    expect(begun.thread.id).toBe(THREAD_ID);
    // The whole point: no warm container has been touched at the moment the
    // response goes out.
    expect(h.provision).not.toHaveBeenCalled();
  });

  // `generating`, not a fifth status value. `workspaces_status_check` already
  // carries a word for "the platform is building this" and `ProjectStatusSchema`
  // is a fast-json-stringify enum that 500s the whole project list on a value it
  // has never heard of.
  it('writes the row as generating, so nothing offers it as usable yet', async () => {
    const h = harness();
    await h.service.begin({ userId: USER_ID, kind: 'template', template: 'web-blank' });
    const insert = h.query.mock.calls.find((c) => String(c[0]).includes('INSERT INTO workspaces'));
    expect(String(insert?.[0])).toMatch(/'generating'/);
    expect(String(insert?.[0])).not.toMatch(/'ready'/);
  });

  it('still refuses a team the caller is not in, before it writes anything', async () => {
    const h = harness({ member: false });
    await failsWith(
      () =>
        h.service.begin({
          userId: USER_ID,
          kind: 'template',
          template: 'web-blank',
          teamId: TEAM_ID,
        }),
      'team_not_found',
      404,
    );
    expect(h.query.mock.calls.some((c) => String(c[0]).includes('INSERT'))).toBe(false);
  });

  // The budget protects the warm pool, and the warm pool is claimed by
  // `provision`. Charging it in `begin` is still right: a caller that got a 202
  // has already been promised a container.
  it('spends the hourly budget at begin, not at provision', async () => {
    const h = harness();
    await h.service.begin({ userId: USER_ID, kind: 'template', template: 'web-blank' });
    expect(h.redis.incr).toHaveBeenCalledTimes(1);
  });

  it('carries the resolved plan forward so the background never re-decides it', async () => {
    const h = harness({ row: createdRow({ kind: 'generated', template: 'web-crud-db' }) });
    const begun = await h.service.begin({
      userId: USER_ID,
      kind: 'brief',
      brief: 'a recipe box where I can save recipes and search by ingredient',
    });
    expect(begun.plan.template).toBe('web-crud-db');
    expect(begun.plan.brief).toMatch(/recipe box/);
  });
});

describe('WorkspaceService.provision', () => {
  it('flips the row to ready only from generating', async () => {
    const h = harness();
    const begun = await h.service.begin({
      userId: USER_ID,
      kind: 'template',
      template: 'web-blank',
    });
    const out = await h.service.provision(begun, { userId: USER_ID });

    const ready = h.query.mock.calls.find(
      (c) => String(c[0]).includes('UPDATE workspaces') && String(c[0]).includes("'ready'"),
    );
    expect(ready).toBeDefined();
    // Guarded, so a cancel or the stuck-generating janitor that made this row
    // terminal while the boot ran is not walked back to healthy by a boot that
    // landed afterwards.
    expect(String(ready?.[0])).toMatch(/status = 'generating'/);
    expect(out.workspace.status).toBe('ready');
  });

  it('marks the row failed and rethrows when the boot never lands', async () => {
    const h = harness();
    h.provision.mockRejectedValue(new Error('warm pool exhausted'));
    const begun = await h.service.begin({
      userId: USER_ID,
      kind: 'template',
      template: 'web-blank',
    });
    await failsWith(() => h.service.provision(begun, { userId: USER_ID }), 'provision_failed', 500);
    const update = h.query.mock.calls.find(
      (c) => String(c[0]).includes('UPDATE workspaces') && String(c[0]).includes("'failed'"),
    );
    expect(update).toBeDefined();
    // And it never claims to be ready on the way out.
    expect(
      h.query.mock.calls.some(
        (c) => String(c[0]).includes('UPDATE workspaces') && String(c[0]).includes("'ready'"),
      ),
    ).toBe(false);
  });

  it('starts the brief\'s first run after the boot, not before it', async () => {
    const h = harness({ row: createdRow({ kind: 'generated' }) });
    const order: string[] = [];
    h.provision.mockImplementation(async () => {
      order.push('boot');
      return okProvision();
    });
    const begun = await h.service.begin({
      userId: USER_ID,
      kind: 'brief',
      brief: 'a landing page for a bakery',
    });
    const out = await h.service.provision(begun, {
      userId: USER_ID,
      startFirstRun: async () => {
        order.push('turn');
        return { status: 'started', runId: 'run-9' };
      },
    });
    expect(order).toEqual(['boot', 'turn']);
    expect(out.firstRun).toBe('started');
    expect(out.run).toEqual({ id: 'run-9' });
  });

  // `create` is what `POST /dev/workspaces` drives, and it has to keep meaning
  // exactly what it meant: a workspace whose preview is already answering.
  it('is what the blocking create is made of', async () => {
    const h = harness();
    const out = await h.service.create({
      userId: USER_ID,
      kind: 'template',
      template: 'web-blank',
    });
    expect(out.containerId).toBe('c1');
    expect(out.workspace.status).toBe('ready');
    expect(out.timings.totalMs).toBeGreaterThanOrEqual(0);
  });
});

// ─── importing a repository ──────────────────────────────────────────────────

const ANALYSIS = (over: Partial<WorkspaceImportAnalysis> = {}): WorkspaceImportAnalysis =>
  ({
    repo: {
      url: 'https://github.com/o/r',
      fullName: 'o/r',
      branch: 'main',
      commit: 'a'.repeat(40),
    },
    fileCount: 42,
    execCount: 1,
    readMs: 120,
    analysisMs: 30,
    stack: {
      id: 'vite',
      label: 'React (TypeScript)',
      reason: 'vite dependency',
      languages: ['typescript'],
      frameworks: ['react'],
      packageManager: 'npm',
      database: null,
      styling: null,
    },
    projectType: 'frontend',
    scripts: { dev: 'dev' },
    devServer: { command: 'npm run dev', cwd: '/app', expectedPort: 3000, label: 'npm-dev' },
    present: { routes: 0, clientCalls: 0, dbTables: 0, auth: null, modules: [] },
    gaps: [],
    analysis: {
      stack: {
        languages: ['typescript'],
        frameworks: ['react'],
        package_manager: 'npm',
        database: null,
        styling: null,
        deploy_target: null,
        confidence: 0.8,
      },
      project_type: 'frontend',
      workspaces: [],
      present: { routes: [], client_calls: [], db_schema: [], auth: null, modules: [] },
      missing: [],
      runtime: { ran: false, reason: 'static-only', services_started: [], health: [] },
    },
    ...over,
  }) as WorkspaceImportAnalysis;

describe('WorkspaceService.plan — import', () => {
  const h = (): Harness => harness({ row: createdRow({ kind: 'imported', template: null }) });

  it('accepts the shapes a person pastes and normalises them to one', () => {
    for (const url of [
      'https://github.com/vitejs/vite',
      'https://github.com/vitejs/vite.git',
      'git@github.com:vitejs/vite.git',
    ]) {
      const plan = h().service.plan({ userId: USER_ID, kind: 'import', source: { url } });
      expect(plan.source).toEqual({
        url: 'https://github.com/vitejs/vite',
        repoFullName: 'vitejs/vite',
      });
      // The REPO's name, because that is what a person scans a dashboard for.
      // A card titled with a URL is a card nobody can read.
      expect(plan.title).toBe('vite');
      expect(plan.template).toBeNull();
      expect(plan.dbKind).toBe('imported');
    }
  });

  it('refuses a host it cannot clone from, with a sentence rather than a pattern', () => {
    const err = (() => {
      try {
        h().service.plan({
          userId: USER_ID,
          kind: 'import',
          source: { url: 'https://gitlab.com/o/r' },
        });
        return null;
      } catch (e) {
        return e as WorkspaceCreateError;
      }
    })();
    expect(err?.code).toBe('invalid_source_url');
    expect(err?.message).toMatch(/public GitHub repositories/);
  });

  it('refuses a missing source and a branch the shell could not be trusted with', () => {
    expect(() => h().service.plan({ userId: USER_ID, kind: 'import' })).toThrow(
      /source\.url. is required/,
    );
    expect(() =>
      h().service.plan({
        userId: USER_ID,
        kind: 'import',
        source: { url: 'https://github.com/o/r', branch: 'main; rm -rf /' },
      }),
    ).toThrow(/branch/);
  });

  // The row goes in with no dev command because nobody has looked at the
  // repository yet — `provision` fills it in from the analysis. `devCommand`
  // must still be PRESENT: the migration's own predicate requires the key.
  it('declares a run_config with the key present and the command unknown', () => {
    const plan = h().service.plan({
      userId: USER_ID,
      kind: 'import',
      source: { url: 'https://github.com/o/r' },
    });
    expect(plan.runConfig.devCommand).toBeNull();
    expect(plan.runConfig.ports).toEqual([{ name: 'web', port: 3000, visibility: 'private' }]);
    // An imported repository brings its own database or has none; reaching for
    // Neon on its behalf would provision a branch nothing is wired to.
    expect(plan.needsDatabase).toBe(false);
  });
});

describe('WorkspaceService.provision — import', () => {
  const h = (): Harness => harness({ row: createdRow({ kind: 'imported', template: null }) });

  it('hands the repository to the provisioner instead of a template', async () => {
    const t = h();
    t.provision.mockResolvedValue(okProvision({ importAnalysis: ANALYSIS() }));
    await t.service.create({
      userId: USER_ID,
      kind: 'import',
      source: { url: 'https://github.com/o/r', branch: 'dev' },
    });
    expect(t.provision).toHaveBeenCalledWith(WORKSPACE_ID, USER_ID, {
      engine: 'web',
      importSource: {
        url: 'https://github.com/o/r',
        repoFullName: 'o/r',
        branch: 'dev',
      },
    });
  });

  it('records the source on the row, and the analysis once it has one', async () => {
    const t = h();
    t.provision.mockResolvedValue(okProvision({ importAnalysis: ANALYSIS() }));
    const out = await t.service.create({
      userId: USER_ID,
      kind: 'import',
      source: { url: 'https://github.com/o/r' },
    });

    const insert = t.query.mock.calls.find((c) => String(c[0]).includes('INSERT INTO workspaces'));
    const params = insert?.[1] as unknown[];
    expect(params[7]).toBe('o/r');
    // NULL, not "default": a word that is not a branch name has no business in
    // a column that holds branch names. The clone resolves it.
    expect(params[8]).toBeNull();

    const persisted = t.query.mock.calls.find((c) => String(c[0]).includes('import_analysis'));
    expect(persisted).toBeDefined();
    // The dev command the rest of the platform reads — the resume path included
    // — comes out of the analysis, not out of a guess made at insert time.
    expect(String(persisted?.[0])).toMatch(/jsonb_set\(run_config, '\{devCommand\}'/);
    expect((persisted?.[1] as unknown[])[3]).toBe('"npm run dev"');
    expect(out.analysis?.repo.fullName).toBe('o/r');
  });

  it('starts no run, and spends nothing, for an import with no instruction', async () => {
    const t = h();
    t.provision.mockResolvedValue(okProvision({ importAnalysis: ANALYSIS() }));
    const startFirstRun = vi.fn();
    const out = await t.service.create({
      userId: USER_ID,
      kind: 'import',
      source: { url: 'https://github.com/o/r' },
      startFirstRun,
    });
    expect(startFirstRun).not.toHaveBeenCalled();
    expect(out.firstRun).toBe('not_applicable');
  });
});

// The failure this prevents is the expensive one: an agent given an instruction
// in a workspace it has not read defaults to "build me this", and this workspace
// is somebody's working repository.
describe('the first turn in an imported workspace', () => {
  const importPlan = (brief: string | null): ResolvedPlan => ({
    template: null,
    engine: 'web',
    title: 'r',
    dbKind: 'imported',
    runConfig: { devCommand: null, ports: [] },
    needsDatabase: false,
    brief,
    source: { url: 'https://github.com/o/r', repoFullName: 'o/r' },
  });

  it('puts the existing-code block in front of the instruction', () => {
    const prompt = firstTurnPrompt(importPlan('add a footer'), ANALYSIS());
    expect(prompt).toMatch(/^# Existing Codebase \(analysed — extend it, do NOT rebuild it\)/);
    expect(prompt).toContain('o/r@main');
    expect(prompt).toContain('# What you have been asked to do');
    expect(prompt?.endsWith('add a footer')).toBe(true);
  });

  // That rule exists so the TS-only GATE can hold on code this platform
  // generates. An imported repository is the user's and its language is theirs;
  // the gate does not run here, so stating the rule would be an instruction with
  // nothing behind it and a wrong answer in front of it.
  it('does not tell the agent that every new file must be TypeScript', () => {
    const prompt = firstTurnPrompt(importPlan('add a view'), ANALYSIS());
    expect(prompt).not.toContain('every NEW file you create is TypeScript');
    expect(prompt).toContain("this repository is the user's own".replace('this', 'this'));
  });

  it('leaves a brief workspace\'s prompt exactly as the user typed it', () => {
    const plan: ResolvedPlan = { ...importPlan('a recipe box'), source: null, dbKind: 'generated' };
    expect(firstTurnPrompt(plan, null)).toBe('a recipe box');
  });

  it('is null when there is nothing to say', () => {
    expect(firstTurnPrompt(importPlan(null), ANALYSIS())).toBeNull();
  });
});
