// Integration tests for user routes
// Uses Fastify inject — no real DB or Redis; UserService is vi.mock'd

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';

// ── Module mocks (must be at top level) ───────────────────────────────────────

vi.mock('../../src/services/user/user.service.js', () => ({
  UserService: vi.fn().mockImplementation(() => ({
    updateProfile:     vi.fn(),
    changePassword:    vi.fn(),
    getPreferences:    vi.fn(),
    updatePreferences: vi.fn(),
    deleteAccount:     vi.fn(),
  })),
}));

// ── Imports after mocks ────────────────────────────────────────────────────────

import { userRoutes } from '../../src/services/user/routes/user.routes.js';
import { UserService } from '../../src/services/user/user.service.js';

// ── Helpers ────────────────────────────────────────────────────────────────────

type MockUserService = {
  updateProfile:     ReturnType<typeof vi.fn>;
  changePassword:    ReturnType<typeof vi.fn>;
  getPreferences:    ReturnType<typeof vi.fn>;
  updatePreferences: ReturnType<typeof vi.fn>;
  deleteAccount:     ReturnType<typeof vi.fn>;
};

function getMockUserSvc(): MockUserService {
  const Mock = vi.mocked(UserService);
  const result = Mock.mock.results[Mock.mock.results.length - 1];
  return result!.value as unknown as MockUserService;
}

async function buildApp(
  opts: { authenticated?: boolean; jti?: string } = {},
): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });

  app.decorate('db', {} as Pool);
  app.decorate('redis', {} as Redis);

  // Mirror the production error-handler: map AppError.statusCode → HTTP status
  app.setErrorHandler((err, _req, reply) => {
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    return reply.status(status).send({
      error: {
        code: (err as { code?: string }).code ?? 'INTERNAL_ERROR',
        message: err.message,
      },
    });
  });

  const authenticate =
    opts.authenticated === false
      ? vi.fn().mockImplementation(async (_req: any, reply: any) => {
          reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Unauthorized' } });
        })
      : vi.fn().mockImplementation(async (request: any) => {
          request.userId = 'user-test-id';
          request.jti = opts.jti ?? 'test-jti';
        });

  app.decorate('authenticate', authenticate);
  await app.register(userRoutes, { prefix: '/users' });
  await app.ready();
  return app;
}

const DEFAULT_PREFS = {
  theme: 'dark',
  emailNotifications: true,
  marketingEmails: false,
  locationEnabled: false,
  helpImprove: true,
};

// ═════════════════════════════════════════════════════════════════════════════
// PATCH /users/profile
// ═════════════════════════════════════════════════════════════════════════════

describe('PATCH /users/profile', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    app = await buildApp({ authenticated: true });
  });

  afterEach(async () => { await app.close(); });

  it('returns 200 on valid profile update', async () => {
    getMockUserSvc().updateProfile.mockResolvedValue(undefined);

    const res = await app.inject({
      method: 'PATCH',
      url: '/users/profile',
      payload: { name: 'New Name', handle: 'new_handle', bio: 'A short bio' },
    });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ message: 'Profile updated successfully' });
  });

  it('calls updateProfile with the authenticated userId', async () => {
    getMockUserSvc().updateProfile.mockResolvedValue(undefined);

    await app.inject({
      method: 'PATCH',
      url: '/users/profile',
      payload: { name: 'Alice', handle: 'alice' },
    });

    expect(getMockUserSvc().updateProfile).toHaveBeenCalledWith(
      'user-test-id',
      expect.objectContaining({ name: 'Alice', handle: 'alice' }),
    );
  });

  it('accepts a null bio to clear it', async () => {
    getMockUserSvc().updateProfile.mockResolvedValue(undefined);

    const res = await app.inject({
      method: 'PATCH',
      url: '/users/profile',
      payload: { name: 'Name', handle: 'handle', bio: null },
    });

    expect(res.statusCode).toBe(200);
  });

  it('accepts a valid bio up to 200 chars', async () => {
    getMockUserSvc().updateProfile.mockResolvedValue(undefined);

    const res = await app.inject({
      method: 'PATCH',
      url: '/users/profile',
      payload: { name: 'Name', handle: 'handle', bio: 'a'.repeat(200) },
    });

    expect(res.statusCode).toBe(200);
  });

  it('returns 400 for missing name', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/users/profile',
      payload: { handle: 'valid_handle' },
    });
    expect(res.statusCode).toBe(400);
    expect(getMockUserSvc().updateProfile).not.toHaveBeenCalled();
  });

  it('returns 400 for missing handle', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/users/profile',
      payload: { name: 'Name' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 for handle with uppercase letters (fails regex)', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/users/profile',
      payload: { name: 'Name', handle: 'InvalidHandle' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 for handle with spaces', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/users/profile',
      payload: { name: 'Name', handle: 'my handle' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 for handle shorter than 2 chars', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/users/profile',
      payload: { name: 'Name', handle: 'a' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 for handle longer than 30 chars', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/users/profile',
      payload: { name: 'Name', handle: 'a'.repeat(31) },
    });
    expect(res.statusCode).toBe(400);
  });

  it('accepts handle at exact boundary of 2 chars', async () => {
    getMockUserSvc().updateProfile.mockResolvedValue(undefined);

    const res = await app.inject({
      method: 'PATCH',
      url: '/users/profile',
      payload: { name: 'Name', handle: 'ab' },
    });
    expect(res.statusCode).toBe(200);
  });

  it('accepts handle at exact boundary of 30 chars', async () => {
    getMockUserSvc().updateProfile.mockResolvedValue(undefined);

    const res = await app.inject({
      method: 'PATCH',
      url: '/users/profile',
      payload: { name: 'Name', handle: 'a'.repeat(30) },
    });
    expect(res.statusCode).toBe(200);
  });

  it('returns 400 for name longer than 60 chars', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/users/profile',
      payload: { name: 'a'.repeat(61), handle: 'valid' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 for bio longer than 200 chars', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/users/profile',
      payload: { name: 'Name', handle: 'valid', bio: 'a'.repeat(201) },
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 409 when handle is taken (service throws ConflictError)', async () => {
    const { ConflictError } = await import('@vessel/shared');
    getMockUserSvc().updateProfile.mockRejectedValue(new ConflictError('Handle is already taken'));

    const res = await app.inject({
      method: 'PATCH',
      url: '/users/profile',
      payload: { name: 'Name', handle: 'taken' },
    });

    expect(res.statusCode).toBe(409);
    const body = JSON.parse(res.body) as { error: { message: string } };
    expect(body.error.message).toMatch(/handle/i);
  });

  it('returns 401 when not authenticated', async () => {
    const unauthApp = await buildApp({ authenticated: false });
    const res = await unauthApp.inject({
      method: 'PATCH',
      url: '/users/profile',
      payload: { name: 'Name', handle: 'handle' },
    });
    expect(res.statusCode).toBe(401);
    await unauthApp.close();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// PUT /users/password
// ═════════════════════════════════════════════════════════════════════════════

describe('PUT /users/password', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    app = await buildApp({ authenticated: true });
  });

  afterEach(async () => { await app.close(); });

  it('returns 200 on successful password change', async () => {
    getMockUserSvc().changePassword.mockResolvedValue(undefined);

    const res = await app.inject({
      method: 'PUT',
      url: '/users/password',
      payload: { currentPassword: 'OldPass123', newPassword: 'NewPass456' },
    });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ message: 'Password changed successfully' });
  });

  it('calls changePassword with the authenticated userId', async () => {
    getMockUserSvc().changePassword.mockResolvedValue(undefined);

    await app.inject({
      method: 'PUT',
      url: '/users/password',
      payload: { currentPassword: 'Old', newPassword: 'NewPass456' },
    });

    expect(getMockUserSvc().changePassword).toHaveBeenCalledWith(
      'user-test-id',
      { currentPassword: 'Old', newPassword: 'NewPass456' },
    );
  });

  it('returns 400 for missing currentPassword', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/users/password',
      payload: { newPassword: 'NewPass456' },
    });
    expect(res.statusCode).toBe(400);
    expect(getMockUserSvc().changePassword).not.toHaveBeenCalled();
  });

  it('returns 400 for missing newPassword', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/users/password',
      payload: { currentPassword: 'OldPass' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 for newPassword shorter than 8 chars (TypeBox validation)', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/users/password',
      payload: { currentPassword: 'OldPass', newPassword: 'Short1' },
    });
    expect(res.statusCode).toBe(400);
    expect(getMockUserSvc().changePassword).not.toHaveBeenCalled();
  });

  it('returns 400 when current password is wrong (service BadRequestError)', async () => {
    const { BadRequestError } = await import('@vessel/shared');
    getMockUserSvc().changePassword.mockRejectedValue(
      new BadRequestError('Current password is incorrect'),
    );

    const res = await app.inject({
      method: 'PUT',
      url: '/users/password',
      payload: { currentPassword: 'WrongPass', newPassword: 'NewPass456' },
    });

    expect(res.statusCode).toBe(400);
    const body = JSON.parse(res.body) as { error: { message: string } };
    expect(body.error.message).toMatch(/current password/i);
  });

  it('returns 400 for OAuth-only accounts (service BadRequestError)', async () => {
    const { BadRequestError } = await import('@vessel/shared');
    getMockUserSvc().changePassword.mockRejectedValue(
      new BadRequestError('Password change is not available for accounts signed in with Google'),
    );

    const res = await app.inject({
      method: 'PUT',
      url: '/users/password',
      payload: { currentPassword: 'anything', newPassword: 'NewPass456' },
    });

    expect(res.statusCode).toBe(400);
    const body = JSON.parse(res.body) as { error: { message: string } };
    expect(body.error.message).toMatch(/google/i);
  });

  it('returns 401 when not authenticated', async () => {
    const unauthApp = await buildApp({ authenticated: false });
    const res = await unauthApp.inject({
      method: 'PUT',
      url: '/users/password',
      payload: { currentPassword: 'Old', newPassword: 'NewPass456' },
    });
    expect(res.statusCode).toBe(401);
    await unauthApp.close();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// GET /users/preferences
// ═════════════════════════════════════════════════════════════════════════════

describe('GET /users/preferences', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    app = await buildApp({ authenticated: true });
  });

  afterEach(async () => { await app.close(); });

  it('returns 200 with preferences', async () => {
    getMockUserSvc().getPreferences.mockResolvedValue(DEFAULT_PREFS);

    const res = await app.inject({ method: 'GET', url: '/users/preferences' });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual(DEFAULT_PREFS);
  });

  it('calls getPreferences with the authenticated userId', async () => {
    getMockUserSvc().getPreferences.mockResolvedValue(DEFAULT_PREFS);

    await app.inject({ method: 'GET', url: '/users/preferences' });

    expect(getMockUserSvc().getPreferences).toHaveBeenCalledWith('user-test-id');
  });

  it('returns all preference fields in the response body', async () => {
    getMockUserSvc().getPreferences.mockResolvedValue({
      theme: 'light',
      emailNotifications: false,
      marketingEmails: true,
      locationEnabled: true,
      helpImprove: false,
    });

    const res = await app.inject({ method: 'GET', url: '/users/preferences' });
    const body = JSON.parse(res.body) as {
      theme: string;
      emailNotifications: boolean;
      marketingEmails: boolean;
      locationEnabled: boolean;
      helpImprove: boolean;
    };

    expect(body.theme).toBe('light');
    expect(body.emailNotifications).toBe(false);
    expect(body.marketingEmails).toBe(true);
    expect(body.locationEnabled).toBe(true);
    expect(body.helpImprove).toBe(false);
  });

  it('returns all valid theme values', async () => {
    for (const theme of ['dark', 'light', 'system'] as const) {
      getMockUserSvc().getPreferences.mockResolvedValue({ ...DEFAULT_PREFS, theme });
      const res = await app.inject({ method: 'GET', url: '/users/preferences' });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toMatchObject({ theme });
    }
  });

  it('returns 401 when not authenticated', async () => {
    const unauthApp = await buildApp({ authenticated: false });
    const res = await unauthApp.inject({ method: 'GET', url: '/users/preferences' });
    expect(res.statusCode).toBe(401);
    await unauthApp.close();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// PATCH /users/preferences
// ═════════════════════════════════════════════════════════════════════════════

describe('PATCH /users/preferences', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    app = await buildApp({ authenticated: true });
  });

  afterEach(async () => { await app.close(); });

  it('returns 200 on full preferences update', async () => {
    getMockUserSvc().updatePreferences.mockResolvedValue(undefined);

    const res = await app.inject({
      method: 'PATCH',
      url: '/users/preferences',
      payload: { theme: 'light', emailNotifications: false, marketingEmails: true },
    });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ message: 'Preferences updated successfully' });
  });

  it('calls updatePreferences with the authenticated userId', async () => {
    getMockUserSvc().updatePreferences.mockResolvedValue(undefined);

    await app.inject({
      method: 'PATCH',
      url: '/users/preferences',
      payload: { theme: 'system' },
    });

    expect(getMockUserSvc().updatePreferences).toHaveBeenCalledWith(
      'user-test-id',
      expect.objectContaining({ theme: 'system' }),
    );
  });

  it('accepts empty body (partial merge handled in service/repo)', async () => {
    getMockUserSvc().updatePreferences.mockResolvedValue(undefined);

    const res = await app.inject({
      method: 'PATCH',
      url: '/users/preferences',
      payload: {},
    });

    expect(res.statusCode).toBe(200);
  });

  it('accepts partial update with only theme', async () => {
    getMockUserSvc().updatePreferences.mockResolvedValue(undefined);

    const res = await app.inject({
      method: 'PATCH',
      url: '/users/preferences',
      payload: { theme: 'system' },
    });
    expect(res.statusCode).toBe(200);
  });

  it('accepts partial update with only booleans', async () => {
    getMockUserSvc().updatePreferences.mockResolvedValue(undefined);

    const res = await app.inject({
      method: 'PATCH',
      url: '/users/preferences',
      payload: { emailNotifications: true, marketingEmails: false },
    });
    expect(res.statusCode).toBe(200);
  });

  it('returns 400 for invalid theme value', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/users/preferences',
      payload: { theme: 'blue' },
    });
    expect(res.statusCode).toBe(400);
    expect(getMockUserSvc().updatePreferences).not.toHaveBeenCalled();
  });

  it('returns 400 for non-boolean emailNotifications', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/users/preferences',
      payload: { emailNotifications: 'yes' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 for non-boolean marketingEmails (string, not coerced by AJV)', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/users/preferences',
      payload: { marketingEmails: 'yes' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 401 when not authenticated', async () => {
    const unauthApp = await buildApp({ authenticated: false });
    const res = await unauthApp.inject({
      method: 'PATCH',
      url: '/users/preferences',
      payload: { theme: 'dark' },
    });
    expect(res.statusCode).toBe(401);
    await unauthApp.close();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// DELETE /users/me
// ═════════════════════════════════════════════════════════════════════════════

describe('DELETE /users/me', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    app = await buildApp({ authenticated: true, jti: 'active-jti' });
  });

  afterEach(async () => { await app.close(); });

  it('returns 200 on successful account deletion', async () => {
    getMockUserSvc().deleteAccount.mockResolvedValue(undefined);

    const res = await app.inject({ method: 'DELETE', url: '/users/me' });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ message: 'Account deleted successfully' });
  });

  it('calls deleteAccount with the authenticated userId and jti', async () => {
    getMockUserSvc().deleteAccount.mockResolvedValue(undefined);

    await app.inject({ method: 'DELETE', url: '/users/me' });

    expect(getMockUserSvc().deleteAccount).toHaveBeenCalledWith('user-test-id', 'active-jti');
  });

  it('passes jti so the current access token is revoked server-side', async () => {
    getMockUserSvc().deleteAccount.mockResolvedValue(undefined);

    await app.inject({ method: 'DELETE', url: '/users/me' });

    const [, jti] = getMockUserSvc().deleteAccount.mock.calls[0] as [string, string];
    expect(jti).toBe('active-jti');
  });

  it('returns 401 when not authenticated', async () => {
    const unauthApp = await buildApp({ authenticated: false });
    const res = await unauthApp.inject({ method: 'DELETE', url: '/users/me' });
    expect(res.statusCode).toBe(401);
    await unauthApp.close();
  });
});
