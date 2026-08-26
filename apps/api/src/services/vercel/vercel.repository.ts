// Vercel repository — database access layer

import type { Pool } from 'pg';
import type { VercelInstallation, VercelProject, VercelDeployment } from './types/vercel.types.js';

function rowToInstallation(row: Record<string, unknown>): VercelInstallation {
  return {
    id: row['id'] as string,
    userId: row['user_id'] as string,
    vercelUserId: row['vercel_user_id'] as string,
    vercelUsername: row['vercel_username'] as string,
    vercelEmail: (row['vercel_email'] as string | null) ?? null,
    teamId: (row['team_id'] as string | null) ?? null,
    accessTokenEncrypted: row['access_token_encrypted'] as string,
    status: row['status'] as VercelInstallation['status'],
    connectedAt: row['connected_at'] as Date,
    updatedAt: row['updated_at'] as Date,
  };
}

function rowToProject(row: Record<string, unknown>): VercelProject {
  return {
    id: row['id'] as string,
    userId: row['user_id'] as string,
    projectId: row['project_id'] as string,
    vercelProjectId: row['vercel_project_id'] as string,
    vercelProjectName: row['vercel_project_name'] as string,
    githubRepoFullName: row['github_repo_full_name'] as string,
    framework: (row['framework'] as string | null) ?? null,
    rootDirectory: row['root_directory'] as string,
    createdAt: row['created_at'] as Date,
  };
}

function rowToDeployment(row: Record<string, unknown>): VercelDeployment {
  return {
    id: row['id'] as string,
    userId: row['user_id'] as string,
    projectId: row['project_id'] as string,
    vercelProjectId: row['vercel_project_id'] as string,
    vercelDeploymentId: row['vercel_deployment_id'] as string,
    deploymentUrl: (row['deployment_url'] as string | null) ?? null,
    gitCommitSha: (row['git_commit_sha'] as string | null) ?? null,
    gitBranch: (row['git_branch'] as string | null) ?? null,
    status: row['status'] as VercelDeployment['status'],
    errorMessage: (row['error_message'] as string | null) ?? null,
    createdAt: row['created_at'] as Date,
    updatedAt: row['updated_at'] as Date,
  };
}

export class VercelRepository {
  constructor(private readonly db: Pool) {}

  // ── Installations ────────────────────────────────────────────────────────────

  async upsertInstallation(data: {
    userId: string;
    vercelUserId: string;
    vercelUsername: string;
    vercelEmail: string | null;
    teamId: string | null;
    accessTokenEncrypted: string;
  }): Promise<void> {
    await this.db.query(
      `INSERT INTO vercel_installations
         (user_id, vercel_user_id, vercel_username, vercel_email, team_id, access_token_encrypted, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'active')
       ON CONFLICT (vercel_user_id) DO UPDATE SET
         user_id               = EXCLUDED.user_id,
         vercel_username       = EXCLUDED.vercel_username,
         vercel_email          = EXCLUDED.vercel_email,
         team_id               = EXCLUDED.team_id,
         access_token_encrypted = EXCLUDED.access_token_encrypted,
         status                = 'active',
         updated_at            = NOW()`,
      [data.userId, data.vercelUserId, data.vercelUsername, data.vercelEmail, data.teamId, data.accessTokenEncrypted] as unknown[],
    );
  }

  async findInstallationByUserId(userId: string): Promise<VercelInstallation | null> {
    const result = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM vercel_installations
       WHERE user_id = $1 AND status = 'active'
       ORDER BY connected_at DESC
       LIMIT 1`,
      [userId],
    );
    const row = result.rows[0];
    return row ? rowToInstallation(row) : null;
  }

  async deleteInstallationByUserId(userId: string): Promise<void> {
    await this.db.query(
      `DELETE FROM vercel_installations WHERE user_id = $1`,
      [userId],
    );
  }

  // ── Projects ─────────────────────────────────────────────────────────────────

  async upsertVercelProject(data: {
    userId: string;
    projectId: string;
    vercelProjectId: string;
    vercelProjectName: string;
    githubRepoFullName: string;
    framework: string | null;
    rootDirectory: string;
  }): Promise<void> {
    await this.db.query(
      `INSERT INTO vercel_projects
         (user_id, project_id, vercel_project_id, vercel_project_name, github_repo_full_name, framework, root_directory)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (user_id, project_id) DO UPDATE SET
         vercel_project_id   = EXCLUDED.vercel_project_id,
         vercel_project_name = EXCLUDED.vercel_project_name,
         github_repo_full_name = EXCLUDED.github_repo_full_name,
         framework           = EXCLUDED.framework,
         root_directory      = EXCLUDED.root_directory,
         updated_at          = NOW()`,
      [data.userId, data.projectId, data.vercelProjectId, data.vercelProjectName, data.githubRepoFullName, data.framework, data.rootDirectory] as unknown[],
    );
  }

  async findVercelProjectByProjectId(userId: string, projectId: string): Promise<VercelProject | null> {
    const result = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM vercel_projects WHERE user_id = $1 AND project_id = $2 LIMIT 1`,
      [userId, projectId],
    );
    const row = result.rows[0];
    return row ? rowToProject(row) : null;
  }

  // ── Deployments ──────────────────────────────────────────────────────────────

  async insertDeployment(data: Omit<VercelDeployment, 'id' | 'createdAt' | 'updatedAt'>): Promise<void> {
    await this.db.query(
      `INSERT INTO vercel_deployments
         (user_id, project_id, vercel_project_id, vercel_deployment_id, deployment_url, git_commit_sha, git_branch, status, error_message)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        data.userId,
        data.projectId,
        data.vercelProjectId,
        data.vercelDeploymentId,
        data.deploymentUrl,
        data.gitCommitSha,
        data.gitBranch,
        data.status,
        data.errorMessage,
      ] as unknown[],
    );
  }

  async updateDeploymentStatus(
    vercelDeploymentId: string,
    status: string,
    deploymentUrl?: string,
    errorMessage?: string,
  ): Promise<void> {
    await this.db.query(
      `UPDATE vercel_deployments
       SET status = $2, deployment_url = COALESCE($3, deployment_url), error_message = COALESCE($4, error_message), updated_at = NOW()
       WHERE vercel_deployment_id = $1`,
      [vercelDeploymentId, status, deploymentUrl ?? null, errorMessage ?? null] as unknown[],
    );
  }

  async findLatestDeploymentByProjectId(userId: string, projectId: string): Promise<VercelDeployment | null> {
    const result = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM vercel_deployments
       WHERE user_id = $1 AND project_id = $2
       ORDER BY created_at DESC
       LIMIT 1`,
      [userId, projectId],
    );
    const row = result.rows[0];
    return row ? rowToDeployment(row) : null;
  }

  async findDeploymentsByProjectId(userId: string, projectId: string, limit = 10): Promise<VercelDeployment[]> {
    const result = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM vercel_deployments
       WHERE user_id = $1 AND project_id = $2
       ORDER BY created_at DESC
       LIMIT $3`,
      [userId, projectId, limit],
    );
    return result.rows.map(rowToDeployment);
  }

  // ── GitHub repo linkage ───────────────────────────────────────────────────────

  async findGitHubRepoByProjectId(projectId: string): Promise<{ repoFullName: string; defaultBranch: string } | null> {
    const result = await this.db.query<Record<string, unknown>>(
      `SELECT repo_full_name, default_branch
       FROM github_repositories
       WHERE project_id = $1
       LIMIT 1`,
      [projectId],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      repoFullName: row['repo_full_name'] as string,
      defaultBranch: row['default_branch'] as string,
    };
  }
}
