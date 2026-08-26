// Pure helpers for building the GitHub push payload injected into Anton requests.
// No routes, no plugins — just utility functions used by generation endpoints.

import { GitHubService } from '../github/github.service.js';
import { GitHubRepository } from '../github/github.repository.js';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../config/index.js';

export interface GitHubPayload {
  token: string;
  repo_url: string;
  commit_message: string;
  is_first_push: boolean;
}

/**
 * Builds the GitHub push payload to inject into the Anton request body.
 * Returns null if the user has no active GitHub connection, or if any
 * GitHub operation fails (errors are logged but never propagate — GitHub
 * push must never block generation).
 *
 * is_first_push is true when no repo exists for the project yet, regardless
 * of whether this is the first or a subsequent generation — handles the
 * "connected GitHub after first generation" case correctly.
 */
export async function buildGitHubPayload(
  userId: string,
  projectId: string,
  commitMessage: string,
  deps: { db: Pool; redis: Redis; config: AppConfig; log: FastifyBaseLogger },
): Promise<GitHubPayload | null> {
  const { db, redis, config, log } = deps;
  const githubService = new GitHubService(db, redis, config, log);
  const githubRepo = new GitHubRepository(db);

  try {
    const status = await githubService.getStatus(userId);
    if (!status.connected) return null;

    const installation = await githubRepo.findInstallationByUserId(userId);
    if (!installation) return null;

    const token = await githubService.getInstallationToken(installation.installationId);

    const existingRepo = await githubRepo.findRepoByProjectId(projectId);
    let repoFullName: string;
    let is_first_push = false;

    if (!existingRepo) {
      const repoName = slugifyPrompt(commitMessage);
      const created = await githubService.createRepository(userId, projectId, { name: repoName });
      repoFullName = created.fullName;
      is_first_push = true;
    } else {
      repoFullName = existingRepo.repoFullName;
    }

    return {
      token,
      repo_url: `https://github.com/${repoFullName}`,
      commit_message: commitMessage,
      is_first_push,
    };
  } catch (err) {
    log.warn({ err, userId, projectId }, 'github_payload_build_failed — skipping push');
    return null;
  }
}

/**
 * Slugifies the first 7 words of a prompt for use as a repo name.
 * Output: lowercase, hyphens only, max 50 chars, at least 3 chars.
 */
export function slugifyPrompt(prompt: string): string {
  const slug = prompt
    .split(/\s+/)
    .slice(0, 7)
    .join('-')
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 50);
  return slug.length >= 3 ? slug : 'microdolphin-project';
}
