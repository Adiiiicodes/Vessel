// Completeness findings must reach the repair loop, and must clear themselves.
//
// The clean-build gate's three stages all PASS on an app that compiles and is
// not the app that was asked for. Generation feb1c2c2 went green on typecheck,
// build and route probe while serving the web-experience demo page. So the
// findings that catch that come from OUTSIDE the gate — and this pins the two
// properties that make them useful rather than merely present:
//
//   1. they force `clean` false, so the repair loop actually runs;
//   2. they are re-evaluated every attempt, so once the model rewrites the page
//      the loop exits like any other instead of grinding to the cap.

import { describe, it, expect, vi, afterEach } from 'vitest';

import { SandboxPipelineService, WORKSPACE_USER } from './pipeline.service.js';
import type { CleanBuildFinding, CleanBuildResult } from './clean-build-gate.js';

const OK = '__ASTRA_OK__';
const CONTAINER = 'cid';

type GateView = {
  enforceCleanBuild(spec: Record<string, unknown>): Promise<CleanBuildResult | null>;
  collectPageWiringFinding(
    containerId: string,
    workDir: string,
    template: string,
    ctx: { projectId: string; generationId: string },
  ): Promise<CleanBuildFinding | null>;
  runOneEngineAstra(spec: Record<string, unknown>): Promise<unknown>;
  makeExec(containerId: string, user?: string): (cmd: string) => Promise<string>;
  detectWorkspaceUser(containerId: string): Promise<string>;
  restorePreviewAfterModelBuild(spec: Record<string, unknown>): Promise<unknown>;
};

interface Harness {
  view: GateView;
  issued: { user: string | undefined; cmd: string }[];
  repairPrompts: string[];
}

function makePipeline(opts: { maxRepairs?: number; probeOut?: string } = {}): Harness {
  const container = { getDockerRef: () => ({}) } as never;
  const config = {
    neon: { apiKey: 'k', projectId: 'p' },
    docker: {},
    preview: {},
    astra: { cleanBuildGate: true, cleanBuildMaxRepairs: opts.maxRepairs ?? 1 },
  } as never;
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;
  const svc = new SandboxPipelineService({} as never, container, {} as never, config, log);
  const view = svc as unknown as GateView;

  const issued: { user: string | undefined; cmd: string }[] = [];
  vi.spyOn(view, 'makeExec').mockImplementation(
    (_id: string, user?: string) => async (cmd: string) => {
      issued.push({ user, cmd });
      if (cmd.includes('stat -c')) return 'astra\n1100\nroot\n0';
      if (cmd.includes('WIRING_DONE')) return opts.probeOut ?? '';
      return OK;
    },
  );

  // A repair turn is a real model call; record the prompt and report a clean,
  // in-budget turn so the loop's own guards are not what ends it.
  const repairPrompts: string[] = [];
  vi.spyOn(view, 'runOneEngineAstra').mockImplementation(async (spec: Record<string, unknown>) => {
    repairPrompts.push(String(spec['prompt'] ?? ''));
    return {
      engine: 'anton',
      exitCode: 0,
      outputDir: '/app',
      killed: false,
      timedOut: false,
      spendCapped: false,
      spendWinddown: false,
      truncated: false,
      sessionId: null,
      contextTokens: 0,
      llmUsd: 0,
      tokens: {},
    };
  });
  vi.spyOn(view, 'restorePreviewAfterModelBuild').mockResolvedValue(undefined);

  return { view, issued, repairPrompts };
}

const gateSpec = (extraFindings?: () => Promise<CleanBuildFinding[]>): Record<string, unknown> => ({
  containerId: CONTAINER,
  bridgeIp: null,
  port: 8000,
  projectId: 'p1',
  generationId: 'g1',
  userId: 'u1',
  platform: 'web',
  engine: 'anton',
  workDir: '/app',
  ...(extraFindings ? { extraFindings } : {}),
});

const WIRING: CleanBuildFinding = {
  stage: 'wiring',
  message: 'app/page.tsx is byte-for-byte the starter template',
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('completeness findings route into the clean-build repair loop', () => {
  it('leaves a build with no extra findings clean, exactly as before', async () => {
    const { view, repairPrompts } = makePipeline();
    const res = await view.enforceCleanBuild(gateSpec());
    expect(res?.clean).toBe(true);
    expect(repairPrompts).toHaveLength(0);
  });

  it('forces clean=false and spends a repair turn even though everything compiles', async () => {
    // The whole defect: typecheck, build and route all pass here.
    const { view, repairPrompts } = makePipeline();
    const res = await view.enforceCleanBuild(gateSpec(async () => [WIRING]));
    expect(res?.clean).toBe(false);
    expect(res?.findings.some((f) => f.stage === 'wiring')).toBe(true);
    expect(repairPrompts).toHaveLength(1);
    expect(repairPrompts[0]).toMatch(/NOT what was asked for/i);
  });

  it('re-evaluates every attempt, so a fixed page ENDS the loop', async () => {
    // Without re-evaluation a one-shot finding would keep the loop alive to the
    // cap, spending real turns re-fixing something already fixed.
    let attempts = 0;
    const { view, repairPrompts } = makePipeline({ maxRepairs: 3 });
    const res = await view.enforceCleanBuild(
      gateSpec(async () => {
        attempts++;
        return attempts === 1 ? [WIRING] : [];
      }),
    );
    expect(res?.clean).toBe(true);
    expect(repairPrompts).toHaveLength(1);
  });

  it('reports a truncated build turn as its own finding', async () => {
    const { view, repairPrompts } = makePipeline();
    await view.enforceCleanBuild(
      gateSpec(async () => [{ stage: 'truncated', message: 'cut off part-way through' }]),
    );
    expect(repairPrompts[0]).toMatch(/never ran/i);
    expect(repairPrompts[0]).toMatch(/cut off part-way through/);
  });

  it('never lets a throwing check break a finished generation', async () => {
    const { view, repairPrompts } = makePipeline();
    const res = await view.enforceCleanBuild(
      gateSpec(async () => {
        throw new Error('exec died');
      }),
    );
    // The compile verdict stands; no repair turn is manufactured from a crash.
    expect(res?.clean).toBe(true);
    expect(repairPrompts).toHaveLength(0);
  });
});

describe('collectPageWiringFinding', () => {
  const probe = (page: string, files: number): string =>
    [page, `NEW_FEATURE_FILES=${files}`, 'SUBROUTES=0', 'WIRING_DONE'].join('\n');

  it('fires on the demo page left in front of new feature code', async () => {
    const { view } = makePipeline({ probeOut: probe('PAGE_UNCHANGED', 4) });
    const f = await view.collectPageWiringFinding(CONTAINER, '/app', 'web-experience', {
      projectId: 'p1',
      generationId: 'g1',
    });
    expect(f?.stage).toBe('wiring');
  });

  it('stays silent when the page was rewritten', async () => {
    const { view } = makePipeline({ probeOut: probe('PAGE_EDITED', 4) });
    const f = await view.collectPageWiringFinding(CONTAINER, '/app', 'web-experience', {
      projectId: 'p1',
      generationId: 'g1',
    });
    expect(f).toBeNull();
  });

  it('probes as the workspace owner, not root', async () => {
    // Same invariant as every other gate exec — /app is 1777 and root cannot
    // follow the astra-owned node_modules symlink inside it.
    const { view, issued } = makePipeline({ probeOut: probe('PAGE_UNCHANGED', 2) });
    await view.collectPageWiringFinding(CONTAINER, '/app', 'web-experience', {
      projectId: 'p1',
      generationId: 'g1',
    });
    const probes = issued.filter((i) => i.cmd.includes('WIRING_DONE'));
    expect(probes).toHaveLength(1);
    expect(probes[0]!.user).toBe(WORKSPACE_USER);
  });

  it('returns null rather than a finding when the exec fails outright', async () => {
    const { view } = makePipeline();
    vi.spyOn(view, 'makeExec').mockImplementation(() => async () => {
      throw new Error('container gone');
    });
    const f = await view.collectPageWiringFinding(CONTAINER, '/app', 'web-experience', {
      projectId: 'p1',
      generationId: 'g1',
    });
    expect(f).toBeNull();
  });
});
