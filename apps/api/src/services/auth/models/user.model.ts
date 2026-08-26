// User entity model — domain model with invariants (practice #12)
// Separate from DTO — validated, immutable domain object

import type { UserId } from '@vessel/shared';
import type { UserRecord } from '../types/auth.types.js';
import type { UserProfileDto } from '../types/auth.dto.js';

/**
 * User domain entity.
 * Encapsulates user data with invariants enforced at construction.
 */
export class User {
  private constructor(
    public readonly id: UserId,
    public readonly email: string,
    public readonly passwordHash: string | null,
    public readonly name: string,
    public readonly handle: string,
    public readonly bio: string | null,
    public readonly emailVerified: boolean,
    public readonly emailVerifiedAt: Date | null,
    public readonly createdAt: Date,
    public readonly updatedAt: Date,
  ) {
    // Freeze to prevent mutation
    Object.freeze(this);
  }

  /**
   * Create User from database record.
   * Validates invariants on construction.
   */
  static fromRecord(record: UserRecord): User {
    if (!record.email || !record.email.includes('@')) {
      throw new Error('Invalid user email');
    }
    if (!record.name || record.name.trim().length === 0) {
      throw new Error('User name cannot be empty');
    }

    return new User(
      record.id,
      record.email.toLowerCase(),
      record.passwordHash,
      record.name.trim(),
      record.handle,
      record.bio,
      record.emailVerified,
      record.emailVerifiedAt,
      record.createdAt,
      record.updatedAt,
    );
  }

  /**
   * Convert to public profile DTO (no sensitive data).
   */
  toProfileDto(): UserProfileDto {
    return {
      id: this.id,
      email: this.email,
      name: this.name,
      handle: this.handle,
      emailVerified: this.emailVerified,
      createdAt: this.createdAt.toISOString(),
    };
  }
}
