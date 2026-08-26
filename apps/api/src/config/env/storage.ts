// storage/ — Object storage for build artifacts and user uploads.
//
// One slice of the environment schema. Composed into the whole in
// ./index.ts; nothing imports a slice directly.

import { Type } from '@sinclair/typebox';

export const storageEnvSchema = {
  // MinIO (source — where Anton uploads generated zips)
  MINIO_ENDPOINT: Type.String({ default: 'http://localhost:9000' }),
  MINIO_ACCESS_KEY: Type.String({ default: 'minioadmin' }),
  MINIO_SECRET_KEY: Type.String({ default: 'minioadmin' }),
  MINIO_BUCKET: Type.String({ default: 'generated-projects' }),
  // Which store holds generated-app zip artifacts (upload + presigned download).
  // 'supabase' (prod default) or 'minio' (local dev, where Supabase S3 is
  // unreachable). Presigned MinIO URLs point at MINIO_ENDPOINT (localhost:9000),
  // reachable from the browser locally.
  ARTIFACT_BACKEND: Type.Union([Type.Literal('supabase'), Type.Literal('minio')], { default: 'supabase' }),
  // Supabase S3 (destination — long-term artifact storage)
  SUPABASE_S3_ENDPOINT: Type.String(),
  SUPABASE_S3_REGION: Type.String({ default: 'us-east-1' }),
  SUPABASE_S3_ACCESS_KEY_ID: Type.String(),
  SUPABASE_S3_SECRET_ACCESS_KEY: Type.String(),
  SUPABASE_BUCKET: Type.String({ default: 'runner-artifacts' }),
  PRESIGNED_URL_EXPIRES: Type.String({ default: '3600' }),
};
