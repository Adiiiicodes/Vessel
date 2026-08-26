// BUG A — "Download code" handed the browser a localhost:9000 (MinIO) presigned
// URL in prod, which connection-refuses from any browser off the backend host.
// The fix streams the zip through the authenticated API instead of presigning
// when ARTIFACT_BACKEND=minio (see GET /sandbox/download/:projectId), mirroring
// ApkStorage.getApkStream. These tests pin: `getArtifactStream` routes through
// the ACTIVE backend (like every other method on this service) and the
// presigned-URL path (`getPresignedDownloadUrl`, used for Supabase in prod) is
// left completely unchanged.

import { describe, it, expect, vi, beforeEach, type MockInstance } from 'vitest';
import { GetObjectCommand } from '@aws-sdk/client-s3';

vi.mock('@aws-sdk/lib-storage', () => ({
  Upload: vi.fn().mockImplementation(() => ({ done: vi.fn().mockResolvedValue(undefined) })),
}));
vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: vi.fn().mockResolvedValue('https://signed.example/zip'),
}));

import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { StorageService } from './storage.service.js';

const getSignedUrlMock = vi.mocked(getSignedUrl) as unknown as MockInstance;

interface FakeClients {
  supabaseS3: { send: MockInstance };
  minioS3: { send: MockInstance };
}

function makeClients(): FakeClients {
  return {
    supabaseS3: { send: vi.fn().mockResolvedValue({}) },
    minioS3: { send: vi.fn().mockResolvedValue({}) },
  };
}

function makeConfig(artifactBackend: 'minio' | 'supabase'): unknown {
  return {
    artifactBackend,
    supabase: { bucket: 'runner-artifacts', presignedUrlExpires: 3600 },
    minio: { bucket: 'md-local-artifacts' },
  };
}

async function* oneChunk(text: string): AsyncGenerator<Buffer> {
  yield Buffer.from(text, 'utf8');
}

beforeEach(() => {
  getSignedUrlMock.mockClear();
});

describe('getArtifactStream routes through the ACTIVE artifact backend', () => {
  it('streams from MinIO when ARTIFACT_BACKEND=minio, without presigning', async () => {
    const { supabaseS3, minioS3 } = makeClients();
    minioS3.send.mockResolvedValue({ Body: oneChunk('zip-bytes'), ContentLength: 9 });
    const svc = new StorageService(supabaseS3 as never, minioS3 as never, makeConfig('minio') as never);

    const { body, contentLength } = await svc.getArtifactStream('u1/p1/g1.zip');

    const chunks: Buffer[] = [];
    for await (const chunk of body) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
    }
    expect(Buffer.concat(chunks).toString('utf8')).toBe('zip-bytes');
    expect(contentLength).toBe(9);

    expect(minioS3.send).toHaveBeenCalledWith(expect.any(GetObjectCommand));
    expect(supabaseS3.send).not.toHaveBeenCalled();
    // The whole point of streaming instead of presigning: no presigned URL
    // was ever minted for this MinIO read.
    expect(getSignedUrlMock).not.toHaveBeenCalled();
  });

  it('streams from Supabase when ARTIFACT_BACKEND=supabase', async () => {
    const { supabaseS3, minioS3 } = makeClients();
    supabaseS3.send.mockResolvedValue({ Body: oneChunk('zip-bytes'), ContentLength: 9 });
    const svc = new StorageService(supabaseS3 as never, minioS3 as never, makeConfig('supabase') as never);

    const { body } = await svc.getArtifactStream('u1/p1/g1.zip');

    const chunks: Buffer[] = [];
    for await (const chunk of body) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
    }
    expect(Buffer.concat(chunks).toString('utf8')).toBe('zip-bytes');
    expect(minioS3.send).not.toHaveBeenCalled();
  });

  it('throws a clear error on an empty body instead of returning garbage', async () => {
    const { supabaseS3, minioS3 } = makeClients();
    minioS3.send.mockResolvedValue({ Body: undefined });
    const svc = new StorageService(supabaseS3 as never, minioS3 as never, makeConfig('minio') as never);

    await expect(svc.getArtifactStream('missing-key')).rejects.toThrow(/Empty body/);
  });

  it('reports a null contentLength when the store does not report one', async () => {
    const { supabaseS3, minioS3 } = makeClients();
    minioS3.send.mockResolvedValue({ Body: oneChunk('x') });
    const svc = new StorageService(supabaseS3 as never, minioS3 as never, makeConfig('minio') as never);

    const { contentLength } = await svc.getArtifactStream('u1/p1/g1.zip');
    expect(contentLength).toBeNull();
  });
});

describe('getPresignedDownloadUrl is unchanged (still used for the Supabase/prod path)', () => {
  it('presigns against the active backend client and bucket', async () => {
    const { supabaseS3, minioS3 } = makeClients();
    const svc = new StorageService(supabaseS3 as never, minioS3 as never, makeConfig('supabase') as never);

    const url = await svc.getPresignedDownloadUrl('u1/p1/g1.zip');

    expect(url).toBe('https://signed.example/zip');
    expect(getSignedUrlMock).toHaveBeenCalledWith(supabaseS3, expect.any(GetObjectCommand), expect.anything());
  });
});
