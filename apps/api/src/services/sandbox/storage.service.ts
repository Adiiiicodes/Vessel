// Storage service — handles MinIO downloads and Supabase S3 uploads
// Source: MinIO (Anton-uploaded zips), Destination: Supabase S3 (long-term artifacts)

import {
  S3Client,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadBucketCommand,
  CreateBucketCommand,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createWriteStream, createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { pipeline as streamPipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import type { AppConfig } from '../../config/index.js';
import type { ArtifactRef } from './sandbox.types.js';

export class StorageService {
  constructor(
    private readonly supabaseS3: S3Client,
    private readonly minioS3: S3Client,
    private readonly config: AppConfig,
  ) {}

  /**
   * The S3 client that holds generated-app zip artifacts. `ARTIFACT_BACKEND`
   * selects it: 'supabase' (prod) or 'minio' (local dev, where Supabase S3 is
   * unreachable). Upload + presigned download + delete + read all route through
   * this so the two directions never disagree on where the zip lives.
   */
  private get artifactClient(): S3Client {
    return this.config.artifactBackend === 'minio' ? this.minioS3 : this.supabaseS3;
  }

  private get artifactBucket(): string {
    return this.config.artifactBackend === 'minio' ? this.config.minio.bucket : this.config.supabase.bucket;
  }

  /**
   * Best-effort: create the artifact bucket if it's missing. MinIO starts with no
   * buckets, so the first local upload would 404 (NoSuchBucket) without this.
   * A HeadBucket that succeeds is a no-op; any error is treated as "create it".
   */
  private async ensureArtifactBucket(): Promise<void> {
    const Bucket = this.artifactBucket;
    try {
      await this.artifactClient.send(new HeadBucketCommand({ Bucket }));
      return;
    } catch {
      /* not present (or no head perm) → try to create */
    }
    try {
      await this.artifactClient.send(new CreateBucketCommand({ Bucket }));
    } catch {
      /* raced with another worker, or already exists → ignore */
    }
  }

  /**
   * Fix #2: Stream a zip from MinIO directly to a local file — no Buffer in RAM.
   * Caller provides the destination file path (inside a tmp dir).
   */
  async downloadFromMinioToFile(bucket: string, key: string, destPath: string): Promise<void> {
    const response = await this.minioS3.send(
      new GetObjectCommand({ Bucket: bucket, Key: key }),
    );

    if (!response.Body) {
      throw new Error(`Empty body returned from MinIO for key: ${key}`);
    }

    await streamPipeline(response.Body as Readable, createWriteStream(destPath));
  }

  /**
   * Fix #2: Upload a zip from a local file path to Supabase S3 using a read stream.
   * Avoids holding the zip Buffer in memory during upload.
   */
  async uploadToSupabase(
    projectId: string,
    userId: string,
    generationId: string,
    zipFilePath: string,
  ): Promise<ArtifactRef> {
    const key = `${userId}/${projectId}/${generationId}.zip`;
    const { size: sizeBytes } = await stat(zipFilePath);

    const upload = new Upload({
      client: this.supabaseS3,
      params: {
        Bucket: this.config.supabase.bucket,
        Key: key,
        Body: createReadStream(zipFilePath),
        ContentType: 'application/zip',
      },
    });

    await upload.done();

    return {
      zipKey: key,
      projectId,
      userId,
      generationId,
      sizeBytes,
      uploadedAt: new Date(),
    };
  }

  /**
   * Upload a zip Buffer directly to Supabase S3 — used by the SSH pipeline
   * where the zip is created inside the container and downloaded as a Buffer.
   */
  async uploadZipBufferToSupabase(
    projectId: string,
    userId: string,
    generationId: string,
    zipBuffer: Buffer,
  ): Promise<ArtifactRef> {
    const key = `${userId}/${projectId}/${generationId}.zip`;

    // Routes to Supabase (prod) or MinIO (local) per ARTIFACT_BACKEND. Name kept
    // for existing callers; it now writes to whichever artifact store is active.
    await this.ensureArtifactBucket();
    const upload = new Upload({
      client: this.artifactClient,
      params: {
        Bucket: this.artifactBucket,
        Key: key,
        Body: zipBuffer,
        ContentType: 'application/zip',
      },
    });

    await upload.done();

    return {
      zipKey: key,
      projectId,
      userId,
      generationId,
      sizeBytes: zipBuffer.length,
      uploadedAt: new Date(),
    };
  }

  /**
   * Upload a small binary asset (Figma reference PNG / exported SVG / image
   * fill, or a generation attachment) to the ACTIVE artifact backend and
   * return OUR re-hosted URL for it. Used by the Figma ingestion path — raw
   * Figma S3 URLs expire in 14-30 days, so every asset referenced from
   * figma-context.json must be re-hosted here first — and by the attachment
   * upload route. Key convention: figma/<userId>/<projectId>/<...>.svg|png or
   * attachments/<userId>/<...>. Serving follows the repo's presigned-GET
   * pattern (same as zip artifacts).
   *
   * FIX-5: this used to be hardcoded to Supabase S3 regardless of
   * `ARTIFACT_BACKEND` — the only two methods on this service that were, every
   * other one already routes through `artifactClient`/`artifactBucket`. In an
   * environment running `ARTIFACT_BACKEND=minio` with no reachable Supabase
   * project (e.g. a dead/deleted one), every attachment upload 500'd with
   * `getaddrinfo ENOTFOUND ...supabase.co`. Assets and zips share the exact
   * same bucket-selection rule, so no separate bucket constant is needed here.
   *
   * `expiresInSeconds` overrides the default presign TTL (~1h): figma asset
   * URLs are baked into figma-context.json which outlives an hour, so the
   * ingestion path passes a much longer expiry (SigV4 max is 7 days).
   */
  async uploadAssetBuffer(
    key: string,
    buffer: Buffer,
    contentType: string,
    expiresInSeconds?: number,
  ): Promise<{ key: string; url: string }> {
    // MinIO starts with no buckets — mirrors uploadZipBufferToSupabase. A no-op
    // against Supabase (the bucket already exists there).
    await this.ensureArtifactBucket();
    const upload = new Upload({
      client: this.artifactClient,
      params: {
        Bucket: this.artifactBucket,
        Key: key,
        Body: buffer,
        ContentType: contentType,
      },
    });
    await upload.done();

    const url = await getSignedUrl(
      this.artifactClient,
      new GetObjectCommand({ Bucket: this.artifactBucket, Key: key }),
      { expiresIn: expiresInSeconds ?? this.config.supabase.presignedUrlExpires },
    );
    return { key, url };
  }

  /**
   * Download an asset straight into a Buffer from the ACTIVE artifact backend.
   * Counterpart to `uploadAssetBuffer` — used by the generation-attachment
   * staging path to re-read an uploaded image so it can be tar'd into a
   * running container (dockerode putArchive, same as the Figma asset-staging
   * pattern). See FIX-5 on `uploadAssetBuffer`: this was Supabase-hardcoded too.
   */
  async downloadAssetBuffer(key: string): Promise<Buffer> {
    const response = await this.artifactClient.send(
      new GetObjectCommand({ Bucket: this.artifactBucket, Key: key }),
    );
    if (!response.Body) {
      throw new Error(`Empty body returned from artifact store for key: ${key}`);
    }
    const chunks: Buffer[] = [];
    for await (const chunk of response.Body as Readable) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
    }
    return Buffer.concat(chunks);
  }

  /**
   * Generate a presigned download URL for an artifact from the active backend.
   * For MinIO the URL points at MINIO_ENDPOINT (localhost:9000), reachable from
   * the browser locally — but NOT from a real user's browser in prod, so
   * callers must only hand this to the browser when `artifactBackend ===
   * 'supabase'`. When running on MinIO, use `getArtifactStream` instead and
   * pipe the bytes through an authenticated API route (see BUG A / the
   * `/sandbox/download/:projectId` route, which mirrors the APK download route).
   */
  async getPresignedDownloadUrl(zipKey: string): Promise<string> {
    return getSignedUrl(
      this.artifactClient,
      new GetObjectCommand({ Bucket: this.artifactBucket, Key: zipKey }),
      { expiresIn: this.config.supabase.presignedUrlExpires },
    );
  }

  /**
   * Open a streaming GET for an artifact zip from the active backend. The
   * route pipes this straight to the client over the authenticated API, so
   * the browser never has to reach the object store itself — the same
   * pattern as `ApkStorage.getApkStream`. Needed because a MinIO presigned
   * URL (`getPresignedDownloadUrl`) embeds MINIO_ENDPOINT (a loopback
   * address) and connection-refuses from any browser that isn't on the
   * backend host.
   */
  async getArtifactStream(
    zipKey: string,
  ): Promise<{ body: Readable; contentLength: number | null }> {
    const res = await this.artifactClient.send(
      new GetObjectCommand({ Bucket: this.artifactBucket, Key: zipKey }),
    );
    if (!res.Body) throw new Error(`Empty body for artifact key: ${zipKey}`);
    return {
      body: res.Body as Readable,
      contentLength: typeof res.ContentLength === 'number' ? res.ContentLength : null,
    };
  }

  /**
   * Read an artifact zip straight into a Buffer from the active backend. Used by
   * the lab Code tab (/lab/projects/:id/files) so it works regardless of store.
   */
  async readArtifactBuffer(zipKey: string): Promise<Buffer> {
    const response = await this.artifactClient.send(
      new GetObjectCommand({ Bucket: this.artifactBucket, Key: zipKey }),
    );
    if (!response.Body) throw new Error(`Empty body for artifact key: ${zipKey}`);
    const chunks: Buffer[] = [];
    for await (const chunk of response.Body as Readable) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
    }
    return Buffer.concat(chunks);
  }

  /**
   * Delete an artifact from the active backend.
   */
  async deleteArtifact(zipKey: string): Promise<void> {
    await this.artifactClient.send(
      new DeleteObjectCommand({ Bucket: this.artifactBucket, Key: zipKey }),
    );
  }
}
