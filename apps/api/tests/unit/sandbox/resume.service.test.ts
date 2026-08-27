// Unit tests for ResumeService (B4).
//
// Covers the state-machine transitions:
//   stopped → resuming → running                  (happy path)
//   destroyed                                     → CONTAINER_NOT_RESUMABLE
//   resuming (concurrent caller)                  → RESUME_IN_PROGRESS
//   running + healthy                              → alreadyRunning=true
//   running + unhealthy                            → recurses + relaunches
//   any failure during out-of-lock work            → status='failed', warm released

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Pool, PoolClient, QueryResult } from 'pg';
import { ResumeService } from '../../../src/services/sandbox/resume.service.js';
import type { PoolEntry, ProjectContainerRow } from '../../../src/services/sandbox/sandbox.types.js';
import type { PreviewTarget } from '../../../src/services/preview/preview.types.js';

function rows<T>(rs: T[]): QueryResult<T> {
  return { rows: rs, rowCount: rs.length, command: '', oid: 0, fields: [] } as QueryResult<T>;
}

// ── Builders ────────────────────────────────────────────────────────────────

function makeRow(overrides: Partial<ProjectContainerRow> = {}): ProjectContainerRow {
  return {
    project_id: 'p-1',
    container_id: 'cid-1',
    preview_port: 8100,
    backend_port: 9100,
    host: 'localhost',
    username: 'anton',
    status: 'stopped',
    image_id: 'sandbox-base:latest',
    last_started_at: null,
    last_stopped_at: new Date(),
    created_at: new Date(),
    last_active_at: new Date(),
    user_id: 'u-1',
    ...overrides,
  };
}

function makePoolEntry(): PoolEntry {
  return {
    containerId: 'cid-new',
    previewPort: 8101,
    backendPort: 9101,
    imageId: 'sandbox-base:latest',
    host: '172.20.0.5',
  };
}

interface MockClient {
  query: ReturnType<typeof vi.fn>;
  release: () => void;
}

function makeMockPoolClient(responses: QueryResult<unknown>[] = []): MockClient {
  const q = vi.fn();
  for (const r of responses) q.mockResolvedValueOnce(r);
  return { query: q, release: () => undefined };
}

interface ScriptedDb {
  db: Pool;
  client: MockClient;
  poolQuery: ReturnType<typeof vi.fn>;
}

function makeScriptedDb(clientResponses: QueryResult<unknown>[], outOfLockResponses: QueryResult<unknown>[] = []): ScriptedDb {
  const client = makeMockPoolClient(clientResponses);
  const poolQuery = vi.fn();
  for (const r of outOfLockResponses) poolQuery.mockResolvedValueOnce(r);
  const db = {
    connect: vi.fn().mockResolvedValue(client as unknown as PoolClient),
    query: poolQuery,
  } as unknown as Pool;
  return { db, client, poolQuery };
}

function makeDeps(opts: {
  db: Pool;
  rowFromBridge?: string | null;
  healthSequence?: Array<{ status: 'ok' | 'degraded' } | Error>;
  warmEntry?: PoolEntry | null;
  /** T046: what restartProjectContainer returns. Undefined ⇒ null ⇒ warm claim. */
  restartEntry?: PoolEntry | null;
  recoverable?: { recoverable: true } | { recoverable: false; reason: string };
  previewHostPort?: number | null;
  /** P2 — does the daemon still have the container the row names? Default yes. */
  containerAlive?: boolean;
  /** P3 — a target already in the registry, so its metadata is carried forward. */
  existingTarget?: PreviewTarget | null;
}) {
  const healthSeq = opts.healthSequence ?? [{ status: 'ok' as const }];
  let i = 0;
  const health = vi.fn().mockImplementation(async () => {
    const next = healthSeq[Math.min(i++, healthSeq.length - 1)];
    if (next instanceof Error) throw next;
    return next!;
  });
  // T009: the engine snapshot-restore fallback was deleted. Production always
  // wires a workspace-boot service, so the default deps do too; the "no boot
  // service" case is now a wiring error, asserted separately below.
  const snapshotRestore = vi.fn().mockResolvedValue({ restored: true });
  const defaultHydrate = vi.fn().mockResolvedValue('http://preview.test/p-1');
  const antonClientFactory = {
    getOrCreate: vi.fn().mockReturnValue({ health, snapshotRestore }),
    release: vi.fn(),
    closeAll: vi.fn(),
  } as unknown as {
    getOrCreate: ReturnType<typeof vi.fn>;
  };

  const provision = vi.fn().mockResolvedValue({
    containerId: 'cid-new',
    previewPort: 8101,
    backendPort: 9101,
    bridgeIp: '172.20.0.5',
  });
  const getProjectContainerBridgeIp = vi.fn().mockResolvedValue(
    opts.rowFromBridge === undefined ? '172.20.0.5' : opts.rowFromBridge,
  );
  // Zombie guard (TASK 1.4): the already-running fast path verifies the
  // container is recoverable before short-circuiting. Default to recoverable;
  // tests can override via opts.recoverable.
  const checkContainerRecoverable = vi
    .fn()
    .mockResolvedValue(opts.recoverable ?? { recoverable: true });
  // Port reconciliation (TASK 1.5). Default null = inspect found no binding →
  // no reconcile (keeps the DB port). Tests can pass a drifted port.
  const inspectPreviewHostPort = vi.fn().mockResolvedValue(opts.previewHostPort ?? null);
  const setState = vi.fn().mockResolvedValue(undefined);
  // Status funnel (TASK 1.6): resume routes its running/failed flips through it.
  const transitionStatus = vi.fn().mockResolvedValue(true);
  // Astra: waitForHealthy probes opencode's /config on the resolved endpoint.
  const getContainerEndpoints = vi
    .fn()
    .mockResolvedValue({ host: '172.20.0.5', ports: { agent: 8100 } });
  // P2 dead-container fast path: the running branch asks the daemon whether the
  // recorded container still exists BEFORE probing it, and forgets it when it
  // doesn't. Default alive, so the already-running path is exercised as before.
  const isProjectContainerAlive = vi.fn().mockResolvedValue(opts.containerAlive ?? true);
  // Resolves TRUE: the method now reports whether the dead reference was
  // actually cleared, and the acquire path refuses to re-enter on false.
  const clearDeadContainerRef = vi.fn().mockResolvedValue(true);
  // T046: resume now tries to START THIS WORKSPACE'S OWN container before
  // claiming a warm one. Default null — "nothing to restart" — so every test
  // written against the warm-claim path keeps exercising exactly that path.
  // `opts.restartEntry` opts a test into the restart branch.
  const restartProjectContainer = vi
    .fn()
    .mockResolvedValue(opts.restartEntry === undefined ? null : opts.restartEntry);
  const containerService = {
    restartProjectContainer,
    provisionContainer: provision,
    getProjectContainerBridgeIp,
    checkContainerRecoverable,
    inspectPreviewHostPort,
    setState,
    transitionStatus,
    getContainerEndpoints,
    isProjectContainerAlive,
    clearDeadContainerRef,
  } as never;

  // P3: the preview registry Resume republishes `preview:target:{id}` through.
  const registrySet = vi.fn().mockResolvedValue(undefined);
  const registryGet = vi.fn().mockResolvedValue(opts.existingTarget ?? null);
  const previewRegistry = { set: registrySet, get: registryGet };

  const warmEntry = opts.warmEntry === undefined ? makePoolEntry() : opts.warmEntry;
  const claimContainer = vi.fn().mockImplementation(async () => {
    if (warmEntry === null) throw new Error('warm pool exhausted in test');
    return warmEntry;
  });
  const release = vi.fn().mockResolvedValue(undefined);
  const warmPool = { claimContainer, release } as never;

  return {
    deps: {
      db: opts.db,
      containerService,
      warmPool,
      pipeline: { hydrateAndBootPreview: defaultHydrate } as never,
      previewRegistry,
      shortHealthTimeoutMs: 50,
      healthTimeoutMs: 500,
    },
    spies: { health, snapshotRestore, defaultHydrate, provision, claimContainer, release, restartProjectContainer, getProjectContainerBridgeIp, checkContainerRecoverable, inspectPreviewHostPort, setState, transitionStatus, getContainerEndpoints, isProjectContainerAlive, clearDeadContainerRef, registrySet, registryGet },
  };
}

// ── opencode /config health probe ────────────────────────────────────────────
// waitForHealthy resolves the container endpoint then fetches `/config`. Default
// the global fetch to a healthy 200 so the provision path promotes to running;
// tests that exercise a wedged engine override fetch to reject.
let savedFetch: typeof globalThis.fetch;
beforeEach(() => {
  savedFetch = globalThis.fetch;
  globalThis.fetch = vi.fn().mockResolvedValue({ ok: true } as Response) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = savedFetch;
});

// ── Tests ──────────────────────────────────────────────────────────────────

// ── T046 — sleep and wake, not destroy and rebuild ───────────────────────────
//
// The idle path used to STOP and then REMOVE the container, so every resume
// rebuilt the workspace from a fresh warm container. The files were safe — /app
// is the volume — but everything outside it was not, and the dev server's first
// compile was measured at 122-169 s against a sub-4 s claim/stage/deps/db. The
// container is now kept, and resume starts THAT one.
//
// Both branches matter, so both are pinned: the warm claim is still the correct
// answer when there is nothing to restart, and it must not be reachable when
// there is.
describe('ResumeService.resume — prefers the workspace own container', () => {
  const scriptFor = () =>
    makeScriptedDb(
      [
        rows([]),                                  // BEGIN
        rows([{ acquired: true }]),                // try_advisory_xact_lock
        rows([makeRow()]),                         // SELECT row FOR UPDATE
        rows([]),                                  // UPDATE to 'resuming'
        rows([]),                                  // COMMIT
      ],
      [rows([])],                                  // UPDATE to 'running'
    );

  it('starts the stopped container and never claims a warm one', async () => {
    const restartEntry = makePoolEntry();
    const scripted = scriptFor();
    const { deps, spies } = makeDeps({ db: scripted.db, restartEntry });
    const result = await new ResumeService(deps).resume('p-1');

    expect(spies.restartProjectContainer).toHaveBeenCalledWith('p-1');
    // The whole point: no warm container is consumed for a wake.
    expect(spies.claimContainer).not.toHaveBeenCalled();
    // Everything downstream is unchanged — same provision, same boot.
    expect(spies.provision).toHaveBeenCalledOnce();
    expect(spies.defaultHydrate).toHaveBeenCalledOnce();
    expect(result.alreadyRunning).toBe(false);
  });

  it('falls back to a warm claim when the container is gone', async () => {
    // `restartProjectContainer` returns null for a container the daemon no
    // longer has — removed by hand, pruned, or destroyed by a delete. That is a
    // rebuild, and it must still work.
    const scripted = scriptFor();
    const { deps, spies } = makeDeps({ db: scripted.db, restartEntry: null });
    await new ResumeService(deps).resume('p-1');

    expect(spies.restartProjectContainer).toHaveBeenCalledOnce();
    expect(spies.claimContainer).toHaveBeenCalledOnce();
    expect(spies.defaultHydrate).toHaveBeenCalledOnce();
  });
});

describe('ResumeService.resume — happy path', () => {
  it('stopped → resuming → running with workspace boot + status flip', async () => {
    const scripted = makeScriptedDb(
      [
        rows([]),                                  // BEGIN
        rows([{ acquired: true }]),                // try_advisory_xact_lock
        rows([makeRow()]),                         // SELECT row FOR UPDATE
        rows([]),                                  // UPDATE to 'resuming'
        rows([]),                                  // COMMIT
      ],
      [
        rows([]),                                  // UPDATE to 'running' (post-restore)
      ],
    );
    const { deps, spies } = makeDeps({ db: scripted.db });
    const svc = new ResumeService(deps);
    const result = await svc.resume('p-1');
    expect(result.alreadyRunning).toBe(false);
    expect(result.previewPort).toBe(8101);
    expect(spies.claimContainer).toHaveBeenCalledOnce();
    expect(spies.provision).toHaveBeenCalledOnce();
    expect(spies.defaultHydrate).toHaveBeenCalledOnce();
    expect(spies.release).not.toHaveBeenCalled();
    // P3 — the relaunched container's preview target is published for the proxy,
    // at the container's own address.
    //
    // T046: this asserted `127.0.0.1` and that was the bug. `previewPort` is the
    // CONTAINER-INTERNAL 3000 since ADR-0001, and the API listens on 3000 too —
    // so a resumed workspace published a target pointing at core-services' own
    // port, and a registered target WINS over the synthesized one. Every preview
    // after a resume was answered by the API's 404 handler.
    expect(spies.registrySet).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'p-1',
        containerIp: '172.20.0.5',
        ports: [{ name: 'web', port: 8101, visibility: 'private' }],
      }),
    );
  });
});

describe('ResumeService.resume — concurrent / state guards', () => {
  it('throws CONTAINER_NOT_RESUMABLE for destroyed rows', async () => {
    const scripted = makeScriptedDb([
      rows([]),
      rows([{ acquired: true }]),
      rows([makeRow({ status: 'destroyed' })]),
      rows([]),                                    // ROLLBACK
    ]);
    const { deps } = makeDeps({ db: scripted.db });
    const svc = new ResumeService(deps);
    await expect(svc.resume('p-1')).rejects.toMatchObject({
      code: 'CONTAINER_NOT_RESUMABLE',
      statusCode: 409,
    });
  });

  it('throws RESUME_IN_PROGRESS when row already in resuming state', async () => {
    const scripted = makeScriptedDb([
      rows([]),
      rows([{ acquired: true }]),
      rows([makeRow({ status: 'resuming' })]),
      rows([]),                                    // ROLLBACK
    ]);
    const { deps } = makeDeps({ db: scripted.db });
    const svc = new ResumeService(deps);
    await expect(svc.resume('p-1')).rejects.toMatchObject({
      code: 'RESUME_IN_PROGRESS',
      statusCode: 202,
    });
  });

  it('throws RESUME_IN_PROGRESS when lock unavailable + status is resuming', async () => {
    // 1st transaction: lock NOT acquired → ROLLBACK, then status fetch shows 'resuming'.
    const client = makeMockPoolClient([
      rows([]),                                    // BEGIN
      rows([{ acquired: false }]),                 // try_advisory_xact_lock = false
      rows([]),                                    // ROLLBACK
    ]);
    const poolQuery = vi.fn();
    // After ROLLBACK, ResumeService calls fetchRow via db.query (not the client).
    poolQuery.mockResolvedValueOnce(rows([makeRow({ status: 'resuming' })]));
    const db = {
      connect: vi.fn().mockResolvedValue(client as unknown as PoolClient),
      query: poolQuery,
    } as unknown as Pool;
    const { deps } = makeDeps({ db });
    const svc = new ResumeService(deps);
    await expect(svc.resume('p-1')).rejects.toMatchObject({
      code: 'RESUME_IN_PROGRESS',
      statusCode: 202,
    });
  });
});

describe('ResumeService.resume — already-running fast path', () => {
  it('returns alreadyRunning=true when Anton health = ok', async () => {
    const scripted = makeScriptedDb([
      rows([]),
      rows([{ acquired: true }]),
      rows([makeRow({ status: 'running', preview_port: 8100, backend_port: 9100 })]),
      rows([]),                                    // COMMIT
    ]);
    const { deps, spies } = makeDeps({
      db: scripted.db,
      healthSequence: [{ status: 'ok' }],
    });
    const svc = new ResumeService(deps);
    const result = await svc.resume('p-1');
    expect(result.alreadyRunning).toBe(true);
    expect(result.previewPort).toBe(8100);
    // P2: liveness is asked of the daemon before the row is trusted at all.
    expect(spies.isProjectContainerAlive).toHaveBeenCalledWith('cid-1');
    expect(spies.clearDeadContainerRef).not.toHaveBeenCalled();
    // The zombie guard runs before the short-circuit is trusted.
    expect(spies.checkContainerRecoverable).toHaveBeenCalledOnce();
    // P3: the preview routing is republished even though nothing was relaunched —
    // this is the path that used to leave the proxy 503-ing `not_registered` over a
    // healthy container, because neither TTL'd Redis key was ever rewritten.
    expect(spies.setState).toHaveBeenCalledWith(
      'p-1',
      expect.objectContaining({ status: 'running', containerId: 'cid-1', port: 8100 }),
    );
    expect(spies.registrySet).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'p-1',
        // The container's own address, resolved through getContainerEndpoints —
        // which answers 127.0.0.1 only under the Docker Desktop escape hatch,
        // where ports genuinely are published.
        containerIp: '172.20.0.5',
        ports: [{ name: 'web', port: 8100, visibility: 'private' }],
        strategy: 'web',
        status: 'ready',
      }),
    );
  });

  it('carries an existing expo registration forward instead of downgrading it to web', async () => {
    const scripted = makeScriptedDb([
      rows([]),
      rows([{ acquired: true }]),
      rows([makeRow({ status: 'running', preview_port: 8100, backend_port: 9100 })]),
      rows([]),                                    // COMMIT
    ]);
    const { deps, spies } = makeDeps({
      db: scripted.db,
      healthSequence: [{ status: 'ok' }],
      existingTarget: {
        projectId: 'p-1',
        containerIp: '127.0.0.1',
        ports: [{ name: 'mobile', port: 19100, visibility: 'private' }],
        strategy: 'expo-proxy',
        expUrl: 'exp://p-1.example',
        status: 'ready',
        updatedAt: 1,
      },
    });
    const svc = new ResumeService(deps);
    await svc.resume('p-1');
    // Strategy + client-facing metadata survive (the inactivity reaper keeps a
    // project alive while its target is `expo*`), but the upstream is repointed at
    // the dev server that actually exists now.
    expect(spies.registrySet).toHaveBeenCalledWith(
      expect.objectContaining({
        strategy: 'expo-proxy',
        expUrl: 'exp://p-1.example',
        ports: [{ name: 'web', port: 8100, visibility: 'private' }],
        containerIp: '172.20.0.5',
      }),
    );
  });

  it('serves the running container even when the registry write throws', async () => {
    const scripted = makeScriptedDb([
      rows([]),
      rows([{ acquired: true }]),
      rows([makeRow({ status: 'running', preview_port: 8100, backend_port: 9100 })]),
      rows([]),                                    // COMMIT
    ]);
    const { deps, spies } = makeDeps({ db: scripted.db, healthSequence: [{ status: 'ok' }] });
    spies.registrySet.mockRejectedValue(new Error('redis down'));
    spies.setState.mockRejectedValue(new Error('redis down'));
    const svc = new ResumeService(deps);
    // Routing is a best-effort extra: the container is up and the code is intact,
    // so a Redis outage must not turn a good resume into a failure.
    await expect(svc.resume('p-1')).resolves.toMatchObject({
      alreadyRunning: true,
      previewPort: 8100,
    });
  });

  it('never touches the preview routing for a container the daemon no longer has', async () => {
    const scripted = makeScriptedDb(
      [
        // Pass 1: the recorded container is gone → clear the ref and re-enter.
        rows([]),
        rows([{ acquired: true }]),
        rows([makeRow({ status: 'running', preview_port: 8100, backend_port: 9100 })]),
        rows([]),                                  // COMMIT (probe_running commits)
        // Pass 2: the cleared row reads as failed → begin_resume.
        rows([]),
        rows([{ acquired: true }]),
        rows([makeRow({ status: 'failed' })]),
        rows([]),                                  // UPDATE to 'resuming'
        rows([]),                                  // COMMIT
      ],
      [rows([])],
    );
    const { deps, spies } = makeDeps({ db: scripted.db, containerAlive: false });
    const svc = new ResumeService(deps);
    const result = await svc.resume('p-1');
    expect(result.alreadyRunning).toBe(false);
    expect(spies.clearDeadContainerRef).toHaveBeenCalledWith('p-1', 'cid-1');
    // The dead container is never probed, and its ports are never republished.
    expect(spies.checkContainerRecoverable).not.toHaveBeenCalled();
    expect(spies.registrySet).not.toHaveBeenCalledWith(
      expect.objectContaining({ ports: [{ name: 'web', port: 8100, visibility: 'private' }] }),
    );
  });

  it('reconciles a drifted preview port (TASK 1.5) so the proxy hits the live port', async () => {
    const scripted = makeScriptedDb(
      [
        rows([]),                                  // BEGIN
        rows([{ acquired: true }]),                // lock
        rows([makeRow({ status: 'running', preview_port: 8100, backend_port: 9100 })]),
        rows([]),                                  // COMMIT
      ],
      [
        rows([]),                                  // UPDATE preview_port = 8200 (reconcile)
      ],
    );
    const { deps, spies } = makeDeps({
      db: scripted.db,
      healthSequence: [{ status: 'ok' }],
      previewHostPort: 8200,                       // container actually republished to 8200
    });
    const svc = new ResumeService(deps);
    const result = await svc.resume('p-1');
    expect(result.alreadyRunning).toBe(true);
    expect(result.previewPort).toBe(8200);         // adopts the live port, not the stale 8100
    // Redis state is reconciled too, so the proxy (reads getState.port) is correct.
    expect(spies.setState).toHaveBeenCalledWith(
      'p-1',
      expect.objectContaining({ status: 'running', port: 8200 }),
    );
    // ...and the registry entry the proxy consults FIRST is repointed as well, so a
    // stale target can't shadow the reconciled state with the dead port.
    expect(spies.registrySet).toHaveBeenCalledWith(
      expect.objectContaining({ ports: [{ name: 'web', port: 8200, visibility: 'private' }] }),
    );
    expect(spies.registrySet).not.toHaveBeenCalledWith(
      expect.objectContaining({ ports: [{ name: 'web', port: 8100, visibility: 'private' }] }),
    );
  });

  it('does NOT rewrite the row when the port has not drifted, but still republishes routing', async () => {
    const scripted = makeScriptedDb([
      rows([]),
      rows([{ acquired: true }]),
      rows([makeRow({ status: 'running', preview_port: 8100, backend_port: 9100 })]),
      rows([]),                                    // COMMIT
    ]);
    const { deps, spies } = makeDeps({
      db: scripted.db,
      healthSequence: [{ status: 'ok' }],
      previewHostPort: 8100,                       // matches the DB — no drift
    });
    const svc = new ResumeService(deps);
    const result = await svc.resume('p-1');
    expect(result.previewPort).toBe(8100);
    // No drift ⇒ no reconcile UPDATE (the out-of-lock pool query is untouched).
    expect(scripted.poolQuery).not.toHaveBeenCalled();
    // The Redis routing IS refreshed regardless: "the port didn't drift" says
    // nothing about whether the proxy's TTL'd keys are still there, and rewriting
    // them is the whole cure for a resumed project answering `not_registered`.
    expect(spies.setState).toHaveBeenCalledWith(
      'p-1',
      expect.objectContaining({ status: 'running', port: 8100 }),
    );
    expect(spies.registrySet).toHaveBeenCalledOnce();
  });

  it('does NOT short-circuit a zombie (image-pruned) running row — relaunches instead', async () => {
    const scripted = makeScriptedDb(
      [
        // Pass 1: running row, but the container turns out to be a zombie.
        rows([]),                                  // BEGIN
        rows([{ acquired: true }]),                // lock
        rows([makeRow({ status: 'running', preview_port: 8100, backend_port: 9100 })]),
        rows([]),                                  // COMMIT (probe_running commits)
        // Pass 2 (recursion after mark-failed): now a failed row → begin_resume.
        rows([]),                                  // BEGIN
        rows([{ acquired: true }]),                // lock
        rows([makeRow({ status: 'failed' })]),     // SELECT row FOR UPDATE
        rows([]),                                  // UPDATE to 'resuming'
        rows([]),                                  // COMMIT
      ],
      [
        rows([]),                                  // UPDATE to 'failed' (mark_failed_then_retry)
        rows([]),                                  // UPDATE to 'running' (post-restore)
      ],
    );
    const { deps, spies } = makeDeps({
      db: scripted.db,
      healthSequence: [{ status: 'ok' }, { status: 'ok' }], // probe ok, then waitForHealthy ok
      recoverable: { recoverable: false, reason: 'image_missing' },
    });
    const svc = new ResumeService(deps);
    const result = await svc.resume('p-1');
    expect(result.alreadyRunning).toBe(false);        // relaunched, not served as-is
    expect(spies.claimContainer).toHaveBeenCalledOnce();
    expect(spies.provision).toHaveBeenCalledOnce();
  });
});

describe('ResumeService.resume — rollback on failure', () => {
  it('flips status to failed and releases the warm container when the workspace fails to boot', async () => {
    const scripted = makeScriptedDb(
      [
        rows([]),
        rows([{ acquired: true }]),
        rows([makeRow()]),
        rows([]),
        rows([]),
      ],
      [
        rows([]), // rollback UPDATE status='failed'
      ],
    );
    const { deps, spies } = makeDeps({ db: scripted.db });
    // T009: the engine snapshot-restore fallback is gone, so a resume fails when
    // the workspace itself cannot be brought up. Drive the failure through the
    // boot service — the path production actually takes.
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('connect refused')) as unknown as typeof fetch;
    const svc = new ResumeService({ ...deps, healthTimeoutMs: 200 });
    spies.defaultHydrate.mockRejectedValueOnce(new Error('workspace not bootable'));
    await expect(svc.resume('p-1')).rejects.toThrow('workspace not bootable');
    expect(spies.release).toHaveBeenCalledWith('cid-new');
  });
});

// The coding agent's readiness is not on the preview's critical path. Resume used
// to await opencode's /config (240s budget) BEFORE restoring the workspace, so a
// slow engine delayed every preview and a dead one failed the resume outright —
// leaving the user with no preview for code that was perfectly intact. Nothing in
// hydrate-and-boot talks to opencode, so the probe is now backgrounded.
describe('ResumeService.resume — engine health is off the preview critical path', () => {
  function scriptHappyPath() {
    return makeScriptedDb(
      [
        rows([]),                    // BEGIN
        rows([{ acquired: true }]),  // try_advisory_xact_lock
        rows([makeRow()]),           // SELECT row FOR UPDATE
        rows([]),                    // UPDATE to 'resuming'
        rows([]),                    // COMMIT
      ],
      [rows([])],
    );
  }

  it('boots the preview and reports running even when opencode never goes healthy', async () => {
    const scripted = scriptHappyPath();
    const { deps, spies } = makeDeps({ db: scripted.db });
    const hydrateAndBootPreview = vi.fn().mockResolvedValue('http://preview.local');
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('connect refused')) as unknown as typeof fetch;

    const svc = new ResumeService({
      ...deps,
      healthTimeoutMs: 200,
      pipeline: { hydrateAndBootPreview } as never,
    });
    const result = await svc.resume('p-1');

    expect(result).toMatchObject({ previewPort: 8101, alreadyRunning: false });
    expect(hydrateAndBootPreview).toHaveBeenCalledOnce();
    // Restored from the VOLUME, not via the engine, and never rolled back.
    expect(spies.snapshotRestore).not.toHaveBeenCalled();
    expect(spies.release).not.toHaveBeenCalled();
    expect(spies.transitionStatus).toHaveBeenCalledWith(
      { projectId: 'p-1' },
      'running',
      expect.objectContaining({ previewUrl: 'http://preview.local' }),
    );
  });

  it('does not spend the health budget before restoring the workspace', async () => {
    const scripted = scriptHappyPath();
    const { deps } = makeDeps({ db: scripted.db });
    // Resolve slowly enough that AWAITING the probe would be plainly visible.
    globalThis.fetch = vi.fn().mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve({ ok: true } as Response), 400)),
    ) as unknown as typeof fetch;
    const hydrateAndBootPreview = vi.fn().mockResolvedValue(null);

    const svc = new ResumeService({
      ...deps,
      healthTimeoutMs: 2_000,
      pipeline: { hydrateAndBootPreview } as never,
    });
    const startedAt = Date.now();
    await svc.resume('p-1');
    // The old ordering could not return before the first probe resolved (400ms).
    expect(Date.now() - startedAt).toBeLessThan(300);
    expect(hydrateAndBootPreview).toHaveBeenCalledOnce();
  });
});
