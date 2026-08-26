// Unit tests for UserService
// Covers: updateProfile, changePassword, getPreferences, updatePreferences, deleteAccount
// All I/O (DB, Redis, password utils) is mocked — tests business logic only.

import { vi, describe, it, expect, beforeEach } from 'vitest';
import type { Redis } from 'ioredis';

// ── Module mocks (must precede all imports) ────────────────────────────────────

vi.mock('../../../src/services/user/user.repository.js', () => ({
  UserRepository: vi.fn().mockImplementation(() => ({
    updateProfile:      vi.fn().mockResolvedValue(undefined),
    findUserByHandle:   vi.fn(),
    getPasswordHash:    vi.fn(),
    updatePasswordHash: vi.fn().mockResolvedValue(undefined),
    getPreferences:     vi.fn(),
    upsertPreferences:  vi.fn().mockResolvedValue(undefined),
    deleteUser:         vi.fn().mockResolvedValue(undefined),
    deleteAllUserSessions: vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock('../../../src/services/auth/utils/password.util.js', () => ({
  hashPassword:   vi.fn().mockResolvedValue('$2b$12$new-hashed-password'),
  verifyPassword: vi.fn(),
}));

vi.mock('../../../src/config/index.js', () => ({
  config: {
    jwt: { accessExpiryMs: 900_000 },
  },
}));

// ── Imports after mocks ────────────────────────────────────────────────────────

import { UserService } from '../../../src/services/user/user.service.js';
import { UserRepository } from '../../../src/services/user/user.repository.js';
import { hashPassword, verifyPassword } from '../../../src/services/auth/utils/password.util.js';
import { createUserId } from '@vessel/shared';

// ── Fixtures ───────────────────────────────────────────────────────────────────

const USER_ID       = createUserId('550e8400-e29b-41d4-a716-446655440000');
const OTHER_USER_ID = createUserId('660e8400-e29b-41d4-a716-446655440000');

const DEFAULT_PREFS = { theme: 'dark' as const, emailNotifications: true, marketingEmails: false };

function getMockRepo() {
  const MockRepo = vi.mocked(UserRepository);
  const result = MockRepo.mock.results[MockRepo.mock.results.length - 1];
  return result!.value as {
    updateProfile:      ReturnType<typeof vi.fn>;
    findUserByHandle:   ReturnType<typeof vi.fn>;
    getPasswordHash:    ReturnType<typeof vi.fn>;
    updatePasswordHash: ReturnType<typeof vi.fn>;
    getPreferences:     ReturnType<typeof vi.fn>;
    upsertPreferences:  ReturnType<typeof vi.fn>;
    deleteUser:         ReturnType<typeof vi.fn>;
    deleteAllUserSessions: ReturnType<typeof vi.fn>;
  };
}

function makeFakeRedis(): Redis {
  return {
    setex: vi.fn().mockResolvedValue('OK'),
  } as unknown as Redis;
}

// ── UserService.updateProfile ──────────────────────────────────────────────────

describe('UserService.updateProfile', () => {
  let service: UserService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new UserService({} as any, makeFakeRedis());
  });

  it('updates profile when handle is not taken', async () => {
    getMockRepo().findUserByHandle.mockResolvedValue(null);

    await service.updateProfile(USER_ID, { name: 'New Name', handle: 'new_handle', bio: 'A bio' });

    expect(getMockRepo().updateProfile).toHaveBeenCalledWith(USER_ID, {
      name: 'New Name',
      handle: 'new_handle',
      bio: 'A bio',
      phone: null,
    });
  });

  it('allows user to re-submit their own current handle', async () => {
    getMockRepo().findUserByHandle.mockResolvedValue(USER_ID);

    await expect(
      service.updateProfile(USER_ID, { name: 'Name', handle: 'my_handle' }),
    ).resolves.not.toThrow();

    expect(getMockRepo().updateProfile).toHaveBeenCalledOnce();
  });

  it('throws ConflictError when handle is owned by a different user', async () => {
    getMockRepo().findUserByHandle.mockResolvedValue(OTHER_USER_ID);

    await expect(
      service.updateProfile(USER_ID, { name: 'Name', handle: 'taken' }),
    ).rejects.toThrow('Handle is already taken');

    expect(getMockRepo().updateProfile).not.toHaveBeenCalled();
  });

  it('stores null bio when bio is omitted', async () => {
    getMockRepo().findUserByHandle.mockResolvedValue(null);

    await service.updateProfile(USER_ID, { name: 'Name', handle: 'handle' });

    expect(getMockRepo().updateProfile).toHaveBeenCalledWith(USER_ID, {
      name: 'Name',
      handle: 'handle',
      bio: null,
      phone: null,
    });
  });

  it('stores null bio when bio is explicitly null', async () => {
    getMockRepo().findUserByHandle.mockResolvedValue(null);

    await service.updateProfile(USER_ID, { name: 'Name', handle: 'handle', bio: null });

    expect(getMockRepo().updateProfile).toHaveBeenCalledWith(USER_ID, {
      name: 'Name',
      handle: 'handle',
      bio: null,
      phone: null,
    });
  });

  it('stores phone when provided', async () => {
    getMockRepo().findUserByHandle.mockResolvedValue(null);

    await service.updateProfile(USER_ID, {
      name: 'Name',
      handle: 'handle',
      phone: '+919876543210',
    });

    expect(getMockRepo().updateProfile).toHaveBeenCalledWith(USER_ID, {
      name: 'Name',
      handle: 'handle',
      bio: null,
      phone: '+919876543210',
    });
  });

  it('stores null phone when phone is omitted', async () => {
    getMockRepo().findUserByHandle.mockResolvedValue(null);

    await service.updateProfile(USER_ID, { name: 'Name', handle: 'handle' });

    expect(getMockRepo().updateProfile).toHaveBeenCalledWith(
      USER_ID,
      expect.objectContaining({ phone: null }),
    );
  });

  it('stores null phone when phone is explicitly null (user clearing it)', async () => {
    getMockRepo().findUserByHandle.mockResolvedValue(null);

    await service.updateProfile(USER_ID, { name: 'Name', handle: 'handle', phone: null });

    expect(getMockRepo().updateProfile).toHaveBeenCalledWith(
      USER_ID,
      expect.objectContaining({ phone: null }),
    );
  });
});

// ── UserService.changePassword ─────────────────────────────────────────────────

describe('UserService.changePassword', () => {
  let service: UserService;

  let redis: Redis;

  beforeEach(() => {
    vi.clearAllMocks();
    redis = makeFakeRedis();
    service = new UserService({} as any, redis);
  });

  it('changes password when current password is correct', async () => {
    getMockRepo().getPasswordHash.mockResolvedValue('$2b$12$old-hash');
    vi.mocked(verifyPassword).mockResolvedValue(true);

    await service.changePassword(USER_ID, { currentPassword: 'OldPass', newPassword: 'NewPass123' });

    expect(vi.mocked(hashPassword)).toHaveBeenCalledWith('NewPass123');
    expect(getMockRepo().updatePasswordHash).toHaveBeenCalledWith(USER_ID, '$2b$12$new-hashed-password');
  });

  // Wave-2 security audit, HIGH: changePassword previously revoked NOTHING.
  // Refresh tokens stayed valid for JWT_REFRESH_EXPIRY (180d) and access tokens
  // for JWT_ACCESS_EXPIRY (7d), so changing your password did not evict an
  // attacker who already held a session — the main reason people change it.
  it('revokes all sessions on a successful password change', async () => {
    getMockRepo().getPasswordHash.mockResolvedValue('$2b$12$old-hash');
    vi.mocked(verifyPassword).mockResolvedValue(true);

    await service.changePassword(USER_ID, { currentPassword: 'OldPass', newPassword: 'NewPass123' });

    expect(getMockRepo().deleteAllUserSessions).toHaveBeenCalledWith(USER_ID);
  });

  it('bumps the access-token revocation epoch on a successful password change', async () => {
    getMockRepo().getPasswordHash.mockResolvedValue('$2b$12$old-hash');
    vi.mocked(verifyPassword).mockResolvedValue(true);

    await service.changePassword(USER_ID, { currentPassword: 'OldPass', newPassword: 'NewPass123' });

    expect(vi.mocked(redis.setex)).toHaveBeenCalledWith(
      `revoked:user:${USER_ID}`,
      expect.any(Number),
      expect.any(String),
    );
  });

  it('does not revoke anything when the current password is wrong', async () => {
    getMockRepo().getPasswordHash.mockResolvedValue('$2b$12$old-hash');
    vi.mocked(verifyPassword).mockResolvedValue(false);

    await expect(
      service.changePassword(USER_ID, { currentPassword: 'WrongPass', newPassword: 'NewPass123' }),
    ).rejects.toThrow();

    expect(getMockRepo().deleteAllUserSessions).not.toHaveBeenCalled();
    expect(vi.mocked(redis.setex)).not.toHaveBeenCalled();
  });

  it('throws BadRequestError when current password is wrong', async () => {
    getMockRepo().getPasswordHash.mockResolvedValue('$2b$12$old-hash');
    vi.mocked(verifyPassword).mockResolvedValue(false);

    await expect(
      service.changePassword(USER_ID, { currentPassword: 'WrongPass', newPassword: 'NewPass123' }),
    ).rejects.toThrow('Current password is incorrect');

    expect(getMockRepo().updatePasswordHash).not.toHaveBeenCalled();
  });

  it('throws BadRequestError for OAuth-only accounts (null password hash)', async () => {
    getMockRepo().getPasswordHash.mockResolvedValue(null);

    await expect(
      service.changePassword(USER_ID, { currentPassword: 'anything', newPassword: 'NewPass123' }),
    ).rejects.toThrow('Password change is not available for accounts signed in with Google');

    expect(vi.mocked(verifyPassword)).not.toHaveBeenCalled();
    expect(getMockRepo().updatePasswordHash).not.toHaveBeenCalled();
  });

  it('does not hash or store new password if current password check fails', async () => {
    getMockRepo().getPasswordHash.mockResolvedValue('$2b$12$old-hash');
    vi.mocked(verifyPassword).mockResolvedValue(false);

    await expect(
      service.changePassword(USER_ID, { currentPassword: 'wrong', newPassword: 'new' }),
    ).rejects.toThrow();

    expect(vi.mocked(hashPassword)).not.toHaveBeenCalled();
  });
});

// ── UserService.getPreferences ─────────────────────────────────────────────────

describe('UserService.getPreferences', () => {
  let service: UserService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new UserService({} as any, makeFakeRedis());
  });

  it('returns preferences from the repository', async () => {
    const stored = { theme: 'light' as const, emailNotifications: false, marketingEmails: true };
    getMockRepo().getPreferences.mockResolvedValue(stored);

    const result = await service.getPreferences(USER_ID);

    expect(result).toEqual(stored);
    expect(getMockRepo().getPreferences).toHaveBeenCalledWith(USER_ID);
  });

  it('returns defaults when repository returns the default values (new user)', async () => {
    getMockRepo().getPreferences.mockResolvedValue(DEFAULT_PREFS);

    const result = await service.getPreferences(USER_ID);

    expect(result.theme).toBe('dark');
    expect(result.emailNotifications).toBe(true);
    expect(result.marketingEmails).toBe(false);
  });
});

// ── UserService.updatePreferences ─────────────────────────────────────────────

describe('UserService.updatePreferences', () => {
  let service: UserService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new UserService({} as any, makeFakeRedis());
  });

  it('passes partial update data through to the repository', async () => {
    await service.updatePreferences(USER_ID, { theme: 'light', emailNotifications: false });

    expect(getMockRepo().upsertPreferences).toHaveBeenCalledWith(USER_ID, {
      theme: 'light',
      emailNotifications: false,
      marketingEmails: undefined,
    });
  });

  it('calls upsertPreferences even with an empty body (merge handled in repository)', async () => {
    await service.updatePreferences(USER_ID, {});

    expect(getMockRepo().upsertPreferences).toHaveBeenCalledOnce();
  });
});

// ── UserService.deleteAccount ──────────────────────────────────────────────────

describe('UserService.deleteAccount', () => {
  let service: UserService;
  let redis: Redis;

  beforeEach(() => {
    vi.clearAllMocks();
    redis = makeFakeRedis();
    service = new UserService({} as any, redis);
  });

  it('revokes access token in Redis and deletes the user row', async () => {
    await service.deleteAccount(USER_ID, 'some-jti');

    expect(redis.setex).toHaveBeenCalledWith('revoked:some-jti', 900, '1');
    expect(getMockRepo().deleteUser).toHaveBeenCalledWith(USER_ID);
  });

  it('deletes user even when no jti is provided', async () => {
    await service.deleteAccount(USER_ID);

    expect(redis.setex).not.toHaveBeenCalled();
    expect(getMockRepo().deleteUser).toHaveBeenCalledWith(USER_ID);
  });

  it('revokes the token before deleting the user row', async () => {
    const callOrder: string[] = [];

    (redis.setex as ReturnType<typeof vi.fn>).mockImplementation(() => {
      callOrder.push('setex');
      return Promise.resolve('OK');
    });
    getMockRepo().deleteUser.mockImplementation(() => {
      callOrder.push('deleteUser');
      return Promise.resolve();
    });

    await service.deleteAccount(USER_ID, 'jti-123');

    expect(callOrder).toEqual(['setex', 'deleteUser']);
  });
});
