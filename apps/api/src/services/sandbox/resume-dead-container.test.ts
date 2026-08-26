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
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ResumeService, type ResumeDeps } from './resume.service.js';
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
      clearDeadContainerRef: vi.fn().mockResolvedValue(undefined),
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
    expect(source).toContain('clearDeadContainerRef(projectId, row!.container_id)');
    // Re-entry, not a hydrate against the dead id.
    const idx = source.indexOf('clearDeadContainerRef(projectId, row!.container_id)');
    expect(source.slice(idx, idx + 200)).toContain('return this.acquireAndTransition(projectId)');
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
    expect(target.upstreamHost).toBe('172.20.0.9');
    expect(target.metroPort).toBe(33001);
    expect(target.webPort).toBe(33001);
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
