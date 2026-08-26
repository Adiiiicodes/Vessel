// Git utility helpers for repository operations

/**
 * Sanitises a repository name for use on GitHub.
 * Converts to lowercase, replaces spaces with hyphens,
 * and strips any characters that are not alphanumeric or hyphens.
 */
export function sanitiseRepoName(name: string): string {
  return name
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-]/g, '');
}

/**
 * Generates a fallback repository name by appending a random 4-digit suffix.
 * Used when the original name is already taken on GitHub.
 */
export function generateFallbackRepoName(baseName: string): string {
  const suffix = Math.floor(Math.random() * 9000 + 1000);
  return `${baseName}-${suffix}`;
}

/**
 * Parses a full repository name in owner/repo format into its components.
 * Throws if the format is invalid.
 */
export function parseRepoFullName(fullName: string): { owner: string; repo: string } {
  const parts = fullName.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`Invalid repository full name: ${fullName}. Expected format: owner/repo`);
  }
  return { owner: parts[0], repo: parts[1] };
}

/**
 * Builds the bot committer email using GitHub's no-reply email convention.
 * Format: {appId}+{botSlug}[bot]@users.noreply.github.com
 */
export function buildBotEmail(appId: string, botSlug: string): string {
  return `${appId}+${botSlug}[bot]@users.noreply.github.com`;
}
