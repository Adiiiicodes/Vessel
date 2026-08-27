// User service DTOs — TypeBox schemas for settings endpoints

import { Type, type Static } from '@sinclair/typebox';

// --- Request DTOs ---

export const UpdateProfileBodySchema = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 60 }),
  handle: Type.String({ minLength: 2, maxLength: 30, pattern: '^[a-z0-9_-]+$' }),
  bio: Type.Optional(Type.Union([Type.String({ maxLength: 200 }), Type.Null()])),
  // Used by the billing flow to populate customer_details.customer_phone in
  // the Cashfree subscription request — Indian UPI/wallet checkout requires
  // a real phone for KYC. Nullable so users can clear the value.
  phone: Type.Optional(Type.Union([Type.String({ maxLength: 20 }), Type.Null()])),
});
export type UpdateProfileBody = Static<typeof UpdateProfileBodySchema>;

export const ChangePasswordBodySchema = Type.Object({
  currentPassword: Type.String({ minLength: 1, maxLength: 128 }),
  newPassword: Type.String({ minLength: 8, maxLength: 128 }),
});
export type ChangePasswordBody = Static<typeof ChangePasswordBodySchema>;

export const UpdatePreferencesBodySchema = Type.Object({
  theme: Type.Optional(
    Type.Union([Type.Literal('dark'), Type.Literal('light'), Type.Literal('system')]),
  ),
  emailNotifications: Type.Optional(Type.Boolean()),
  marketingEmails: Type.Optional(Type.Boolean()),
  // Privacy section toggles (BE-6 ↔ FE-16).
  // locationEnabled = "Location"; helpImprove = "Help improve".
  locationEnabled: Type.Optional(Type.Boolean()),
  helpImprove: Type.Optional(Type.Boolean()),
});
export type UpdatePreferencesBody = Static<typeof UpdatePreferencesBodySchema>;

// --- Response DTOs ---

export const PreferencesSchema = Type.Object({
  theme: Type.Union([Type.Literal('dark'), Type.Literal('light'), Type.Literal('system')]),
  emailNotifications: Type.Boolean(),
  marketingEmails: Type.Boolean(),
  locationEnabled: Type.Boolean(),
  helpImprove: Type.Boolean(),
});
export type PreferencesDto = Static<typeof PreferencesSchema>;

/**
 * `{ message: string }` — the body of every route here that has nothing to
 * return but a confirmation.
 *
 * It lived in `services/auth/types/auth.dto.ts` until T059 deleted that
 * service, and the user routes imported it across the service boundary. It is
 * two lines and it is used HERE, so it is declared here rather than reaching
 * into another service's DTOs for it. (`apps/auth` mints the identical shape
 * for the routes it took over — see `httpapi.messageResponse`.)
 */
export const MessageResponseSchema = Type.Object({
  message: Type.String(),
});
export type MessageResponse = Static<typeof MessageResponseSchema>;

export const UserProfileSchema = Type.Object({
  id: Type.String({ format: 'uuid' }),
  email: Type.String(),
  name: Type.String(),
  handle: Type.String(),
  bio: Type.Union([Type.String(), Type.Null()]),
  phone: Type.Union([Type.String(), Type.Null()]),
  created_at: Type.String({ format: 'date-time' }),
});
export type UserProfileDto = Static<typeof UserProfileSchema>;
