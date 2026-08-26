// Unit tests for AttachmentService — validation rules (count/type/size/quota)
// and generation-time resolution (foreign/unknown id → 404). Mocks the pg
// Pool per repo convention (see vercel.repository.test.ts); no real DB/Docker.

import { describe, it, expect, vi } from 'vitest';
import type { Pool } from 'pg';
import type Dockerode from 'dockerode';
import type { FastifyBaseLogger } from 'fastify';
import type { StorageService } from '../../../src/services/sandbox/storage.service.js';
import {
  AttachmentService,
  MAX_ATTACHMENTS_PER_GENERATION,
  MAX_ATTACHMENT_BYTES,
} from '../../../src/services/generation/attachment.service.js';

function makeSequentialDb(...rowSets: Record<string, unknown>[][]): Pool {
  let call = 0;
  return {
    query: vi.fn().mockImplementation(() => {
      const rows = rowSets[call] ?? [];
      call++;
      return Promise.resolve({ rows });
    }),
  } as unknown as Pool;
}

const NOOP_LOG = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as FastifyBaseLogger;
const NOOP_DOCKER = {} as Dockerode;

function makeStorage(uploadUrl = 'https://s3.example/signed'): StorageService {
  return {
    uploadAssetBuffer: vi.fn().mockResolvedValue({ key: 'attachments/u1/x.png', url: uploadUrl }),
    downloadAssetBuffer: vi.fn().mockResolvedValue(Buffer.from('fake-image-bytes')),
  } as unknown as StorageService;
}

/** A minimal fake Dockerode: no labelled containers (falls through to the
 *  direct getContainer(trackingId) lookup), whose putArchive is a spy. */
function makeFakeDocker(): { docker: Dockerode; putArchive: ReturnType<typeof vi.fn> } {
  const putArchive = vi.fn().mockResolvedValue(undefined);
  const docker = {
    listContainers: vi.fn().mockResolvedValue([]),
    getContainer: vi.fn().mockReturnValue({ putArchive }),
  } as unknown as Dockerode;
  return { docker, putArchive };
}

function attachmentRecord(o: Partial<Record<string, unknown>> = {}): {
  id: string;
  userId: string;
  storageKey: string;
  contentType: string;
  bytes: number;
  projectId: string | null;
  generationId: string | null;
  createdAt: Date;
  attachedAt: Date | null;
} {
  return {
    id: 'att-1',
    userId: 'user-1',
    storageKey: 'attachments/user-1/att-1.png',
    contentType: 'image/png',
    bytes: 1234,
    projectId: null,
    generationId: null,
    createdAt: new Date('2024-01-01T00:00:00Z'),
    attachedAt: null,
    ...o,
  };
}

function attachmentRow(o: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'att-1',
    user_id: 'user-1',
    storage_key: 'attachments/user-1/att-1.png',
    content_type: 'image/png',
    bytes: 1234,
    project_id: null,
    generation_id: null,
    created_at: new Date('2024-01-01T00:00:00Z'),
    attached_at: null,
    ...o,
  };
}

describe('AttachmentService.upload', () => {
  it('rejects more than the per-generation image cap', async () => {
    const db = makeSequentialDb([{ count: '0' }]);
    const service = new AttachmentService(db, makeStorage(), NOOP_DOCKER, NOOP_LOG);
    const files = Array.from({ length: MAX_ATTACHMENTS_PER_GENERATION + 1 }, () => ({
      contentType: 'image/png',
      buffer: Buffer.from('x'),
    }));
    await expect(service.upload('user-1', files)).rejects.toThrow(/At most/);
  });

  it('rejects an unsupported content type', async () => {
    const db = makeSequentialDb([{ count: '0' }]);
    const service = new AttachmentService(db, makeStorage(), NOOP_DOCKER, NOOP_LOG);
    await expect(
      service.upload('user-1', [{ contentType: 'image/svg+xml', buffer: Buffer.from('x') }]),
    ).rejects.toThrow(/Unsupported image type/);
  });

  it('rejects a file over the byte limit', async () => {
    const db = makeSequentialDb([{ count: '0' }]);
    const service = new AttachmentService(db, makeStorage(), NOOP_DOCKER, NOOP_LOG);
    const oversized = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1);
    await expect(
      service.upload('user-1', [{ contentType: 'image/png', buffer: oversized }]),
    ).rejects.toThrow(/exceeds/);
  });

  it('rejects when the per-user pending-upload quota is exceeded', async () => {
    // countPendingForUser reports 29 already-pending uploads; adding 5 more
    // (the max per-request) would cross the 30 cap.
    const db = makeSequentialDb([{ count: '29' }]);
    const service = new AttachmentService(db, makeStorage(), NOOP_DOCKER, NOOP_LOG);
    const files = Array.from({ length: 5 }, () => ({
      contentType: 'image/png' as const,
      buffer: Buffer.from('x'),
    }));
    await expect(service.upload('user-1', files)).rejects.toThrow(/Too many pending/);
  });

  it('stores each valid file and returns its id/url/content_type/bytes', async () => {
    const db = makeSequentialDb(
      [{ count: '0' }], // countPendingForUser
      [attachmentRow({ id: 'att-1' })], // create() #1
      [attachmentRow({ id: 'att-2' })], // create() #2
    );
    const storage = makeStorage('https://s3.example/att');
    const service = new AttachmentService(db, storage, NOOP_DOCKER, NOOP_LOG);
    const result = await service.upload('user-1', [
      { contentType: 'image/png', buffer: Buffer.from('one') },
      { contentType: 'image/jpeg', buffer: Buffer.from('two') },
    ]);
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({ id: 'att-1', url: 'https://s3.example/att', content_type: 'image/png', bytes: 1234 });
    expect(storage.uploadAssetBuffer).toHaveBeenCalledTimes(2);
  });

  // FIX-5 — a storage-backend failure (e.g. the active ARTIFACT_BACKEND being
  // unreachable) is NOT an AppError, so it must propagate UNWRAPPED out of
  // upload() rather than being swallowed here — the /generate/attachments
  // route handler is what turns it into a clean 502
  // (attachmentStorageErrorResponse), and it can only do that if it sees the
  // real error.
  it('propagates a raw storage failure unwrapped (not an AppError)', async () => {
    const db = makeSequentialDb([{ count: '0' }]);
    const storage = makeStorage();
    (storage.uploadAssetBuffer as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('getaddrinfo ENOTFOUND ppxaorhnugpmhxghxtyl.supabase.co'),
    );
    const service = new AttachmentService(db, storage, NOOP_DOCKER, NOOP_LOG);
    await expect(
      service.upload('user-1', [{ contentType: 'image/png', buffer: Buffer.from('x') }]),
    ).rejects.toThrow(/ENOTFOUND/);
  });
});

describe('AttachmentService.resolveForGeneration', () => {
  it('returns [] for an empty id list without querying', async () => {
    const db = makeSequentialDb();
    const service = new AttachmentService(db, makeStorage(), NOOP_DOCKER, NOOP_LOG);
    await expect(service.resolveForGeneration('user-1', [])).resolves.toEqual([]);
    expect(db.query).not.toHaveBeenCalled();
  });

  it('rejects more ids than the per-generation cap', async () => {
    const db = makeSequentialDb();
    const service = new AttachmentService(db, makeStorage(), NOOP_DOCKER, NOOP_LOG);
    const ids = Array.from({ length: MAX_ATTACHMENTS_PER_GENERATION + 1 }, (_, i) => `id-${i}`);
    await expect(service.resolveForGeneration('user-1', ids)).rejects.toThrow(/At most/);
  });

  it('404s when a requested id is foreign/unknown (fewer rows come back than requested)', async () => {
    // Only 1 of the 2 requested ids belongs to this user (or exists at all).
    const db = makeSequentialDb([attachmentRow({ id: 'att-1' })]);
    const service = new AttachmentService(db, makeStorage(), NOOP_DOCKER, NOOP_LOG);
    await expect(service.resolveForGeneration('user-1', ['att-1', 'att-foreign'])).rejects.toThrow(
      /not found/,
    );
  });

  it('resolves successfully when every id comes back', async () => {
    const db = makeSequentialDb([attachmentRow({ id: 'att-1' }), attachmentRow({ id: 'att-2' })]);
    const service = new AttachmentService(db, makeStorage(), NOOP_DOCKER, NOOP_LOG);
    const resolved = await service.resolveForGeneration('user-1', ['att-1', 'att-2']);
    expect(resolved.map((a) => a.id)).toEqual(['att-1', 'att-2']);
  });
});

// Feature A — verbatim asset staging (ADDITIONAL to the .attachments/ vision
// staging above): the user's exact bytes land in a servable public/assets
// dir, layout-aware. Pure host-side putArchive, same mechanism as
// stageIntoContainer — no engine/warm-pool image involvement.
describe('AttachmentService.stageAttachmentsIntoAssets', () => {
  it('no-ops (no putArchive call) when there are no attachments', async () => {
    const db = makeSequentialDb();
    const { docker, putArchive } = makeFakeDocker();
    const service = new AttachmentService(db, makeStorage(), docker, NOOP_LOG);
    const paths = await service.stageAttachmentsIntoAssets('c1', [], ['/app/public/attachments']);
    expect(paths).toEqual([]);
    expect(putArchive).not.toHaveBeenCalled();
  });

  it('no-ops when there are no target directories', async () => {
    const db = makeSequentialDb();
    const { docker, putArchive } = makeFakeDocker();
    const service = new AttachmentService(db, makeStorage(), docker, NOOP_LOG);
    const paths = await service.stageAttachmentsIntoAssets('c1', [attachmentRecord()], []);
    expect(paths).toEqual([]);
    expect(putArchive).not.toHaveBeenCalled();
  });

  it('stages a single attachment into one target dir and returns its container-absolute path', async () => {
    const db = makeSequentialDb();
    const { docker, putArchive } = makeFakeDocker();
    const service = new AttachmentService(db, makeStorage(), docker, NOOP_LOG);
    const paths = await service.stageAttachmentsIntoAssets(
      'c1',
      [attachmentRecord({ id: 'att-1', contentType: 'image/png' })],
      ['/app/public/attachments'],
    );
    expect(paths).toEqual(['/app/public/attachments/att-1.png']);
    expect(putArchive).toHaveBeenCalledTimes(1);
    const [archive, opts] = putArchive.mock.calls[0] as [Buffer, { path: string }];
    expect(opts).toEqual({ path: '/app' });
    // Directory entries for every path segment, not just the leaf.
    expect(archive.includes(Buffer.from('public/'))).toBe(true);
    expect(archive.includes(Buffer.from('public/attachments/'))).toBe(true);
    expect(archive.includes(Buffer.from('public/attachments/att-1.png'))).toBe(true);
  });

  it('stages the SAME attachment into every target dir (dual web+mobile layout)', async () => {
    const db = makeSequentialDb();
    const { docker, putArchive } = makeFakeDocker();
    const service = new AttachmentService(db, makeStorage(), docker, NOOP_LOG);
    const paths = await service.stageAttachmentsIntoAssets(
      'c1',
      [attachmentRecord({ id: 'att-1', contentType: 'image/png' })],
      ['/app/website/public/attachments', '/app/mobile-app/assets/attachments'],
    );
    expect(paths).toEqual([
      '/app/website/public/attachments/att-1.png',
      '/app/mobile-app/assets/attachments/att-1.png',
    ]);
    expect(putArchive).toHaveBeenCalledTimes(1);
    const [archive] = putArchive.mock.calls[0] as [Buffer];
    expect(archive.includes(Buffer.from('website/public/attachments/att-1.png'))).toBe(true);
    expect(archive.includes(Buffer.from('mobile-app/assets/attachments/att-1.png'))).toBe(true);
  });

  it('downloads each attachment once regardless of how many target dirs it lands in', async () => {
    const db = makeSequentialDb();
    const storage = makeStorage();
    const { docker } = makeFakeDocker();
    const service = new AttachmentService(db, storage, docker, NOOP_LOG);
    await service.stageAttachmentsIntoAssets(
      'c1',
      [attachmentRecord({ id: 'att-1' })],
      ['/app/website/public/attachments', '/app/mobile-app/assets/attachments'],
    );
    expect(storage.downloadAssetBuffer).toHaveBeenCalledTimes(1);
  });

  it('maps content types to the right extension (jpeg -> .jpg)', async () => {
    const db = makeSequentialDb();
    const { docker } = makeFakeDocker();
    const service = new AttachmentService(db, makeStorage(), docker, NOOP_LOG);
    const paths = await service.stageAttachmentsIntoAssets(
      'c1',
      [attachmentRecord({ id: 'att-2', contentType: 'image/jpeg' })],
      ['/app/assets/attachments'],
    );
    expect(paths).toEqual(['/app/assets/attachments/att-2.jpg']);
  });
});
