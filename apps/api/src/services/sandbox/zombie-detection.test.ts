// TASK 1.4 — zombie detection: a project_containers row may say `running` while
// the container is gone / network-detached / image-pruned. checkContainerRecoverable
// must catch those so resume rebuilds instead of serving a dead container.

import { describe, it, expect } from 'vitest';
import { ContainerService } from './container.service.js';

// Build a ContainerService with a faked Dockerode whose container.inspect() and
// image.inspect() are scripted per test. Only the docker arg is exercised.
function makeService(opts: {
  containerInspect: () => Promise<unknown>;
  imageInspect?: () => Promise<unknown>;
}): ContainerService {
  const docker = {
    getContainer: () => ({ inspect: opts.containerInspect }),
    getImage: () => ({ inspect: opts.imageInspect ?? (() => Promise.resolve({})) }),
    // resolveSandboxContainer falls back to getContainer(id) when no label match;
    // listContainers returning [] forces that fallback path deterministically.
    listContainers: () => Promise.resolve([]),
  } as never;
  const config = { docker: { containerTtlMinutes: 30 } } as never;
  return new ContainerService(docker, {} as never, config, undefined, undefined);
}

const notFound = Object.assign(new Error('no such container'), { statusCode: 404 });

describe('ContainerService.checkContainerRecoverable', () => {
  it('recoverable: healthy container on a network with a present image', async () => {
    const svc = makeService({
      containerInspect: () => Promise.resolve({ NetworkSettings: { Networks: { bridge: { IPAddress: '172.17.0.2' } } }, Image: 'sha256:abc' }),
      imageInspect: () => Promise.resolve({ Id: 'sha256:abc' }),
    });
    expect(await svc.checkContainerRecoverable('c1')).toEqual({ recoverable: true });
  });

  it('zombie: container inspect 404 → container_missing', async () => {
    const svc = makeService({ containerInspect: () => Promise.reject(notFound) });
    expect(await svc.checkContainerRecoverable('c1')).toEqual({ recoverable: false, reason: 'container_missing' });
  });

  it('zombie: empty Networks → network_detached', async () => {
    const svc = makeService({
      containerInspect: () => Promise.resolve({ NetworkSettings: { Networks: {} }, Image: 'sha256:abc' }),
    });
    expect(await svc.checkContainerRecoverable('c1')).toEqual({ recoverable: false, reason: 'network_detached' });
  });

  it('zombie: image inspect 404 → image_missing', async () => {
    const svc = makeService({
      containerInspect: () => Promise.resolve({ NetworkSettings: { Networks: { bridge: { IPAddress: '172.17.0.2' } } }, Image: 'sha256:gone' }),
      imageInspect: () => Promise.reject(notFound),
    });
    expect(await svc.checkContainerRecoverable('c1')).toEqual({ recoverable: false, reason: 'image_missing' });
  });

  it('defensive: a transient (non-404) inspect error is treated as recoverable', async () => {
    const transient = Object.assign(new Error('daemon busy'), { statusCode: 500 });
    const svc = makeService({ containerInspect: () => Promise.reject(transient) });
    expect(await svc.checkContainerRecoverable('c1')).toEqual({ recoverable: true });
  });

  it('defensive: a transient image error does NOT condemn an otherwise-healthy container', async () => {
    const transient = Object.assign(new Error('registry timeout'), { statusCode: 500 });
    const svc = makeService({
      containerInspect: () => Promise.resolve({ NetworkSettings: { Networks: { bridge: { IPAddress: '172.17.0.2' } } }, Image: 'sha256:abc' }),
      imageInspect: () => Promise.reject(transient),
    });
    expect(await svc.checkContainerRecoverable('c1')).toEqual({ recoverable: true });
  });
});
