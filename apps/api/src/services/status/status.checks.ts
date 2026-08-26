// Status check registry — one entry per row on the status page.
// Infra checks probe the decorated clients directly (db/redis/docker/s3).
// Integration checks use cheap outbound HTTP reachability probes: any HTTP
// response (even 4xx) means the third party is up. They never carry auth, so
// they cost nothing and can't burn provider rate limits.

import { HeadBucketCommand, type S3Client } from '@aws-sdk/client-s3';
import type { FastifyInstance } from 'fastify';
import { config } from '../../config/index.js';
import type { ComponentStatus, StatusGroup } from './types/status.dto.js';

/** Per-probe network timeout — the StatusService wraps every run() with a
 *  slightly longer hard deadline as a backstop. */
const PROBE_TIMEOUT_MS = 2500;

export interface ProbeOutcome {
  status: ComponentStatus;
  detail?: string;
}

export interface CheckDef {
  key: string;
  label: string;
  group: StatusGroup;
  critical: boolean;
  run: (fastify: FastifyInstance) => Promise<ProbeOutcome>;
}

// --- low-level probes ------------------------------------------------------

/** HTTP reachability — any response (incl. 4xx/5xx/405) means the host is up. */
async function probeHttp(url: string): Promise<boolean> {
  for (const method of ['HEAD', 'GET'] as const) {
    try {
      await fetch(url, {
        method,
        redirect: 'manual',
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      return true;
    } catch {
      // HEAD may be rejected at the edge; fall through and retry with GET.
    }
  }
  return false;
}

async function headBucket(client: S3Client, bucket: string): Promise<boolean> {
  try {
    await client.send(new HeadBucketCommand({ Bucket: bucket }));
    return true;
  } catch {
    return false;
  }
}

/** Reachability → ProbeOutcome helper for simple single-host integrations. */
async function reach(url: string, detail: string): Promise<ProbeOutcome> {
  const ok = await probeHttp(url);
  return ok
    ? { status: 'operational', detail }
    : { status: 'degraded', detail: `${detail} unreachable` };
}

// --- infrastructure (critical) ---------------------------------------------

const infraChecks: CheckDef[] = [
  {
    key: 'api',
    label: 'API',
    group: 'infra',
    critical: true,
    // If this handler runs, the process is serving traffic.
    run: async () => ({ status: 'operational' }),
  },
  {
    key: 'database',
    label: 'Database',
    group: 'infra',
    critical: true,
    run: async (f) => {
      await f.db.query('SELECT 1');
      return { status: 'operational' };
    },
  },
  {
    key: 'redis',
    label: 'Cache (Redis)',
    group: 'infra',
    critical: true,
    run: async (f) => {
      await f.redis.ping();
      return { status: 'operational' };
    },
  },
  {
    key: 'preview_engine',
    label: 'Preview Engine',
    group: 'infra',
    critical: true,
    run: async (f) => {
      await f.docker.ping();
      return { status: 'operational', detail: 'Docker / live preview' };
    },
  },
  {
    key: 'object_storage',
    label: 'Object Storage',
    group: 'infra',
    critical: true,
    run: async (f) => {
      const [artifacts, source] = await Promise.all([
        headBucket(f.s3, config.supabase.bucket),
        headBucket(f.minioS3, config.minio.bucket),
      ]);
      if (artifacts && source) return { status: 'operational', detail: 'File & asset storage' };
      if (!artifacts && !source) return { status: 'major_outage', detail: 'storage unreachable' };
      return {
        status: 'degraded',
        detail: artifacts ? 'source store unreachable' : 'artifact store unreachable',
      };
    },
  },
];

// --- external integrations (non-critical) ----------------------------------

const integrationChecks: CheckDef[] = [
  {
    key: 'generation',
    label: 'Generation Engine',
    group: 'integrations',
    critical: false,
    run: async () => reach(config.anton.url || 'https://openrouter.ai', 'AI / LLM pipeline'),
  },
  {
    key: 'source_control',
    label: 'Source Control',
    group: 'integrations',
    critical: false,
    run: async () => reach('https://github.com', 'GitHub App'),
  },
  {
    key: 'deployments',
    label: 'Deployments',
    group: 'integrations',
    critical: false,
    run: async () => reach('https://vercel.com', 'Vercel'),
  },
  {
    key: 'design_import',
    label: 'Design Import',
    group: 'integrations',
    critical: false,
    run: async () => reach('https://www.figma.com', 'Figma'),
  },
  {
    key: 'auth_providers',
    label: 'Auth Providers',
    group: 'integrations',
    critical: false,
    run: async () => reach('https://accounts.google.com', 'Google OAuth'),
  },
  {
    key: 'payments',
    label: 'Payments',
    group: 'integrations',
    critical: false,
    run: async () => {
      const dodoHost = config.billing.dodo.environment === 'test_mode'
        ? 'test.dodopayments.com'
        : 'live.dodopayments.com';
      const [dodo, razorpay] = await Promise.all([
        probeHttp(`https://${dodoHost}`),
        probeHttp('https://api.razorpay.com'),
      ]);
      if (dodo && razorpay) return { status: 'operational', detail: 'Razorpay / Dodo' };
      if (!dodo && !razorpay) return { status: 'degraded', detail: 'payment gateways unreachable' };
      return { status: 'degraded', detail: dodo ? 'Razorpay unreachable' : 'Dodo unreachable' };
    },
  },
];

/** Full ordered registry — infra rows first, then integrations. */
export function getChecks(): CheckDef[] {
  return [...infraChecks, ...integrationChecks];
}
