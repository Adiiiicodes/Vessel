// Vercel service — orchestrates OAuth, project creation, and deployment

import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import type { FastifyBaseLogger } from 'fastify';
import type { S3Client } from '@aws-sdk/client-s3';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import AdmZip from 'adm-zip';
import type { AppConfig } from '../../config/index.js';
import { VercelRepository } from './vercel.repository.js';
import { VercelNotConnectedError, VercelApiError, VercelNoGitHubRepoError } from './utils/vercel-errors.js';
import type {
  VercelDeployment,
  VercelDeploymentResponse,
  VercelFramework,
  VercelOAuthTokenResponse,
  VercelProjectResponse,
  StatusResult,
  DeployResult,
} from './types/vercel.types.js';
import type { ContainerState } from '../sandbox/sandbox.types.js';

const VERCEL_API_BASE = 'https://api.vercel.com';

// ─── Crypto helpers (identical to github.service.ts) ─────────────────────────

function encryptToken(token: string, keyBase64: string): string {
  const key = Buffer.from(keyBase64, 'base64');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(token, 'utf-8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return iv.toString('hex') + ':' + authTag.toString('hex') + ':' + encrypted.toString('hex');
}

function decryptToken(encryptedData: string, keyBase64: string): string {
  const parts = encryptedData.split(':');
  const ivHex = parts[0] ?? '';
  const authTagHex = parts[1] ?? '';
  const dataHex = parts[2] ?? '';
  const key = Buffer.from(keyBase64, 'base64');
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');
  const encrypted = Buffer.from(dataHex, 'hex');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  return decipher.update(encrypted).toString('utf-8') + decipher.final('utf-8');
}

// ─── Vercel API fetch helper ──────────────────────────────────────────────────

async function vercelFetch<T>(
  url: string,
  options: { method?: string; body?: unknown },
  token: string,
  log: FastifyBaseLogger,
): Promise<T> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const fetchInit: RequestInit = {
    method: options.method ?? 'GET',
    headers,
  };
  if (options.body !== undefined) {
    fetchInit.body = JSON.stringify(options.body);
  }

  const response = await fetch(url, fetchInit);

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    log.warn({ status: response.status, url, body }, 'Vercel API error');
    throw new VercelApiError(`Vercel API error ${response.status} ${response.statusText}: ${body}`, response.status);
  }

  return response.json() as Promise<T>;
}

// ─── VercelService ────────────────────────────────────────────────────────────

export class VercelService {
  private readonly repo: VercelRepository;

  constructor(
    private readonly db: Pool,
    private readonly redis: Redis,
    private readonly config: AppConfig,
    private readonly log: FastifyBaseLogger,
    private readonly s3: S3Client,
  ) {
    this.repo = new VercelRepository(db);
  }

  // ── OAuth ─────────────────────────────────────────────────────────────────

  async initiateConnection(userId: string): Promise<string> {
    const state = randomBytes(32).toString('hex');
    await this.redis.setex(`vercel:oauth:state:${state}`, 600, userId);

    const params = new URLSearchParams({
      client_id: this.config.vercel.clientId,
      state,
    });
    return `https://vercel.com/oauth/authorize?${params.toString()}`;
  }

  async handleCallback(code: string, state: string): Promise<void> {
    const userId = await this.redis.get(`vercel:oauth:state:${state}`);
    if (!userId) {
      throw new VercelApiError('Invalid or expired OAuth state', 400);
    }
    await this.redis.del(`vercel:oauth:state:${state}`);

    // Exchange code for token
    const tokenParams = new URLSearchParams({
      client_id: this.config.vercel.clientId,
      client_secret: this.config.vercel.clientSecret,
      code,
      redirect_uri: this.config.vercel.callbackUrl,
    });

    const tokenResponse = await fetch(`${VERCEL_API_BASE}/v2/oauth/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: tokenParams.toString(),
    });

    if (!tokenResponse.ok) {
      const body = await tokenResponse.text().catch(() => '');
      throw new VercelApiError(`Token exchange failed: ${body}`, tokenResponse.status);
    }

    const tokenData = await tokenResponse.json() as VercelOAuthTokenResponse;

    // Fetch user profile
    const profileData = await vercelFetch<{ user: { uid: string; username: string; email: string } }>(
      `${VERCEL_API_BASE}/v2/user`,
      {},
      tokenData.access_token,
      this.log,
    );

    const encryptedToken = encryptToken(tokenData.access_token, this.config.vercel.tokenEncryptionKey);

    await this.repo.upsertInstallation({
      userId,
      vercelUserId: tokenData.user_id,
      vercelUsername: profileData.user.username,
      vercelEmail: profileData.user.email ?? null,
      teamId: tokenData.team_id ?? null,
      accessTokenEncrypted: encryptedToken,
    });

    this.log.info({ userId, vercelUserId: tokenData.user_id }, 'Vercel connected');
  }

  async getStatus(userId: string): Promise<StatusResult> {
    const installation = await this.repo.findInstallationByUserId(userId);
    if (!installation) return { connected: false };
    const result: StatusResult = {
      connected: true,
      username: installation.vercelUsername,
      teamId: installation.teamId,
      connectedAt: installation.connectedAt,
    };
    if (installation.vercelEmail !== null) result.email = installation.vercelEmail;
    return result;
  }

  async disconnect(userId: string): Promise<void> {
    const existing = await this.repo.findInstallationByUserId(userId);
    if (!existing) {
      throw new VercelNotConnectedError();
    }
    await this.repo.deleteInstallationByUserId(userId);
    this.log.info({ userId }, 'Vercel disconnected');
  }

  // ── Deploy ────────────────────────────────────────────────────────────────

  async deployProject(userId: string, projectId: string): Promise<DeployResult> {
    // 1. Get Vercel token
    const installation = await this.repo.findInstallationByUserId(userId);
    if (!installation) throw new VercelNotConnectedError('Vercel is not connected');
    const token = decryptToken(installation.accessTokenEncrypted, this.config.vercel.tokenEncryptionKey);

    // 2. Get linked GitHub repo
    const githubRepo = await this.repo.findGitHubRepoByProjectId(projectId);
    if (!githubRepo) throw new VercelNoGitHubRepoError();

    // 3. Detect framework from zip
    const framework = await this.detectFramework(projectId);

    // 4. Check if Vercel project already exists for this microdolphin project
    let vercelProject = await this.repo.findVercelProjectByProjectId(userId, projectId);

    if (!vercelProject) {
      // 5a. Create Vercel project linked to GitHub repo
      const projectName = githubRepo.repoFullName.split('/')[1] ?? `project-${projectId.slice(0, 8)}`;
      const createBody: Record<string, unknown> = {
        name: projectName,
        gitRepository: {
          type: 'github',
          repo: githubRepo.repoFullName,
        },
        rootDirectory: 'frontend',
      };
      if (framework) createBody['framework'] = framework;
      if (installation.teamId) createBody['teamId'] = installation.teamId;

      const created = await vercelFetch<VercelProjectResponse>(
        `${VERCEL_API_BASE}/v9/projects`,
        { method: 'POST', body: createBody },
        token,
        this.log,
      );

      await this.repo.upsertVercelProject({
        userId,
        projectId,
        vercelProjectId: created.id,
        vercelProjectName: created.name,
        githubRepoFullName: githubRepo.repoFullName,
        framework: framework ?? null,
        rootDirectory: 'frontend',
      });

      vercelProject = await this.repo.findVercelProjectByProjectId(userId, projectId);
    }

    // 5b. Poll for the auto-triggered deployment (Vercel triggers on project creation)
    let deployment: VercelDeploymentResponse | null = null;
    for (let i = 0; i < 5; i++) {
      const result = await vercelFetch<{ deployments: VercelDeploymentResponse[] }>(
        `${VERCEL_API_BASE}/v6/deployments?projectId=${vercelProject!.vercelProjectId}&limit=1`,
        {},
        token,
        this.log,
      );
      if (result.deployments.length > 0) {
        deployment = result.deployments[0]!;
        break;
      }
      await new Promise<void>(resolve => setTimeout(resolve, 2000));
    }

    if (!deployment) {
      // Manually trigger a deployment if auto-trigger didn't fire
      deployment = await vercelFetch<VercelDeploymentResponse>(
        `${VERCEL_API_BASE}/v13/deployments`,
        {
          method: 'POST',
          body: {
            name: vercelProject!.vercelProjectName,
            gitSource: {
              type: 'github',
              repo: githubRepo.repoFullName,
              ref: githubRepo.defaultBranch,
            },
            projectId: vercelProject!.vercelProjectId,
          },
        },
        token,
        this.log,
      );
    }

    // 6. Store deployment record
    await this.repo.insertDeployment({
      userId,
      projectId,
      vercelProjectId: vercelProject!.vercelProjectId,
      vercelDeploymentId: deployment.uid,
      deploymentUrl: deployment.url ? `https://${deployment.url}` : null,
      gitCommitSha: deployment.meta?.githubCommitSha ?? null,
      gitBranch: deployment.meta?.githubCommitRef ?? null,
      status: deployment.state,
      errorMessage: deployment.errorMessage ?? null,
    });

    this.log.info({ userId, projectId, vercelDeploymentId: deployment.uid }, 'Vercel deployment initiated');

    return {
      vercelProjectId: vercelProject!.vercelProjectId,
      vercelDeploymentId: deployment.uid,
      deploymentUrl: deployment.url ? `https://${deployment.url}` : '',
      status: deployment.state,
    };
  }

  async getDeploymentStatus(userId: string, projectId: string): Promise<VercelDeployment | null> {
    const record = await this.repo.findLatestDeploymentByProjectId(userId, projectId);
    if (!record) return null;

    // Only refresh from API if not in a terminal state
    if (record.status === 'READY' || record.status === 'ERROR' || record.status === 'CANCELED') {
      return record;
    }

    const installation = await this.repo.findInstallationByUserId(userId);
    if (!installation) return record;

    try {
      const token = decryptToken(installation.accessTokenEncrypted, this.config.vercel.tokenEncryptionKey);
      const fresh = await vercelFetch<VercelDeploymentResponse>(
        `${VERCEL_API_BASE}/v13/deployments/${record.vercelDeploymentId}`,
        {},
        token,
        this.log,
      );

      if (fresh.state !== record.status) {
        await this.repo.updateDeploymentStatus(
          record.vercelDeploymentId,
          fresh.state,
          fresh.url ? `https://${fresh.url}` : undefined,
          fresh.errorMessage,
        );
        return { ...record, status: fresh.state, deploymentUrl: fresh.url ? `https://${fresh.url}` : record.deploymentUrl };
      }
    } catch (err) {
      this.log.warn({ err, projectId }, 'Failed to refresh deployment status from Vercel');
    }

    return record;
  }

  async listDeployments(userId: string, projectId: string): Promise<VercelDeployment[]> {
    return this.repo.findDeploymentsByProjectId(userId, projectId, 10);
  }

  // ── Framework detection ───────────────────────────────────────────────────

  private async detectFramework(projectId: string): Promise<VercelFramework> {
    try {
      // Read ContainerState from Redis to get S3 key
      const raw = await this.redis.get(`container:${projectId}`);
      if (!raw) return null;

      const state = JSON.parse(raw) as ContainerState;
      if (!state.zipKey) return null;

      // Download zip from Supabase S3
      const command = new GetObjectCommand({
        Bucket: this.config.supabase.bucket,
        Key: state.zipKey,
      });
      const response = await this.s3.send(command);
      if (!response.Body) return null;

      // Stream to buffer
      const chunks: Uint8Array[] = [];
      for await (const chunk of response.Body as AsyncIterable<Uint8Array>) {
        chunks.push(chunk);
      }
      const buffer = Buffer.concat(chunks);

      // Inspect zip entries without extracting
      const zip = new AdmZip(buffer);
      const entries = zip.getEntries().map(e => e.entryName);

      if (entries.some(p => /^frontend\/next\.config\./i.test(p))) return 'nextjs';
      if (entries.some(p => /^frontend\/vite\.config\./i.test(p))) return 'vite';
      return null;
    } catch (err) {
      this.log.warn({ err, projectId }, 'Framework detection failed — falling back to Vercel auto-detect');
      return null;
    }
  }
}
