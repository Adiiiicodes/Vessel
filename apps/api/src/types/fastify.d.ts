// Fastify type augmentation for decorators (practice #24)
// Extends FastifyInstance and FastifyRequest with custom properties
// e.g., fastify.db, fastify.redis, fastify.config, request.userId

import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import type { AppConfig } from '../config/index.js';
import type { UserId } from '@vessel/shared';
import type { S3Client } from '@aws-sdk/client-s3';
import type Dockerode from 'dockerode';
import type { ContainerService, WarmContainerPool } from '../services/sandbox/container.service.js';
import type { StorageService } from '../services/sandbox/storage.service.js';
import type { FilesService } from '../services/sandbox/files.service.js';
import type { SandboxPipelineService } from '../services/sandbox/pipeline.service.js';
import type { AntonClientFactory } from '../services/sandbox/anton.client.js';
import type { ResumeService } from '../services/sandbox/resume.service.js';
import type { ReadinessService } from '../services/sandbox/readiness.service.js';
import type { PreviewRegistry } from '../services/preview/preview.registry.js';
import type { PreviewProxyServer } from '../services/preview/preview-proxy.server.js';
import type { PartialGenService } from '../services/generation/partial-gen.service.js';
import type { AttachmentService } from '../services/generation/attachment.service.js';
import type { PlanFeatureFlag, PlanFeatureService } from '../services/billing/plan-features.js';

declare module 'fastify' {
  export interface FastifyInstance {
    /** PostgreSQL connection pool */
    db: Pool;
    /** Redis client */
    redis: Redis;
    /** Application configuration */
    config: AppConfig;
    /** Check if request requires authentication */
    authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    /** Supabase S3 client */
    s3: S3Client;
    /** MinIO client (source) */
    minioS3: S3Client;
    /** Docker client */
    docker: Dockerode;
    /** Container lifecycle service */
    containerService: ContainerService;
    /** Read-only file access service for sandbox containers */
    filesService: FilesService;
    /** Warm container pool — pre-built containers ready for provisioning */
    warmPool: WarmContainerPool;
    /** Storage service for S3/MinIO operations */
    storageService: StorageService;
    /** Sandbox pipeline orchestrator */
    sandboxPipeline: SandboxPipelineService;
    /** Per-container Anton HTTP client factory (B3) */
    antonClientFactory: AntonClientFactory;
    /** Advisory-locked resume state machine (B4) */
    resumeService: ResumeService;
    /** Anton /health poll + Redis-cached snapshot (B5) */
    readinessService: ReadinessService;
    /** DAX Expo preview target registry (Redis-backed). */
    previewRegistry: PreviewRegistry;
    /** Dedicated reverse-proxy server fronting Expo dev servers. Started in server.ts. */
    previewProxyServer: PreviewProxyServer;
    /** Partial App Generation session orchestrator */
    partialGenService: PartialGenService;
    /** Image attachment upload/resolve/staging service (BACKEND.md entry 8) */
    attachmentService: AttachmentService;
    /** The caller's plan flags + tier, cached briefly (plugins/plan-feature.ts) */
    planFeatures: PlanFeatureService;
    /** preHandler factory: 403 PLAN_FEATURE_REQUIRED unless the plan has `flag` */
    requirePlanFeature: (
      flag: PlanFeatureFlag,
    ) => (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }

  export interface FastifyRequest {
    /** Authenticated user ID (set by auth plugin) */
    userId?: UserId;
    /** JWT token ID for token revocation */
    jti?: string;
  }
}
