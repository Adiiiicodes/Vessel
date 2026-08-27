// A resumed workspace that boots NOTHING must reach a terminal state.
//
// The infinite "Starting your preview… / Your sandbox is booting" loop had a
// single mechanism behind it: nothing on the resume path could fail.
//   1. `chooseDevServer` never throws — with no bootable root it returns the inert
//      `{ command: '', label: 'none' }` strategy.
//   2. `bootPreviewBestEffort` turned that into a bare `null`, indistinguishable
//      from "this lane has no preview".
//   3. `hydrateAndBootPreview` swallowed both that `null` AND a thrown readiness
//      timeout, then unconditionally recorded the container as RUNNING.
// So no project row ever became terminal and the client self-refreshed forever
// (project ee4c2a0a — an import run killed mid-generation left /app/website as a
// monorepo root with no dev/start script).
//
// These tests pin the fix and its blast radius: a resume with no preview on ANY
// lane fails the row with the new termination_reason and does NOT record the
// container running; a resume that produces a preview is byte-for-byte unchanged.

import { describe, it, expect, vi, type MockInstance } from 'vitest';

import {
  SandboxPipelineService,
  WorkspaceNotBootableError,
  isWorkspaceNotBootableError,
} from './pipeline.service.js';

const PROJECT = 'ee4c2a0a';
const CONTAINER = 'cid';
const USER = 'u1';
const PREVIEW_PORT = 8100;
const BACKEND_PORT = 8500;
const MOBILE_HOST_PORT = 51234;

/** The exact write the fix makes — asserted verbatim so the reason can't drift. */
const EXPECTED_TERMINATION = {
  status: 'failed',
  termination_reason: 'workspace_not_bootable_generation_failed',
};

/** Private members exercised here, typed (not `any`) so strict lint rules hold. */
type ResumeBootView = {
  bootPreviewBestEffort(
    containerId: string,
    previewPort: number,
    projectId: string,
    workDir?: string,
    resume?: boolean,
    backendPort?: number,
    liveBackendTier?: boolean,
    lane?: 'web' | 'mobile',
  ): Promise<string | null>;
  makeExec(containerId: string, user?: string): (cmd: string) => Promise<string>;
};

interface Harness {
  svc: SandboxPipelineService;
  boot: MockInstance;
  recordRunning: MockInstance;
  updateOnTermination: MockInstance;
}

/**
 * @param layout       which app dirs the hydrated volume restored — exactly what
 *                     the in-container probe reports to `detectResumeLayout`.
 * @param webBoot      what the WEB lane's preview boot does. 'url' = a normal
 *                     healthy boot; 'null' = no strategy matched on a path that
 *                     still returns (static-html with no python3); 'unbootable' =
 *                     the tagged no-strategy signal; 'timeout' = the readiness
 *                     budget expiring, which is a plain Error.
 * @param mobileBoot   same for the dual mobile lane.
 * @param repoWriteFails make updateOnTermination reject, to prove the terminal
 *                     write can never break a resume.
 */
function makePipeline(opts: {
  layout: 'dual' | 'single' | 'website-only';
  webBoot: 'url' | 'null' | 'unbootable' | 'timeout';
  mobileBoot?: 'url' | 'timeout';
  withRepo?: boolean;
  repoWriteFails?: boolean;
}): Harness {
  const recordRunning = vi.fn().mockResolvedValue(undefined);
  const container = {
    getDockerRef: () => ({}),
    setState: vi.fn().mockResolvedValue(undefined),
    inspectMobileHostPort: vi.fn().mockResolvedValue(MOBILE_HOST_PORT),
    recordRunningProjectContainer: recordRunning,
  } as never;
  const config = {
    neon: { apiKey: 'k', projectId: 'p' },
    docker: {},
    preview: { hostSuffix: '.preview.test', publicScheme: 'https' },
    adminPanel: { enabled: false },
  } as never;
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;
  const updateOnTermination = opts.repoWriteFails
    ? vi.fn().mockRejectedValue(new Error('projects row update failed'))
    : vi.fn().mockResolvedValue(undefined);
  const projectsRepo = (
    opts.withRepo === false
      ? undefined
      : {
          getEngine: vi.fn().mockResolvedValue(opts.layout === 'dual' ? 'both' : 'web'),
          updateOnTermination,
        }
  ) as never;
  const svc = new SandboxPipelineService(
    {} as never,
    container,
    {} as never,
    config,
    log,
    undefined,
    undefined,
    projectsRepo,
  );

  const view = svc as unknown as ResumeBootView;
  const boot = vi
    .spyOn(view, 'bootPreviewBestEffort')
    .mockImplementation(async (_c, _port, projectId, workDir, _r, _bp, _lt, lane) => {
      const mode = lane === 'mobile' ? (opts.mobileBoot ?? 'timeout') : opts.webBoot;
      switch (mode) {
        case 'url':
          return lane === 'mobile'
            ? `https://mobile-${projectId}.preview.test/`
            : `https://${projectId}.preview.test/`;
        case 'null':
          // The surviving null-return branch: a static-html strategy in an image
          // with no python3 to serve it.
          return null;
        case 'unbootable':
          throw new WorkspaceNotBootableError(projectId, workDir ?? '/app');
        case 'timeout':
          throw new Error(
            `Dev server did not become ready on port ${PREVIEW_PORT} within 180000ms. ` +
              `Last process probe: empty`,
          );
      }
    }) as unknown as MockInstance;

  const probeReply =
    opts.layout === 'dual'
      ? 'HAS_WEBSITE\nHAS_MOBILE_APP\nLAYOUT_PROBE_DONE\n'
      : opts.layout === 'website-only'
        ? 'HAS_WEBSITE\nLAYOUT_PROBE_DONE\n'
        : 'LAYOUT_PROBE_DONE\n';
  vi.spyOn(view, 'makeExec').mockReturnValue(async () => probeReply);

  // T046: resume no longer RESTORES the volume (/app is the volume), it counts
  // what is already there. A non-zero count is a bootable workspace.
  vi.spyOn(
    (svc as unknown as { volumes: { countAppEntries: () => Promise<number> } }).volumes,
    'countAppEntries',
  ).mockResolvedValue(42);

  return { svc, boot, recordRunning, updateOnTermination };
}

const resume = (svc: SandboxPipelineService): Promise<string | null> =>
  svc.hydrateAndBootPreview(CONTAINER, PROJECT, USER, PREVIEW_PORT, BACKEND_PORT);

describe('WorkspaceNotBootableError', () => {
  it('is discriminable both structurally and by instanceof', () => {
    const err = new WorkspaceNotBootableError(PROJECT, '/app/website');

    expect(err).toBeInstanceOf(Error);
    expect(err.kind).toBe('workspace_not_bootable');
    expect(isWorkspaceNotBootableError(err)).toBe(true);
    expect(err.workDir).toBe('/app/website');
    // Plain boot failures must NOT be mistaken for it.
    expect(isWorkspaceNotBootableError(new Error('dev server did not become ready'))).toBe(false);
    expect(isWorkspaceNotBootableError(null)).toBe(false);
  });
});

describe('hydrateAndBootPreview — a resume that boots nothing FAILS the project row', () => {
  it('marks the project failed with workspace_not_bootable_generation_failed', async () => {
    const { svc, updateOnTermination } = makePipeline({
      layout: 'website-only',
      webBoot: 'unbootable',
    });

    await expect(resume(svc)).resolves.toBeNull();

    expect(updateOnTermination).toHaveBeenCalledTimes(1);
    expect(updateOnTermination).toHaveBeenCalledWith(PROJECT, EXPECTED_TERMINATION);
  });

  it('does NOT record the container as successfully running', async () => {
    const { svc, recordRunning } = makePipeline({
      layout: 'website-only',
      webBoot: 'unbootable',
    });

    await resume(svc);

    expect(recordRunning).not.toHaveBeenCalled();
  });

  // The 180s readiness budget expiring is the OTHER way a resume ends with no
  // preview, and it was swallowed by the same catch.
  it('fails the row the same way when the dev server never becomes ready', async () => {
    const { svc, updateOnTermination, recordRunning } = makePipeline({
      layout: 'single',
      webBoot: 'timeout',
    });

    await expect(resume(svc)).resolves.toBeNull();

    expect(updateOnTermination).toHaveBeenCalledWith(PROJECT, EXPECTED_TERMINATION);
    expect(recordRunning).not.toHaveBeenCalled();
  });

  // Not every unbootable path throws — a static-html strategy in an image with no
  // python3 still just returns null. No preview is no preview.
  it('fails the row when the boot returns null instead of throwing', async () => {
    const { svc, updateOnTermination, recordRunning } = makePipeline({
      layout: 'single',
      webBoot: 'null',
    });

    await expect(resume(svc)).resolves.toBeNull();

    expect(updateOnTermination).toHaveBeenCalledWith(PROJECT, EXPECTED_TERMINATION);
    expect(recordRunning).not.toHaveBeenCalled();
  });

  // A DUAL project where BOTH lanes come up empty is still just "no preview".
  it('fails the row when a dual workspace boots neither lane', async () => {
    const { svc, boot, updateOnTermination, recordRunning } = makePipeline({
      layout: 'dual',
      webBoot: 'unbootable',
      mobileBoot: 'timeout',
    });

    await expect(resume(svc)).resolves.toBeNull();

    expect(boot).toHaveBeenCalledTimes(2);
    expect(updateOnTermination).toHaveBeenCalledWith(PROJECT, EXPECTED_TERMINATION);
    expect(recordRunning).not.toHaveBeenCalled();
  });

  // The terminal write is best-effort, exactly like the cancel path's: a repo
  // failure must not turn a degraded resume into a thrown one.
  it('never lets a failed status write break the resume', async () => {
    const { svc } = makePipeline({
      layout: 'single',
      webBoot: 'unbootable',
      repoWriteFails: true,
    });

    await expect(resume(svc)).resolves.toBeNull();
  });

  // projectsRepo is optional on this service.
  it('degrades quietly when no projects repository is wired', async () => {
    const { svc, recordRunning } = makePipeline({
      layout: 'single',
      webBoot: 'unbootable',
      withRepo: false,
    });

    await expect(resume(svc)).resolves.toBeNull();
    expect(recordRunning).not.toHaveBeenCalled();
  });
});

describe('hydrateAndBootPreview — a resume that DOES boot is unchanged', () => {
  it('records the container running and never touches the project row', async () => {
    const { svc, updateOnTermination, recordRunning } = makePipeline({
      layout: 'single',
      webBoot: 'url',
    });

    await expect(resume(svc)).resolves.toBe(`https://${PROJECT}.preview.test/`);

    expect(recordRunning).toHaveBeenCalledOnce();
    expect(recordRunning).toHaveBeenCalledWith({
      projectId: PROJECT,
      containerId: CONTAINER,
      userId: USER,
      previewPort: PREVIEW_PORT,
    });
    expect(updateOnTermination).not.toHaveBeenCalled();
  });

  // Per-lane tolerance survives: a dual project whose website is broken but whose
  // mobile half is live still has a preview, so it is NOT a failed project.
  it('stays successful when only the mobile lane comes up', async () => {
    const { svc, updateOnTermination, recordRunning } = makePipeline({
      layout: 'dual',
      webBoot: 'timeout',
      mobileBoot: 'url',
    });

    await expect(resume(svc)).resolves.toBeNull();

    expect(recordRunning).toHaveBeenCalledOnce();
    expect(updateOnTermination).not.toHaveBeenCalled();
  });

  // Unchanged pre-existing contract, re-pinned here: an EMPTY workspace throws
  // before any boot, so it must never reach the new terminal write. T046 changed
  // how emptiness is DETECTED (a count, not a restore) and nothing about what it
  // means — a resume must not report success over a blank preview.
  it('still throws on an empty workspace without writing a termination', async () => {
    const { svc, updateOnTermination } = makePipeline({ layout: 'single', webBoot: 'url' });
    vi.spyOn(
      (svc as unknown as { volumes: { countAppEntries: () => Promise<number> } }).volumes,
      'countAppEntries',
    ).mockResolvedValue(0);

    await expect(resume(svc)).rejects.toThrow(/empty \/app/);
    expect(updateOnTermination).not.toHaveBeenCalled();
  });
});
