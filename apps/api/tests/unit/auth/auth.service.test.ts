// Unit tests for AuthService
// Covers: register, login, token refresh, logout, session management.
// All I/O (DB, Redis, JWT, bcrypt) is mocked — tests business logic only.

import { vi, describe, it, expect, beforeEach } from 'vitest';
import type { Redis } from 'ioredis';

// ── Module mocks (must precede all imports) ────────────────────────────────────

vi.mock('../../../src/services/auth/auth.repository.js', () => ({
  AuthRepository: vi.fn().mockImplementation(() => ({
    findUserByEmail:       vi.fn(),
    createUser:            vi.fn(),
    createSession:         vi.fn(),
    findSessionById:       vi.fn(),
    verifyTokenHash:       vi.fn(),
    rotateSession:         vi.fn().mockResolvedValue(true),
    deleteSession:         vi.fn().mockResolvedValue(undefined),
    deleteAllUserSessions: vi.fn().mockResolvedValue(undefined),
    findUserByProviderId:  vi.fn(),
    createOAuthUser:       vi.fn(),
  })),
}));

vi.mock('../../../src/services/auth/utils/password.util.js', () => ({
  hashPassword:  vi.fn().mockResolvedValue('$2b$12$mocked-hash'),
  verifyPassword: vi.fn(),
}));

vi.mock('../../../src/services/auth/utils/jwt.util.js', () => ({
  generateTokenPair: vi.fn().mockReturnValue({
    accessToken: 'access-token-mock',
    refreshToken: 'refresh-token-mock',
    expiresIn: 900,
  }),
  verifyRefreshToken: vi.fn(),
}));

vi.mock('../../../src/config/index.js', () => ({
  config: {
    jwt: {
      accessExpiryMs: 900_000,
      refreshExpiryMs: 604_800_000,
      issuer: 'microdolphin-test',
      privateKey: 'mock-private-key',
      publicKey: 'mock-public-key',
    },
    google: {
      clientId: 'mock-google-client-id',
    },
  },
}));

const mockVerifyIdToken = vi.fn();
vi.mock('google-auth-library', () => ({
  OAuth2Client: vi.fn().mockImplementation(() => ({
    verifyIdToken: mockVerifyIdToken,
  })),
}));

// ── Imports after mocks ────────────────────────────────────────────────────────

import { AuthService } from '../../../src/services/auth/auth.service.js';
import { AuthRepository } from '../../../src/services/auth/auth.repository.js';
import { hashPassword, verifyPassword } from '../../../src/services/auth/utils/password.util.js';
import { generateTokenPair, verifyRefreshToken } from '../../../src/services/auth/utils/jwt.util.js';
import { createUserId, createSessionId } from '@vessel/shared';

// ── Fixtures ───────────────────────────────────────────────────────────────────

const USER_ID = createUserId('550e8400-e29b-41d4-a716-446655440000');
const SESSION_ID = createSessionId('660e8400-e29b-41d4-a716-446655440000');

const MOCK_USER_RECORD = {
  id: USER_ID,
  email: 'user@example.com',
  passwordHash: '$2b$12$mocked-hash',
  name: 'Test User',
  handle: 'test_user',
  bio: null,
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-01'),
};

const MOCK_SESSION_RECORD = {
  id: SESSION_ID,
  userId: USER_ID,
  refreshTokenHash: 'sha256-hash',
  userAgent: 'test-agent',
  ipAddress: '127.0.0.1',
  expiresAt: new Date(Date.now() + 604_800_000), // 7 days
  createdAt: new Date(),
  lastUsedAt: new Date(),
};

function getMockRepo() {
  const MockRepo = vi.mocked(AuthRepository);
  const result = MockRepo.mock.results[MockRepo.mock.results.length - 1];
  return result!.value as {
    findUserByEmail:       ReturnType<typeof vi.fn>;
    createUser:            ReturnType<typeof vi.fn>;
    createSession:         ReturnType<typeof vi.fn>;
    findSessionById:       ReturnType<typeof vi.fn>;
    verifyTokenHash:       ReturnType<typeof vi.fn>;
    rotateSession:         ReturnType<typeof vi.fn>;
    deleteSession:         ReturnType<typeof vi.fn>;
    deleteAllUserSessions: ReturnType<typeof vi.fn>;
    findUserByProviderId:  ReturnType<typeof vi.fn>;
    createOAuthUser:       ReturnType<typeof vi.fn>;
  };
}

function makeFakeRedis(): Redis {
  return {
    setex: vi.fn().mockResolvedValue('OK'),
    get:   vi.fn().mockResolvedValue(null),
    del:   vi.fn().mockResolvedValue(1),
  } as unknown as Redis;
}

const META = { userAgent: 'Mozilla/5.0', ipAddress: '127.0.0.1' };

// ── AuthService.register ───────────────────────────────────────────────────────

describe('AuthService.register', () => {
  let service: AuthService;
  let redis: Redis;

  beforeEach(() => {
    vi.clearAllMocks();
    redis = makeFakeRedis();
    service = new AuthService({} as any, redis);
    getMockRepo().createUser.mockResolvedValue(MOCK_USER_RECORD);
    getMockRepo().createSession.mockResolvedValue(MOCK_SESSION_RECORD);
  });

  it('returns user profile and tokens on successful registration', async () => {
    getMockRepo().findUserByEmail.mockResolvedValue(null); // no existing user

    const result = await service.register(
      { email: 'new@example.com', password: 'Password123!', name: 'New User' },
      META,
    );

    expect(result.user.email).toBe('user@example.com');
    expect(result.tokens.accessToken).toBe('access-token-mock');
    expect(result.tokens.refreshToken).toBe('refresh-token-mock');
    expect(result.tokens.expiresIn).toBe(900);
  });

  it('hashes the password before storing it', async () => {
    getMockRepo().findUserByEmail.mockResolvedValue(null);

    await service.register(
      { email: 'new@example.com', password: 'PlainPassword', name: 'User' },
      META,
    );

    expect(vi.mocked(hashPassword)).toHaveBeenCalledWith('PlainPassword');
    expect(getMockRepo().createUser).toHaveBeenCalledWith(
      'new@example.com',
      '$2b$12$mocked-hash', // hashed, not plaintext
      'User',
    );
  });

  it('throws ConflictError when email is already registered', async () => {
    getMockRepo().findUserByEmail.mockResolvedValue(MOCK_USER_RECORD); // existing user

    await expect(
      service.register({ email: 'user@example.com', password: 'Pass123!', name: 'Dup' }, META),
    ).rejects.toThrow('An account with this email already exists');
  });

  it('does NOT hash password or create user if email already exists', async () => {
    getMockRepo().findUserByEmail.mockResolvedValue(MOCK_USER_RECORD);

    await expect(service.register({ email: 'user@example.com', password: 'x', name: 'y' }, META))
      .rejects.toThrow();

    expect(vi.mocked(hashPassword)).not.toHaveBeenCalled();
    expect(getMockRepo().createUser).not.toHaveBeenCalled();
  });

  it('creates a session after successful user creation', async () => {
    getMockRepo().findUserByEmail.mockResolvedValue(null);

    await service.register({ email: 'new@example.com', password: 'pass', name: 'Name' }, META);

    expect(getMockRepo().createSession).toHaveBeenCalledOnce();
    expect(vi.mocked(generateTokenPair)).toHaveBeenCalledOnce();
  });
});

// ── AuthService.login ──────────────────────────────────────────────────────────

describe('AuthService.login', () => {
  let service: AuthService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new AuthService({} as any, makeFakeRedis());
    getMockRepo().createSession.mockResolvedValue(MOCK_SESSION_RECORD);
  });

  it('returns user profile and tokens on valid credentials', async () => {
    getMockRepo().findUserByEmail.mockResolvedValue(MOCK_USER_RECORD);
    vi.mocked(verifyPassword).mockResolvedValue(true);

    const result = await service.login({ email: 'user@example.com', password: 'correct' }, META);

    expect(result.user.email).toBe('user@example.com');
    expect(result.tokens.accessToken).toBe('access-token-mock');
  });

  it('throws UnauthorizedError when email does not exist', async () => {
    getMockRepo().findUserByEmail.mockResolvedValue(null);

    await expect(
      service.login({ email: 'ghost@example.com', password: 'pass' }, META),
    ).rejects.toThrow('Invalid email or password');
  });

  it('throws UnauthorizedError when password is wrong', async () => {
    getMockRepo().findUserByEmail.mockResolvedValue(MOCK_USER_RECORD);
    vi.mocked(verifyPassword).mockResolvedValue(false);

    await expect(
      service.login({ email: 'user@example.com', password: 'wrong' }, META),
    ).rejects.toThrow('Invalid email or password');
  });

  it('uses the same error message for wrong email vs wrong password (prevents enumeration)', async () => {
    getMockRepo().findUserByEmail.mockResolvedValue(null);
    const noUser = service.login({ email: 'ghost@example.com', password: 'p' }, META)
      .catch((e: Error) => e.message);

    getMockRepo().findUserByEmail.mockResolvedValue(MOCK_USER_RECORD);
    vi.mocked(verifyPassword).mockResolvedValue(false);
    const badPass = service.login({ email: 'user@example.com', password: 'wrong' }, META)
      .catch((e: Error) => e.message);

    expect(await noUser).toBe(await badPass);
  });

  it('does NOT call verifyPassword if user does not exist', async () => {
    getMockRepo().findUserByEmail.mockResolvedValue(null);

    await expect(service.login({ email: 'ghost@example.com', password: 'p' }, META)).rejects.toThrow();
    expect(vi.mocked(verifyPassword)).not.toHaveBeenCalled();
  });

  it('throws the generic error for OAuth-only accounts, not a provider-specific hint', async () => {
    getMockRepo().findUserByEmail.mockResolvedValue({ ...MOCK_USER_RECORD, passwordHash: null });

    const err = await service.login({ email: 'oauth@example.com', password: 'anything' }, META)
      .catch((e: Error) => e);

    expect(err.message).toBe('Invalid email or password');
    expect(err.message).not.toMatch(/google/i);
    expect(err.message).not.toMatch(/sign.in/i);
  });

  it('uses the same error message for missing email, wrong password, and OAuth-only account (prevents enumeration)', async () => {
    // Case 1: email not found
    getMockRepo().findUserByEmail.mockResolvedValue(null);
    const noUser = await service.login({ email: 'ghost@example.com', password: 'p' }, META)
      .catch((e: Error) => e.message);

    // Case 2: wrong password
    getMockRepo().findUserByEmail.mockResolvedValue(MOCK_USER_RECORD);
    vi.mocked(verifyPassword).mockResolvedValue(false);
    const badPass = await service.login({ email: 'user@example.com', password: 'wrong' }, META)
      .catch((e: Error) => e.message);

    // Case 3: OAuth-only account (no passwordHash)
    getMockRepo().findUserByEmail.mockResolvedValue({ ...MOCK_USER_RECORD, passwordHash: null });
    const oauthOnly = await service.login({ email: 'oauth@example.com', password: 'p' }, META)
      .catch((e: Error) => e.message);

    expect(noUser).toBe(badPass);
    expect(badPass).toBe(oauthOnly);
  });

  it('does NOT call verifyPassword for an OAuth-only account', async () => {
    getMockRepo().findUserByEmail.mockResolvedValue({ ...MOCK_USER_RECORD, passwordHash: null });

    await expect(service.login({ email: 'oauth@example.com', password: 'p' }, META)).rejects.toThrow();
    expect(vi.mocked(verifyPassword)).not.toHaveBeenCalled();
  });
});

// ── AuthService.refresh ────────────────────────────────────────────────────────

describe('AuthService.refresh', () => {
  let service: AuthService;
  let redis: Redis;

  beforeEach(() => {
    vi.clearAllMocks();
    redis = makeFakeRedis();
    service = new AuthService({} as any, redis);
  });

  it('returns a new token pair on valid refresh token', async () => {
    vi.mocked(verifyRefreshToken).mockResolvedValue({
      sub: USER_ID,
      jti: SESSION_ID,
      type: 'refresh',
      iat: 0,
      exp: 9999999999,
    });
    getMockRepo().findSessionById.mockResolvedValue(MOCK_SESSION_RECORD);
    getMockRepo().verifyTokenHash.mockReturnValue(true);

    const result = await service.refresh('valid-refresh-token');

    expect(result.accessToken).toBe('access-token-mock');
    expect(result.refreshToken).toBe('refresh-token-mock');
    expect(getMockRepo().rotateSession).toHaveBeenCalledOnce();
  });

  it('throws UnauthorizedError for invalid/expired refresh token', async () => {
    vi.mocked(verifyRefreshToken).mockRejectedValue(new Error('jwt expired'));

    await expect(service.refresh('expired-token')).rejects.toThrow(
      'Invalid or expired refresh token',
    );
  });

  it('throws UnauthorizedError when session does not exist in DB', async () => {
    vi.mocked(verifyRefreshToken).mockResolvedValue({
      sub: USER_ID, jti: SESSION_ID, type: 'refresh', iat: 0, exp: 9999999999,
    });
    getMockRepo().findSessionById.mockResolvedValue(null);

    await expect(service.refresh('valid-token')).rejects.toThrow('Session not found or revoked');
  });

  it('revokes session on token reuse (CAS lost + nothing in the grace cache)', async () => {
    vi.mocked(verifyRefreshToken).mockResolvedValue({
      sub: USER_ID, jti: SESSION_ID, type: 'refresh', iat: 0, exp: 9999999999,
    });
    getMockRepo().findSessionById.mockResolvedValue(MOCK_SESSION_RECORD);
    // CAS finds no row still holding this token (a stale/replayed token) and the
    // grace cache is empty (default get → null) → genuine reuse.
    getMockRepo().rotateSession.mockResolvedValue(false);

    await expect(service.refresh('reused-token')).rejects.toThrow(
      'Refresh token has been revoked',
    );
    expect(getMockRepo().deleteSession).toHaveBeenCalledOnce(); // session nuked
  });

  it('serves the cached pair (no revoke) when a concurrent refresh lost the CAS', async () => {
    vi.mocked(verifyRefreshToken).mockResolvedValue({
      sub: USER_ID, jti: SESSION_ID, type: 'refresh', iat: 0, exp: 9999999999,
    });
    getMockRepo().findSessionById.mockResolvedValue(MOCK_SESSION_RECORD);
    // A sibling won the rotation first (CAS lost) but cached its issued pair in
    // the grace window — the loser must collect that SAME pair, not be revoked.
    getMockRepo().rotateSession.mockResolvedValue(false);
    const cachedPair = { accessToken: 'sibling-access', refreshToken: 'sibling-refresh', expiresIn: 900 };
    vi.mocked(redis.get).mockResolvedValue(JSON.stringify(cachedPair));

    const result = await service.refresh('concurrently-rotated-token');

    expect(result).toEqual(cachedPair);
    expect(getMockRepo().deleteSession).not.toHaveBeenCalled(); // session preserved
  });

  it('caches the issued pair on a winning rotation', async () => {
    vi.mocked(verifyRefreshToken).mockResolvedValue({
      sub: USER_ID, jti: SESSION_ID, type: 'refresh', iat: 0, exp: 9999999999,
    });
    getMockRepo().findSessionById.mockResolvedValue(MOCK_SESSION_RECORD);
    getMockRepo().rotateSession.mockResolvedValue(true);

    await service.refresh('valid-refresh-token');

    // Winner stashes the new pair under refresh:replay:<consumed-token-hash>.
    expect(vi.mocked(redis.setex)).toHaveBeenCalledOnce();
    const [key, ttl] = vi.mocked(redis.setex).mock.calls[0]!;
    expect(String(key)).toMatch(/^refresh:replay:/);
    expect(ttl).toBe(15);
  });

  it('throws and removes session when session is expired', async () => {
    vi.mocked(verifyRefreshToken).mockResolvedValue({
      sub: USER_ID, jti: SESSION_ID, type: 'refresh', iat: 0, exp: 9999999999,
    });
    const expiredSession = {
      ...MOCK_SESSION_RECORD,
      expiresAt: new Date(Date.now() - 1_000), // 1 second ago
    };
    getMockRepo().findSessionById.mockResolvedValue(expiredSession);
    getMockRepo().verifyTokenHash.mockReturnValue(true);

    await expect(service.refresh('expired-session-token')).rejects.toThrow('Session has expired');
    expect(getMockRepo().deleteSession).toHaveBeenCalledOnce();
  });
});

// ── AuthService.logout ─────────────────────────────────────────────────────────

describe('AuthService.logout', () => {
  let service: AuthService;
  let redis: Redis;

  beforeEach(() => {
    vi.clearAllMocks();
    redis = makeFakeRedis();
    service = new AuthService({} as any, redis);
  });

  it('revokes the access token in Redis when jti is provided', async () => {
    await service.logout(USER_ID, 'some-jti');
    expect(redis.setex).toHaveBeenCalledWith('revoked:some-jti', 900, '1');
  });

  it('deletes the session when a valid refresh token is provided', async () => {
    vi.mocked(verifyRefreshToken).mockResolvedValue({
      sub: USER_ID, jti: SESSION_ID, type: 'refresh', iat: 0, exp: 9999999999,
    });

    await service.logout(USER_ID, undefined, 'valid-refresh-token');
    expect(getMockRepo().deleteSession).toHaveBeenCalledOnce();
  });

  it('silently ignores an invalid refresh token during logout', async () => {
    vi.mocked(verifyRefreshToken).mockRejectedValue(new Error('jwt expired'));

    await expect(service.logout(USER_ID, undefined, 'bad-token')).resolves.not.toThrow();
    expect(getMockRepo().deleteSession).not.toHaveBeenCalled();
  });

  it('does not call Redis when no jti is provided', async () => {
    await service.logout(USER_ID);
    expect(redis.setex).not.toHaveBeenCalled();
  });
});

// ── AuthService.logoutAll ──────────────────────────────────────────────────────

describe('AuthService.logoutAll', () => {
  let service: AuthService;
  let redis: Redis;

  beforeEach(() => {
    vi.clearAllMocks();
    redis = makeFakeRedis();
    service = new AuthService({} as any, redis);
  });

  it('revokes the current access token and deletes all user sessions', async () => {
    await service.logoutAll(USER_ID, 'current-jti');

    expect(redis.setex).toHaveBeenCalledWith('revoked:current-jti', 900, '1');
    expect(getMockRepo().deleteAllUserSessions).toHaveBeenCalledWith(USER_ID);
  });

  it('still deletes all sessions when no jti is provided', async () => {
    await service.logoutAll(USER_ID);

    expect(redis.setex).not.toHaveBeenCalled();
    expect(getMockRepo().deleteAllUserSessions).toHaveBeenCalledWith(USER_ID);
  });
});

// ── AuthService.googleAuth ─────────────────────────────────────────────────────

const MOCK_GOOGLE_PAYLOAD = {
  sub: 'google-uid-123',
  email: 'oauth@example.com',
  name: 'OAuth User',
  email_verified: true,
};

const MOCK_OAUTH_USER_RECORD = {
  id: USER_ID,
  email: 'oauth@example.com',
  passwordHash: null,
  name: 'OAuth User',
  handle: 'oauth_user',
  bio: null,
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-01'),
};

describe('AuthService.googleAuth', () => {
  let service: AuthService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new AuthService({} as any, makeFakeRedis());
    getMockRepo().createSession.mockResolvedValue(MOCK_SESSION_RECORD);

    mockVerifyIdToken.mockResolvedValue({
      getPayload: () => MOCK_GOOGLE_PAYLOAD,
    });
  });

  it('creates a new user and returns tokens when Google user does not exist', async () => {
    getMockRepo().findUserByProviderId.mockResolvedValue(null);
    getMockRepo().findUserByEmail.mockResolvedValue(null);
    getMockRepo().createOAuthUser.mockResolvedValue(MOCK_OAUTH_USER_RECORD);

    const result = await service.googleAuth('valid-id-token', META);

    expect(getMockRepo().createOAuthUser).toHaveBeenCalledWith(
      'oauth@example.com',
      'OAuth User',
      'google',
      'google-uid-123',
    );
    expect(result.tokens.accessToken).toBe('access-token-mock');
    expect(result.user.email).toBe('oauth@example.com');
  });

  it('returns existing user by provider ID (returning OAuth user)', async () => {
    getMockRepo().findUserByProviderId.mockResolvedValue(MOCK_OAUTH_USER_RECORD);

    const result = await service.googleAuth('valid-id-token', META);

    expect(getMockRepo().findUserByProviderId).toHaveBeenCalledWith('google', 'google-uid-123');
    expect(getMockRepo().createOAuthUser).not.toHaveBeenCalled();
    expect(result.user.email).toBe('oauth@example.com');
  });

  it('links to existing email/password account if email matches', async () => {
    getMockRepo().findUserByProviderId.mockResolvedValue(null);
    getMockRepo().findUserByEmail.mockResolvedValue(MOCK_USER_RECORD);

    const result = await service.googleAuth('valid-id-token', META);

    expect(getMockRepo().findUserByEmail).toHaveBeenCalledWith('oauth@example.com');
    expect(getMockRepo().createOAuthUser).not.toHaveBeenCalled();
    expect(result.tokens.accessToken).toBe('access-token-mock');
  });

  it('throws UnauthorizedError when Google token is invalid', async () => {
    mockVerifyIdToken.mockRejectedValue(new Error('Invalid token'));

    await expect(service.googleAuth('bad-token', META)).rejects.toThrow(
      'Invalid or expired Google token',
    );
  });

  it('throws UnauthorizedError when Google payload is missing email', async () => {
    mockVerifyIdToken.mockResolvedValue({
      getPayload: () => ({ sub: 'google-uid-123' }), // no email
    });

    await expect(service.googleAuth('token-no-email', META)).rejects.toThrow(
      'Google token missing required fields',
    );
  });

  it('throws UnauthorizedError when email_verified is false', async () => {
    mockVerifyIdToken.mockResolvedValue({
      getPayload: () => ({ ...MOCK_GOOGLE_PAYLOAD, email_verified: false }),
    });

    await expect(service.googleAuth('unverified-token', META)).rejects.toThrow(
      'Google account email is not verified',
    );
  });

  it('throws UnauthorizedError when email_verified is absent', async () => {
    const { email_verified: _omit, ...payloadWithoutVerified } = MOCK_GOOGLE_PAYLOAD;
    mockVerifyIdToken.mockResolvedValue({
      getPayload: () => payloadWithoutVerified,
    });

    await expect(service.googleAuth('no-verified-field-token', META)).rejects.toThrow(
      'Google account email is not verified',
    );
  });

  it('does not create or look up a user when email is not verified', async () => {
    mockVerifyIdToken.mockResolvedValue({
      getPayload: () => ({ ...MOCK_GOOGLE_PAYLOAD, email_verified: false }),
    });

    await expect(service.googleAuth('unverified-token', META)).rejects.toThrow();

    expect(getMockRepo().findUserByProviderId).not.toHaveBeenCalled();
    expect(getMockRepo().findUserByEmail).not.toHaveBeenCalled();
    expect(getMockRepo().createOAuthUser).not.toHaveBeenCalled();
  });

  it('creates a session after finding/creating the user', async () => {
    getMockRepo().findUserByProviderId.mockResolvedValue(MOCK_OAUTH_USER_RECORD);

    await service.googleAuth('valid-id-token', META);

    expect(getMockRepo().createSession).toHaveBeenCalledOnce();
    expect(vi.mocked(generateTokenPair)).toHaveBeenCalledOnce();
  });
});
