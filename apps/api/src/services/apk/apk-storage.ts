// APK object-store adapter.
//
// Mirrors the conventions in sandbox/storage.service.ts (which we deliberately
// do NOT edit): the two directions — upload the finished .apk and presign a
// download URL — both route through the ACTIVE backend selected by
// `config.artifactBackend` ('minio' locally, 'supabase' in prod), so the object
// we write is the object we later sign. It reuses the SAME two S3Client
// instances the app already decorates (`app.s3` / `app.minioS3`), so there is no
// endpoint/credential drift versus StorageService.
//
// This small adapter exists rather than calling into StorageService because it
// needs a streaming GET (getApkStream) with its own content-length, not a
// Buffer — a different return shape than StorageService's asset/zip readers.
// Presign is duplicated (a 3-line getSignedUrl) so the service depends on
// nothing outside its own directory.

import {
  S3Client,
  GetObjectCommand,
  HeadBucketCommand,
  CreateBucketCommand,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import type { Readable } from 'node:stream';
import type { AppConfig } from '../../config/index.js';

/** application/vnd.android.package-archive — the canonical APK MIME type. */
const APK_CONTENT_TYPE = 'application/vnd.android.package-archive';

export class ApkStorage {
  constructor(
    private readonly supabaseS3: S3Client,
    private readonly minioS3: S3Client,
    private readonly config: AppConfig,
  ) {}

  /** Active artifact client — MinIO locally, Supabase in prod (ARTIFACT_BACKEND). */
  private get client(): S3Client {
    return this.config.artifactBackend === 'minio' ? this.minioS3 : this.supabaseS3;
  }

  private get bucket(): string {
    return this.config.artifactBackend === 'minio'
      ? this.config.minio.bucket
      : this.config.supabase.bucket;
  }

  /**
   * Create the artifact bucket if missing. MinIO starts empty, so the first
   * local upload would 404 (NoSuchBucket) without this. HeadBucket success is a
   * no-op; any error is treated as "create it"; a raced create is ignored.
   */
  private async ensureBucket(): Promise<void> {
    const Bucket = this.bucket;
    try {
      await this.client.send(new HeadBucketCommand({ Bucket }));
      return;
    } catch {
      /* not present (or no head perm) → try to create */
    }
    try {
      await this.client.send(new CreateBucketCommand({ Bucket }));
    } catch {
      /* raced with another worker, or already exists → ignore */
    }
  }

  /**
   * Upload a finished build artifact to the active backend under `key`. Returns
   * the byte size so the caller can persist it on the build row.
   *
   * `contentType` defaults to the .apk type; the store-publishing lane passes the
   * .aab type instead, since it uploads App Bundles rather than APKs.
   */
  async uploadApkBuffer(
    key: string,
    apk: Buffer,
    contentType: string = APK_CONTENT_TYPE,
  ): Promise<{ key: string; sizeBytes: number }> {
    await this.ensureBucket();
    const upload = new Upload({
      client: this.client,
      params: {
        Bucket: this.bucket,
        Key: key,
        Body: apk,
        ContentType: contentType,
      },
    });
    await upload.done();
    return { key, sizeBytes: apk.length };
  }

  /**
   * Open a streaming GET for a stored .apk from the active backend. The route
   * pipes this straight to the client over the authenticated API, so the browser
   * never has to reach the object store itself. A presigned MinIO URL is NOT
   * usable here: it embeds MINIO_ENDPOINT (a loopback address), so it 404s /
   * connection-refuses from any browser that isn't on the backend host.
   */
  async getApkStream(key: string): Promise<{ body: Readable; contentLength: number | null }> {
    const res = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
    );
    if (!res.Body) throw new Error(`Empty body for apk key: ${key}`);
    return {
      body: res.Body as Readable,
      contentLength: typeof res.ContentLength === 'number' ? res.ContentLength : null,
    };
  }
}
