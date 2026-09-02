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
  config: {
    docker: {
      socketPath: '/var/run/docker.sock',
      // Empty, so the plugin's own tests exercise the socket fallback. The
      // tcp:// form the compose stack sets is covered by the endpoint tests at
      // the bottom of this file, which call the parser directly.
      host: '',
      sandboxNetworkName: 'vessel_sandbox',
    },
  },
}));

vi.mock('dockerode', () => ({
  default: class {
    ping = ping;
    createNetwork = createNetwork;
    listContainers = listContainers;
    getContainer = getContainer;
  },
}));

const { default: dockerPlugin, dockerConnectionOptions } = await import('./docker.js');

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

// ── Where the daemon is (T115) ──────────────────────────────────────────────
//
// WHY THESE EXIST. The API no longer mounts /var/run/docker.sock: in the compose
// stack it reaches the daemon through the `docker-proxy` service, and the only
// thing that points it there is a DOCKER_HOST string parsed by this function. A
// parse that is wrong by one field does not fail a type check and does not fail
// at import — it fails at boot, once, as `connect ECONNREFUSED 127.0.0.1:2375`
// or as a hang, on a machine where the fix is a rebuild away.
//
// The empty case is the one that must never regress: unset DOCKER_HOST has to
// keep meaning "the socket", or every developer running the API outside the
// stack loses Docker the day this ships.
describe('docker plugin — where the daemon is', () => {
  it('falls back to the socket when DOCKER_HOST is unset', () => {
    expect(dockerConnectionOptions('', '/var/run/docker.sock')).toEqual({
      socketPath: '/var/run/docker.sock',
    });
    // undefined, not just empty: config from an older parse, and the mocked
    // config objects in other suites, can be missing the field entirely.
    expect(dockerConnectionOptions(undefined, '/var/run/docker.sock')).toEqual({
      socketPath: '/var/run/docker.sock',
    });
    // Whitespace is not an endpoint. A blank line in an env file that survives
    // as ' ' would otherwise be parsed as a URL and throw at boot.
    expect(dockerConnectionOptions('   ', '/var/run/docker.sock')).toEqual({
      socketPath: '/var/run/docker.sock',
    });
  });

  it('parses the tcp:// form the compose stack sets', () => {
    expect(dockerConnectionOptions('tcp://docker-proxy:2375', '/var/run/docker.sock')).toEqual({
      protocol: 'http',
      host: 'docker-proxy',
      port: 2375,
    });
    // A NUMBER, not the string '2375'. Dockerode passes the port straight to
    // http.request, which accepts both — but the socketPath key must be absent
    // entirely, because docker-modem prefers it over host/port when it is set.
    const opts = dockerConnectionOptions('tcp://docker-proxy:2375', '/var/run/docker.sock');
    expect(typeof (opts as { port: unknown }).port).toBe('number');
    expect('socketPath' in opts).toBe(false);
  });

  it('honours a unix:// endpoint as a socket rather than a hostname', () => {
    // The docker CLI accepts this form and so must this, or a developer who
    // copies DOCKER_HOST out of their shell gets a DNS lookup for a path.
    expect(dockerConnectionOptions('unix:///var/run/docker.sock', '/ignored')).toEqual({
      socketPath: '/var/run/docker.sock',
    });
  });

  it('defaults the port per scheme and keeps https https', () => {
    expect(dockerConnectionOptions('tcp://dockerd', '/s')).toEqual({
      protocol: 'http',
      host: 'dockerd',
      port: 2375,
    });
    expect(dockerConnectionOptions('https://dockerd', '/s')).toEqual({
      protocol: 'https',
      host: 'dockerd',
      port: 2376,
    });
  });
});
