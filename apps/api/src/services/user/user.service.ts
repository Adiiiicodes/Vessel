// User service — business logic for profile and preferences

import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { ConflictError, BadRequestError, NotFoundError, type UserId } from '@vessel/shared';
import { UserRepository } from './user.repository.js';
import { verifyPassword, hashPassword } from '../auth/utils/password.util.js';
import { revokeUserTokensIssuedBefore } from '../auth/utils/token-epoch.util.js';
import { config } from '../../config/index.js';
import type { UpdateProfileBody, ChangePasswordBody, UpdatePreferencesBody, PreferencesDto, UserProfileDto } from './types/user.dto.js';

export class UserService {
  private readonly repository: UserRepository;

  constructor(
    db: Pool,
    private readonly redis: Redis,
  ) {
    this.repository = new UserRepository(db);
  }

  async updateProfile(userId: UserId, data: UpdateProfileBody): Promise<void> {
    const ownerId = await this.repository.findUserByHandle(data.handle);
    if (ownerId !== null && ownerId !== userId) {
      throw new ConflictError('Handle is already taken');
    }

    await this.repository.updateProfile(userId, {
      name: data.name,
      handle: data.handle,
      bio: data.bio ?? null,
      phone: data.phone ?? null,
    });
  }

  async changePassword(userId: UserId, data: ChangePasswordBody): Promise<void> {
    const passwordHash = await this.repository.getPasswordHash(userId);

    if (passwordHash === null) {
      throw new BadRequestError('Password change is not available for accounts signed in with Google');
    }

    const isValid = await verifyPassword(data.currentPassword, passwordHash);
    if (!isValid) {
      throw new BadRequestError('Current password is incorrect');
    }

    const newHash = await hashPassword(data.newPassword);
    await this.repository.updatePasswordHash(userId, newHash);

    // A deliberate password change must evict everyone else, exactly as a reset
    // does. Previously this revoked nothing at all: refresh tokens stayed valid
    // for JWT_REFRESH_EXPIRY (180d) and access tokens for JWT_ACCESS_EXPIRY
    // (7d), so changing your password did not remove an attacker who already
    // had a session — the single most common reason a user changes it.
    await this.repository.deleteAllUserSessions(userId);
    await revokeUserTokensIssuedBefore(this.redis, userId, config.jwt.accessExpiryMs);
  }

  async getProfile(userId: UserId): Promise<UserProfileDto> {
    const profile = await this.repository.getProfile(userId);
    if (!profile) {
      throw new NotFoundError('User not found');
    }
    return profile;
  }

  async getPreferences(userId: UserId): Promise<PreferencesDto> {
    return this.repository.getPreferences(userId);
  }

  async updatePreferences(userId: UserId, data: UpdatePreferencesBody): Promise<void> {
    const partial: Partial<PreferencesDto> = {};
    if (data.theme !== undefined) partial.theme = data.theme;
    if (data.emailNotifications !== undefined) partial.emailNotifications = data.emailNotifications;
    if (data.marketingEmails !== undefined) partial.marketingEmails = data.marketingEmails;
    if (data.locationEnabled !== undefined) partial.locationEnabled = data.locationEnabled;
    if (data.helpImprove !== undefined) partial.helpImprove = data.helpImprove;
    await this.repository.upsertPreferences(userId, partial);
  }

  async deleteAccount(userId: UserId, jti?: string): Promise<void> {
    if (jti) {
      const ttlSeconds = Math.floor(config.jwt.accessExpiryMs / 1000);
      await this.redis.setex(`revoked:${jti}`, ttlSeconds, '1');
    }
    // Cascade in DB removes sessions and preferences; Redis blocklist above
    // ensures the current access token is dead before the user row is gone.
    await this.repository.deleteUser(userId);
  }
}
