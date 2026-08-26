// Docker plugin — creates and verifies Dockerode connection
// Sets up runner-preview network and handles cleanup on shutdown

import fp from 'fastify-plugin';
import Dockerode from 'dockerode';
import type { FastifyInstance } from 'fastify';
import { config } from '../config/index.js';

async function dockerPlugin(fastify: FastifyInstance): Promise<void> {
  const docker = new Dockerode({ socketPath: config.docker.socketPath });

  // Verify connectivity
  await docker.ping();
  fastify.log.info('Docker connection established');

  // Auto-create the sandbox network the container launcher actually uses, so
  // dev hosts don't need a manual `docker network create`. The name comes from
  // config (SANDBOX_NETWORK_NAME) and MUST match container-launcher's
  // sandboxNetworkName — otherwise launches fall back to a non-deterministic net.
  const networkName = config.docker.sandboxNetworkName;
  try {
    await docker.createNetwork({ Name: networkName, CheckDuplicate: true });
    fastify.log.info(`Docker network ${networkName} created`);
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

  // Graceful shutdown: stop and remove all runner containers
  fastify.addHook('onClose', async () => {
    fastify.log.info('Cleaning up runner containers on shutdown...');
    try {
      const containers = await docker.listContainers({
        all: true,
        filters: JSON.stringify({ label: ['microdolphin.runner=true'] }),
      });

      await Promise.allSettled(
        containers.map(async (info) => {
          try {
            const container = docker.getContainer(info.Id);
            await container.stop().catch(() => undefined);
            await container.remove({ force: true }).catch(() => undefined);
          } catch {
            // best-effort, ignore individual errors
          }
        }),
      );
    } catch (err) {
      fastify.log.warn({ err }, 'Error listing containers during shutdown');
    }
  });
}

export default fp(dockerPlugin, {
  name: 'docker',
  dependencies: [],
});
