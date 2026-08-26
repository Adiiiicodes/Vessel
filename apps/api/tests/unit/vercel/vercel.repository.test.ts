// Strict unit tests for VercelRepository
// Verifies SQL is issued with correct parameters and rows are mapped correctly.

import { describe, it, expect, vi } from 'vitest';
import type { Pool } from 'pg';
import { VercelRepository } from '../../../src/services/vercel/vercel.repository.js';

// ── Mock helpers ──────────────────────────────────────────────────────────────

function makeDb(rows: Record<string, unknown>[] = []): Pool {
  return {
    query: vi.fn().mockResolvedValue({ rows }),
  } as unknown as Pool;
}

function makeSequentialDb(...rowSets: Record<string, unknown>[][]) {
  let call = 0;
  return {
    query: vi.fn().mockImplementation(() => {
      const rows = rowSets[call] ?? [];
      call++;
      return Promise.resolve({ rows });
    }),
  } as unknown as Pool;
}

// ── Row fixtures ──────────────────────────────────────────────────────────────

const NOW = new Date('2024-06-01T00:00:00Z');

function installRow(o: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'inst-uuid',
    user_id: 'user-uuid',
    vercel_user_id: 'vuid-1',
    vercel_username: 'alice',
    vercel_email: 'alice@example.com',
    team_id: null,
    access_token_encrypted: 'iv:tag:enc',
    status: 'active',
    connected_at: NOW,
    updated_at: NOW,
    ...o,
  };
}

function projectDbRow(o: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'vp-uuid',
    user_id: 'user-uuid',
    project_id: 'proj-uuid',
    vercel_project_id: 'prj_abc',
    vercel_project_name: 'my-app',
    github_repo_full_name: 'alice/my-app',
    framework: 'vite',
    root_directory: 'frontend',
    created_at: NOW,
    ...o,
  };
}

function deploymentDbRow(o: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'dep-uuid',
    user_id: 'user-uuid',
    project_id: 'proj-uuid',
    vercel_project_id: 'prj_abc',
    vercel_deployment_id: 'dpl_1',
    deployment_url: 'https://my-app.vercel.app',
    git_commit_sha: 'abc123',
    git_branch: 'main',
    status: 'READY',
    error_message: null,
    created_at: NOW,
    updated_at: NOW,
    ...o,
  };
}

// ═══════════════════════════════════════════════════════════════════════════════
// upsertInstallation
// ═══════════════════════════════════════════════════════════════════════════════

describe('VercelRepository.upsertInstallation()', () => {
  it('issues a single query', async () => {
    const db = makeDb();
    const repo = new VercelRepository(db);
    await repo.upsertInstallation({ userId: 'u1', vercelUserId: 'v1', vercelUsername: 'alice', vercelEmail: 'a@b.com', teamId: null, accessTokenEncrypted: 'enc' });
    expect(db.query).toHaveBeenCalledOnce();
  });

  it('passes all six params in correct positions', async () => {
    const db = makeDb();
    const repo = new VercelRepository(db);
    await repo.upsertInstallation({ userId: 'u1', vercelUserId: 'v1', vercelUsername: 'alice', vercelEmail: 'a@b.com', teamId: 'team_x', accessTokenEncrypted: 'enc123' });

    const params = ((db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]])[1];
    expect(params[0]).toBe('u1');
    expect(params[1]).toBe('v1');
    expect(params[2]).toBe('alice');
    expect(params[3]).toBe('a@b.com');
    expect(params[4]).toBe('team_x');
    expect(params[5]).toBe('enc123');
  });

  it('passes null for email and teamId when omitted', async () => {
    const db = makeDb();
    const repo = new VercelRepository(db);
    await repo.upsertInstallation({ userId: 'u1', vercelUserId: 'v1', vercelUsername: 'alice', vercelEmail: null, teamId: null, accessTokenEncrypted: 'enc' });

    const params = ((db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]])[1];
    expect(params[3]).toBeNull();
    expect(params[4]).toBeNull();
  });

  it('uses INSERT ... ON CONFLICT upsert pattern', async () => {
    const db = makeDb();
    const repo = new VercelRepository(db);
    await repo.upsertInstallation({ userId: 'u1', vercelUserId: 'v1', vercelUsername: 'alice', vercelEmail: null, teamId: null, accessTokenEncrypted: 'enc' });

    const sql = ((db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string])[0];
    expect(sql).toMatch(/ON CONFLICT/i);
    expect(sql).toMatch(/DO UPDATE/i);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// findInstallationByUserId
// ═══════════════════════════════════════════════════════════════════════════════

describe('VercelRepository.findInstallationByUserId()', () => {
  it('returns null when no row found', async () => {
    const repo = new VercelRepository(makeDb([]));
    expect(await repo.findInstallationByUserId('user-1')).toBeNull();
  });

  it('passes userId as query param', async () => {
    const db = makeDb([installRow()]);
    const repo = new VercelRepository(db);
    await repo.findInstallationByUserId('user-42');

    const params = ((db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]])[1];
    expect(params[0]).toBe('user-42');
  });

  it('maps row to VercelInstallation domain object correctly', async () => {
    const repo = new VercelRepository(makeDb([installRow()]));
    const result = await repo.findInstallationByUserId('user-uuid');

    expect(result).not.toBeNull();
    expect(result!.id).toBe('inst-uuid');
    expect(result!.userId).toBe('user-uuid');
    expect(result!.vercelUserId).toBe('vuid-1');
    expect(result!.vercelUsername).toBe('alice');
    expect(result!.vercelEmail).toBe('alice@example.com');
    expect(result!.teamId).toBeNull();
    expect(result!.accessTokenEncrypted).toBe('iv:tag:enc');
    expect(result!.status).toBe('active');
    expect(result!.connectedAt).toEqual(NOW);
    expect(result!.updatedAt).toEqual(NOW);
  });

  it('maps null email correctly', async () => {
    const repo = new VercelRepository(makeDb([installRow({ vercel_email: null })]));
    const result = await repo.findInstallationByUserId('user-uuid');
    expect(result!.vercelEmail).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// deleteInstallationByUserId
// ═══════════════════════════════════════════════════════════════════════════════

describe('VercelRepository.deleteInstallationByUserId()', () => {
  it('issues a DELETE query', async () => {
    const db = makeDb();
    const repo = new VercelRepository(db);
    await repo.deleteInstallationByUserId('user-1');

    const sql = ((db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string])[0];
    expect(sql).toMatch(/DELETE/i);
    expect(sql).toMatch(/vercel_installations/i);
  });

  it('passes userId as the only param', async () => {
    const db = makeDb();
    const repo = new VercelRepository(db);
    await repo.deleteInstallationByUserId('user-99');

    const params = ((db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]])[1];
    expect(params).toHaveLength(1);
    expect(params[0]).toBe('user-99');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// upsertVercelProject
// ═══════════════════════════════════════════════════════════════════════════════

describe('VercelRepository.upsertVercelProject()', () => {
  const data = {
    userId: 'u1',
    projectId: 'p1',
    vercelProjectId: 'prj_abc',
    vercelProjectName: 'my-app',
    githubRepoFullName: 'alice/my-app',
    framework: 'vite' as const,
    rootDirectory: 'frontend',
  };

  it('issues a single query with upsert pattern', async () => {
    const db = makeDb();
    const repo = new VercelRepository(db);
    await repo.upsertVercelProject(data);

    expect(db.query).toHaveBeenCalledOnce();
    const sql = ((db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string])[0];
    expect(sql).toMatch(/ON CONFLICT/i);
  });

  it('passes all seven params in correct positions', async () => {
    const db = makeDb();
    const repo = new VercelRepository(db);
    await repo.upsertVercelProject(data);

    const params = ((db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]])[1];
    expect(params[0]).toBe('u1');
    expect(params[1]).toBe('p1');
    expect(params[2]).toBe('prj_abc');
    expect(params[3]).toBe('my-app');
    expect(params[4]).toBe('alice/my-app');
    expect(params[5]).toBe('vite');
    expect(params[6]).toBe('frontend');
  });

  it('passes null for framework when not provided', async () => {
    const db = makeDb();
    const repo = new VercelRepository(db);
    await repo.upsertVercelProject({ ...data, framework: null });

    const params = ((db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]])[1];
    expect(params[5]).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// findVercelProjectByProjectId
// ═══════════════════════════════════════════════════════════════════════════════

describe('VercelRepository.findVercelProjectByProjectId()', () => {
  it('returns null when no row found', async () => {
    const repo = new VercelRepository(makeDb([]));
    expect(await repo.findVercelProjectByProjectId('u1', 'p1')).toBeNull();
  });

  it('passes userId and projectId as params', async () => {
    const db = makeDb([projectDbRow()]);
    const repo = new VercelRepository(db);
    await repo.findVercelProjectByProjectId('user-42', 'proj-99');

    const params = ((db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]])[1];
    expect(params[0]).toBe('user-42');
    expect(params[1]).toBe('proj-99');
  });

  it('maps row to VercelProject domain object correctly', async () => {
    const repo = new VercelRepository(makeDb([projectDbRow()]));
    const result = await repo.findVercelProjectByProjectId('user-uuid', 'proj-uuid');

    expect(result).not.toBeNull();
    expect(result!.id).toBe('vp-uuid');
    expect(result!.userId).toBe('user-uuid');
    expect(result!.projectId).toBe('proj-uuid');
    expect(result!.vercelProjectId).toBe('prj_abc');
    expect(result!.vercelProjectName).toBe('my-app');
    expect(result!.githubRepoFullName).toBe('alice/my-app');
    expect(result!.framework).toBe('vite');
    expect(result!.rootDirectory).toBe('frontend');
    expect(result!.createdAt).toEqual(NOW);
  });

  it('maps null framework correctly', async () => {
    const repo = new VercelRepository(makeDb([projectDbRow({ framework: null })]));
    const result = await repo.findVercelProjectByProjectId('u', 'p');
    expect(result!.framework).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// insertDeployment
// ═══════════════════════════════════════════════════════════════════════════════

describe('VercelRepository.insertDeployment()', () => {
  const data = {
    userId: 'u1',
    projectId: 'p1',
    vercelProjectId: 'prj_abc',
    vercelDeploymentId: 'dpl_1',
    deploymentUrl: 'https://my-app.vercel.app',
    gitCommitSha: 'abc123',
    gitBranch: 'main',
    status: 'QUEUED' as const,
    errorMessage: null,
  };

  it('issues a single INSERT query', async () => {
    const db = makeDb();
    const repo = new VercelRepository(db);
    await repo.insertDeployment(data);

    expect(db.query).toHaveBeenCalledOnce();
    const sql = ((db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string])[0];
    expect(sql).toMatch(/INSERT/i);
    expect(sql).toMatch(/vercel_deployments/i);
  });

  it('passes all nine params in correct positions', async () => {
    const db = makeDb();
    const repo = new VercelRepository(db);
    await repo.insertDeployment(data);

    const params = ((db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]])[1];
    expect(params).toHaveLength(9);
    expect(params[0]).toBe('u1');
    expect(params[1]).toBe('p1');
    expect(params[2]).toBe('prj_abc');
    expect(params[3]).toBe('dpl_1');
    expect(params[4]).toBe('https://my-app.vercel.app');
    expect(params[5]).toBe('abc123');
    expect(params[6]).toBe('main');
    expect(params[7]).toBe('QUEUED');
    expect(params[8]).toBeNull();
  });

  it('passes null for optional fields when not provided', async () => {
    const db = makeDb();
    const repo = new VercelRepository(db);
    await repo.insertDeployment({ ...data, deploymentUrl: null, gitCommitSha: null, gitBranch: null, errorMessage: null });

    const params = ((db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]])[1];
    expect(params[4]).toBeNull();
    expect(params[5]).toBeNull();
    expect(params[6]).toBeNull();
    expect(params[8]).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// updateDeploymentStatus
// ═══════════════════════════════════════════════════════════════════════════════

describe('VercelRepository.updateDeploymentStatus()', () => {
  it('issues an UPDATE query', async () => {
    const db = makeDb();
    const repo = new VercelRepository(db);
    await repo.updateDeploymentStatus('dpl_1', 'READY');

    const sql = ((db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string])[0];
    expect(sql).toMatch(/UPDATE/i);
    expect(sql).toMatch(/vercel_deployments/i);
  });

  it('passes deploymentId and status as required params', async () => {
    const db = makeDb();
    const repo = new VercelRepository(db);
    await repo.updateDeploymentStatus('dpl_99', 'ERROR');

    const params = ((db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]])[1];
    expect(params[0]).toBe('dpl_99');
    expect(params[1]).toBe('ERROR');
  });

  it('passes null for optional deploymentUrl and errorMessage when not provided', async () => {
    const db = makeDb();
    const repo = new VercelRepository(db);
    await repo.updateDeploymentStatus('dpl_1', 'READY');

    const params = ((db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]])[1];
    expect(params[2]).toBeNull();
    expect(params[3]).toBeNull();
  });

  it('passes deploymentUrl and errorMessage when provided', async () => {
    const db = makeDb();
    const repo = new VercelRepository(db);
    await repo.updateDeploymentStatus('dpl_1', 'ERROR', 'https://x.vercel.app', 'build failed');

    const params = ((db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]])[1];
    expect(params[2]).toBe('https://x.vercel.app');
    expect(params[3]).toBe('build failed');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// findLatestDeploymentByProjectId
// ═══════════════════════════════════════════════════════════════════════════════

describe('VercelRepository.findLatestDeploymentByProjectId()', () => {
  it('returns null when no row found', async () => {
    const repo = new VercelRepository(makeDb([]));
    expect(await repo.findLatestDeploymentByProjectId('u1', 'p1')).toBeNull();
  });

  it('passes userId and projectId as params', async () => {
    const db = makeDb([deploymentDbRow()]);
    const repo = new VercelRepository(db);
    await repo.findLatestDeploymentByProjectId('user-42', 'proj-99');

    const params = ((db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]])[1];
    expect(params[0]).toBe('user-42');
    expect(params[1]).toBe('proj-99');
  });

  it('maps row to VercelDeployment domain object correctly', async () => {
    const repo = new VercelRepository(makeDb([deploymentDbRow()]));
    const result = await repo.findLatestDeploymentByProjectId('user-uuid', 'proj-uuid');

    expect(result).not.toBeNull();
    expect(result!.id).toBe('dep-uuid');
    expect(result!.userId).toBe('user-uuid');
    expect(result!.projectId).toBe('proj-uuid');
    expect(result!.vercelProjectId).toBe('prj_abc');
    expect(result!.vercelDeploymentId).toBe('dpl_1');
    expect(result!.deploymentUrl).toBe('https://my-app.vercel.app');
    expect(result!.gitCommitSha).toBe('abc123');
    expect(result!.gitBranch).toBe('main');
    expect(result!.status).toBe('READY');
    expect(result!.errorMessage).toBeNull();
    expect(result!.createdAt).toEqual(NOW);
    expect(result!.updatedAt).toEqual(NOW);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// findDeploymentsByProjectId
// ═══════════════════════════════════════════════════════════════════════════════

describe('VercelRepository.findDeploymentsByProjectId()', () => {
  it('returns empty array when no deployments', async () => {
    const repo = new VercelRepository(makeDb([]));
    expect(await repo.findDeploymentsByProjectId('u1', 'p1')).toEqual([]);
  });

  it('uses default limit of 10', async () => {
    const db = makeDb([]);
    const repo = new VercelRepository(db);
    await repo.findDeploymentsByProjectId('u1', 'p1');

    const params = ((db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]])[1];
    expect(params[2]).toBe(10);
  });

  it('respects custom limit', async () => {
    const db = makeDb([]);
    const repo = new VercelRepository(db);
    await repo.findDeploymentsByProjectId('u1', 'p1', 3);

    const params = ((db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]])[1];
    expect(params[2]).toBe(3);
  });

  it('maps multiple rows to VercelDeployment array', async () => {
    const rows = [
      deploymentDbRow({ vercel_deployment_id: 'dpl_1', status: 'READY' }),
      deploymentDbRow({ vercel_deployment_id: 'dpl_2', status: 'ERROR' }),
    ];
    const repo = new VercelRepository(makeDb(rows));
    const result = await repo.findDeploymentsByProjectId('u1', 'p1');

    expect(result).toHaveLength(2);
    expect(result[0]?.vercelDeploymentId).toBe('dpl_1');
    expect(result[1]?.vercelDeploymentId).toBe('dpl_2');
    expect(result[0]?.status).toBe('READY');
    expect(result[1]?.status).toBe('ERROR');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// findGitHubRepoByProjectId
// ═══════════════════════════════════════════════════════════════════════════════

describe('VercelRepository.findGitHubRepoByProjectId()', () => {
  it('returns null when no GitHub repo found', async () => {
    const repo = new VercelRepository(makeDb([]));
    expect(await repo.findGitHubRepoByProjectId('proj-1')).toBeNull();
  });

  it('passes projectId as the only query param', async () => {
    const db = makeDb([{ repo_full_name: 'alice/my-app', default_branch: 'main' }]);
    const repo = new VercelRepository(db);
    await repo.findGitHubRepoByProjectId('proj-99');

    const params = ((db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]])[1];
    expect(params).toHaveLength(1);
    expect(params[0]).toBe('proj-99');
  });

  it('queries the github_repositories table', async () => {
    const db = makeDb([{ repo_full_name: 'alice/my-app', default_branch: 'main' }]);
    const repo = new VercelRepository(db);
    await repo.findGitHubRepoByProjectId('proj-1');

    const sql = ((db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string])[0];
    expect(sql).toMatch(/github_repositories/i);
  });

  it('maps row to { repoFullName, defaultBranch }', async () => {
    const repo = new VercelRepository(makeDb([{ repo_full_name: 'alice/my-app', default_branch: 'develop' }]));
    const result = await repo.findGitHubRepoByProjectId('proj-1');

    expect(result).toEqual({ repoFullName: 'alice/my-app', defaultBranch: 'develop' });
  });
});
