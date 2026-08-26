// Auth service — business logic layer
// Orchestrates login, registration, token refresh, session management

import { createHash, randomInt } from 'node:crypto';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import type { FastifyBaseLogger } from 'fastify';
import { OAuth2Client } from 'google-auth-library';
import {
  ConflictError,
  UnauthorizedError,
  TooManyRequestsError,
  ServiceUnavailableError,
  createSessionId,
  createUserId,
  type UserId,
} from '@vessel/shared';
import { AuthRepository } from './auth.repository.js';
import { User } from './models/user.model.js';
import { Session } from './models/session.model.js';
import { hashPassword, verifyPassword, generateSecureToken } from './utils/password.util.js';
import { generateTokenPair, verifyRefreshToken } from './utils/jwt.util.js';
import { revokeUserTokensIssuedBefore } from './utils/token-epoch.util.js';
import { sendPasswordResetEmail, sendOtpEmail } from './utils/email.util.js';
import { config } from '../../config/index.js';
import type { RegisterBody, LoginBody, AuthResponse, TokenPairDto } from './types/auth.dto.js';

// Password-reset tokens live in Redis (no schema change needed). We store only
// the SHA-256 hash of the token → userId, with a short TTL, and delete it on
// first use so a token can never be replayed.
const RESET_TOKEN_TTL_SECONDS = 30 * 60; // 30 minutes
const RESET_TOKEN_PREFIX = 'pwreset:';

// OTP (email verification) Redis key schema (BE-3):
//   otp:verify:{email}   → "{codeHash}:{userId}"  (10-min TTL)
//   otp:attempts:{email} → attempt count           (30-min TTL, reset on new code)
//   otp:locked:{email}   → "1"                     (30-min TTL, set after 5 bad attempts)
//   otp:cooldown:{email} → "1"                     (30-s TTL,   anti-resend-bomb)
const OTP_TTL_SECONDS      = 10 * 60; // 10 minutes
const OTP_MAX_ATTEMPTS     = 5;
const OTP_LOCKOUT_SECONDS  = 30 * 60; // 30 minutes
const OTP_COOLDOWN_SECONDS = 30;
const OTP_VERIFY_PREFIX    = 'otp:verify:';
const OTP_ATTEMPTS_PREFIX  = 'otp:attempts:';
const OTP_LOCKED_PREFIX    = 'otp:locked:';
const OTP_COOLDOWN_PREFIX  = 'otp:cooldown:';

// Refresh-token rotation grace window. A refresh token is one-time-use and
// rotates on every /auth/refresh. When two requests that share the same cookie
// (two browser tabs, or a reload that bootstraps + lazy-loads at once) refresh
// at the same instant, only one wins the compare-and-swap rotation. Without a
// grace window the loser looks like token reuse and the whole session is
// revoked — a spurious logout. So the winner caches the freshly-issued pair,
// keyed by the consumed token's hash, for these few seconds; the loser collects
// that SAME pair instead of being revoked. The plaintext pair lives only in
// internal Redis for the window — the sessions table still stores hashes only.
const REFRESH_REPLAY_PREFIX = 'refresh:replay:';
const REFRESH_REPLAY_GRACE_SECONDS = 15;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export class AuthService {
  private readonly repository: AuthRepository;
  private readonly googleClient: OAuth2Client;

  constructor(
    db: Pool,
    private readonly redis: Redis,
  ) {
    this.repository = new AuthRepository(db);
    this.googleClient = new OAuth2Client(config.google.clientId);
  }

  /**
   * Register a new user account.
   * - Validates email uniqueness
   * - Hashes password (in worker thread)
   * - Creates user and initial session
   * - Returns tokens
   */
  async register(
    data: RegisterBody,
    meta: { userAgent: string | null; ipAddress: string | null },
    log: FastifyBaseLogger,
  ): Promise<AuthResponse> {
    // Check if email already exists
    const existing = await this.repository.findUserByEmail(data.email);
    if (existing) {
      throw new ConflictError('An account with this email already exists');
    }

    // Hash password (offloaded to worker thread)
    const passwordHash = await hashPassword(data.password);

    // Create user
    const userRecord = await this.repository.createUser(
      data.email,
      passwordHash,
      data.name,
    );
    const user = User.fromRecord(userRecord);

    // Create session and generate tokens
    const tokens = await this.createSession(user.id, meta);

    // Best-effort OTP — don't fail registration if email delivery is down.
    void this.sendVerificationOtp(data.email, log).catch((err: unknown) =>
      log.error({ err }, 'register_otp_send_failed'),
    );

    return {
      user: user.toProfileDto(),
      tokens,
    };
  }

  /**
   * Authenticate with email and password.
   * - Verifies credentials
   * - Creates new session
   * - Returns tokens
   */
  async login(
    data: LoginBody,
    meta: { userAgent: string | null; ipAddress: string | null },
  ): Promise<AuthResponse> {
    // Find user by email
    const userRecord = await this.repository.findUserByEmail(data.email);
    if (!userRecord) {
      // Use same error for both cases to prevent user enumeration
      throw new UnauthorizedError('Invalid email or password');
    }

    // Reject OAuth-only accounts from password login.
    // Generic error intentional — a specific message leaks that the email exists and uses OAuth.
    if (!userRecord.passwordHash) {
      throw new UnauthorizedError('Invalid email or password');
    }

    // Verify password
    const isValid = await verifyPassword(data.password, userRecord.passwordHash);
    if (!isValid) {
      throw new UnauthorizedError('Invalid email or password');
    }

    const user = User.fromRecord(userRecord);

    // Create session and generate tokens
    const tokens = await this.createSession(user.id, meta);

    return {
      user: user.toProfileDto(),
      tokens,
    };
  }

  /**
   * Refresh access token using refresh token.
   * - Validates refresh token
   * - Rotates refresh token (one-time use)
   * - Returns new token pair
   */
  async refresh(refreshToken: string): Promise<TokenPairDto> {
    let payload;
    try {
      payload = await verifyRefreshToken(refreshToken);
    } catch {
      throw new UnauthorizedError('Invalid or expired refresh token');
    }

    const sessionId = createSessionId(payload.jti);
    const session = await this.repository.findSessionById(sessionId);

    if (!session) {
      throw new UnauthorizedError('Session not found or revoked');
    }

    // Reject an expired session up front (independent of rotation).
    if (Session.fromRecord(session).isExpired()) {
      await this.repository.deleteSession(sessionId);
      throw new UnauthorizedError('Session has expired');
    }

    const presentedHash = this.hashToken(refreshToken);
    const newTokens = generateTokenPair(session.userId, sessionId);
    const newExpiresAt = new Date(Date.now() + config.jwt.refreshExpiryMs);

    // Compare-and-swap rotation: the UPDATE only lands if the row still holds
    // the token we were handed. Concurrent refreshes sharing one cookie thus
    // serialize at the DB — exactly one wins, no read-modify-write race.
    const won = await this.repository.rotateSession(
      sessionId,
      presentedHash,
      newTokens.refreshToken,
      newExpiresAt,
    );

    if (won) {
      const pair: TokenPairDto = {
        accessToken: newTokens.accessToken,
        refreshToken: newTokens.refreshToken,
        expiresIn: newTokens.expiresIn,
      };
      // Cache the issued pair so a sibling that lost the CAS collects the SAME
      // tokens within the grace window instead of tripping reuse-revocation.
      await this.cacheRotationResult(presentedHash, pair);
      return pair;
    }

    // Lost the CAS. Either a concurrent sibling just rotated this exact token
    // (benign — hand back the pair it cached) or this is a genuinely stale token
    // replayed outside the grace window (reuse — revoke the session).
    const cached = await this.readRotationResult(presentedHash);
    if (cached) {
      return cached;
    }

    await this.repository.deleteSession(sessionId);
    throw new UnauthorizedError('Refresh token has been revoked');
  }

  /**
   * SHA-256 (hex) — must match AuthRepository's token hashing so the CAS
   * predicate and the replay-cache key line up with what's stored in
   * `sessions.refresh_token_hash`.
   */
  private hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  /** Stash the freshly-issued pair for the grace window (best-effort). */
  private async cacheRotationResult(tokenHash: string, pair: TokenPairDto): Promise<void> {
    try {
      await this.redis.setex(
        `${REFRESH_REPLAY_PREFIX}${tokenHash}`,
        REFRESH_REPLAY_GRACE_SECONDS,
        JSON.stringify(pair),
      );
    } catch {
      // Best-effort: a missed cache only costs the unlucky concurrent refresh a
      // single spurious logout — never fail the winning refresh over Redis.
    }
  }

  /**
   * Read the pair the CAS winner issued, keyed by the consumed token's hash.
   * Brief bounded retry covers the tiny window between the winner's DB commit
   * and its Redis write, when a losing sibling may arrive a few ms early.
   */
  private async readRotationResult(tokenHash: string): Promise<TokenPairDto | null> {
    const key = `${REFRESH_REPLAY_PREFIX}${tokenHash}`;
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        const raw = await this.redis.get(key);
        if (raw) return JSON.parse(raw) as TokenPairDto;
      } catch {
        return null;
      }
      await sleep(50);
    }
    return null;
  }

  /**
   * Logout - revoke refresh token and invalidate session.
   * Also revokes the current access token via Redis.
   */
  async logout(userId: UserId, jti?: string, refreshToken?: string): Promise<void> {
    // Revoke access token in Redis (add to blocklist until expiry)
    if (jti) {
      const ttlSeconds = Math.floor(config.jwt.accessExpiryMs / 1000);
      await this.redis.setex(`revoked:${jti}`, ttlSeconds, '1');
    }

    // If refresh token provided, find and delete that specific session
    if (refreshToken) {
      try {
        const payload = await verifyRefreshToken(refreshToken);
        const sessionId = createSessionId(payload.jti);
        await this.repository.deleteSession(sessionId);
      } catch {
        // Ignore invalid refresh tokens during logout
      }
    }
  }

  /**
   * Logout from all devices - revoke all sessions for user.
   */
  async logoutAll(userId: UserId, currentJti?: string): Promise<void> {
    // Revoke current access token
    if (currentJti) {
      const ttlSeconds = Math.floor(config.jwt.accessExpiryMs / 1000);
      await this.redis.setex(`revoked:${currentJti}`, ttlSeconds, '1');
    }

    // Delete all sessions
    await this.repository.deleteAllUserSessions(userId);
  }

  /**
   * Authenticate via Google OAuth.
   * - Verifies Google ID token
   * - Finds or creates user in DB
   * - Creates session and returns JWT tokens
   */
  async googleAuth(
    idToken: string,
    meta: { userAgent: string | null; ipAddress: string | null },
  ): Promise<AuthResponse> {
    // Verify the Google ID token
    let ticket;
    try {
      ticket = await this.googleClient.verifyIdToken({
        idToken,
        audience: config.google.clientId,
      });
    } catch {
      throw new UnauthorizedError('Invalid or expired Google token');
    }

    const payload = ticket.getPayload();
    if (!payload || !payload.email || !payload.sub) {
      throw new UnauthorizedError('Google token missing required fields');
    }

    if (!payload.email_verified) {
      throw new UnauthorizedError('Google account email is not verified');
    }

    const { sub: googleId, email, name } = payload;

    // 1. Look up by Google provider ID (returning user)
    let userRecord = await this.repository.findUserByProviderId('google', googleId);

    // 2. Fall back to email (existing email/password account)
    if (!userRecord) {
      userRecord = await this.repository.findUserByEmail(email);
    }

    // 3. Create new OAuth user if not found
    if (!userRecord) {
      const displayName = name ?? email.split('@')[0] ?? 'User';
      userRecord = await this.repository.createOAuthUser(email, displayName, 'google', googleId);
    }

    const user = User.fromRecord(userRecord);
    const tokens = await this.createSession(user.id, meta);

    return {
      user: user.toProfileDto(),
      tokens,
    };
  }

  /**
   * Authenticate via GitHub OAuth (BE-5).
   * GitHub is NOT OIDC — the client sends an authorization `code`, which we
   * exchange for a user access token, then read the GitHub profile + primary
   * verified email. Mirrors googleAuth's find-or-create-then-session flow.
   */
  async githubAuth(
    code: string,
    redirectUri: string | undefined,
    meta: { userAgent: string | null; ipAddress: string | null },
  ): Promise<AuthResponse> {
    if (!config.github.clientId || !config.github.clientSecret) {
      throw new UnauthorizedError('GitHub sign-in is not configured');
    }

    // 1. Exchange the code for a user access token.
    let accessToken: string;
    try {
      const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          client_id: config.github.clientId,
          client_secret: config.github.clientSecret,
          code,
          ...(redirectUri ? { redirect_uri: redirectUri } : {}),
        }),
      });
      const tokenData = (await tokenRes.json()) as {
        access_token?: string;
        error?: string;
        error_description?: string;
      };
      if (tokenData.error || !tokenData.access_token) {
        throw new Error(tokenData.error_description ?? tokenData.error ?? 'no access_token');
      }
      accessToken = tokenData.access_token;
    } catch {
      throw new UnauthorizedError('Invalid or expired GitHub authorization code');
    }

    // 2. Fetch the GitHub profile + primary verified email.
    let githubId: string;
    let name: string | null;
    let email: string | null;
    try {
      const ghHeaders = {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'microdolphin-core-services',
      };

      const profileRes = await fetch('https://api.github.com/user', { headers: ghHeaders });
      if (!profileRes.ok) throw new Error(`profile ${profileRes.status}`);
      const profile = (await profileRes.json()) as { id: number; login: string; name: string | null; email: string | null };
      githubId = String(profile.id);
      name = profile.name ?? profile.login;
      email = profile.email;

      // The public profile email is often null — fetch the primary verified one.
      const emailsRes = await fetch('https://api.github.com/user/emails', { headers: ghHeaders });
      if (emailsRes.ok) {
        const emails = (await emailsRes.json()) as Array<{ email: string; primary: boolean; verified: boolean }>;
        const primary = emails.find((e) => e.primary && e.verified) ?? emails.find((e) => e.verified);
        if (primary) email = primary.email;
      }
    } catch {
      throw new UnauthorizedError('Could not read GitHub account profile');
    }

    if (!email) {
      throw new UnauthorizedError('GitHub account has no verified email');
    }

    // 3. Find or create — by provider id, then email, then create.
    let userRecord = await this.repository.findUserByProviderId('github', githubId);
    if (!userRecord) {
      userRecord = await this.repository.findUserByEmail(email);
    }
    if (!userRecord) {
      const displayName = name ?? email.split('@')[0] ?? 'User';
      userRecord = await this.repository.createOAuthUser(email, displayName, 'github', githubId);
    }

    const user = User.fromRecord(userRecord);
    const tokens = await this.createSession(user.id, meta);

    return { user: user.toProfileDto(), tokens };
  }

  /**
   * Authenticate via Sign in with Apple (BE-5) — SCAFFOLD.
   *
   * Apple returns an OIDC id_token (JWT signed with Apple's keys). Verifying it
   * correctly requires fetching Apple's JWKS (https://appleid.apple.com/auth/keys)
   * and validating the RS256 signature + audience (the Service ID) + issuer. That
   * needs an Apple Service ID and a private key, which are NOT yet provisioned.
   *
   * This method reads the credentials from config and FAILS LOUDLY when they are
   * absent (503) so the route is wired but obviously inert until creds + JWKS
   * verification are added. It intentionally does NOT trust an unverified token.
   *
   * TODO(BE-5 follow-up): add JWKS verification (e.g. jose / jwks-rsa) once the
   * Apple Service ID + key are provisioned, then find-or-create like googleAuth.
   */
  async appleAuth(
    _idToken: string,
    _meta: { userAgent: string | null; ipAddress: string | null },
  ): Promise<AuthResponse> {
    if (!config.apple.clientId) {
      throw new ServiceUnavailableError(
        'Sign in with Apple is not configured (missing Apple Service ID / key)',
      );
    }
    // Creds present but JWKS verification not yet implemented — refuse rather
    // than trust an unverified token.
    throw new ServiceUnavailableError(
      'Sign in with Apple is not yet available — id_token verification pending',
    );
  }

  /**
   * Begin a password reset (BE-2).
   * - Looks up the user by email.
   * - If found AND the account has a password (not OAuth-only), mints a
   *   single-use token, stores its hash in Redis, and "sends" the email.
   * - ALWAYS resolves without error so callers can return 200 unconditionally
   *   (prevents account enumeration). No-op for unknown / OAuth-only accounts.
   */
  async forgotPassword(email: string, log: FastifyBaseLogger): Promise<void> {
    const userRecord = await this.repository.findUserByEmail(email);

    // Silently no-op for unknown emails and OAuth-only accounts (no password to
    // reset). The caller still returns 200 — the response is identical either way.
    if (!userRecord || !userRecord.passwordHash) {
      return;
    }

    const token = generateSecureToken(32);
    const tokenHash = this.hashResetToken(token);

    // Store hash → userId; single-use is enforced by deleting on consume.
    await this.redis.setex(
      `${RESET_TOKEN_PREFIX}${tokenHash}`,
      RESET_TOKEN_TTL_SECONDS,
      String(userRecord.id),
    );

    // Email failures must never bubble up — the route returns 200 unconditionally
    // (anti-enumeration). Log the error so it shows in monitoring without
    // revealing to the caller whether delivery succeeded.
    try {
      await sendPasswordResetEmail(userRecord.email, token, log);
    } catch (err) {
      log.error({ err, email }, 'password_reset_email_delivery_failed');
    }
  }

  /**
   * Complete a password reset (BE-2).
   * - Validates the token against the stored hash (consumes it — single use).
   * - Hashes + persists the new password.
   * - Revokes every existing session so an attacker who triggered the reset is
   *   logged out everywhere.
   */
  async resetPassword(token: string, newPassword: string): Promise<void> {
    const tokenHash = this.hashResetToken(token);
    const key = `${RESET_TOKEN_PREFIX}${tokenHash}`;

    const userIdRaw = await this.redis.get(key);
    if (!userIdRaw) {
      throw new UnauthorizedError('Invalid or expired reset token');
    }

    // Consume the token immediately — single-use, even on later failure.
    await this.redis.del(key);

    const userId = createUserId(userIdRaw);
    const passwordHash = await hashPassword(newPassword);
    await this.repository.updatePasswordHash(userId, passwordHash);

    // Invalidate all refresh sessions — a reset should kill existing logins.
    await this.repository.deleteAllUserSessions(userId);

    // Deleting session rows only kills REFRESH tokens. Access tokens are
    // stateless and live for JWT_ACCESS_EXPIRY (7d by default), so without the
    // epoch bump an attacker holding one kept API access for a week after the
    // victim reset their password — defeating the promise in this docstring.
    await revokeUserTokensIssuedBefore(this.redis, userId, config.jwt.accessExpiryMs);
  }

  /**
   * Issue a new 6-digit OTP and send it to the user's email (BE-3).
   * Called automatically after registration and on explicit resend requests.
   * Silent no-op for unknown / already-verified accounts so callers can
   * return 200 unconditionally without leaking account existence.
   */
  async sendVerificationOtp(email: string, log: FastifyBaseLogger): Promise<void> {
    const key = email.toLowerCase().trim();
    const userRecord = await this.repository.findUserByEmail(key);
    if (!userRecord || userRecord.emailVerified) return;

    const code = String(randomInt(100000, 1000000));
    const codeHash = this.hashOtp(code);

    // Store codeHash:userId — old code replaced atomically, attempt counter reset.
    await this.redis.setex(`${OTP_VERIFY_PREFIX}${key}`, OTP_TTL_SECONDS, `${codeHash}:${String(userRecord.id)}`);
    await this.redis.del(`${OTP_ATTEMPTS_PREFIX}${key}`);
    await this.redis.setex(`${OTP_COOLDOWN_PREFIX}${key}`, OTP_COOLDOWN_SECONDS, '1');

    try {
      await sendOtpEmail(userRecord.email, code, log);
    } catch (err) {
      log.error({ err, email: key }, 'otp_email_delivery_failed');
    }
  }

  /**
   * Verify the 6-digit OTP submitted by the user (BE-3).
   * Enforces per-account attempt lockout: after 5 bad guesses the OTP is
   * deleted and a 30-minute lockout is applied.
   */
  async verifyEmail(email: string, code: string): Promise<void> {
    const key = email.toLowerCase().trim();

    const locked = await this.redis.get(`${OTP_LOCKED_PREFIX}${key}`);
    if (locked) {
      throw new UnauthorizedError('Too many failed attempts — please request a new code.');
    }

    const stored = await this.redis.get(`${OTP_VERIFY_PREFIX}${key}`);
    if (!stored) {
      throw new UnauthorizedError('Verification code not found or expired.');
    }

    const [storedHash, rawUserId] = stored.split(':');
    if (this.hashOtp(code) !== storedHash) {
      const attempts = await this.redis.incr(`${OTP_ATTEMPTS_PREFIX}${key}`);
      await this.redis.expire(`${OTP_ATTEMPTS_PREFIX}${key}`, OTP_LOCKOUT_SECONDS);

      if (attempts >= OTP_MAX_ATTEMPTS) {
        await this.redis.setex(`${OTP_LOCKED_PREFIX}${key}`, OTP_LOCKOUT_SECONDS, '1');
        await this.redis.del(`${OTP_VERIFY_PREFIX}${key}`);
        await this.redis.del(`${OTP_ATTEMPTS_PREFIX}${key}`);
        throw new UnauthorizedError('Too many failed attempts — please request a new code.');
      }

      const remaining = OTP_MAX_ATTEMPTS - attempts;
      throw new UnauthorizedError(
        `Invalid verification code — ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`,
      );
    }

    // Correct code — consume all OTP keys and mark the account verified.
    await Promise.all([
      this.redis.del(`${OTP_VERIFY_PREFIX}${key}`),
      this.redis.del(`${OTP_ATTEMPTS_PREFIX}${key}`),
      this.redis.del(`${OTP_LOCKED_PREFIX}${key}`),
    ]);

    await this.repository.markEmailVerified(createUserId(rawUserId!));
  }

  /**
   * Resend a verification OTP (BE-3).
   * Enforces a 30-second cooldown (anti-OTP-bomb) and respects the lockout
   * window. Always returns successfully for unknown / already-verified emails
   * to avoid account enumeration.
   */
  async resendOtp(email: string, log: FastifyBaseLogger): Promise<void> {
    const key = email.toLowerCase().trim();

    const onCooldown = await this.redis.get(`${OTP_COOLDOWN_PREFIX}${key}`);
    if (onCooldown) {
      throw new TooManyRequestsError('Please wait 30 seconds before requesting another code.');
    }

    const locked = await this.redis.get(`${OTP_LOCKED_PREFIX}${key}`);
    if (locked) {
      throw new TooManyRequestsError('Account is locked — please wait 30 minutes before requesting a new code.');
    }

    await this.sendVerificationOtp(email, log);
  }

  // --- Private Helpers ---

  /** SHA-256 of a raw reset token — only the hash is ever stored. */
  private hashResetToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  /** SHA-256 of a raw OTP code — only the hash is ever stored. */
  private hashOtp(code: string): string {
    return createHash('sha256').update(code).digest('hex');
  }

  /**
   * Create a new session and return token pair.
   */
  private async createSession(
    userId: UserId,
    meta: { userAgent: string | null; ipAddress: string | null },
  ): Promise<TokenPairDto> {
    const expiresAt = new Date(Date.now() + config.jwt.refreshExpiryMs);

    // Generate session ID first, use it to sign the refresh token so jti matches
    const sessionId = createSessionId(crypto.randomUUID());
    const tokens = generateTokenPair(userId, sessionId);

    // Create session with the same ID that's embedded in the refresh token
    await this.repository.createSession(
      userId,
      sessionId,
      tokens.refreshToken,
      expiresAt,
      meta.userAgent,
      meta.ipAddress,
    );

    return {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresIn: tokens.expiresIn,
    };
  }
}
