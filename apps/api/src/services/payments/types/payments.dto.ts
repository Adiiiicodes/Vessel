// Wire schemas for the app-payments API.
//
// TypeBox, validated by Fastify at the route boundary, matching every other
// domain here (.dto.ts = wire shape, .types.ts = database row).
//
// Nothing in a response ever carries a credential — not the key, not the
// encrypted blob. The last four characters are enough for a user to tell which
// key is connected, and are all that leaves the server.

import { Type, type Static } from '@sinclair/typebox';

export const ProviderSchema = Type.Union([Type.Literal('stripe'), Type.Literal('razorpay')]);

/** One connected merchant account, as the settings UI sees it. */
export const ConnectAccountSchema = Type.Object({
  id: Type.String(),
  provider: ProviderSchema,
  mode: Type.Union([Type.Literal('test'), Type.Literal('live')]),
  status: Type.String(),
  charges_enabled: Type.Boolean(),
  country: Type.Union([Type.String(), Type.Null()]),
  default_currency: Type.Union([Type.String(), Type.Null()]),
  disabled_reason: Type.Union([Type.String(), Type.Null()]),
  credential_kind: Type.String(),
  /** Razorpay key_id, or the Stripe account id. Never a secret. */
  merchant_key_id: Type.Union([Type.String(), Type.Null()]),
  /** Last 4 of the secret, for "rk_live_...a1b2" in the UI. */
  credential_last4: Type.Union([Type.String(), Type.Null()]),
  connected_at: Type.Union([Type.String(), Type.Null()]),
});

export const ListAccountsResponseSchema = Type.Object({
  accounts: Type.Array(ConnectAccountSchema),
});

/**
 * Connect a merchant by their own API credentials.
 *
 * There is deliberately no `mode` field: the mode is read from the key's own
 * prefix. Letting a user assert it separately invites the two to disagree, and a
 * live key filed as test would move real money out of a preview.
 */
export const ConnectByoBodySchema = Type.Object({
  provider: ProviderSchema,
  /** Stripe: the restricted key. Razorpay: the key_secret. */
  secret: Type.String({ minLength: 8, maxLength: 512 }),
  /** Razorpay only: the key_id half of the pair. */
  key_id: Type.Optional(Type.String({ maxLength: 120 })),
});

export const ConnectByoResponseSchema = Type.Object({
  account: ConnectAccountSchema,
});

export const AccountIdParamsSchema = Type.Object({
  accountId: Type.String({ format: 'uuid' }),
});

export const DisconnectResponseSchema = Type.Object({
  disconnected: Type.Boolean(),
});

export type ConnectByoBody = Static<typeof ConnectByoBodySchema>;
export type AccountIdParams = Static<typeof AccountIdParamsSchema>;
export type ConnectAccountDto = Static<typeof ConnectAccountSchema>;
