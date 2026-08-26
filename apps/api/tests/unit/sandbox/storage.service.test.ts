import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Readable } from 'node:stream';
import type { S3Client } from '@aws-sdk/client-s3';
import type { AppConfig } from '../../../src/config/app.config.js';

// ── Module mocks ──────────────────────────────────────────────────────────────
// All mocks are declared in a single vi.hoisted() block so they can safely
// reference each other (MockUpload.done references mockDone).

const {
  mockDone,
  MockUpload,
  mockGetSignedUrl,
  mockStat,
  mockStreamPipeline,
  mockCreateWriteStream,
  mockCreateReadStream,
} = vi.hoisted(() => {
  const mockDone = vi.fn().mockResolvedValue({});
  // MockUpload must come AFTER mockDone so the closure captures it correctly
  const MockUpload = vi.fn().mockImplementation(() => ({ done: mockDone }));
  const mockGetSignedUrl = vi.fn();
  const mockStat = vi.fn().mockResolvedValue({ size: 1024 });
  const mockStreamPipeline = vi.fn().mockResolvedValue(undefined);
  const mockCreateWriteStream = vi.fn().mockReturnValue({ write: vi.fn(), end: vi.fn() });
  // Do NOT call Readable.from() here — the 'node:stream' import is not yet
  // available when vi.hoisted() runs. Set a return value in beforeEach instead.
  const mockCreateReadStream = vi.fn();
  return {
    mockDone,
    MockUpload,
    mockGetSignedUrl,
    mockStat,
    mockStreamPipeline,
    mockCreateWriteStream,
    mockCreateReadStream,
  };
});

vi.mock('@aws-sdk/lib-storage', () => ({ Upload: MockUpload }));
vi.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: mockGetSignedUrl }));
vi.mock('node:fs/promises', () => ({ stat: mockStat }));
vi.mock('node:stream/promises', () => ({ pipeline: mockStreamPipeline }));
vi.mock('node:fs', () => ({
  createWriteStream: mockCreateWriteStream,
  createReadStream: mockCreateReadStream,
}));

// Import after mocks are set up
import { StorageService } from '../../../src/services/sandbox/storage.service.js';

// ── Helpers ────────────────────────────────────────────────────────────────────

function makeConfig(overrides?: Partial<AppConfig['supabase']>): AppConfig {
  return {
    supabase: {
      bucket: 'runner-artifacts',
      presignedUrlExpires: 3600,
      s3Endpoint: 'https://test.supabase.co/storage/v1/s3',
      s3Region: 'us-east-1',
      s3AccessKeyId: 'test-key',
      s3SecretAccessKey: 'test-secret',
      ...overrides,
    },
    minio: { endpoint: 'http://localhost:9000', accessKey: 'key', secretKey: 'secret', bucket: 'generated-projects' },
  } as AppConfig;
}

function makeReadable(content: string): Readable {
  return Readable.from([Buffer.from(content)]);
}

// ── Tests ──────────────────────────────────────────────────────────────────────

describe('StorageService', () => {
  let supabaseSend: ReturnType<typeof vi.fn>;
  let minioSend: ReturnType<typeof vi.fn>;
  let supabaseS3: S3Client;
  let minioS3: S3Client;
  let service: StorageService;

  beforeEach(() => {
    supabaseSend = vi.fn();
    minioSend = vi.fn();
    supabaseS3 = { send: supabaseSend } as unknown as S3Client;
    minioS3 = { send: minioSend } as unknown as S3Client;
    service = new StorageService(supabaseS3, minioS3, makeConfig());
    vi.clearAllMocks();
    // Restore defaults after clearAllMocks — Readable.from() is safe here
    mockDone.mockResolvedValue({});
    mockStat.mockResolvedValue({ size: 1024 });
    mockStreamPipeline.mockResolvedValue(undefined);
    mockCreateWriteStream.mockReturnValue({ write: vi.fn(), end: vi.fn() });
    mockCreateReadStream.mockReturnValue(Readable.from(['stream-content']));
  });

  // ── downloadFromMinioToFile ──────────────────────────────────────────────────

  describe('downloadFromMinioToFile', () => {
    it('streams response body to dest file', async () => {
      minioSend.mockResolvedValue({ Body: makeReadable('zip-bytes') });

      await service.downloadFromMinioToFile('my-bucket', 'path/to/file.zip', '/tmp/project.zip');

      expect(mockStreamPipeline).toHaveBeenCalledTimes(1);
      expect(mockCreateWriteStream).toHaveBeenCalledWith('/tmp/project.zip');
    });

    it('passes correct Bucket and Key to GetObjectCommand', async () => {
      minioSend.mockResolvedValue({ Body: makeReadable('') });

      await service.downloadFromMinioToFile('the-bucket', 'the/key.zip', '/tmp/out.zip');

      const cmd = minioSend.mock.calls[0]?.[0] as { input: { Bucket: string; Key: string } };
      expect(cmd.input.Bucket).toBe('the-bucket');
      expect(cmd.input.Key).toBe('the/key.zip');
    });

    it('throws when Body is missing', async () => {
      minioSend.mockResolvedValue({ Body: undefined });

      await expect(
        service.downloadFromMinioToFile('bucket', 'key.zip', '/tmp/out.zip'),
      ).rejects.toThrow('Empty body returned from MinIO');
    });

    it('bubbles up S3 send errors', async () => {
      minioSend.mockRejectedValue(new Error('NoSuchKey'));

      await expect(
        service.downloadFromMinioToFile('bucket', 'missing.zip', '/tmp/out.zip'),
      ).rejects.toThrow('NoSuchKey');
    });
  });

  // ── uploadToSupabase ─────────────────────────────────────────────────────────

  describe('uploadToSupabase', () => {
    it('returns ArtifactRef with correct key format', async () => {
      mockStat.mockResolvedValue({ size: 2048 });

      const ref = await service.uploadToSupabase('proj-1', 'user-1', 'gen-1', '/tmp/project.zip');

      expect(ref.zipKey).toBe('user-1/proj-1/gen-1.zip');
      expect(ref.projectId).toBe('proj-1');
      expect(ref.userId).toBe('user-1');
      expect(ref.generationId).toBe('gen-1');
      expect(ref.sizeBytes).toBe(2048);
      expect(ref.uploadedAt).toBeInstanceOf(Date);
    });

    it('calls Upload with correct params', async () => {
      await service.uploadToSupabase('proj', 'user', 'gen', '/tmp/file.zip');

      const uploadCall = MockUpload.mock.calls[0]?.[0] as {
        client: S3Client;
        params: { Bucket: string; Key: string; ContentType: string };
      };
      expect(uploadCall.client).toBe(supabaseS3);
      expect(uploadCall.params.Bucket).toBe('runner-artifacts');
      expect(uploadCall.params.Key).toBe('user/proj/gen.zip');
      expect(uploadCall.params.ContentType).toBe('application/zip');
    });

    it('bubbles up Upload errors', async () => {
      mockDone.mockRejectedValue(new Error('UploadFailed'));

      await expect(
        service.uploadToSupabase('p', 'u', 'g', '/tmp/file.zip'),
      ).rejects.toThrow('UploadFailed');
    });
  });

  // ── getPresignedDownloadUrl ──────────────────────────────────────────────────

  describe('getPresignedDownloadUrl', () => {
    it('returns the signed URL from getSignedUrl', async () => {
      mockGetSignedUrl.mockResolvedValue('https://signed.url/file.zip?token=abc');

      const url = await service.getPresignedDownloadUrl('user/proj/gen.zip');

      expect(url).toBe('https://signed.url/file.zip?token=abc');
    });

    it('passes the supabaseS3 client to getSignedUrl', async () => {
      mockGetSignedUrl.mockResolvedValue('https://signed.url');

      await service.getPresignedDownloadUrl('some/key.zip');

      expect(mockGetSignedUrl).toHaveBeenCalledWith(
        supabaseS3,
        expect.anything(),
        expect.objectContaining({ expiresIn: 3600 }),
      );
    });

    it('uses presignedUrlExpires from config', async () => {
      const customConfig = makeConfig({ presignedUrlExpires: 7200 });
      const customService = new StorageService(supabaseS3, minioS3, customConfig);
      mockGetSignedUrl.mockResolvedValue('https://x.com');

      await customService.getPresignedDownloadUrl('key.zip');

      expect(mockGetSignedUrl).toHaveBeenCalledWith(
        supabaseS3,
        expect.anything(),
        expect.objectContaining({ expiresIn: 7200 }),
      );
    });
  });

  // ── deleteArtifact ───────────────────────────────────────────────────────────

  describe('deleteArtifact', () => {
    it('sends a DeleteObjectCommand to supabaseS3', async () => {
      supabaseSend.mockResolvedValue({});

      await service.deleteArtifact('user/proj/gen.zip');

      expect(supabaseSend).toHaveBeenCalledTimes(1);
      const cmd = supabaseSend.mock.calls[0]?.[0] as { input: { Bucket: string; Key: string } };
      expect(cmd.input.Bucket).toBe('runner-artifacts');
      expect(cmd.input.Key).toBe('user/proj/gen.zip');
    });

    it('bubbles up delete errors', async () => {
      supabaseSend.mockRejectedValue(new Error('AccessDenied'));

      await expect(service.deleteArtifact('key.zip')).rejects.toThrow('AccessDenied');
    });
  });
});
