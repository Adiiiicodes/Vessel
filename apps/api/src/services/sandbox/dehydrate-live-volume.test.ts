// T106b — `dehydrateWorkspace` refuses to copy the workspace volume onto itself.
//
// THE PRODUCTION FAILURE THIS PINS (first real generation, 2026-08-27). ADR-0002
// made `/app` the `vsl-ws-<id>` volume, bound at container creation, and moved
// `hydrateWorkspace`/`dehydrateWorkspace` off the generation path and into an
// explicit backup/restore API. T039 removed three dehydrate call sites and T046
// removed hydrate from resume — but finalizeGeneration's was missed, so every
// successful generation still ended with a dehydrate against a container whose
// `/app` WAS the volume being written.
//
// On that shape the helper is a self-copy. It binds the volume at /vol, stages a
// tree that deliberately excludes `.next` (build output, correct for a BACKUP),
// then moves every top-level entry of /vol into /vol/.old, promotes the staged
// entries and deletes .old. `.next/static` therefore disappears from under the
// live `next dev`, which re-creates `.next` seconds later but never re-emits the
// chunks it believes are already on disk. Measured: `workspace_dehydrated`
// 21:40:10, `.next` back at 21:40:20, `main-app.js` / `app-pages-internals.js` /
// `app/page.js` 404 forever after. The page still served 200 with the full HTML,
// so every host-side probe reported the preview healthy while nothing hydrated
// and no 3D mounted.
//
// The call sites are gone (see dual-preview-boot.test.ts and
// cancel-generation.test.ts). This file pins the second line of defence: the
// primitive itself now REFUSES that shape, so a fifth missed call site throws
// where it is written instead of shipping a dead preview.

import { describe, it, expect, vi, type MockInstance } from 'vitest';
import type Dockerode from 'dockerode';

import {
  VolumeService,
  WORKSPACE_MOUNT_DESTINATION,
  isLiveWorkspaceVolumeMount,
} from './volume.service.js';

const PROJECT = 'p1';
const VOLUME = `vsl-ws-${PROJECT}`;
const CONTAINER = 'cid';

/** Thrown by the stubbed snapshot step: proof the guard let the copy through. */
const REACHED_THE_COPY = 'REACHED_THE_COPY';

type Mount = { Destination?: string; Name?: string };

function makeService(opts: { mounts?: Mount[]; inspectFails?: boolean }): {
  svc: VolumeService;
  snapshot: MockInstance;
  warn: MockInstance;
  error: MockInstance;
} {
  const inspect = opts.inspectFails
    ? vi.fn().mockRejectedValue(new Error('no such container'))
    : vi.fn().mockResolvedValue({ Mounts: opts.mounts ?? [] });
  const docker = {
    // ensureHelperImage: busybox already present.
    getImage: () => ({ inspect: () => Promise.resolve({}) }),
    // ensureProjectVolume: the volume already exists.
    getVolume: () => ({ inspect: () => Promise.resolve({}) }),
    // resolveSandboxContainer: no label match, fall through to getContainer.
    listContainers: vi.fn().mockResolvedValue([]),
    getContainer: vi.fn(() => ({ inspect })),
    // Reaching this would mean the guard did not fire AND the snapshot stub did
    // not either — fail loudly rather than trying to talk to a daemon.
    createContainer: vi.fn().mockRejectedValue(new Error('helper container created')),
  } as unknown as Dockerode;
  const warn = vi.fn();
  const error = vi.fn();
  const log = { info: vi.fn(), warn, error, debug: vi.fn() } as never;
  const svc = new VolumeService(docker, log);
  // The first thing after the guard. Stubbed so a permitted dehydrate stops
  // exactly there instead of needing a live container to tar.
  const snapshot = vi.fn().mockRejectedValue(new Error(REACHED_THE_COPY));
  (svc as unknown as { buildDehydrateSnapshot: unknown }).buildDehydrateSnapshot = snapshot;
  return { svc, snapshot, warn, error };
}

describe('isLiveWorkspaceVolumeMount', () => {
  it('is true when the workspace volume is mounted at /app', () => {
    expect(
      isLiveWorkspaceVolumeMount([{ Destination: WORKSPACE_MOUNT_DESTINATION, Name: VOLUME }], VOLUME),
    ).toBe(true);
  });

  it('is false for a DIFFERENT volume at /app — a backup onto a fresh volume is legitimate', () => {
    expect(
      isLiveWorkspaceVolumeMount([{ Destination: '/app', Name: 'vsl-ws-other' }], VOLUME),
    ).toBe(false);
  });

  it('is false when the workspace volume is mounted somewhere ELSE', () => {
    // The APK builder mounts exactly this volume read-only at /src. That is not
    // a self-copy and must not be refused.
    expect(isLiveWorkspaceVolumeMount([{ Destination: '/src', Name: VOLUME }], VOLUME)).toBe(false);
  });

  it('is false for a bind mount at /app (no Name at all)', () => {
    expect(isLiveWorkspaceVolumeMount([{ Destination: '/app' }], VOLUME)).toBe(false);
  });

  it('tolerates an empty or absent mount table', () => {
    expect(isLiveWorkspaceVolumeMount([], VOLUME)).toBe(false);
    expect(isLiveWorkspaceVolumeMount(undefined, VOLUME)).toBe(false);
  });
});

describe('dehydrateWorkspace — the live-volume refusal', () => {
  it('REFUSES when /app is the workspace volume, before copying anything', async () => {
    const { svc, snapshot } = makeService({
      mounts: [{ Destination: '/app', Name: VOLUME }],
    });

    await expect(svc.dehydrateWorkspace(CONTAINER, PROJECT)).rejects.toThrow(
      /dehydrateWorkspace refused/,
    );
    // Nothing was staged, parked or promoted — the guard runs first.
    expect(snapshot).not.toHaveBeenCalled();
  });

  it('names the volume, the mount point and the consequence in the error', async () => {
    const { svc } = makeService({ mounts: [{ Destination: '/app', Name: VOLUME }] });

    // A future agent meets this message with no context. It has to say what was
    // refused, why, and what the caller should have known — that /app is already
    // the durable store.
    await expect(svc.dehydrateWorkspace(CONTAINER, PROJECT)).rejects.toThrow(VOLUME);
    await expect(svc.dehydrateWorkspace(CONTAINER, PROJECT)).rejects.toThrow('/app');
    await expect(svc.dehydrateWorkspace(CONTAINER, PROJECT)).rejects.toThrow(/\.next/);
  });

  it('logs the refusal at ERROR level — a missed call site must be loud', async () => {
    const { svc, error } = makeService({ mounts: [{ Destination: '/app', Name: VOLUME }] });

    await expect(svc.dehydrateWorkspace(CONTAINER, PROJECT)).rejects.toThrow();
    expect(error).toHaveBeenCalledWith(expect.anything(), 'dehydrate_workspace_failed');
  });

  it('PERMITS a container whose /app is not the workspace volume — backups still work', async () => {
    const { svc, snapshot } = makeService({
      mounts: [{ Destination: '/app', Name: 'some-other-volume' }],
    });

    // Gets past the guard and into the copy, which is stubbed out here.
    await expect(svc.dehydrateWorkspace(CONTAINER, PROJECT)).rejects.toThrow(REACHED_THE_COPY);
    expect(snapshot).toHaveBeenCalledWith(CONTAINER);
  });

  it('PERMITS a container with no mounts at all (the pre-ADR-0002 shape)', async () => {
    const { svc, snapshot } = makeService({ mounts: [] });

    await expect(svc.dehydrateWorkspace(CONTAINER, PROJECT)).rejects.toThrow(REACHED_THE_COPY);
    expect(snapshot).toHaveBeenCalledWith(CONTAINER);
  });

  // Deliberately fail-open. The same daemon that cannot answer `inspect` cannot
  // answer the `getArchive` two lines later either, so nothing proceeds on an
  // unknown container anyway — and turning a daemon hiccup into a hard refusal
  // would break the backup path for a reason unrelated to this defect.
  it('does NOT block when the container cannot be inspected, and says so', async () => {
    const { svc, snapshot, warn } = makeService({ inspectFails: true });

    await expect(svc.dehydrateWorkspace(CONTAINER, PROJECT)).rejects.toThrow(REACHED_THE_COPY);
    expect(snapshot).toHaveBeenCalledWith(CONTAINER);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: PROJECT, containerId: CONTAINER, volume: VOLUME }),
      'dehydrate_live_volume_check_inconclusive',
    );
  });
});
