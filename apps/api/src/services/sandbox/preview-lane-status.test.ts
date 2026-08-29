// T112 — "would the preview proxy serve this workspace right now?"
//
// The preview pane used to mount its iframe on two answers that both say yes
// several seconds before the proxy will serve: the `project_containers` row and
// the readiness probe. The frame then loaded
// `{"error":"Preview not available","reason":"not_registered"}` — and a
// cross-origin body is not readable from the page, so the pane had no way to
// tell that from the user's application and simply sat on it. T111 watched that
// JSON for eight minutes over a healthy dev server.
//
// So the question is asked of the API, and the API asks the two sources
// `PreviewProxyServer.resolveTarget` consults, in its order. What these tests
// pin is that it CANNOT DRIFT from the proxy: the container-state half is one
// exported function, called from both.

import { describe, it, expect, vi } from 'vitest';

import { ContainerService } from './container.service.js';
import { portsFromContainerState } from '../preview/preview.types.js';

const config = { docker: { containerTtlMinutes: 30, liveBackendTtlMinutes: 10080 } } as never;

/** A Redis whose `get` is a map, so both keys can be scripted independently. */
function redisWith(values: Record<string, string>): never {
  return {
    get: vi.fn(async (key: string) => values[key] ?? null),
  } as never;
}

describe('portsFromContainerState — the proxy’s own rule, in one place', () => {
  it('names the lanes in the proxy’s order, with the backend PUBLIC', () => {
    expect(
      portsFromContainerState({ status: 'running', port: 3000, backendPort: 5000, mobilePort: 3001 }),
    ).toEqual([
      // A built APK on a real phone carries none of our cookies, which is why
      // this one lane is open and the others are token-gated.
      { name: 'api', port: 5000, visibility: 'public' },
      { name: 'web', port: 3000, visibility: 'private' },
      { name: 'mobile', port: 3001, visibility: 'private' },
    ]);
  });

  it('answers nothing for a container that is not running', () => {
    // A container being BUILT has ports written on it before anything is
    // listening on them — `provisioning` and `resuming` are exactly the states
    // in which a client must keep waiting.
    expect(portsFromContainerState({ status: 'provisioning', port: 3000 })).toEqual([]);
    expect(portsFromContainerState({ status: 'running' })).toEqual([]);
    expect(portsFromContainerState(null)).toEqual([]);
  });
});

describe('ContainerService.previewLanes', () => {
  it('prefers a REGISTERED target, exactly as the proxy does', async () => {
    const redis = redisWith({
      'preview:target:p1': JSON.stringify({
        projectId: 'p1',
        containerIp: '172.31.0.7',
        ports: [{ name: 'web', port: 3000, visibility: 'private' }],
        strategy: 'web',
        status: 'ready',
        updatedAt: Date.now(),
      }),
      // A container-state cache that says something DIFFERENT, to prove which
      // source won rather than which one happened to be there.
      'container:p1': JSON.stringify({ status: 'running', port: 9999, mobilePort: 3001 }),
    });

    await expect(new ContainerService({} as never, redis, config).previewLanes('p1')).resolves.toEqual(
      { registered: true, source: 'registry', lanes: ['web'] },
    );
  });

  it('falls back to the live container, which is how a web preview works at all', async () => {
    // Nothing registers `preview:target:{id}` for an in-container Next dev
    // server; the proxy synthesizes a target from this key, and so does this.
    const redis = redisWith({
      'container:p1': JSON.stringify({ status: 'running', port: 3000 }),
    });

    await expect(new ContainerService({} as never, redis, config).previewLanes('p1')).resolves.toEqual(
      { registered: true, source: 'container', lanes: ['web'] },
    );
  });

  it('says NOT registered while the container is still coming up', async () => {
    const redis = redisWith({
      'container:p1': JSON.stringify({ status: 'provisioning', port: 3000 }),
    });

    // THE WINDOW THIS WHOLE FIX IS ABOUT. The row and the readiness probe can
    // both be answering yes here.
    await expect(new ContainerService({} as never, redis, config).previewLanes('p1')).resolves.toEqual(
      { registered: false, source: null, lanes: [] },
    );
  });

  it('says NOT registered when nothing is there at all', async () => {
    await expect(
      new ContainerService({} as never, redisWith({}), config).previewLanes('p1'),
    ).resolves.toEqual({ registered: false, source: null, lanes: [] });
  });

  it('says NOT registered when Redis cannot be read', async () => {
    const redis = { get: vi.fn(async () => { throw new Error('redis down'); }) } as never;
    const warn = vi.fn();

    // FAIL TOWARDS WAITING. The caller's only use for this is deciding whether
    // to frame a cross-origin document it cannot inspect; a hiccup reported as
    // "registered" puts an error page on the screen with nothing to say so.
    await expect(
      new ContainerService({} as never, redis, config, undefined, { warn } as never).previewLanes('p1'),
    ).resolves.toEqual({ registered: false, source: null, lanes: [] });
    expect(warn).toHaveBeenCalled();
  });

  it('survives a corrupt registry value rather than throwing into a status poll', async () => {
    const redis = redisWith({ 'preview:target:p1': 'not json' });
    await expect(
      new ContainerService({} as never, redis, config).previewLanes('p1'),
    ).resolves.toEqual({ registered: false, source: null, lanes: [] });
  });
});
