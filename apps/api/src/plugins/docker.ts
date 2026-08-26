// Docker plugin — creates and verifies the Dockerode connection and ensures the
// sandbox bridge network exists with the subnet the firewall rules assume.

import fp from 'fastify-plugin';
import Dockerode from 'dockerode';
import type { FastifyInstance } from 'fastify';
import { config } from '../config/index.js';

/**
 * Sandbox bridge network addressing. MUST stay in step with
 * infra/iptables/apply-sandbox-rules.sh (SQUID_IP / HOST_BRIDGE_IP).
 */
const SANDBOX_SUBNET = '172.31.0.0/16';
const SANDBOX_GATEWAY = '172.31.0.1';

async function dockerPlugin(fastify: FastifyInstance): Promise<void> {
  const docker = new Dockerode({ socketPath: config.docker.socketPath });

  // Verify connectivity
  await docker.ping();
  fastify.log.info('Docker connection established');

  // Auto-create the sandbox network the container launcher actually uses, so
  // dev hosts don't need a manual `docker network create`. The name comes from
  // config (SANDBOX_NETWORK_NAME) and MUST match container-launcher's
  // sandboxNetworkName — otherwise launches fall back to a non-deterministic net.
  //
  // The subnet is PINNED. infra/iptables/apply-sandbox-rules.sh filters on
  // 172.31.0.0/16 and addresses the squid egress proxy at a fixed 172.31.0.2; if
  // Docker picks a pool of its own, every one of those rules silently matches
  // nothing and the sandboxes egress unfiltered. 172.31 rather than 172.30
  // deliberately: 172.30.0.0/16 belongs to the separate Microdolphin deployment
  // and must not be collided with.
  const networkName = config.docker.sandboxNetworkName;
  try {
    await docker.createNetwork({
      Name: networkName,
      CheckDuplicate: true,
      IPAM: { Driver: 'default', Config: [{ Subnet: SANDBOX_SUBNET, Gateway: SANDBOX_GATEWAY }] },
    });
    fastify.log.info(`Docker network ${networkName} created (${SANDBOX_SUBNET})`);
  } catch (err: unknown) {
    // 409 means the network already exists — that's fine; any other code is a real error
    const statusCode =
      err !== null && typeof err === 'object' && 'statusCode' in err && typeof (err as Record<string, unknown>).statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : undefined;
    if (statusCode !== 409) {
      fastify.log.warn({ err }, `Could not create Docker network ${networkName}`);
    }
  }

  fastify.decorate('docker', docker);

  // NO onClose CONTAINER CLEANUP — deliberately. (known defect #5.)
  //
  // This hook used to list every container labelled `runner=true` and
  // `stop()` + `remove({ force: true })` all of them. `onClose` fires on any
  // graceful shutdown: a deploy, a SIGTERM, a single PM2 worker recycling. With
  // several workers per host, ONE worker restarting destroyed EVERY user's
  // workspace container on the box — including projects mid-generation, owned by
  // sessions that had nothing to do with the restarting process. A worker's
  // lifecycle is not a workspace's lifecycle.
  //
  // Reaping belongs to code that knows a container is actually finished with:
  // `cleanupExpiredContainers` (TTL-driven), the warm-pool recycler, and the
  // explicit teardown paths. The deploy pipeline recycles containers on purpose
  // when it means to.
}

export default fp(dockerPlugin, {
  name: 'docker',
  dependencies: [],
});
