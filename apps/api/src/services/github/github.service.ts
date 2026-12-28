// GitHub App service — orchestrates OAuth, token management, repo operations, and webhooks

import { randomBytes, createCipheriv, createDecipheriv, createHmac, timingSafeEqual } from 'node:crypto';
import jwt from 'jsonwebtoken';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../config/index.js';
import { GitHubRepository } from './github.repository.js';
import {
  GitHubInstallStateError,
  GitHubNotConnectedError,
  GitHubRateLimitError,
  GitHubRepoConflictError,
  GitHubSecretScanError,
  GitHubWebhookSignatureError,
} from './utils/github-errors.js';
import { isSecretBearingEnvFile } from '../../utils/env-file.util.js';
import { scanForSecrets, type ScanFile } from '../controller/secret-scan.js';
import type {
  CreateRepoOptions,
  FileMap,
  GitHubApiBlob,
  GitHubApiCommit,
  GitHubApiCommitResult,
  GitHubApiEmail,
  GitHubApiInstallationToken,
  GitHubApiPullRequest,
  GitHubApiRef,
  GitHubApiBranch,
  GitHubApiRepo,
  GitHubApiTree,
  GitHubApiUserProfile,
  GitHubBranch,
  GitHubOAuthTokenResponse,
  GitHubRepo,
  GitHubRepositoryRecord,
  GitHubStatusResult,
  PushResult,
  PushToBranchResult,
} from './types/github.types.js';
import type { Delivery } from '../generation/types/partial-gen.types.js';

const GITHUB_API_BASE = 'https://api.github.com';

// ─── Pre-push safety gate ────────────────────────────────────────────────────

/**
 * The single choke point every push to a user's repository passes through.
 *
 * Two guarantees, applied here rather than at each call site so that `POST
 * /push` (arbitrary client-supplied files), `POST /push-project/:projectId`
 * (container snapshot) and the partial-gen PR delivery all inherit them:
 *
 *  1. Framework-loaded dotenv files are dropped. core-services writes real
 *     credentials into them at preview-boot time (Neon DSN, AUTH_SECRET, and
 *     the app-payments broker token), and the container snapshot used to carry
 *     them verbatim into the user's repo. See env-file.util.ts.
 *  2. The remaining text files are scanned for secrets and the push is BLOCKED
 *     on any high/critical finding. `scanForSecrets` already fails closed, so an
 *     internal error blocks rather than opens the edge.
 *
 * Base64 (binary) entries are not scanned — the patterns are text-oriented and
 * base64 would only produce entropy noise.
 *
 * @throws GitHubSecretScanError when a secret is found or the scan fails.
 */
function guardPushPayload(
  files: FileMap,
  log: FastifyBaseLogger,
  context: { userId: string; projectId: string; operation: string },
): FileMap {
  const safe: FileMap = new Map();
  const droppedEnvFiles: string[] = [];

  for (const [path, entry] of files) {
    if (isSecretBearingEnvFile(path)) {
      droppedEnvFiles.push(path);
      continue;
    }
    safe.set(path, entry);
  }

  if (droppedEnvFiles.length > 0) {
    log.info(
      { ...context, dropped: droppedEnvFiles, count: droppedEnvFiles.length },
      'github_push_dropped_env_files',
    );
  }

  const scanTargets: ScanFile[] = [];
  for (const [path, entry] of safe) {
    if (entry.encoding === 'base64') continue;
    scanTargets.push({ path, content: entry.content });
  }

  const result = scanForSecrets(scanTargets);
  if (result.blocked) {
    const locations = result.findings.map((f) => `${f.path}:${f.line}`);
    log.error(
      {
        ...context,
        failedClosed: result.failedClosed,
        findings: result.findings.map((f) => ({
          path: f.path,
          line: f.line,
          pattern: f.patternName,
          severity: f.severity,
        })),
      },
      'github_push_blocked_by_secret_scan',
    );
    throw new GitHubSecretScanError(locations, result.failedClosed);
  }

  return safe;
}

// ─── Crypto helpers ──────────────────────────────────────────────────────────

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

// ─── GitHub fetch helper ─────────────────────────────────────────────────────

interface GitHubFetchOptions {
  method?: string;
  body?: unknown;
  accept?: string;
}

export async function githubFetch<T>(
  url: string,
  options: GitHubFetchOptions,
  token: string,
  log: FastifyBaseLogger,
): Promise<T> {
  const headers: Record<string, string> = {
    Accept: options.accept ?? 'application/vnd.github+json',
    'User-Agent': 'vessel',
    Authorization: `Bearer ${token}`,
  };
  if (options.body) {
    headers['Content-Type'] = 'application/json';
  }

  const fetchInit: RequestInit = {
    method: options.method ?? 'GET',
    headers,
  };
  if (options.body !== undefined) {
    fetchInit.body = JSON.stringify(options.body);
  }

  // Retry loop for GitHub's *secondary* rate limit (too many concurrent/rapid
  // writes — distinct from the primary hourly budget). These come back as 403 or
  // 429 with a Retry-After header and/or a "secondary rate limit" body; we honor
  // Retry-After (else exponential backoff + jitter) and retry. The primary budget
  // exhaustion (X-RateLimit-Remaining: 0) still surfaces as GitHubRateLimitError.
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, fetchInit);

    const remaining = response.headers.get('X-RateLimit-Remaining');
    const resetHeader = response.headers.get('X-RateLimit-Reset');
    const resetAt = resetHeader ? new Date(parseInt(resetHeader, 10) * 1000) : null;

    if (remaining !== null && resetAt !== null) {
      log.debug({ rateLimitRemaining: remaining, rateLimitReset: resetAt.toISOString() }, 'GitHub rate limit');
      if (parseInt(remaining, 10) < 100) {
        log.warn({ rateLimitRemaining: remaining, rateLimitReset: resetAt.toISOString() }, 'GitHub rate limit low');
      }
      if (parseInt(remaining, 10) === 0) {
        throw new GitHubRateLimitError(resetAt);
      }
    }

    if (response.ok) {
      return response.json() as Promise<T>;
    }

    const body = await response.text().catch(() => '');
    const retryAfterHeader = response.headers.get('Retry-After');
    const retryAfterSec = retryAfterHeader ? parseInt(retryAfterHeader, 10) : null;
    const isSecondaryRateLimit =
      (response.status === 403 || response.status === 429) &&
      ((retryAfterSec !== null && !Number.isNaN(retryAfterSec)) ||
        /secondary rate limit|abuse detection/i.test(body));

    if (isSecondaryRateLimit && attempt < MAX_RATE_LIMIT_RETRIES) {
      const backoffMs =
        retryAfterSec !== null && !Number.isNaN(retryAfterSec)
          ? retryAfterSec * 1000
          : Math.min(60_000, 1000 * 2 ** attempt) + Math.floor(Math.random() * 500);
      log.warn(
        { url, status: response.status, attempt, backoffMs, retryAfterSec },
        'github_secondary_rate_limit_backoff',
      );
      await sleep(backoffMs);
      continue;
    }

    throw new Error(`GitHub API error ${response.status} ${response.statusText}: ${body}`);
  }
}

/** Max blob POSTs in flight at once — keeps a big diff under GitHub's secondary
 *  (concurrent-write) rate limit, which trips well before the primary budget. */
export const BLOB_CONCURRENCY = 8;
/** Retry budget for secondary-rate-limit / abuse 403s + 429s in {@link githubFetch}. */
const MAX_RATE_LIMIT_RETRIES = 5;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Run `fn` over `items` with at most `limit` in flight at once, preserving input
 * order in the result. Bounds concurrency for large fan-outs (e.g. blob creation
 * on a big change-set) so we don't fire hundreds of simultaneous writes.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!, index);
    }
  };
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, () => worker());
  await Promise.all(workers);
  return results;
}

/** Sanitize a string into a git-ref-safe slug (lowercase alnum + single dashes). */
function slugifyRef(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'gen'
  );
}

// ─── GitHubService ────────────────────────────────────────────────────────────

export class GitHubService {
  private readonly repo: GitHubRepository;

  constructor(
    private readonly db: Pool,
    private readonly redis: Redis,
    private readonly config: AppConfig,
    private readonly log: FastifyBaseLogger,
  ) {
    this.repo = new GitHubRepository(db);
  }

  // ─── JWT + Token Management ────────────────────────────────────────────────

  /**
   * Generates a GitHub App JWT for authenticating as the GitHub App itself.
   * The JWT is signed with the App's RSA private key and is valid for 10 minutes.
   * @returns Signed JWT string
   */
  generateJWT(): string {
    const { privateKey, appId } = this.config.github;

    if (!privateKey || privateKey.trim() === '') {
      throw new GitHubNotConnectedError('GitHub App private key is not configured.');
    }

    // If the private key doesn't look like a PEM, try to decode from base64
    const pem = privateKey.startsWith('-----BEGIN')
      ? privateKey
      : Buffer.from(privateKey, 'base64').toString('utf-8');

    const now = Math.floor(Date.now() / 1000);
    const payload = {
      iat: now - 60,
      exp: now + 600,
      iss: appId,  // GitHub requires the numeric App ID here, not the client_id
    };

    return jwt.sign(payload, pem, { algorithm: 'RS256' });
  }

  /**
   * Returns a short-lived installation access token for the given installation ID.
   * Tokens are cached in Redis for their TTL minus a 5-minute buffer.
   * @param installationId GitHub's numeric installation ID
   * @returns Installation access token string
   */
  async getInstallationToken(installationId: number): Promise<string> {
    // Reject sentinel/invalid IDs early — GitHub returns 404 for installation 0,
    // which would otherwise pollute logs and consume retry budget.
    if (!Number.isInteger(installationId) || installationId <= 0) {
      throw new GitHubNotConnectedError('GitHub App is not installed. Please complete the install flow.');
    }

    const cacheKey = `github:token:${installationId}`;

    const cached = await this.redis.get(cacheKey);
    if (cached) {
      return cached;
    }

    const appJwt = this.generateJWT();

    let lastError: Error | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const tokenData = await githubFetch<GitHubApiInstallationToken>(
          `${GITHUB_API_BASE}/app/installations/${installationId}/access_tokens`,
          { method: 'POST' },
          appJwt,
          this.log,
        );

        // A missing/garbage expires_at makes new Date(...).getTime() NaN, so ttl
        // is NaN. NaN fails the `> 0` test, so the token would never be cached
        // and we'd re-mint (and burn API budget) on every single call. Guard
        // with Number.isFinite and log the anomaly so the cache miss is
        // observable rather than a silent re-mint storm.
        const ttl = Math.floor(
          (new Date(tokenData.expires_at).getTime() - Date.now()) / 1000,
        ) - 300;

        if (Number.isFinite(ttl) && ttl > 0) {
          await this.redis.setex(cacheKey, ttl, tokenData.token);
        } else {
          this.log.warn(
            { installationId, expiresAt: tokenData.expires_at },
            'installation_token_uncacheable_ttl',
          );
        }

        this.log.info({ installationId, ttl }, 'Installation token refreshed');
        return tokenData.token;
      } catch (err) {
        const error = err as Error;
        if (error.message.includes('503')) {
          lastError = error;
          const backoff = 500 * Math.pow(2, attempt);
          await new Promise((resolve) => setTimeout(resolve, backoff));
          continue;
        }
        if (error.message.includes('404')) {
          // The App can no longer see this installation (uninstalled, transferred,
          // or our App credentials don't own it). Mark it removed so future calls
          // surface a clean "reconnect" error instead of looping 404s, and drop
          // any stale cached token.
          this.log.warn(
            { installationId },
            'GitHub returned 404 minting installation token — marking installation removed',
          );
          try {
            await this.repo.updateInstallationStatus(installationId, 'removed');
            await this.redis.del(cacheKey);
          } catch (cleanupErr) {
            this.log.error(
              { err: cleanupErr, installationId },
              'Failed to mark stale installation as removed',
            );
          }
          throw new GitHubNotConnectedError(
            'GitHub installation is no longer accessible. Please reconnect GitHub.',
          );
        }
        throw err;
      }
    }

    throw lastError ?? new Error('Failed to get installation token after retries');
  }

  /**
   * Resolves the installation token for the given user by looking up their active
   * GitHub installation and returning the corresponding installation access token.
   * @param userId Internal UUID of the platform user
   * @returns Installation access token string
   */
  async getTokenForUser(userId: string): Promise<string> {
    const installation = await this.repo.findInstallationByUserId(userId);
    if (!installation || installation.status !== 'active') {
      throw new GitHubNotConnectedError(
        'No active GitHub installation found. Please reconnect GitHub.',
      );
    }
    return this.getInstallationToken(installation.installationId);
  }

  /**
   * Revokes the cached installation token in Redis, forcing re-authentication
   * on next use. Used when an installation is suspended or removed.
   * @param installationId GitHub's numeric installation ID
   */
  async revokeInstallationToken(installationId: number): Promise<void> {
    const cacheKey = `github:token:${installationId}`;
    await this.redis.del(cacheKey);
    this.log.info({ installationId }, 'Installation token revoked from cache');
  }

  // ─── OAuth Flow ────────────────────────────────────────────────────────────

  /**
   * Begins the GitHub OAuth App authorisation flow.
   * Generates a random CSRF state token, stores it in Redis with the user ID,
   * and returns the GitHub authorisation URL.
   * @param userId Internal UUID of the platform user initiating the connection
   * @returns GitHub OAuth authorisation URL to redirect the user to
   */
  async initiateConnection(
    userId: string,
    returnProjectId?: string,
    returnSessionId?: string,
  ): Promise<string> {
    const state = randomBytes(32).toString('hex');
    // JSON payload (mirrors initiateAppInstall) so an OAuth-only (re)connect —
    // e.g. token expiry mid-import — can also carry a return-trip target.
    // handleCallback already parses both this shape and the legacy plain-string
    // form, so existing in-flight states from before this change still work.
    const payload = JSON.stringify({
      userId,
      returnProjectId: returnProjectId ?? null,
      returnSessionId: returnSessionId ?? null,
    });
    await this.redis.setex(`github:oauth:state:${state}`, 600, payload);

    const params = new URLSearchParams({
      client_id: this.config.github.clientId,
      redirect_uri: this.config.github.callbackUrl,
      state,
      allow_signup: 'false',
    });

    return `https://github.com/login/oauth/authorize?${params.toString()}`;
  }

  /**
   * Handles the OAuth callback from GitHub after the user authorises the App.
   * Validates the CSRF state, exchanges the code for a user access token,
   * fetches the user's GitHub profile and primary email, encrypts the token,
   * and upserts the installation record.
   * @param code OAuth authorisation code from GitHub
   * @param state CSRF state token returned by GitHub
   */
  async handleCallback(
    code: string,
    state: string,
  ): Promise<{ returnProjectId: string | null; returnSessionId: string | null }> {
    // 1. Validate CSRF state. The stored value is either a plain userId string
    //    (legacy /connect flow) or a JSON {userId, returnProjectId, returnSessionId}
    //    payload written by initiateAppInstall — handle both.
    const storedValue = await this.redis.get(`github:oauth:state:${state}`);
    if (!storedValue) {
      throw new GitHubWebhookSignatureError(
        'OAuth state expired or invalid. Possible CSRF attack.',
      );
    }
    await this.redis.del(`github:oauth:state:${state}`);

    let storedUserId = '';
    let returnProjectId: string | null = null;
    let returnSessionId: string | null = null;
    if (storedValue.startsWith('{')) {
      try {
        const parsed = JSON.parse(storedValue) as {
          userId?: string;
          returnProjectId?: string | null;
          returnSessionId?: string | null;
        };
        storedUserId = parsed.userId ?? '';
        returnProjectId = parsed.returnProjectId ?? null;
        returnSessionId = parsed.returnSessionId ?? null;
      } catch {
        storedUserId = '';
      }
    } else {
      storedUserId = storedValue;
    }
    if (!storedUserId) {
      throw new GitHubWebhookSignatureError(
        'OAuth state expired or invalid. Possible CSRF attack.',
      );
    }

    // 2. Exchange code for user access token
    const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        client_id: this.config.github.clientId,
        client_secret: this.config.github.clientSecret,
        code,
        redirect_uri: this.config.github.callbackUrl,
      }),
    });

    const tokenData = (await tokenResponse.json()) as GitHubOAuthTokenResponse;
    if (tokenData.error) {
      throw new Error(`GitHub OAuth error: ${tokenData.error_description ?? tokenData.error}`);
    }

    const userAccessToken = tokenData.access_token;

    // 3. Fetch user profile
    const profile = await githubFetch<GitHubApiUserProfile>(
      `${GITHUB_API_BASE}/user`,
      {},
      userAccessToken,
      this.log,
    );

    // 4. Fetch primary email — best-effort; 403 means the App lacks "Email addresses" permission
    let primaryEmail: string | null = null;
    try {
      const emails = await githubFetch<GitHubApiEmail[]>(
        `${GITHUB_API_BASE}/user/emails`,
        {},
        userAccessToken,
        this.log,
      );
      primaryEmail = emails.find((e) => e.primary)?.email ?? null;
    } catch (err) {
      this.log.warn({ err }, 'Could not fetch user emails — proceeding without email');
    }

    // 5. Encrypt user access token
    const encryptedToken = this.config.github.tokenEncryptionKey
      ? encryptToken(userAccessToken, this.config.github.tokenEncryptionKey)
      : null;

    // 6. Try to get installation ID from GitHub
    let installationId = 0;
    try {
      const appJwt = this.generateJWT();
      const installationData = await githubFetch<{ id: number }>(
        `${GITHUB_API_BASE}/users/${profile.login}/installation`,
        {},
        appJwt,
        this.log,
      );
      installationId = installationData.id;
    } catch (err) {
      const error = err as Error;
      if (!error.message.includes('404')) {
        this.log.warn({ err }, 'Could not fetch installation ID for user');
      }
      // installationId remains 0 — not yet installed
    }

    // 7. Upsert github_installations record.
    // installationId === 0 means OAuth completed but the App isn't installed yet;
    // mark 'pending_install' so getStatus reports connected=false and downstream
    // code never tries to mint a token for installation 0 (GitHub returns 404).
    await this.repo.upsertInstallation({
      userId: storedUserId,
      installationId,
      githubUsername: profile.login,
      githubEmail: primaryEmail,
      // profile.type is external GitHub data and can be absent on some account
      // shapes; calling .toLowerCase() on undefined throws and 500s the OAuth
      // callback. Default to 'user' (matches the github_installations column
      // default) so a missing type never breaks the connect flow.
      accountType: (profile.type ?? 'user').toLowerCase(),
      status: installationId > 0 ? 'active' : 'pending_install',
      userAccessTokenEncrypted: encryptedToken,
    });

    this.log.info({ userId: storedUserId, githubUsername: profile.login }, 'GitHub OAuth callback completed');

    // Also drop the parallel install:state key so a leaked URL can't be replayed
    // through /setup after we've already consumed the oauth:state side.
    await this.redis.del(`github:install:state:${state}`);

    return { returnProjectId, returnSessionId };
  }

  /**
   * Begins the GitHub App installation flow.
   * Issues a single-use state token (Redis, 10 min TTL) bound to the initiating user
   * and returns the GitHub App install URL with that state. The state is required
   * on the /setup callback so installations can only be linked to the user who
   * initiated the flow — not to whoever happens to be logged in when GitHub
   * redirects back.
   * @param userId Internal UUID of the platform user initiating the install
   * @returns GitHub App install URL the browser should be redirected to
   */
  async initiateAppInstall(
    userId: string,
    returnProjectId?: string,
    returnSessionId?: string,
  ): Promise<string> {
    if (!userId) {
      throw new GitHubInstallStateError('Authenticated user is required to initiate install.');
    }
    const state = randomBytes(32).toString('hex');
    // Store as JSON so we can carry an optional return-trip project id and/or
    // partial-gen session id without breaking the bound-user trust anchor. Older
    // state values (plain userId strings) are still recognised by
    // handleSetupRedirect for backwards compat.
    const payload = JSON.stringify({
      userId,
      returnProjectId: returnProjectId ?? null,
      returnSessionId: returnSessionId ?? null,
    });
    // Write under BOTH key prefixes:
    //   github:install:state:* → consumed by /setup (App-install-only flow)
    //   github:oauth:state:*   → consumed by /callback when the GitHub App is
    //     configured with "Request user authorization (OAuth) during install"
    //     and GitHub redirects to the Callback URL after Install & Authorize.
    // Whichever path GitHub takes, the state lookup succeeds.
    await this.redis.setex(`github:install:state:${state}`, 600, payload);
    await this.redis.setex(`github:oauth:state:${state}`, 600, payload);

    const params = new URLSearchParams({ state });
    return `https://github.com/apps/${this.config.github.appSlug}/installations/new?${params.toString()}`;
  }

  /**
   * Processes the redirect GitHub sends after an App installation.
   * Requires a single-use state token issued by initiateAppInstall: the state
   * binds the installation to the user who started the flow, preventing
   * installation-id plant attacks where an attacker tricks a victim into
   * having a foreign installation linked to their account.
   * @param installationId GitHub's numeric installation ID
   * @param setupAction The setup_action query param ('install' | 'update')
   * @param state Single-use state token issued by initiateAppInstall
   * @returns Redirect URL for the browser
   */
  async handleSetupRedirect(
    installationId: number,
    setupAction: string,
    state: string | undefined,
  ): Promise<string> {
    if (!state) {
      throw new GitHubInstallStateError('Missing install state token.');
    }
    if (!Number.isInteger(installationId) || installationId <= 0) {
      throw new GitHubInstallStateError('Invalid installation_id.');
    }

    const stateKey = `github:install:state:${state}`;
    const stateValue = await this.redis.get(stateKey);
    // Refuse anything that doesn't tie back to a real user — covers missing/expired
    // state and the "empty userId" persistence case the audit flagged.
    if (!stateValue) {
      throw new GitHubInstallStateError('Install state expired or invalid.');
    }
    // Single-use: consume the state immediately so a leaked URL can't be replayed.
    await this.redis.del(stateKey);

    // Parse JSON payload {userId, returnProjectId?, returnSessionId?}; fall back
    // to plain-string userId for state rows written by the previous code path.
    let boundUserId = '';
    let returnProjectId: string | null = null;
    let returnSessionId: string | null = null;
    if (stateValue.startsWith('{')) {
      try {
        const parsed = JSON.parse(stateValue) as {
          userId?: string;
          returnProjectId?: string | null;
          returnSessionId?: string | null;
        };
        boundUserId = parsed.userId ?? '';
        returnProjectId = parsed.returnProjectId ?? null;
        returnSessionId = parsed.returnSessionId ?? null;
      } catch {
        boundUserId = '';
      }
    } else {
      boundUserId = stateValue;
    }
    if (!boundUserId) {
      throw new GitHubInstallStateError('Install state expired or invalid.');
    }

    const existing = await this.repo.findInstallationByInstallationId(installationId);
    // The state proves WHO is calling, not that the installation is theirs:
    // `installation_id` is a small sequential integer in a public query string.
    // So a row that belongs to somebody else is re-pointed only when the caller
    // has already proved, through OAuth, that they are the GitHub account the
    // installation is on. Anything else is refused rather than linked.
    // ponytail: username match only, so an ORG installation cannot be claimed
    // this way; check GET /user/installations with the user's token if org
    // installs ever need to work.
    let mayLink = existing !== null && existing.userId === boundUserId;
    if (existing && !mayLink) {
      const own = await this.repo.findInstallationByUserId(boundUserId);
      mayLink =
        own !== null &&
        own.githubUsername !== '' &&
        own.githubUsername.toLowerCase() === existing.githubUsername.toLowerCase();
      if (!mayLink) {
        this.log.warn(
          { userId: boundUserId, installationId },
          'github_setup_refused_foreign_installation',
        );
        throw new GitHubInstallStateError('This installation belongs to another account.');
      }
    }
    if (existing) {
      // Link this installation to the user who initiated the install.
      await this.repo.upsertInstallation({
        userId: boundUserId,
        installationId,
        githubUsername: existing.githubUsername,
        githubEmail: existing.githubEmail,
        accountType: existing.accountType,
        status: 'active',
      });
    }

    // A partial-gen session takes priority: send the browser back into the
    // import wizard at the exact session so the user resumes where they paused
    // to install the App.
    if (returnSessionId) {
      return `${this.config.github.frontendUrl}/import?session=${encodeURIComponent(returnSessionId)}&gh=just-connected`;
    }

    // When a return-trip projectId was carried through the state, send the
    // browser back to that project view with a marker the frontend reads to
    // kick off the post-connect push.
    if (returnProjectId) {
      return `${this.config.github.frontendUrl}/?projectId=${encodeURIComponent(returnProjectId)}&gh=just-connected`;
    }

    if (setupAction === 'install') {
      return `${this.config.github.frontendUrl}/github/connect`;
    }
    return `${this.config.github.frontendUrl}/dashboard?github=connected`;
  }

  // ─── Repository Management ─────────────────────────────────────────────────

  /**
   * Creates a new GitHub repository for the user using their OAuth user access token.
   * Sanitises the repository name, calls the GitHub API, and persists the repo record.
   * @param userId Internal UUID of the platform user
   * @param projectId Internal UUID of the CodelessCreator project to link
   * @param options Repository creation options (name, description, visibility, etc.)
   * @returns The created GitHubRepo record
   */
  async createRepository(
    userId: string,
    projectId: string,
    options: CreateRepoOptions,
  ): Promise<GitHubRepo> {
    const installation = await this.repo.findInstallationByUserId(userId);
    if (!installation || installation.status !== 'active') {
      throw new GitHubNotConnectedError();
    }
    if (!installation.userAccessTokenEncrypted) {
      throw new GitHubNotConnectedError('GitHub user access token not available. Please reconnect.');
    }

    const userToken = decryptToken(
      installation.userAccessTokenEncrypted,
      this.config.github.tokenEncryptionKey,
    );

    // Sanitise repo name: lowercase, spaces to hyphens, remove non-alphanumeric except hyphens
    const sanitisedName = options.name
      .toLowerCase()
      .replace(/\s+/g, '-')
      .replace(/[^a-z0-9-]/g, '');

    const createBody = {
      name: sanitisedName,
      description: options.description ?? '',
      private: options.isPrivate ?? true,
      auto_init: options.autoInit ?? true,
      gitignore_template: 'Node',
      license_template: 'mit',
    };

    let apiRepo: GitHubApiRepo;
    try {
      apiRepo = await githubFetch<GitHubApiRepo>(
        `${GITHUB_API_BASE}/user/repos`,
        { method: 'POST', body: createBody },
        userToken,
        this.log,
      );
    } catch (err) {
      const error = err as Error;
      if (error.message.includes('422')) {
        // Name conflict — retry with random suffix
        const suffixedName = `${sanitisedName}-${Math.floor(Math.random() * 9000 + 1000)}`;
        const retryBody = { ...createBody, name: suffixedName };
        try {
          apiRepo = await githubFetch<GitHubApiRepo>(
            `${GITHUB_API_BASE}/user/repos`,
            { method: 'POST', body: retryBody },
            userToken,
            this.log,
          );
        } catch {
          throw new GitHubRepoConflictError(sanitisedName);
        }
      } else {
        throw err;
      }
    }

    const repoRecord = await this.repo.insertRepository({
      installationId: installation.id,
      userId,
      githubRepoId: apiRepo.id,
      repoName: apiRepo.name,
      repoFullName: apiRepo.full_name,
      isPrivate: apiRepo.private,
      projectId,
      defaultBranch: apiRepo.default_branch,
    });

    this.log.info({ userId, projectId, repoFullName: apiRepo.full_name }, 'GitHub repository created');

    return this.repoRecordToGitHubRepo(repoRecord, apiRepo);
  }

  /**
   * Lists all repositories accessible to the user's GitHub App installation.
   * @param userId Internal UUID of the platform user
   * @returns Array of GitHubRepo records visible to the installation
   */
  async listUserRepos(userId: string): Promise<GitHubRepo[]> {
    const token = await this.getTokenForUser(userId);

    // Unpaginated, this endpoint returns GitHub's default page size (30) —
    // installations with more repos than that silently lost the rest, and the
    // import wizard's picker blamed the user's search filter. Mirror
    // listBranches' per_page=100 and follow pagination up to a sane cap.
    const REPOS_PAGE_SIZE = 100;
    const REPOS_CAP = 500;
    const apiRepos: GitHubApiRepo[] = [];
    let lastPageWasFull = false;
    for (let page = 1; page <= Math.ceil(REPOS_CAP / REPOS_PAGE_SIZE); page++) {
      const data = await githubFetch<{ repositories: GitHubApiRepo[] }>(
        `${GITHUB_API_BASE}/installation/repositories?per_page=${REPOS_PAGE_SIZE}&page=${page}`,
        {},
        token,
        this.log,
      );
      apiRepos.push(...data.repositories);
      lastPageWasFull = data.repositories.length === REPOS_PAGE_SIZE;
      if (!lastPageWasFull) break; // last page
    }
    // apiRepos.length can never exceed REPOS_CAP (the loop bound stops it there) —
    // the only real signal that more repos exist beyond the cap is hitting the
    // page limit while the last fetched page was still full.
    if (lastPageWasFull && apiRepos.length >= REPOS_CAP) {
      this.log.warn(
        { userId, fetchedCount: apiRepos.length, cap: REPOS_CAP },
        'github_list_user_repos_truncated_at_cap',
      );
    }
    const cappedApiRepos = apiRepos.slice(0, REPOS_CAP);

    const dbRepos = await this.repo.findReposByUserId(userId);
    const dbReposByGithubId = new Map(dbRepos.map((r) => [r.githubRepoId, r]));

    return cappedApiRepos.map((apiRepo) => {
      const dbRepo = dbReposByGithubId.get(apiRepo.id);
      return {
        id: dbRepo?.id ?? '',
        githubRepoId: apiRepo.id,
        name: apiRepo.name,
        fullName: apiRepo.full_name,
        isPrivate: apiRepo.private,
        defaultBranch: apiRepo.default_branch,
        htmlUrl: apiRepo.html_url,
        cloneUrl: apiRepo.clone_url,
        projectId: dbRepo?.projectId ?? null,
      };
    });
  }

  /**
   * Lists the branches of a repo the installation can access (partial-gen repo
   * picker). Uses the installation token — works for private repos, no new auth.
   * @param userId Internal UUID of the platform user
   * @param owner Repository owner (login)
   * @param repo Repository name
   */
  async listBranches(userId: string, owner: string, repo: string): Promise<GitHubBranch[]> {
    const token = await this.getTokenForUser(userId);

    const data = await githubFetch<GitHubApiBranch[]>(
      `${GITHUB_API_BASE}/repos/${owner}/${repo}/branches?per_page=100`,
      {},
      token,
      this.log,
    );

    // `commit` is external GitHub data: a malformed/legacy entry can omit it (or
    // its nested `sha`). Reading branch.commit.sha unguarded throws on the first
    // bad element and 500s the entire GET /repos/:owner/:repo/branches response,
    // hiding every good branch. Guard the nested access and default to '' so one
    // odd branch degrades to an empty sha instead of crashing the picker.
    return data.map((branch) => ({
      name: branch.name,
      protected: branch.protected,
      commitSha: branch.commit?.sha ?? '',
    }));
  }

  /**
   * Deletes a repository from GitHub and removes the local DB record.
   * Uses the user's OAuth access token to authorise the deletion.
   * @param userId Internal UUID of the platform user
   * @param repoFullName Full repository name in owner/repo format
   */
  async deleteRepository(userId: string, repoFullName: string): Promise<void> {
    const installation = await this.repo.findInstallationByUserId(userId);
    if (!installation || !installation.userAccessTokenEncrypted) {
      throw new GitHubNotConnectedError();
    }

    const userToken = decryptToken(
      installation.userAccessTokenEncrypted,
      this.config.github.tokenEncryptionKey,
    );

    await githubFetch<unknown>(
      `${GITHUB_API_BASE}/repos/${repoFullName}`,
      { method: 'DELETE' },
      userToken,
      this.log,
    );

    await this.repo.deleteRepository(repoFullName, userId);
    this.log.info({ userId, repoFullName }, 'GitHub repository deleted');
  }

  /**
   * Links an existing GitHub repository to a CodelessCreator project.
   * Fetches the repo details from GitHub and creates the local DB record.
   * @param userId Internal UUID of the platform user
   * @param projectId Internal UUID of the CodelessCreator project to link
   * @param repoFullName Full repository name in owner/repo format
   * @returns The linked GitHubRepo record
   */
  async linkExistingRepo(
    userId: string,
    projectId: string,
    repoFullName: string,
  ): Promise<GitHubRepo> {
    const installation = await this.repo.findInstallationByUserId(userId);
    if (!installation || installation.status !== 'active') {
      throw new GitHubNotConnectedError();
    }

    const token = await this.getInstallationToken(installation.installationId);

    const apiRepo = await githubFetch<GitHubApiRepo>(
      `${GITHUB_API_BASE}/repos/${repoFullName}`,
      {},
      token,
      this.log,
    );

    const repoRecord = await this.repo.insertRepository({
      installationId: installation.id,
      userId,
      githubRepoId: apiRepo.id,
      repoName: apiRepo.name,
      repoFullName: apiRepo.full_name,
      isPrivate: apiRepo.private,
      projectId,
      defaultBranch: apiRepo.default_branch,
    });

    return this.repoRecordToGitHubRepo(repoRecord, apiRepo);
  }

  // ─── Code Push via Git Data API ────────────────────────────────────────────

  /**
   * Pushes a set of files to a GitHub repository using the Git Data API.
   * Creates blobs, assembles a tree, creates a commit, and updates the branch ref.
   * All blob creation calls run in parallel for performance.
   * @param userId Internal UUID of the platform user
   * @param projectId Internal UUID of the CodelessCreator project
   * @param files Map of file paths to their content and encoding
   * @param commitMessage The commit message to use
   * @returns Result containing the new commit SHA, URL, and file count
   */
  async pushCode(
    userId: string,
    projectId: string,
    files: FileMap,
    commitMessage: string,
  ): Promise<PushResult> {
    const startTime = Date.now();

    // Drop dotenv files and block on any secret finding, BEFORE any network
    // work. Reassigns the parameter so no later line can reach the raw payload.
    files = guardPushPayload(files, this.log, { userId, projectId, operation: 'pushCode' });

    const installation = await this.repo.findInstallationByUserId(userId);
    if (!installation || installation.status !== 'active') {
      throw new GitHubNotConnectedError();
    }

    const repoRecord = await this.repo.findRepoByProjectId(projectId);
    if (!repoRecord) {
      throw new Error(`No GitHub repository linked to project ${projectId}`);
    }

    const token = await this.getInstallationToken(installation.installationId);
    const { githubUsername, githubEmail } = installation;
    const defaultBranch = repoRecord.defaultBranch;

    const [owner, repoName] = repoRecord.repoFullName.split('/') as [string, string];
    const baseUrl = `${GITHUB_API_BASE}/repos/${owner}/${repoName}`;

    // Step 1 — Get branch ref
    const refData = await githubFetch<GitHubApiRef>(
      `${baseUrl}/git/ref/heads/${defaultBranch}`,
      {},
      token,
      this.log,
    );
    const latestCommitSha = refData.object.sha;

    // Step 2 — Get commit to retrieve base tree SHA
    const commitData = await githubFetch<GitHubApiCommit>(
      `${baseUrl}/git/commits/${latestCommitSha}`,
      {},
      token,
      this.log,
    );
    const baseTreeSha = commitData.tree.sha;

    // Step 3 — Create blobs with bounded concurrency (big change-sets must stay
    // under the secondary rate limit instead of firing every blob at once).
    const treeEntries = await mapWithConcurrency(
      Array.from(files.entries()),
      BLOB_CONCURRENCY,
      async ([filePath, { content, encoding }]) => {
        const blob = await githubFetch<GitHubApiBlob>(
          `${baseUrl}/git/blobs`,
          {
            method: 'POST',
            body: {
              content,
              encoding: encoding ?? 'utf-8',
            },
          },
          token,
          this.log,
        );
        return {
          path: filePath,
          mode: '100644' as const,
          type: 'blob' as const,
          sha: blob.sha,
        };
      },
    );

    // Step 4 — Create tree
    const treeData = await githubFetch<GitHubApiTree>(
      `${baseUrl}/git/trees`,
      {
        method: 'POST',
        body: { base_tree: baseTreeSha, tree: treeEntries },
      },
      token,
      this.log,
    );
    const newTreeSha = treeData.sha;

    // Step 5 — Create commit
    const now = new Date().toISOString();
    const commitResult = await githubFetch<GitHubApiCommitResult>(
      `${baseUrl}/git/commits`,
      {
        method: 'POST',
        body: {
          message: commitMessage,
          tree: newTreeSha,
          parents: [latestCommitSha],
          author: {
            name: githubUsername,
            email: githubEmail ?? 'noreply@github.com',
            date: now,
          },
          committer: {
            // The App's OWN slug, not a literal. GitHub derives a bot
            // identity from the installed App, so a deployment whose App is
            // not called `vessel-dev` was signing its commits with somebody
            // else's name.
            name: `${this.config.github.appSlug}[bot]`,
            email: `${this.config.github.appId}+${this.config.github.appSlug}[bot]@users.noreply.github.com`,
            date: now,
          },
        },
      },
      token,
      this.log,
    );
    const newCommitSha = commitResult.sha;

    // Step 6 — Update ref
    await githubFetch<unknown>(
      `${baseUrl}/git/refs/heads/${defaultBranch}`,
      {
        method: 'PATCH',
        body: { sha: newCommitSha, force: false },
      },
      token,
      this.log,
    );

    const durationMs = Date.now() - startTime;
    const filesChanged = files.size;

    this.log.info(
      { event: 'github_push', userId, projectId, sha: newCommitSha, filesChanged, durationMs },
      'GitHub push completed',
    );

    return {
      sha: newCommitSha,
      commitUrl: commitResult.html_url,
      filesChanged,
    };
  }

  /**
   * Push a change-set to a NEW branch forked from a RECORDED base sha (B-M1-27,
   * partial-gen delivery). Unlike {@link pushCode} this does NOT base off the live
   * default-branch tip and does NOT move an existing ref — it forks from
   * `baseSha` (the commit the repo was analysed at), builds a tree of changed
   * blobs PLUS deletion entries (tree entry with `sha: null` removes a path),
   * creates a commit (author = the user, committer = the App bot), and
   * CREATEs `refs/heads/microdolphin/<gap>-<slug>-<8sha>`, suffixing on collision.
   * The PR (B-M1-28) is opened against this branch.
   */
  async pushToBranch(args: {
    userId: string;
    projectId: string;
    baseSha: string;
    gap: string;
    slug: string;
    files: FileMap;
    deletions?: string[];
    commitMessage: string;
  }): Promise<PushToBranchResult> {
    const startTime = Date.now();
    const { userId, projectId, baseSha, commitMessage } = args;
    const deletions = args.deletions ?? [];

    // Same gate as pushCode — a partial-gen PR is still a push to the user's repo.
    const files = guardPushPayload(args.files, this.log, {
      userId,
      projectId,
      operation: 'pushToBranch',
    });

    const installation = await this.repo.findInstallationByUserId(userId);
    if (!installation || installation.status !== 'active') {
      throw new GitHubNotConnectedError();
    }
    const repoRecord = await this.repo.findRepoByProjectId(projectId);
    if (!repoRecord) {
      throw new Error(`No GitHub repository linked to project ${projectId}`);
    }
    const token = await this.getInstallationToken(installation.installationId);
    const { githubUsername, githubEmail } = installation;
    const [owner, repoName] = repoRecord.repoFullName.split('/') as [string, string];
    const baseUrl = `${GITHUB_API_BASE}/repos/${owner}/${repoName}`;

    // Step 1 — fork from the RECORDED base commit: fetch it for its tree sha.
    const baseCommit = await githubFetch<GitHubApiCommit>(
      `${baseUrl}/git/commits/${baseSha}`,
      {},
      token,
      this.log,
    );
    const baseTreeSha = baseCommit.tree.sha;

    // Step 2 — blobs for additions (bounded concurrency so a big change-set stays
    // under the secondary rate limit), then deletion entries (sha:null).
    const blobEntries = await mapWithConcurrency(
      Array.from(files.entries()),
      BLOB_CONCURRENCY,
      async ([filePath, { content, encoding }]) => {
        const blob = await githubFetch<GitHubApiBlob>(
          `${baseUrl}/git/blobs`,
          { method: 'POST', body: { content, encoding: encoding ?? 'utf-8' } },
          token,
          this.log,
        );
        return {
          path: filePath,
          mode: '100644' as const,
          type: 'blob' as const,
          sha: blob.sha as string | null,
        };
      },
    );
    const deletionEntries = deletions.map((p) => ({
      path: p,
      mode: '100644' as const,
      type: 'blob' as const,
      sha: null as string | null,
    }));
    const treeEntries = [...blobEntries, ...deletionEntries];

    // Step 3 — tree on top of the base tree.
    const treeData = await githubFetch<GitHubApiTree>(
      `${baseUrl}/git/trees`,
      { method: 'POST', body: { base_tree: baseTreeSha, tree: treeEntries } },
      token,
      this.log,
    );

    // Step 4 — commit parented on the base sha (so the branch forks from base).
    const now = new Date().toISOString();
    const commitResult = await githubFetch<GitHubApiCommitResult>(
      `${baseUrl}/git/commits`,
      {
        method: 'POST',
        body: {
          message: commitMessage,
          tree: treeData.sha,
          parents: [baseSha],
          author: {
            name: githubUsername,
            email: githubEmail ?? 'noreply@github.com',
            date: now,
          },
          committer: {
            // The App's OWN slug, not a literal. GitHub derives a bot
            // identity from the installed App, so a deployment whose App is
            // not called `vessel-dev` was signing its commits with somebody
            // else's name.
            name: `${this.config.github.appSlug}[bot]`,
            email: `${this.config.github.appId}+${this.config.github.appSlug}[bot]@users.noreply.github.com`,
            date: now,
          },
        },
      },
      token,
      this.log,
    );
    const newCommitSha = commitResult.sha;

    // Step 5 — CREATE the branch ref (POST, not PATCH); suffix on collision.
    const baseName = `microdolphin/${slugifyRef(args.gap)}-${slugifyRef(args.slug)}-${baseSha.slice(0, 8)}`;
    const branch = await this.createUniqueBranchRef(baseUrl, token, baseName, newCommitSha);

    const filesChanged = files.size + deletions.length;
    this.log.info(
      {
        event: 'github_push_to_branch',
        userId,
        projectId,
        branch,
        sha: newCommitSha,
        baseSha,
        filesChanged,
        durationMs: Date.now() - startTime,
      },
      'GitHub push-to-branch completed',
    );

    return {
      sha: newCommitSha,
      branch,
      commitUrl: commitResult.html_url,
      filesChanged,
      baseSha,
    };
  }

  /**
   * CREATE refs/heads/<baseName>, appending `-2`, `-3`, … when the ref already
   * exists (GitHub returns 422 "Reference already exists"). Returns the branch
   * name that was actually created.
   */
  private async createUniqueBranchRef(
    baseUrl: string,
    token: string,
    baseName: string,
    sha: string,
  ): Promise<string> {
    for (let attempt = 0; attempt < 6; attempt++) {
      const branch = attempt === 0 ? baseName : `${baseName}-${attempt + 1}`;
      try {
        await githubFetch<unknown>(
          `${baseUrl}/git/refs`,
          { method: 'POST', body: { ref: `refs/heads/${branch}`, sha } },
          token,
          this.log,
        );
        return branch;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // 422 "Reference already exists" → try a suffixed name; anything else is fatal.
        if (attempt < 5 && /\b422\b|already exists/i.test(msg)) continue;
        throw err;
      }
    }
    // Unreachable: the loop returns or throws on the last attempt.
    throw new Error('pushToBranch: could not create a unique branch ref');
  }

  /**
   * Open a PR from `head` (the microdolphin/<…> branch) into `base` (the source
   * branch), titled/bodied from the confirmed spec (B-M1-28). When the GitHub App
   * lacks pull-request write permission the POST 403s ("Resource not accessible
   * by integration") — we fall back to a BRANCH-ONLY delivery + a compare link so
   * the user can open the PR manually. Returns the `delivery` JSONB shape (the
   * deliver endpoint B-M1-30 persists it); a compare_url is ALWAYS present.
   */
  async openPullRequest(args: {
    userId: string;
    projectId: string;
    head: string;
    base: string;
    title: string;
    body: string;
    commitSha: string;
    filesNew?: number;
    filesModified?: number;
    filesDeleted?: number;
  }): Promise<Delivery> {
    const installation = await this.repo.findInstallationByUserId(args.userId);
    if (!installation || installation.status !== 'active') {
      throw new GitHubNotConnectedError();
    }
    const repoRecord = await this.repo.findRepoByProjectId(args.projectId);
    if (!repoRecord) {
      throw new Error(`No GitHub repository linked to project ${args.projectId}`);
    }
    const token = await this.getInstallationToken(installation.installationId);
    const [owner, repoName] = repoRecord.repoFullName.split('/') as [string, string];
    const baseUrl = `${GITHUB_API_BASE}/repos/${owner}/${repoName}`;
    // Always available, even when the PR can't be opened by the App.
    const compareUrl = `https://github.com/${owner}/${repoName}/compare/${encodeURIComponent(
      args.base,
    )}...${encodeURIComponent(args.head)}`;

    const base: Omit<Delivery, 'mode' | 'pr_url' | 'pr_number'> = {
      branch: args.head,
      commit_sha: args.commitSha,
      compare_url: compareUrl,
      files_new: args.filesNew ?? 0,
      files_modified: args.filesModified ?? 0,
      files_deleted: args.filesDeleted ?? 0,
    };

    try {
      const pr = await githubFetch<GitHubApiPullRequest>(
        `${baseUrl}/pulls`,
        { method: 'POST', body: { title: args.title, head: args.head, base: args.base, body: args.body } },
        token,
        this.log,
      );
      this.log.info(
        { event: 'github_open_pr', projectId: args.projectId, prNumber: pr.number, head: args.head },
        'GitHub pull request opened',
      );
      return { ...base, mode: 'pull_request', pr_url: pr.html_url, pr_number: pr.number };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // App lacks PR permission (403 "Resource not accessible by integration") →
      // branch-only delivery + compare link. Any other error is fatal.
      if (/\b403\b|not accessible by integration/i.test(msg)) {
        this.log.warn(
          { projectId: args.projectId, head: args.head },
          'pr_permission_denied_branch_only_fallback',
        );
        return { ...base, mode: 'branch_only', pr_url: null, pr_number: null };
      }
      throw err;
    }
  }

  // ─── Webhooks ──────────────────────────────────────────────────────────────

  /**
   * Processes an incoming GitHub App webhook event.
   * Verifies the HMAC-SHA256 signature before processing any payload.
   * Handles installation lifecycle events and repository sync events.
   * @param payload Raw request body Buffer (used for HMAC verification)
   * @param signature Value of the x-hub-signature-256 header
   * @param event Value of the x-github-event header
   */
  async handleWebhook(payload: unknown, signature: string, event: string): Promise<void> {
    // 1. Verify HMAC-SHA256 signature
    const rawBuffer = payload as Buffer;
    const expected =
      'sha256=' +
      createHmac('sha256', this.config.github.webhookSecret)
        .update(rawBuffer)
        .digest('hex');

    const expectedBuf = Buffer.from(expected, 'utf-8');
    const signatureBuf = Buffer.from(signature ?? '', 'utf-8');

    // timingSafeEqual requires equal-length buffers; treat length mismatch as invalid
    if (
      expectedBuf.length !== signatureBuf.length ||
      !timingSafeEqual(expectedBuf, signatureBuf)
    ) {
      throw new GitHubWebhookSignatureError('Invalid webhook signature. Possible replay attack.');
    }

    // 2. Parse payload
    const data = JSON.parse(rawBuffer.toString('utf-8')) as Record<string, unknown>;
    const action = data['action'] as string | undefined;

    this.log.info({ event, action }, 'GitHub webhook received');

    // 3. Handle events
    if (event === 'installation') {
      const installation = data['installation'] as { id: number; account?: { login: string; type: string } } | undefined;
      if (!installation) return;

      switch (action) {
        case 'created': {
          const accountLogin = installation.account?.login ?? '';
          const accountType = installation.account?.type ?? 'User';
          await this.repo.upsertInstallation({
            userId: '', // Will be linked via OAuth flow
            installationId: installation.id,
            githubUsername: accountLogin,
            accountType: accountType.toLowerCase(),
            status: 'active',
          });
          this.log.info({ installationId: installation.id, githubUsername: accountLogin }, 'Installation created via webhook');
          break;
        }
        case 'deleted': {
          await this.repo.updateInstallationStatus(installation.id, 'removed');
          await this.revokeInstallationToken(installation.id);
          this.log.info({ installationId: installation.id }, 'Installation removed via webhook');
          break;
        }
        case 'suspended': {
          await this.repo.updateInstallationStatus(installation.id, 'suspended');
          await this.revokeInstallationToken(installation.id);
          this.log.info({ installationId: installation.id }, 'Installation suspended via webhook');
          break;
        }
        case 'unsuspended': {
          await this.repo.updateInstallationStatus(installation.id, 'active');
          this.log.info({ installationId: installation.id }, 'Installation unsuspended via webhook');
          break;
        }
      }
    } else if (event === 'installation_repositories') {
      const installation = data['installation'] as { id: number } | undefined;
      if (!installation) return;

      const installationRecord = await this.repo.findInstallationByInstallationId(installation.id);
      if (!installationRecord) {
        this.log.warn({ installationId: installation.id }, 'Webhook received for unknown installation');
        return;
      }

      if (action === 'added') {
        const reposAdded = data['repositories_added'] as GitHubApiRepo[] | undefined ?? [];
        for (const apiRepo of reposAdded) {
          await this.repo.insertRepository({
            installationId: installationRecord.id,
            userId: installationRecord.userId,
            githubRepoId: apiRepo.id,
            repoName: apiRepo.name,
            repoFullName: apiRepo.full_name,
            isPrivate: apiRepo.private,
            projectId: null,
            defaultBranch: apiRepo.default_branch,
          });
        }
        this.log.info({ installationId: installation.id, count: reposAdded.length }, 'Repos added via webhook');
      } else if (action === 'removed') {
        const reposRemoved = data['repositories_removed'] as Array<{ full_name: string }> | undefined ?? [];
        for (const repo of reposRemoved) {
          await this.repo.deleteRepository(repo.full_name, installationRecord.userId);
        }
        this.log.info({ installationId: installation.id, count: reposRemoved.length }, 'Repos removed via webhook');
      }
    }
  }

  // ─── Status + Disconnect ───────────────────────────────────────────────────

  /**
   * Returns the GitHub connection status for the given user.
   * Includes installation status, GitHub username, and repository count.
   * @param userId Internal UUID of the platform user
   * @returns Status object with connection details
   */
  async getStatus(userId: string): Promise<GitHubStatusResult> {
    const installation = await this.repo.findInstallationByUserId(userId);

    if (!installation) {
      return {
        connected: false,
        status: null,
        githubUsername: null,
        repoCount: 0,
        hasUserAccessToken: false,
      };
    }

    const repoCount = await this.repo.countReposByUserId(userId);

    return {
      connected: installation.status === 'active',
      status: installation.status,
      githubUsername: installation.githubUsername,
      repoCount,
      hasUserAccessToken: installation.userAccessTokenEncrypted !== null,
    };
  }

  /**
   * Disconnects the user's GitHub integration.
   * Marks the installation as 'removed' and removes the cached token from Redis.
   * @param userId Internal UUID of the platform user
   */
  async disconnect(userId: string): Promise<void> {
    const installation = await this.repo.findInstallationByUserId(userId);
    if (!installation) {
      throw new GitHubNotConnectedError('No GitHub installation found for this user.');
    }

    await this.repo.updateInstallationStatus(installation.installationId, 'removed');
    await this.redis.del(`github:token:${installation.installationId}`);

    this.log.info({ userId, installationId: installation.installationId }, 'GitHub installation disconnected');
  }

  // ─── Private helpers ───────────────────────────────────────────────────────

  private repoRecordToGitHubRepo(
    record: GitHubRepositoryRecord,
    apiRepo: GitHubApiRepo,
  ): GitHubRepo {
    return {
      id: record.id,
      githubRepoId: apiRepo.id,
      name: apiRepo.name,
      fullName: apiRepo.full_name,
      isPrivate: apiRepo.private,
      defaultBranch: apiRepo.default_branch,
      htmlUrl: apiRepo.html_url,
      cloneUrl: apiRepo.clone_url,
      projectId: record.projectId,
    };
  }
}
