// Regression test for the installation-repos pagination cap warning.
// listUserRepos loops page=1..ceil(REPOS_CAP/REPOS_PAGE_SIZE) (5 pages of 100),
// so apiRepos.length can never exceed REPOS_CAP (500) — the old
// `apiRepos.length > REPOS_CAP` warn was dead code. The fix detects real
// truncation instead: the page cap was hit AND the last fetched page was
// still full (meaning more repos likely exist beyond it).

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import type { GitHubApiRepo } from '../../../src/services/github/types/github.types.js';
import { GitHubService } from '../../../src/services/github/github.service.js';
import { GitHubRepository } from '../../../src/services/github/github.repository.js';

const fakeLogger = {
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(),
} as unknown as FastifyBaseLogger;

function repoPage(count: number, startId: number): GitHubApiRepo[] {
  return Array.from({ length: count }, (_, i) => ({
    id: startId + i,
    name: `repo-${startId + i}`,
    full_name: `org/repo-${startId + i}`,
    private: false,
    default_branch: 'main',
    html_url: `https://github.com/org/repo-${startId + i}`,
    clone_url: `https://github.com/org/repo-${startId + i}.git`,
  }));
}

function fakeResponse(repositories: GitHubApiRepo[]): Response {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: { get: () => null },
    json: async () => ({ repositories }),
    text: async () => '',
  } as unknown as Response;
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.spyOn(GitHubRepository.prototype, 'findReposByUserId').mockResolvedValue([]);
  vi.spyOn(GitHubService.prototype, 'getTokenForUser').mockResolvedValue('fake-token');
});

describe('GitHubService.listUserRepos — pagination cap warning', () => {
  it('warns when the installation has more repos than the cap (last page still full)', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      const page = Number(new URL(url).searchParams.get('page'));
      return fakeResponse(repoPage(100, (page - 1) * 100 + 1)); // every page full -> 5*100=500
    });
    vi.stubGlobal('fetch', fetchMock);

    const service = new GitHubService({} as any, {} as any, {} as any, fakeLogger);
    const repos = await service.listUserRepos('user-1');

    expect(repos).toHaveLength(500);
    expect(fakeLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', fetchedCount: 500, cap: 500 }),
      'github_list_user_repos_truncated_at_cap',
    );
  });

  it('does not warn when the installation has fewer repos than the cap (last page partial)', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      const page = Number(new URL(url).searchParams.get('page'));
      if (page === 1) return fakeResponse(repoPage(100, 1));
      if (page === 2) return fakeResponse(repoPage(50, 101)); // partial page -> loop stops here
      throw new Error(`unexpected page ${page}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const service = new GitHubService({} as any, {} as any, {} as any, fakeLogger);
    const repos = await service.listUserRepos('user-1');

    expect(repos).toHaveLength(150);
    expect(fakeLogger.warn).not.toHaveBeenCalledWith(
      expect.anything(),
      'github_list_user_repos_truncated_at_cap',
    );
  });
});
