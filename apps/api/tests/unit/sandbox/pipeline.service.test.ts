// Unit tests for SandboxPipelineService template-first detect-and-skip.
//
// A warm-pool container is spawned from the sandbox-base image, whose
// build baked the Anton catalog template + its node_modules into
// /opt/anton/templates. Anton hardlink-seeds that into /app, so by the time the
// code.generated event arrives /app already holds node_modules + a git
// commit-zero. When the `/app/.anton-template` marker is present,
// finalizeAfterGeneration MUST NOT re-run `git init` or `npm install` — that
// cost is paid once at image-build time. The probe reads each container's own
// marker, so mixed warm pools during a snapshot rollout are safe.
//
// We drive the full finalizeAfterGeneration with a mocked docker-exec recorder
// and assert which shell commands were (not) issued.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  SandboxPipelineService,
  engineForPartialScope,
  existingEngineFromWorkspaceProbe,
} from '../../../src/services/sandbox/pipeline.service.js';
import type { PartialScope } from '../../../src/services/generation/types/partial-gen.types.js';

describe('partial-gen engine routing (B-M3-05)', () => {
  it('routes a mobile gap to Dax and web gaps to Anton', () => {
    expect(engineForPartialScope('mobile_app' as PartialScope)).toBe('dax');
    for (const s of ['web_frontend', 'web_backend', 'admin_panel', 'module'] as const) {
      expect(engineForPartialScope(s)).toBe('anton');
    }
  });

  it('detects the existing half: an Expo/RN repo is Dax, anything else is Anton', () => {
    expect(existingEngineFromWorkspaceProbe('expo\n')).toBe('dax');
    expect(existingEngineFromWorkspaceProbe('web\n')).toBe('anton');
    expect(existingEngineFromWorkspaceProbe('')).toBe('anton');
  });
});

/**
 * A docker container mock whose `exec` records every shell command and whose
 * `modem.demuxStream` replays canned per-command output. `getArchive` throws so
 * the best-effort artifact step (wrapped in try/catch) is a harmless no-op.
 */
function makeDockerContainer(recorder: string[], outputFor: (cmd: string) => string) {
  return {
    modem: {
      demuxStream: (stream: any, out: { write: (b: Buffer) => void }) => {
        const o = outputFor(stream?.__cmd ?? '');
        if (o) out.write(Buffer.from(o));
      },
    },
    exec: vi.fn(async ({ Cmd }: { Cmd: string[] }) => {
      const cmd = Cmd[2] ?? '';
      recorder.push(cmd);
      return {
        start: async () => ({
          __cmd: cmd,
          on(evt: string, fn: () => void) {
            // Resolve the exec helper's `stream.on('end', …)` promise.
            if (evt === 'end') queueMicrotask(fn);
            return this;
          },
        }),
      };
    }),
    getArchive: vi.fn(async () => {
      throw new Error('no archive in test');
    }),
  };
}

function makeHarness(opts: { markerPresent: boolean }) {
  const recorder: string[] = [];
  const dockerContainer = makeDockerContainer(recorder, (cmd) => {
    if (cmd.includes('test -f /app/.anton-template')) {
      return opts.markerPresent ? 'y' : 'n';
    }
    return '';
  });
  const dockerRef = { getContainer: () => dockerContainer };
  const container = {
    getDockerRef: vi.fn().mockReturnValue(dockerRef),
    getState: vi.fn().mockResolvedValue(null),
    getProjectContainerRow: vi.fn().mockResolvedValue({
      container_id: 'c1',
      preview_port: 8101,
      backend_port: 9101,
    }),
    setState: vi.fn().mockResolvedValue(undefined),
  };
  const redis = {
    set: vi.fn().mockResolvedValue('OK'),
    setex: vi.fn().mockResolvedValue('OK'),
    del: vi.fn().mockResolvedValue(1),
    get: vi.fn().mockResolvedValue(null),
  };
  const storage = { uploadZipBufferToSupabase: vi.fn().mockResolvedValue({ zipKey: 'k' }) };
  const config = {
    docker: {
      buildTimeoutSeconds: 600,
      containerTtlMinutes: 30,
      previewBaseUrl: '',
      previewHost: 'localhost',
    },
    // Consumed by the constructor (new NeonClient(...)).
    neon: { apiKey: 'test', projectId: 'test' },
  };
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const service = new SandboxPipelineService(
    storage as any,
    container as any,
    redis as any,
    config as any,
    log as any,
  );
  // techStack.backend='nextjs' → Next handles /api in-process, so no separate
  // backend install/start runs and we can assert purely on the FE install path.
  const event = {
    projectId: 'p1',
    userId: 'u1',
    generationId: 'g1',
    techStack: { frontend: 'framework', backend: 'nextjs' },
  } as any;
  return { service, event, recorder, log };
}

describe('SandboxPipelineService.finalizeAfterGeneration — template-first skip', () => {
  beforeEach(() => {
    // Dev server responds immediately so waitForDevServer returns on attempt 1.
    vi.stubGlobal('fetch', vi.fn(async () => ({ status: 200 }) as Response));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('skips git init + npm install when /app/.anton-template is present', async () => {
    const { service, event, recorder, log } = makeHarness({ markerPresent: true });
    await service.finalizeAfterGeneration(event);

    expect(recorder.some((c) => /git init/.test(c))).toBe(false);
    expect(recorder.some((c) => /npm install/.test(c))).toBe(false);
    // The fast path is observable in the logs.
    expect(
      log.info.mock.calls.some((c) => c[1] === 'finalize_template_first_skip_install'),
    ).toBe(true);
    // The dev server is still started (template-first only skips install/init).
    expect(recorder.some((c) => /npm run dev/.test(c))).toBe(true);
  });

  it('runs git init + npm install when the marker is absent (legacy / non-template image)', async () => {
    const { service, event, recorder, log } = makeHarness({ markerPresent: false });
    await service.finalizeAfterGeneration(event);

    expect(recorder.some((c) => /git init/.test(c))).toBe(true);
    expect(recorder.some((c) => /npm install --prefer-offline/.test(c))).toBe(true);
    expect(
      log.info.mock.calls.some((c) => c[1] === 'finalize_template_first_skip_install'),
    ).toBe(false);
  });
});
