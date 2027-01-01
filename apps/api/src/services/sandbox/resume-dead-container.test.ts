/**
 * P2 + P3 — resume after a core-services redeploy.
 *
 * Observed failure (p5-admin-panel run-001): the project row still named a container
 * the daemon no longer had. Resume probed it anyway → `bridge_ip_lookup_failed` →
 * hydrate against the dead id → 409 → `warm_pool_exhausted_cold_starting`, and the row
 * was left mid-flight so every later resume was rejected 202 `RESUME_IN_PROGRESS`.
 * The project sat in "Provisioning" for 30+ minutes with five idle warm containers.
 * Separately, the preview target is a TTL'd Redis key that a pool recycle drops, and
 * resume never rewrote it — so the proxy answered 503 `not_registered` forever.
 */
import { describe, it, expect, vi, type Mock } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ResumeService, type ResumeDeps } from './resume.service.js';
import { ContainerService } from './container.service.js';
import { resumeTransition } from './resume-fsm.js';
import type { PreviewTarget } from '../preview/preview.types.js';

type Q = { text: string; params: unknown[] };

/** A ResumeService over stubs, plus the query log its `db` recorded. */
function makeService(over: Partial<ResumeDeps> = {}): {
  svc: ResumeService;
  queries: Q[];
  deps: ResumeDeps;
} {
  const queries: Q[] = [];
  const deps = {
    db: {
      query: (text: string, params: unknown[] = []) => {
        queries.push({ text, params });
        return Promise.resolve({ rows: [], rowCount: 0 });
      },
    },
    containerService: {
      transitionStatus: vi.fn().mockResolvedValue(undefined),
      clearDeadContainerRef: vi.fn().mockResolvedValue(true),
      isProjectContainerAlive: vi.fn().mockResolvedValue(false),
    },
    warmPool: { release: vi.fn().mockResolvedValue(undefined) },
    antonClientFactory: {},
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    ...over,
  } as unknown as ResumeDeps;
  return { svc: new ResumeService(deps), queries, deps };
}

/** Reach a private method (bound to its instance) without loosening the public surface. */
const priv = <T extends (...args: never[]) => unknown>(svc: ResumeService, name: string): T =>
  ((svc as unknown as Record<string, T>)[name] as T).bind(svc) as T;

describe('P2 — a dead recorded container falls back to a fresh warm container', () => {
  const source = readFileSync(
    join(process.cwd(), 'src/services/sandbox/resume.service.ts'),
    'utf8',
  );

  it('liveness is checked BEFORE the bridge-IP lookup, not after it fails', () => {
    const aliveAt = source.indexOf('isProjectContainerAlive(row!.container_id)');
    const bridgeAt = source.indexOf('getProjectContainerBridgeIp(projectId)', aliveAt - 2000);
    expect(aliveAt).toBeGreaterThan(-1);
    expect(aliveAt).toBeLessThan(bridgeAt);
  });

  it('a gone container clears the stale reference and re-enters the acquire path', () => {
    expect(source).toContain('resume_recorded_container_gone_claiming_fresh');
    expect(source).toContain('clearDeadContainerRef(');
    // Re-entry, not a hydrate against the dead id — and BOUNDED (see the
    // termination tests below).
    const idx = source.indexOf('clearDeadContainerRef(');
    expect(source.slice(idx, idx + 700)).toContain('return this.acquireAndTransition(projectId, depth + 1)');
  });

  it("the row is parked at 'failed', which the FSM treats as resumable → claims fresh", () => {
    // clearDeadContainerRef writes status='failed'; the FSM turns that into a
    // begin_resume, which is the branch that calls warmPool.claimContainer().
    expect(resumeTransition('failed', 'resume_requested')).toEqual({
      next: 'resuming',
      action: { kind: 'begin_resume' },
    });
    // ...whereas the state it used to be left in is a hard 202 dead end.
    expect(resumeTransition('provisioning', 'resume_requested').action).toEqual({
      kind: 'reject_in_progress',
    });
  });
});

describe('P3 — resume re-registers the preview target', () => {
  it('publishes the live host + dev-server port for the proxy', async () => {
    const set = vi.fn().mockResolvedValue(undefined);
    const { svc } = makeService({
      previewRegistry: { set, get: vi.fn().mockResolvedValue(null) },
    });
    await priv<(p: string, h: string, x: { previewPort: number }) => Promise<void>>(
      svc,
      'registerPreviewTarget',
    )('proj-1', '172.20.0.9', { previewPort: 33001 });

    expect(set).toHaveBeenCalledTimes(1);
    const target = (set.mock.calls[0] as unknown[])[0] as PreviewTarget;
    expect(target.projectId).toBe('proj-1');
    // ADR-0001: the upstream is the container's address on the sandbox network,
    // not a host port on loopback.
    expect(target.containerIp).toBe('172.20.0.9');
    expect(target.ports).toEqual([{ name: 'web', port: 33001, visibility: 'private' }]);
  });

  it('is a no-op when there is no registry or no port — never a crash', async () => {
    const { svc } = makeService();
    const reg = priv<(p: string, h: string, x: { previewPort: number }) => Promise<void>>(
      svc,
      'registerPreviewTarget',
    );
    await expect(reg('proj-1', '172.20.0.9', { previewPort: 33001 })).resolves.toBeUndefined();

    const set = vi.fn().mockResolvedValue(undefined);
    const withReg = makeService({ previewRegistry: { set, get: vi.fn() } });
    await priv<(p: string, h: string, x: { previewPort: number }) => Promise<void>>(
      withReg.svc,
      'registerPreviewTarget',
    )('proj-1', '172.20.0.9', { previewPort: 0 });
    expect(set).not.toHaveBeenCalled();
  });

  it('a Redis failure is swallowed — the resume already succeeded', async () => {
    const set = vi.fn().mockRejectedValue(new Error('redis down'));
    const { svc, deps } = makeService({ previewRegistry: { set, get: vi.fn() } });
    await expect(
      priv<(p: string, h: string, x: { previewPort: number }) => Promise<void>>(
        svc,
        'registerPreviewTarget',
      )('proj-1', '172.20.0.9', { previewPort: 33001 }),
    ).resolves.toBeUndefined();
    expect(deps.log?.warn).toHaveBeenCalled();
  });
});

describe('P2 — a failed resume always leaves the row resumable', () => {
  it('normally reconciles through the status funnel', async () => {
    const transitionStatus = vi.fn().mockResolvedValue(undefined);
    const { svc, queries } = makeService({
      containerService: { transitionStatus } as unknown as ResumeDeps['containerService'],
    });
    await priv<(p: string, c: null, e: unknown) => Promise<void>>(svc, 'rollback')(
      'proj-1',
      null,
      new Error('boom'),
    );
    expect(transitionStatus).toHaveBeenCalledWith({ projectId: 'proj-1' }, 'failed');
    // The funnel succeeded, so no forced write was needed.
    expect(queries).toHaveLength(0);
  });

  it('forces the row out of resuming/provisioning when the funnel write itself fails', async () => {
    const { svc, queries } = makeService({
      containerService: {
        transitionStatus: vi.fn().mockRejectedValue(new Error('db gone')),
      } as unknown as ResumeDeps['containerService'],
    });
    await priv<(p: string, c: null, e: unknown) => Promise<void>>(svc, 'rollback')(
      'proj-1',
      null,
      new Error('boom'),
    );
    expect(queries).toHaveLength(1);
    const q = queries[0] as Q;
    expect(q.text).toContain("SET status = 'failed'");
    expect(q.text).toContain("status IN ('resuming', 'provisioning')");
    expect(q.params).toEqual(['proj-1']);
  });

  it('never throws even when the forced write also fails', async () => {
    const { svc, deps } = makeService({
      db: { query: vi.fn().mockRejectedValue(new Error('still gone')) } as unknown as ResumeDeps['db'],
      containerService: {
        transitionStatus: vi.fn().mockRejectedValue(new Error('db gone')),
      } as unknown as ResumeDeps['containerService'],
    });
    await expect(
      priv<(p: string, c: null, e: unknown) => Promise<void>>(svc, 'rollback')(
        'proj-1',
        null,
        new Error('boom'),
      ),
    ).resolves.toBeUndefined();
    expect(deps.log?.error).toHaveBeenCalled();
  });
});


/**
 * DEFECT: the dead-container resume loop.
 *
 * `clearDeadContainerRef` wrote `container_id = NULL` into a column declared
 * `TEXT NOT NULL` back in migration 006. (Only `preview_port`'s NOT NULL was
 * ever dropped, in 015.) So the UPDATE threw on every call, the catch swallowed
 * it, the row went on naming the dead container, and the caller re-entered the
 * same branch — forever. The observed symptom was a project stuck in
 * "Provisioning"; the real one was an unbounded recursion.
 *
 * Two independent guards, tested independently: the write now reports whether it
 * actually cleared, and the acquire path refuses to re-enter more than once.
 */
describe('the dead-container resume loop terminates', () => {
  /** A `db` that enforces the original `container_id NOT NULL` constraint. */
  function notNullDb(opts: { rejectSentinel?: boolean } = {}): {
    attempts: unknown[][];
    db: { query: (text: string, params?: unknown[]) => Promise<{ rows: never[]; rowCount: number }> };
  } {
    const attempts: unknown[][] = [];
    return {
      attempts,
      db: {
        query: (_text: string, params: unknown[] = []) => {
          attempts.push(params);
          const value = params[2];
          if (value === null) {
            return Promise.reject(
              new Error('null value in column "container_id" violates not-null constraint'),
            );
          }
          if (opts.rejectSentinel) return Promise.reject(new Error('check constraint violated'));
          return Promise.resolve({ rows: [], rowCount: 1 });
        },
      },
    };
  }

  function makeContainerService(db: unknown): ContainerService {
    const svc = Object.create(ContainerService.prototype) as ContainerService;
    Object.assign(svc, {
      db,
      setState: vi.fn().mockResolvedValue(undefined),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    return svc;
  }

  it('falls back to the sentinel when the column still rejects NULL', async () => {
    const { db, attempts } = notNullDb();
    const svc = makeContainerService(db);

    await expect(svc.clearDeadContainerRef('p1', 'dead')).resolves.toBe(true);

    // NULL first (the baseline schema makes the column nullable), '' as the
    // fallback that works against the original constraint. Both are falsy, so
    // every `if (!row.container_id)` downstream reads them the same way.
    expect(attempts.map((a) => a[2])).toEqual([null, '']);
  });

  it('reports failure — not silent success — when the reference cannot be cleared', async () => {
    const { db } = notNullDb({ rejectSentinel: true });
    const svc = makeContainerService(db);

    // The old signature was `Promise<void>`, so a total failure was
    // indistinguishable from success. That is what made the loop unbounded.
    await expect(svc.clearDeadContainerRef('p1', 'dead')).resolves.toBe(false);
  });

  it('a rowCount of 0 still counts as cleared (a concurrent provision rebound the row)', async () => {
    const svc = makeContainerService({
      query: () => Promise.resolve({ rows: [], rowCount: 0 }),
    });
    await expect(svc.clearDeadContainerRef('p1', 'dead')).resolves.toBe(true);
  });

  /** A `db.connect()` whose client walks acquireAndTransition to `probe_running`. */
  function runningRowDb(): {
    connect: () => Promise<unknown>;
    query: () => Promise<{ rows: never[] }>;
  } {
    const client = {
      query: (text: string) => {
        if (text.includes('pg_try_advisory_xact_lock')) {
          return Promise.resolve({ rows: [{ acquired: true }] });
        }
        if (text.includes('FROM project_containers')) {
          return Promise.resolve({
            rows: [{ project_id: 'p1', container_id: 'dead', status: 'running', preview_port: 8100 }],
          });
        }
        return Promise.resolve({ rows: [], rowCount: 0 });
      },
      release: vi.fn(),
    };
    return { connect: () => Promise.resolve(client), query: () => Promise.resolve({ rows: [] }) };
  }

  function driveResume(clearDeadContainerRef: Mock): Promise<unknown> {
    const { svc } = makeService({
      db: runningRowDb() as unknown as ResumeDeps['db'],
      containerService: {
        isProjectContainerAlive: vi.fn().mockResolvedValue(false),
        clearDeadContainerRef,
        transitionStatus: vi.fn().mockResolvedValue(undefined),
      } as unknown as ResumeDeps['containerService'],
    });
    return priv<(p: string) => Promise<unknown>>(svc, 'acquireAndTransition')('p1');
  }

  it('throws a typed error instead of recursing when the reference will not clear', async () => {
    const clearDeadContainerRef = vi.fn().mockResolvedValue(false);

    await expect(driveResume(clearDeadContainerRef)).rejects.toMatchObject({
      code: 'DEAD_CONTAINER_REF_STUCK',
    });
    // The whole defect in one assertion: it stopped after ONE attempt. Before
    // this fix the same call recursed until the stack overflowed.
    expect(clearDeadContainerRef).toHaveBeenCalledTimes(1);
  });

  it('re-enters at most once even when the row keeps naming a dead container', async () => {
    // Clearing "succeeds" but the row never actually changes — a stuck row, and
    // the exact shape that recursed forever.
    const clearDeadContainerRef = vi.fn().mockResolvedValue(true);

    await expect(driveResume(clearDeadContainerRef)).rejects.toMatchObject({
      code: 'DEAD_CONTAINER_REF_STUCK',
    });
    expect(clearDeadContainerRef).toHaveBeenCalledTimes(2); // initial + one retry
  });
});
