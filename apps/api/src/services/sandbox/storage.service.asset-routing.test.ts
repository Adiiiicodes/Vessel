// FIX-5 — `uploadAssetBuffer` / `downloadAssetBuffer` used to be hardcoded to
// Supabase S3 regardless of `ARTIFACT_BACKEND`, while every other method on
// this service already routed through the active backend (`artifactClient` /
// `artifactBucket`). In an environment running `ARTIFACT_BACKEND=minio` with
// no reachable Supabase project, every attachment upload 500'd with
// `getaddrinfo ENOTFOUND ...supabase.co`. These tests pin: asset upload and
// download both follow the SAME active-backend selection the zip path
// (`uploadZipBufferToSupabase`) already uses, in both directions.

import { describe, it, expect, vi, beforeEach, type MockInstance } from 'vitest';
import { HeadBucketCommand } from '@aws-sdk/client-s3';

vi.mock('@aws-sdk/lib-storage', () => ({
  Upload: vi.fn().mockImplementation(() => ({ done: vi.fn().mockResolvedValue(undefined) })),
}));
vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: vi.fn().mockResolvedValue('https://signed.example/asset'),
}));

import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { StorageService } from './storage.service.js';

// Loosely typed on purpose: these are mocked constructors/functions whose real
// signatures (AWS SDK types) aren't the point of this test — routing is.
const uploadCtorMock = vi.mocked(Upload) as unknown as MockInstance;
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

/** First positional arg of the Upload constructor's most recent call. */
function lastUploadArgs(): { client: unknown; params: { Bucket: unknown; Key: unknown } } {
  const call = uploadCtorMock.mock.calls[uploadCtorMock.mock.calls.length - 1] as unknown[];
  return call[0] as { client: unknown; params: { Bucket: unknown; Key: unknown } };
}

async function* oneChunk(text: string): AsyncGenerator<Buffer> {
  yield Buffer.from(text, 'utf8');
}

beforeEach(() => {
  uploadCtorMock.mockClear();
  getSignedUrlMock.mockClear();
});

describe('uploadAssetBuffer routes through the ACTIVE artifact backend', () => {
  it('uses MinIO when ARTIFACT_BACKEND=minio', async () => {
    const { supabaseS3, minioS3 } = makeClients();
    const svc = new StorageService(supabaseS3 as never, minioS3 as never, makeConfig('minio') as never);

    const { url } = await svc.uploadAssetBuffer('attachments/u1/a.png', Buffer.from('x'), 'image/png');

    const args = lastUploadArgs();
    expect(args.client).toBe(minioS3);
    expect(args.params.Bucket).toBe('md-local-artifacts');
    expect(args.params.Key).toBe('attachments/u1/a.png');
    expect(getSignedUrlMock).toHaveBeenCalledWith(minioS3, expect.anything(), expect.anything());
    // Bucket-ensure (MinIO starts empty) hit the MinIO client, not Supabase.
    expect(minioS3.send).toHaveBeenCalledWith(expect.any(HeadBucketCommand));
    expect(supabaseS3.send).not.toHaveBeenCalled();
    expect(url).toBe('https://signed.example/asset');
  });

  it('uses Supabase when ARTIFACT_BACKEND=supabase', async () => {
    const { supabaseS3, minioS3 } = makeClients();
    const svc = new StorageService(supabaseS3 as never, minioS3 as never, makeConfig('supabase') as never);

    await svc.uploadAssetBuffer('attachments/u1/a.png', Buffer.from('x'), 'image/png');

    const args = lastUploadArgs();
    expect(args.client).toBe(supabaseS3);
    expect(args.params.Bucket).toBe('runner-artifacts');
    expect(args.params.Key).toBe('attachments/u1/a.png');
    expect(getSignedUrlMock).toHaveBeenCalledWith(supabaseS3, expect.anything(), expect.anything());
    expect(minioS3.send).not.toHaveBeenCalled();
  });

  it('preserves the caller-supplied key namespace unchanged (attachments/<userId>/...)', async () => {
    const { supabaseS3, minioS3 } = makeClients();
    const svc = new StorageService(supabaseS3 as never, minioS3 as never, makeConfig('minio') as never);
    const { key } = await svc.uploadAssetBuffer('attachments/u9/uuid.jpg', Buffer.from('x'), 'image/jpeg');
    expect(key).toBe('attachments/u9/uuid.jpg');
  });
});

describe('downloadAssetBuffer routes through the ACTIVE artifact backend', () => {
  it('reads from MinIO when ARTIFACT_BACKEND=minio', async () => {
    const { supabaseS3, minioS3 } = makeClients();
    minioS3.send.mockResolvedValue({ Body: oneChunk('hello') });
    const svc = new StorageService(supabaseS3 as never, minioS3 as never, makeConfig('minio') as never);

    const buf = await svc.downloadAssetBuffer('attachments/u1/a.png');

    expect(buf.toString('utf8')).toBe('hello');
    expect(supabaseS3.send).not.toHaveBeenCalled();
  });

  it('reads from Supabase when ARTIFACT_BACKEND=supabase', async () => {
    const { supabaseS3, minioS3 } = makeClients();
    supabaseS3.send.mockResolvedValue({ Body: oneChunk('hi') });
    const svc = new StorageService(supabaseS3 as never, minioS3 as never, makeConfig('supabase') as never);

    const buf = await svc.downloadAssetBuffer('attachments/u1/a.png');

    expect(buf.toString('utf8')).toBe('hi');
    expect(minioS3.send).not.toHaveBeenCalled();
  });

  it('throws a clear error on an empty body instead of returning garbage', async () => {
    const { supabaseS3, minioS3 } = makeClients();
    minioS3.send.mockResolvedValue({ Body: undefined });
    const svc = new StorageService(supabaseS3 as never, minioS3 as never, makeConfig('minio') as never);

    await expect(svc.downloadAssetBuffer('missing-key')).rejects.toThrow(/Empty body/);
  });
});
