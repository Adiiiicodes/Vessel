// Supabase S3 + MinIO plugin — creates two S3Client instances
// supabaseS3: long-term artifact storage
// minioS3: source for generated zips from Anton

import fp from 'fastify-plugin';
import { S3Client, CreateBucketCommand } from '@aws-sdk/client-s3';
import type { FastifyInstance } from 'fastify';
import { config } from '../config/index.js';

async function supabasePlugin(fastify: FastifyInstance): Promise<void> {
  // Supabase S3 — long-term artifact storage
  const supabaseS3 = new S3Client({
    endpoint: config.supabase.s3Endpoint,
    region: config.supabase.s3Region,
    credentials: {
      accessKeyId: config.supabase.s3AccessKeyId,
      secretAccessKey: config.supabase.s3SecretAccessKey,
    },
    forcePathStyle: true,
  });

  // MinIO — source where Anton uploads generated zips
  const minioS3 = new S3Client({
    endpoint: config.minio.endpoint,
    region: 'us-east-1',
    credentials: {
      accessKeyId: config.minio.accessKey,
      secretAccessKey: config.minio.secretKey,
    },
    forcePathStyle: true,
  });

  // Auto-create Supabase bucket if it doesn't exist
  try {
    await supabaseS3.send(new CreateBucketCommand({ Bucket: config.supabase.bucket }));
    fastify.log.info({ bucket: config.supabase.bucket }, 'Supabase S3 bucket created');
  } catch (err: unknown) {
    // Bucket-already-exists codes are expected on every non-first boot
    const code =
      err !== null && typeof err === 'object'
        ? (('Code' in err && typeof (err as Record<string, unknown>).Code === 'string')
            ? (err as { Code: string }).Code
            : ('name' in err && typeof (err as Record<string, unknown>).name === 'string')
              ? (err as { name: string }).name
              : undefined)
        : undefined;
    if (code !== 'BucketAlreadyOwnedByYou' && code !== 'BucketAlreadyExists') {
      fastify.log.warn({ err, bucket: config.supabase.bucket }, 'Could not create Supabase S3 bucket');
    }
  }

  fastify.decorate('s3', supabaseS3);
  fastify.decorate('minioS3', minioS3);

  fastify.log.info('Supabase S3 and MinIO clients initialized');
}

export default fp(supabasePlugin, {
  name: 'supabase',
  dependencies: [],
});
