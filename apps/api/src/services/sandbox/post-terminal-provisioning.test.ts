// Nothing that touches a generated app may run after that generation is terminal.
//
// PRODUCTION, project 6e418111 (2026-08-05). `generation_terminal` was logged at
// 00:52:44; a second provisioning pass started at 00:52:50 and died mid-chain,
// leaving `/app/.env.local.next` — a complete file, creds + DATABASE_URL +
// NEON_URL + AUTH_SECRET — that was never renamed into place. It read as a rogue
// background job racing the teardown.
//
// It was not. `runGenerationInWarmContainer` logged the terminal line at the end
// of the ENGINE phase and THEN ran Phase 3 (extract, upload, preview boot,
// dehydrate) — so the six-second-late `provision_app_db` was simply the pipeline
// doing its normal work after announcing it had finished. The line lied about
// what it meant, and every reader of it, human and script, was misled.
//
// Two changes, both pinned here:
//   • the terminal line moved to AFTER `finalizeGeneration`, so there is no
//     pipeline work left after it;
//   • `finalizeGeneration` refuses to boot a preview at all if the terminal line
//     has somehow already been emitted for that generation — which can only mean
//     the route's `ensureGenerationTerminal` net fired from a `finally` and the
//     run is being torn down around us. That teardown is what cuts a multi-step
//     `sh -c` chain between its `mv` and its verification.

import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { SandboxPipelineService } from './pipeline.service.js';

interface Harness {
  svc: SandboxPipelineService;
  boot: Mock;
  terminal: Mock;
  log: { warn: Mock; info: Mock; error: Mock };
  /** The `terminalEmitted` latch, so a test can pre-mark a generation. */
  latch: Set<string>;
}

function harness(): Harness {
  const boot = vi.fn().mockResolvedValue('https://preview.example/app');
  const terminal = vi.fn();
  const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn() };
  const latch = new Set<string>();

  const svc = Object.create(SandboxPipelineService.prototype) as SandboxPipelineService;
  Object.assign(svc, {
    log,
    config: { adminPanel: { enabled: false }, preview: {}, docker: {} },
    terminalEmitted: latch,
    bootPreviewBestEffort: boot,
    logGenerationTerminal: terminal,
    deferUnbootableLatch: vi.fn().mockResolvedValue(true),
    failUnbootableWorkspace: vi.fn().mockResolvedValue(undefined),
    makeExec: () => vi.fn().mockResolvedValue(''),
    volumes: { dehydrateWorkspace: vi.fn().mockResolvedValue(undefined) },
    storage: { uploadZipBufferToSupabase: vi.fn().mockResolvedValue({ zipKey: 'z' }) },
    container: {
      extractWorkspace: vi.fn().mockResolvedValue(Buffer.from('')),
      setState: vi.fn().mockResolvedValue(undefined),
      recordRunningProjectContainer: vi.fn().mockResolvedValue(undefined),
      inspectMobileHostPort: vi.fn().mockResolvedValue(null),
    },
  });
  return { svc, boot, terminal, log, latch };
}

const SPEC = {
  containerId: 'c1',
  projectId: 'p1',
  userId: 'u1',
  generationId: 'g1',
  previewPort: 31000,
  single: true,
  ok: true,
  webDir: '/app',
  hasWeb: true,
  hasMobile: false,
};

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('finalizeGeneration — post-terminal guard', () => {
  it('boots the preview normally while the generation is still live', async () => {
    const h = harness();
    await h.svc.finalizeGeneration({ ...SPEC });
    expect(h.boot).toHaveBeenCalledTimes(1);
  });

  it('refuses to boot — and therefore to provision — once the terminal line exists', async () => {
    // `bootPreviewBestEffort` is the only thing in this method that provisions a
    // database or writes `.env.local`, so declining to call it IS the guard.
    const h = harness();
    h.latch.add('g1');

    await h.svc.finalizeGeneration({ ...SPEC });

    expect(h.boot).not.toHaveBeenCalled();
  });

  it('says so out loud rather than skipping silently', async () => {
    const h = harness();
    h.latch.add('g1');
    await h.svc.finalizeGeneration({ ...SPEC });
    const events = h.log.warn.mock.calls.map((c: unknown[]) => c[1]);
    expect(events).toContain('finalize_preview_boot_skipped_generation_already_terminal');
  });

  it('guards the mobile lanes too, not just the web one', async () => {
    const h = harness();
    h.latch.add('g1');
    await h.svc.finalizeGeneration({ ...SPEC, hasWeb: false, hasMobile: true });
    expect(h.boot).not.toHaveBeenCalled();
  });

  it('is keyed on the generation, so an unrelated one is untouched', async () => {
    const h = harness();
    h.latch.add('some-other-generation');
    await h.svc.finalizeGeneration({ ...SPEC });
    expect(h.boot).toHaveBeenCalledTimes(1);
  });

  it('still extracts, uploads and dehydrates — the guard is about booting, not persisting', async () => {
    // The user's code must still reach the volume and the zip. Skipping the boot
    // must not become "throw the run's output away".
    const h = harness();
    h.latch.add('g1');
    const r = await h.svc.finalizeGeneration({ ...SPEC });
    expect(r.zipKey).toBe('z');
    expect(r.previewUrl).toBeNull();
  });
});

describe('finalizeGeneration — the terminal line is not this method’s job', () => {
  it('does not emit generation_terminal itself', async () => {
    // It is emitted by the CALLER, after this returns. If this method ever starts
    // emitting it, the ordering that caused the incident is back.
    const h = harness();
    await h.svc.finalizeGeneration({ ...SPEC });
    expect(h.terminal).not.toHaveBeenCalled();
  });
});
