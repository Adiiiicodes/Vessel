// The Docker plugin — connection, sandbox network, and what must NOT happen on
// shutdown.
//
// WHY THIS TEST EXISTS. (known defect #5.) This plugin used to register
// an `onClose` hook that listed every container carrying the runner label and
// `stop()` + `remove({ force: true })` all of them. `onClose` fires on any
// graceful shutdown — a deploy, a SIGTERM, one PM2 worker recycling out of
// several — so a single worker restart destroyed EVERY user's workspace
// container on the host, mid-generation included.
//
// It is an easy hook to reintroduce ("clean up after ourselves on exit"), and a
// reintroduction breaks nothing in development, where there is one worker and no
// one else's containers to destroy. Hence a test that fails on the attempt.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const ping = vi.fn().mockResolvedValue(undefined);
const createNetwork = vi.fn().mockResolvedValue(undefined);
const listContainers = vi.fn().mockResolvedValue([]);
const stop = vi.fn().mockResolvedValue(undefined);
const remove = vi.fn().mockResolvedValue(undefined);
const getContainer = vi.fn(() => ({ stop, remove }));

// The plugin imports `config`, which parses (and validates) the whole env at
// module load. Stub it down to the two fields this plugin reads.
vi.mock('../config/index.js', () => ({
  config: { docker: { socketPath: '/var/run/docker.sock', sandboxNetworkName: 'vessel_sandbox' } },
}));

vi.mock('dockerode', () => ({
  default: class {
    ping = ping;
    createNetwork = createNetwork;
    listContainers = listContainers;
    getContainer = getContainer;
  },
}));

const { default: dockerPlugin } = await import('./docker.js');

async function boot(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(dockerPlugin);
  await app.ready();
  return app;
}

describe('docker plugin — sandbox network', () => {
  beforeEach(() => {
    [ping, createNetwork, listContainers, stop, remove, getContainer].forEach((m) => m.mockClear());
    createNetwork.mockResolvedValue(undefined);
  });

  it('pins the sandbox subnet instead of letting Docker choose one', async () => {
    const app = await boot();

    // infra/iptables/apply-sandbox-rules.sh filters on 172.31.0.0/16 and puts the
    // squid egress proxy at a fixed 172.31.0.2. If Docker picks its own pool,
    // every one of those rules matches nothing and the sandboxes egress
    // UNFILTERED — a silent failure, since containers still start and work.
    const calls = createNetwork.mock.calls as unknown as [
      { IPAM?: { Config?: { Subnet?: string; Gateway?: string }[] } },
    ][];
    expect(calls[0]?.[0]?.IPAM?.Config?.[0]).toEqual({
      Subnet: '172.31.0.0/16',
      Gateway: '172.31.0.1',
    });
    await app.close();
  });

  it('does not collide with the separate Microdolphin deployment on 172.30/16', async () => {
    const app = await boot();
    const calls = createNetwork.mock.calls as unknown as [{ IPAM?: { Config?: { Subnet?: string }[] } }][];
    const subnet = calls[0]?.[0]?.IPAM?.Config?.[0]?.Subnet;
    expect(subnet).not.toMatch(/^172\.30\./);
    await app.close();
  });

  it('treats an existing network (409) as success', async () => {
    createNetwork.mockRejectedValueOnce(Object.assign(new Error('exists'), { statusCode: 409 }));
    await expect(boot().then((a) => a.close())).resolves.toBeUndefined();
  });
});

describe('docker plugin — shutdown must not touch containers (defect #5)', () => {
  beforeEach(() => {
    [ping, createNetwork, listContainers, stop, remove, getContainer].forEach((m) => m.mockClear());
    createNetwork.mockResolvedValue(undefined);
  });

  it('closing the app destroys nothing', async () => {
    const app = await boot();
    listContainers.mockClear();

    await app.close();

    // A worker's lifecycle is not a workspace's lifecycle. Reaping belongs to
    // cleanupExpiredContainers (TTL-driven), the warm-pool recycler, and the
    // explicit teardown paths — all of which know a container is finished with.
    expect(listContainers).not.toHaveBeenCalled();
    expect(getContainer).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('still destroys nothing when the daemon reports live containers', async () => {
    const app = await boot();
    listContainers.mockResolvedValue([{ Id: 'c1' }, { Id: 'c2' }, { Id: 'c3' }]);

    await app.close();

    expect(remove).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });
});
