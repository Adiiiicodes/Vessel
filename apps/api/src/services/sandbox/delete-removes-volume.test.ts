// The container went and the volume stayed.
//
// `deleteProjectContainer` stopped and removed the container and then stopped.
// The workspace's `vsl-ws-<id>` volume — which IS `/app` (ADR-0002), so it is
// the whole of the user's code — was left on disk with nothing referencing it
// and nothing that would ever collect it. T115 proved the omission from the
// other side: the docker-proxy access log for a full create/preview/stop/
// resume/delete cycle contains no `DELETE /volumes/…` at all, and
// `scripts/docker-clean.sh` carries a stanza for orphaned `vsl-ws-*` volumes
// only because of this.
//
// The fix is opt-in, and the OFF case is as load-bearing as the ON case: the
// same method is the teardown for a CANCEL (`run/cancel.ts`, the partial-gen
// cancel route), where removing the volume would delete the user's code out
// from under a workspace they still have.

import { describe, it, expect, vi } from 'vitest';

import { ContainerService } from './container.service.js';

const CONFIG = { docker: { containerTtlMinutes: 30, liveBackendTtlMinutes: 10080 } } as never;

interface Harness {
  svc: ContainerService;
  stop: ReturnType<typeof vi.fn>;
  remove: ReturnType<typeof vi.fn>;
  getVolume: ReturnType<typeof vi.fn>;
  volumeRemove: ReturnType<typeof vi.fn>;
  log: { warn: ReturnType<typeof vi.fn> };
}

/** A ContainerService whose Docker, Postgres and Redis are all spies. */
function harness(opts: { row?: boolean; volumeRemove?: () => Promise<void> } = {}): Harness {
  const row = opts.row === false ? undefined : { container_id: 'ctr-1', status: 'running' };
  const stop = vi.fn().mockResolvedValue(undefined);
  const remove = vi.fn().mockResolvedValue(undefined);
  const volumeRemove = vi.fn(opts.volumeRemove ?? (async () => undefined));
  const getVolume = vi.fn().mockReturnValue({ remove: volumeRemove });

  const docker = {
    listContainers: vi.fn().mockResolvedValue([]),
    getContainer: vi.fn().mockReturnValue({ stop, remove }),
    getVolume,
  } as never;
  const query = vi.fn(async (sql: string) => {
    if (/^SELECT \* FROM project_containers/.test(sql)) {
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    return { rows: [{ project_id: 'proj-1' }], rowCount: 1 };
  });
  const redis = {
    get: vi.fn().mockResolvedValue(null),
    setex: vi.fn().mockResolvedValue('OK'),
    ttl: vi.fn().mockResolvedValue(-2),
    expire: vi.fn().mockResolvedValue(1),
  } as never;
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;

  const svc = new ContainerService(docker, redis, CONFIG, { query } as never, log);
  return { svc, stop, remove, getVolume, volumeRemove, log } as unknown as Harness;
}

describe('ContainerService.deleteProjectContainer — the workspace volume', () => {
  it('removes vsl-ws-<id> when the caller is deleting the workspace', async () => {
    const h = harness();

    await h.svc.deleteProjectContainer('proj-1', { removeVolume: true });

    expect(h.remove).toHaveBeenCalledWith({ force: true });
    expect(h.getVolume).toHaveBeenCalledWith('vsl-ws-proj-1');
    expect(h.volumeRemove).toHaveBeenCalledWith({ force: true });
  });

  it('removes the container BEFORE the volume (Docker refuses the other order)', async () => {
    const order: string[] = [];
    const h = harness();
    h.remove.mockImplementation(async () => void order.push('container'));
    h.volumeRemove.mockImplementation(async () => void order.push('volume'));

    await h.svc.deleteProjectContainer('proj-1', { removeVolume: true });

    expect(order).toEqual(['container', 'volume']);
  });

  it('leaves the volume alone by default — the cancel paths still need the code', async () => {
    const h = harness();

    await h.svc.deleteProjectContainer('proj-1');

    expect(h.remove).toHaveBeenCalledWith({ force: true });
    expect(h.getVolume).not.toHaveBeenCalled();
  });

  it('still removes the volume when the container row is already gone', async () => {
    const h = harness({ row: false });

    await h.svc.deleteProjectContainer('proj-1', { removeVolume: true });

    expect(h.remove).not.toHaveBeenCalled();
    expect(h.volumeRemove).toHaveBeenCalledWith({ force: true });
  });

  it('does not fail the delete when the volume is already gone', async () => {
    const h = harness({
      volumeRemove: async () => {
        throw Object.assign(new Error('(HTTP code 404) no such volume '), { statusCode: 404 });
      },
    });

    await expect(h.svc.deleteProjectContainer('proj-1', { removeVolume: true })).resolves.toBeUndefined();
  });

  it('does not fail the delete when the volume is still in use', async () => {
    const h = harness({
      volumeRemove: async () => {
        throw Object.assign(new Error('(HTTP code 409) volume is in use'), { statusCode: 409 });
      },
    });

    await expect(h.svc.deleteProjectContainer('proj-1', { removeVolume: true })).resolves.toBeUndefined();
  });
});
