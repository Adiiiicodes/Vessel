// GitHub domain types

export type GitHubInstallationStatus = 'active' | 'suspended' | 'removed' | 'pending_install';

export interface GitHubInstallationRecord {
  id: string; // UUID
  userId: string; // UUID
  installationId: number; // GitHub's numeric ID
  githubUsername: string;
  githubEmail: string | null;
  accountType: string;
  permissions: Record<string, string> | null;
  repositorySelection: string;
  status: GitHubInstallationStatus;
  userAccessTokenEncrypted: string | null;
  installedAt: Date;
  updatedAt: Date;
}

export interface GitHubRepositoryRecord {
  id: string; // UUID
  installationId: string; // UUID FK
  userId: string; // UUID
  githubRepoId: number;
  repoName: string;
  repoFullName: string;
  isPrivate: boolean;
  projectId: string | null; // UUID
  defaultBranch: string;
  createdAt: Date;
}

export interface GitHubRepo {
  id: string; // internal UUID
  githubRepoId: number;
  name: string;
  fullName: string;
  isPrivate: boolean;
  defaultBranch: string;
  htmlUrl: string;
  cloneUrl: string;
  projectId: string | null;
}

/** A branch as returned to the partial-gen repo picker. */
export interface GitHubBranch {
  name: string;
  protected: boolean;
  commitSha: string;
}

/** Raw GitHub REST branch shape (GET /repos/{owner}/{repo}/branches).
 *  `commit` (and its nested `sha`) are optional defensively: a malformed/legacy
 *  API entry can omit them, and listBranches must not throw on one bad element. */
export interface GitHubApiBranch {
  name: string;
  commit?: { sha?: string; url?: string };
  protected: boolean;
}

export interface CreateRepoOptions {
  name: string;
  description?: string;
  isPrivate?: boolean;
  autoInit?: boolean;
}

export type FileMap = Map<string, { content: string; encoding?: 'utf-8' | 'base64' }>;

export interface PushResult {
  sha: string;
  commitUrl: string;
  filesChanged: number;
}

/** Result of pushing a change-set to a NEW branch (partial-gen delivery). */
export interface PushToBranchResult {
  sha: string;
  /** The created branch name (microdolphin/<gap>-<slug>-<8sha>, collision-suffixed). */
  branch: string;
  commitUrl: string;
  /** Additions + deletions written in the commit. */
  filesChanged: number;
  /** The base commit the branch was forked from. */
  baseSha: string;
}

export interface GitHubStatusResult {
  connected: boolean;
  status: GitHubInstallationStatus | null;
  githubUsername: string | null;
  repoCount: number;
  hasUserAccessToken: boolean;
}

// GitHub API response types
export interface GitHubApiInstallationToken {
  token: string;
  expires_at: string;
}

export interface GitHubApiUserProfile {
  id: number;
  login: string;
  name: string | null;
  email: string | null;
  // Optional: GitHub may omit `type` on some account shapes. Callers default it
  // ((profile.type ?? 'user')) before use so a missing value can't throw.
  type?: string;
}

export interface GitHubApiEmail {
  email: string;
  primary: boolean;
  verified: boolean;
}

export interface GitHubApiRepo {
  id: number;
  name: string;
  full_name: string;
  private: boolean;
  default_branch: string;
  html_url: string;
  clone_url: string;
}

export interface GitHubApiRef {
  object: { sha: string };
}

export interface GitHubApiCommit {
  tree: { sha: string };
}

export interface GitHubApiBlob {
  sha: string;
}

export interface GitHubApiPullRequest {
  html_url: string;
  number: number;
}

export interface GitHubApiTree {
  sha: string;
}

export interface GitHubApiCommitResult {
  sha: string;
  html_url: string;
}

export interface GitHubOAuthTokenResponse {
  access_token: string;
  token_type: string;
  scope: string;
  error?: string;
  error_description?: string;
}
