// GitHub repository — database access layer

import type { Pool } from 'pg';
import type { GitHubInstallationRecord, GitHubRepositoryRecord } from './types/github.types.js';

function rowToInstallation(row: Record<string, unknown>): GitHubInstallationRecord {
  return {
    id: row['id'] as string,
    userId: row['user_id'] as string,
    installationId: Number(row['installation_id']),
    githubUsername: row['github_username'] as string,
    githubEmail: (row['github_email'] as string | null) ?? null,
    accountType: row['account_type'] as string,
    permissions: (row['permissions'] as Record<string, string> | null) ?? null,
    repositorySelection: row['repository_selection'] as string,
    status: row['status'] as GitHubInstallationRecord['status'],
    userAccessTokenEncrypted: (row['user_access_token_encrypted'] as string | null) ?? null,
    installedAt: row['installed_at'] as Date,
    updatedAt: row['updated_at'] as Date,
  };
}

function rowToRepository(row: Record<string, unknown>): GitHubRepositoryRecord {
  return {
    id: row['id'] as string,
    installationId: row['installation_id'] as string,
    userId: row['user_id'] as string,
    githubRepoId: Number(row['github_repo_id']),
    repoName: row['repo_name'] as string,
    repoFullName: row['repo_full_name'] as string,
    isPrivate: row['is_private'] as boolean,
    projectId: (row['workspace_id'] as string | null) ?? null,
    defaultBranch: row['default_branch'] as string,
    createdAt: row['created_at'] as Date,
  };
}

export class GitHubRepository {
  constructor(private readonly db: Pool) {}

  async findInstallationByUserId(userId: string): Promise<GitHubInstallationRecord | null> {
    const result = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM github_installations
       WHERE user_id = $1 AND status != 'removed'
       ORDER BY installed_at DESC
       LIMIT 1`,
      [userId],
    );
    const row = result.rows[0];
    return row ? rowToInstallation(row) : null;
  }

  async findInstallationByInstallationId(installationId: number): Promise<GitHubInstallationRecord | null> {
    const result = await this.db.query<Record<string, unknown>>(
      'SELECT * FROM github_installations WHERE installation_id = $1',
      [installationId],
    );
    const row = result.rows[0];
    return row ? rowToInstallation(row) : null;
  }

  async upsertInstallation(
    data: Partial<GitHubInstallationRecord> & {
      userId: string;
      githubUsername: string;
      installationId: number;
    },
  ): Promise<GitHubInstallationRecord> {
    const params: unknown[] = [
      data.userId,
      data.installationId,
      data.githubUsername,
      data.githubEmail ?? null,
      data.accountType ?? 'user',
      data.permissions ? JSON.stringify(data.permissions) : null,
      data.repositorySelection ?? 'all',
      data.status ?? 'active',
      data.userAccessTokenEncrypted ?? null,
    ];
    const result = await this.db.query(
      `INSERT INTO github_installations (
        user_id, installation_id, github_username, github_email,
        account_type, permissions, repository_selection, status,
        user_access_token_encrypted
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      ON CONFLICT (installation_id) DO UPDATE SET
        user_id = EXCLUDED.user_id,
        github_username = EXCLUDED.github_username,
        github_email = COALESCE(EXCLUDED.github_email, github_installations.github_email),
        account_type = EXCLUDED.account_type,
        permissions = COALESCE(EXCLUDED.permissions, github_installations.permissions),
        repository_selection = EXCLUDED.repository_selection,
        status = EXCLUDED.status,
        user_access_token_encrypted = COALESCE(EXCLUDED.user_access_token_encrypted, github_installations.user_access_token_encrypted),
        updated_at = NOW()
      RETURNING *`,
      params,
    );
    return rowToInstallation(result.rows[0] as Record<string, unknown>);
  }

  async updateInstallationStatus(installationId: number, status: string): Promise<void> {
    const params: unknown[] = [status, installationId];
    await this.db.query(
      'UPDATE github_installations SET status = $1 WHERE installation_id = $2',
      params,
    );
  }

  async updateInstallationToken(userId: string, encryptedToken: string): Promise<void> {
    const params: unknown[] = [encryptedToken, userId];
    await this.db.query(
      'UPDATE github_installations SET user_access_token_encrypted = $1 WHERE user_id = $2',
      params,
    );
  }

  async findRepoByProjectId(projectId: string): Promise<GitHubRepositoryRecord | null> {
    const result = await this.db.query<Record<string, unknown>>(
      'SELECT * FROM github_repositories WHERE workspace_id = $1 LIMIT 1',
      [projectId],
    );
    const row = result.rows[0];
    return row ? rowToRepository(row) : null;
  }

  async findReposByUserId(userId: string): Promise<GitHubRepositoryRecord[]> {
    const result = await this.db.query(
      'SELECT * FROM github_repositories WHERE user_id = $1',
      [userId],
    );
    return result.rows.map((row) => rowToRepository(row as Record<string, unknown>));
  }

  async insertRepository(
    data: Omit<GitHubRepositoryRecord, 'id' | 'createdAt'>,
  ): Promise<GitHubRepositoryRecord> {
    const params: unknown[] = [
      data.installationId,
      data.userId,
      data.githubRepoId,
      data.repoName,
      data.repoFullName,
      data.isPrivate,
      data.projectId ?? null,
      data.defaultBranch,
    ];
    const result = await this.db.query(
      `INSERT INTO github_repositories (
        installation_id, user_id, github_repo_id, repo_name, repo_full_name,
        is_private, workspace_id, default_branch
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT (installation_id, github_repo_id) DO UPDATE SET
        repo_name = EXCLUDED.repo_name,
        repo_full_name = EXCLUDED.repo_full_name,
        is_private = EXCLUDED.is_private,
        workspace_id = COALESCE(EXCLUDED.workspace_id, github_repositories.workspace_id),
        default_branch = EXCLUDED.default_branch
      RETURNING *`,
      params,
    );
    return rowToRepository(result.rows[0] as Record<string, unknown>);
  }

  async deleteRepository(repoFullName: string, userId: string): Promise<void> {
    const params: unknown[] = [repoFullName, userId];
    await this.db.query(
      'DELETE FROM github_repositories WHERE repo_full_name = $1 AND user_id = $2',
      params,
    );
  }

  async countReposByUserId(userId: string): Promise<number> {
    const result = await this.db.query<{ count: string }>(
      'SELECT COUNT(*) AS count FROM github_repositories WHERE user_id = $1',
      [userId],
    );
    return parseInt(result.rows[0]?.count ?? '0', 10);
  }
}
