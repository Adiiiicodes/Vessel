// Database row shapes for the app-payments domain.
//
// These mirror migrations 052-054 exactly. Wire shapes live in payments.dto.ts;
// the split is the convention every domain here follows (.types.ts = row,
// .dto.ts = TypeBox request/response).

import type { PaymentMode, ProviderId } from '../provider/types.js';

export type ConnectAccountStatus =
  | 'pending'
  | 'onboarding'
  | 'active'
  | 'restricted'
  | 'disabled';

/**
 * How a merchant authenticates.
 *
 * `byo_*` needs no relationship with the provider at all — the account is the
 * merchant's own, which is the only workable model where we cannot be a Connect
 * platform.
 */
export type CredentialKind = 'oauth' | 'byo_secret_key' | 'byo_key_pair';

export interface PaymentConnectAccountRow {
  id: string;
  user_id: string;
  provider: ProviderId;
  mode: PaymentMode;
  provider_account_ref: string | null;
  status: ConnectAccountStatus;
  charges_enabled: boolean;
  payouts_enabled: boolean;
  country: string | null;
  default_currency: string | null;
  disabled_reason: string | null;
  capabilities: Record<string, unknown>;
  oauth_token_encrypted: string | null;
  oauth_refresh_encrypted: string | null;
  oauth_expires_at: Date | null;
  credential_kind: CredentialKind;
  /** Razorpay key_id or Stripe account id. Not a secret — safe to display. */
  merchant_key_id: string | null;
  merchant_secret_encrypted: string | null;
  /** Last 4 of the secret, so the UI can identify it without a decrypt. */
  credential_last4: string | null;
  credential_set_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface ProjectPaymentConfigRow {
  id: string;
  project_id: string;
  user_id: string;
  provider: ProviderId;
  mode: PaymentMode;
  connect_account_id: string | null;
  application_fee_bps: number;
  allowed_origins: string[];
  max_order_minor: string; // BIGINT arrives as a string from pg
  currency_allowlist: string[];
  live_enabled_at: Date | null;
  live_enabled_by: string | null;
  go_live_checklist: Record<string, unknown>;
  created_at: Date;
  updated_at: Date;
}

export interface ProjectPaymentTokenRow {
  id: string;
  project_id: string;
  mode: PaymentMode;
  token_hash: string;
  relay_secret_encrypted: string;
  last_used_at: Date | null;
  rotated_from: string | null;
  revoked_at: Date | null;
  created_at: Date;
}

export type WebhookEventStatus =
  | 'received'
  | 'routed'
  | 'delivered'
  | 'unroutable'
  | 'failed';

export interface AppPaymentWebhookEventRow {
  id: string;
  provider: ProviderId;
  provider_event_id: string;
  connected_account_ref: string | null;
  project_id: string | null;
  mode: PaymentMode;
  event_type: string;
  native_type: string | null;
  provider_ref: string | null;
  payload: Record<string, unknown>;
  occurred_at: Date;
  received_at: Date;
  status: WebhookEventStatus;
  created_at: Date;
}

export type DeliveryStatus = 'pending' | 'delivered' | 'failed' | 'dead';
export type DestinationKind = 'preview' | 'deployed';

export interface RelayDeliveryRow {
  id: string;
  event_id: string;
  project_id: string;
  destination_kind: DestinationKind;
  destination: string;
  attempt: number;
  status: DeliveryStatus;
  response_code: number | null;
  error: string | null;
  next_attempt_at: Date;
  delivered_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export type IntentKind = 'payment' | 'subscription' | 'refund';

export interface AppPaymentIntentRow {
  id: string;
  project_id: string;
  provider: ProviderId;
  mode: PaymentMode;
  kind: IntentKind;
  provider_ref: string | null;
  amount_minor: string;
  presentment_currency: string;
  settlement_currency: string | null;
  application_fee_minor: string;
  status: string;
  idempotency_key: string;
  line_digest: string;
  error_code: string | null;
  created_at: Date;
  updated_at: Date;
}

export type AuditAction =
  | 'connect_started'
  | 'connect_completed'
  | 'account_disconnected'
  | 'payments_enabled'
  | 'go_live'
  | 'revert_to_test'
  | 'token_rotated'
  | 'event_replayed'
  | 'config_updated';

/**
 * A config joined to the account it charges through, which is what every broker
 * call needs and what one query can answer.
 */
export interface ResolvedPaymentConfig {
  config: ProjectPaymentConfigRow;
  account: PaymentConnectAccountRow | null;
}
