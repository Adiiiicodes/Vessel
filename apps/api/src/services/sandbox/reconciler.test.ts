// TASK 1.7 — reconcileContainerStates: detect containers that died or became
// unusable outside our control and reconcile the DB (mark stopped, free ports).

import { describe, it, expect, vi, type MockInstance } from 'vitest';
import { ContainerService } from './container.service.js';

function makeService(opts: {
  runningRows: Array<{ project_id: string; container_id: string; preview_port: number | null; backend_port: number | null }>;
  inspect: (containerId: string) => Promise<unknown>;
  imageInspect?: () => Promise<unknown>;
}): { svc: ContainerService; query: MockInstance; transitionSpy: MockInstance } {
  const query = vi.fn().mockImplementation((sql: string) => {
    if (/SELECT \* FROM project_containers WHERE status = 'running'/.test(sql)) {
      return Promise.resolve({ rowCount: opts.runningRows.length, rows: opts.runningRows });
    }
    // transitionStatus UPDATE + any other write
    return Promise.resolve({ rowCount: 1, rows: [{ project_id: 'p' }] });
  });
  const docker = {
    getContainer: (id: string) => ({ inspect: () => opts.inspect(id) }),
    getImage: () => ({ inspect: opts.imageInspect ?? (() => Promise.resolve({})) }),
    listContainers: () => Promise.resolve([]),
  } as never;
  const redis = { setex: vi.fn().mockResolvedValue('OK'), get: vi.fn().mockResolvedValue(null) } as never;
  const config = { docker: { containerTtlMinutes: 30 } } as never;
  const db = { query } as never;
  const svc = new ContainerService(docker, redis, config, db, undefined);
  // Stub the port allocator's release (constructed internally; we only assert the UPDATE).
  (svc as unknown as { portAllocator: { release: () => Promise<void> } }).portAllocator = {
    release: vi.fn().mockResolvedValue(undefined),
  };
  const transitionSpy = vi.spyOn(svc, 'transitionStatus');
  return { svc, query, transitionSpy };
}

const running = (project_id: string, container_id: string): { project_id: string; container_id: string; preview_port: number; backend_port: number } => ({ project_id, container_id, preview_port: 8100, backend_port: 9100 });
const notFound = Object.assign(new Error('no such container'), { statusCode: 404 });

describe('reconcileContainerStates', () => {
  it('reconciles a container that is GONE (inspect 404) → stopped', async () => {
    const { svc, transitionSpy } = makeService({
      runningRows: [running('p1', 'c1')],
      inspect: () => Promise.reject(notFound),
    });
    await svc.reconcileContainerStates();
    expect(transitionSpy).toHaveBeenCalledWith(
      { projectId: 'p1' },
      'stopped',
      expect.objectContaining({ nullPorts: true }),
    );
  });

  it('reconciles a ZOMBIE (running in Docker but network-detached) → stopped', async () => {
    const { svc, transitionSpy } = makeService({
      runningRows: [running('p2', 'c2')],
      inspect: () => Promise.resolve({ State: { Running: true }, NetworkSettings: { Networks: {} }, Image: 'sha' }),
    });
    await svc.reconcileContainerStates();
    expect(transitionSpy).toHaveBeenCalledWith(
      { projectId: 'p2' },
      'stopped',
      expect.objectContaining({ nullPorts: true }),
    );
  });

  it('leaves a healthy running container UNTOUCHED', async () => {
    const { svc, transitionSpy } = makeService({
      runningRows: [running('p3', 'c3')],
      inspect: () =>
        Promise.resolve({ State: { Running: true }, NetworkSettings: { Networks: { bridge: { IPAddress: '172.17.0.2' } } }, Image: 'sha' }),
      imageInspect: () => Promise.resolve({ Id: 'sha' }),
    });
    await svc.reconcileContainerStates();
    expect(transitionSpy).not.toHaveBeenCalled();
  });
});
