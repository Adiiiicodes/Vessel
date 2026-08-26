// All database access for the app-payments domain.
//
// Raw pg with parameterized queries and manual transactions, matching
// billing.repository.ts and maintenance.repository.ts. No ORM, no query builder.
//
// Every call passes an explicit row type, including the ones that return
// nothing: pg's untyped `query(sql, params)` overload resolves to the callback
// form and fails to compile.
//
// Cross-domain lookups (project ownership) are kept local as raw SQL rather than
// importing ProjectsRepository, so this domain has no code-level dependency on
// another workstream's file - the same choice maintenance.repository.ts made.

import type { Pool, PoolClient } from 'pg';
import type { PaymentMode, ProviderId } from './provider/types.js';
import type {
  PaymentConnectAccountRow,
  ProjectPaymentConfigRow,
  ProjectPaymentTokenRow,
  AppPaymentWebhookEventRow,
  RelayDeliveryRow,
  AppPaymentIntentRow,
  ConnectAccountStatus,
  CredentialKind,
  DestinationKind,
  DeliveryStatus,
  WebhookEventStatus,
  IntentKind,
  AuditAction,
  ResolvedPaymentConfig,
} from './types/payments.types.js';

/** Result type for statements that return no rows. */
type Void = Record<string, unknown>;

const ACCOUNT_COLUMNS = `
  id, user_id, provider, mode, provider_account_ref, status, charges_enabled,
  payouts_enabled, country, default_currency, disabled_reason, capabilities,
  oauth_token_encrypted, oauth_refresh_encrypted, oauth_expires_at,
  credential_kind, merchant_key_id, merchant_secret_encrypted,
  credential_last4, credential_set_at,
  created_at, updated_at
`;

const CONFIG_COLUMNS = `
  id, project_id, user_id, provider, mode, connect_account_id,
  application_fee_bps, allowed_origins, max_order_minor, currency_allowlist,
  live_enabled_at, live_enabled_by, go_live_checklist, created_at, updated_at
`;

const TOKEN_COLUMNS = `
  id, project_id, mode, token_hash, relay_secret_encrypted, last_used_at,
  rotated_from, revoked_at, created_at
`;

const EVENT_COLUMNS = `
  id, provider, provider_event_id, connected_account_ref, project_id, mode,
  event_type, native_type, provider_ref, payload, occurred_at, received_at,
  status, created_at
`;

const DELIVERY_COLUMNS = `
  id, event_id, project_id, destination_kind, destination, attempt, status,
  response_code, error, next_attempt_at, delivered_at, created_at, updated_at
`;

const INTENT_COLUMNS = `
  id, project_id, provider, mode, kind, provider_ref, amount_minor,
  presentment_currency, settlement_currency, application_fee_minor, status,
  idempotency_key, line_digest, error_code, created_at, updated_at
`;

export class PaymentsRepository {
  constructor(private readonly db: Pool) {}

  // --- Connected accounts ---------------------------------------------------

  async findAccountsByUser(userId: string): Promise<PaymentConnectAccountRow[]> {
    const result = await this.db.query<PaymentConnectAccountRow>(
      `SELECT ${ACCOUNT_COLUMNS} FROM payment_connect_accounts
       WHERE user_id = $1 ORDER BY created_at DESC`,
      [userId],
    );
    return result.rows;
  }

  async findAccountById(id: string): Promise<PaymentConnectAccountRow | null> {
    const result = await this.db.query<PaymentConnectAccountRow>(
      `SELECT ${ACCOUNT_COLUMNS} FROM payment_connect_accounts WHERE id = $1`,
      [id],
    );
    return result.rows[0] ?? null;
  }

  async findAccount(
    userId: string,
    provider: ProviderId,
    mode: PaymentMode,
  ): Promise<PaymentConnectAccountRow | null> {
    const result = await this.db.query<PaymentConnectAccountRow>(
      `SELECT ${ACCOUNT_COLUMNS} FROM payment_connect_accounts
       WHERE user_id = $1 AND provider = $2 AND mode = $3`,
      [userId, provider, mode],
    );
    return result.rows[0] ?? null;
  }

  /** The relay's routing lookup: which merchant does this webhook belong to? */
  async findAccountByProviderRef(
    provider: ProviderId,
    providerAccountRef: string,
  ): Promise<PaymentConnectAccountRow | null> {
    const result = await this.db.query<PaymentConnectAccountRow>(
      `SELECT ${ACCOUNT_COLUMNS} FROM payment_connect_accounts
       WHERE provider = $1 AND provider_account_ref = $2`,
      [provider, providerAccountRef],
    );
    return result.rows[0] ?? null;
  }

  /** Idempotent: a repeated connect attempt reuses the row rather than duplicating it. */
  async upsertAccount(params: {
    userId: string;
    provider: ProviderId;
    mode: PaymentMode;
    status: ConnectAccountStatus;
  }): Promise<PaymentConnectAccountRow> {
    const result = await this.db.query<PaymentConnectAccountRow>(
      `INSERT INTO payment_connect_accounts (user_id, provider, mode, status)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, provider, mode)
       DO UPDATE SET updated_at = NOW()
       RETURNING ${ACCOUNT_COLUMNS}`,
      [params.userId, params.provider, params.mode, params.status],
    );
    return result.rows[0]!;
  }

  async attachProviderAccountRef(id: string, providerAccountRef: string): Promise<void> {
    await this.db.query<Void>(
      `UPDATE payment_connect_accounts
       SET provider_account_ref = $1, status = 'onboarding', updated_at = NOW()
       WHERE id = $2`,
      [providerAccountRef, id],
    );
  }

  /**
   * Sync the provider's own view of an account.
   *
   * `charges_enabled` is what the go-live gate reads, so this is the only place
   * it may change - never set optimistically at onboarding time.
   */
  async syncAccountStatus(
    id: string,
    params: {
      status: ConnectAccountStatus;
      chargesEnabled: boolean;
      payoutsEnabled: boolean;
      country: string | null;
      defaultCurrency: string | null;
      disabledReason: string | null;
    },
  ): Promise<PaymentConnectAccountRow> {
    const result = await this.db.query<PaymentConnectAccountRow>(
      `UPDATE payment_connect_accounts
       SET status = $1, charges_enabled = $2, payouts_enabled = $3,
           country = $4, default_currency = $5, disabled_reason = $6,
           updated_at = NOW()
       WHERE id = $7
       RETURNING ${ACCOUNT_COLUMNS}`,
      [
        params.status,
        params.chargesEnabled,
        params.payoutsEnabled,
        params.country,
        params.defaultCurrency,
        params.disabledReason,
        id,
      ],
    );
    return result.rows[0]!;
  }

  async storeOauthTokens(
    id: string,
    params: { tokenEncrypted: string; refreshEncrypted: string | null; expiresAt: Date | null },
  ): Promise<void> {
    await this.db.query<Void>(
      `UPDATE payment_connect_accounts
       SET oauth_token_encrypted = $1, oauth_refresh_encrypted = $2,
           oauth_expires_at = $3, updated_at = NOW()
       WHERE id = $4`,
      [params.tokenEncrypted, params.refreshEncrypted, params.expiresAt, id],
    );
  }

  /**
   * Store a merchant's own credentials.
   *
   * Upserts on (user, provider, mode) so re-pasting a rotated key updates the
   * existing row rather than tripping the unique index — which is exactly what a
   * user does after rotating a key in the provider's dashboard.
   *
   * The account is marked active here because the caller has already proved the
   * credential works against the provider; that check is the gate, not this write.
   */
  async saveByoCredential(params: {
    userId: string;
    provider: ProviderId;
    mode: PaymentMode;
    credentialKind: CredentialKind;
    providerAccountRef: string;
    merchantKeyId: string | null;
    merchantSecretEncrypted: string;
    credentialLast4: string;
    chargesEnabled: boolean;
    country: string | null;
    defaultCurrency: string | null;
  }): Promise<PaymentConnectAccountRow> {
    const result = await this.db.query<PaymentConnectAccountRow>(
      `INSERT INTO payment_connect_accounts (
         user_id, provider, mode, provider_account_ref, status, charges_enabled,
         payouts_enabled, country, default_currency, credential_kind,
         merchant_key_id, merchant_secret_encrypted, credential_last4, credential_set_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $6, $7, $8, $9, $10, $11, $12, NOW())
       ON CONFLICT (user_id, provider, mode) DO UPDATE SET
         provider_account_ref      = EXCLUDED.provider_account_ref,
         status                    = EXCLUDED.status,
         charges_enabled           = EXCLUDED.charges_enabled,
         payouts_enabled           = EXCLUDED.payouts_enabled,
         country                   = EXCLUDED.country,
         default_currency          = EXCLUDED.default_currency,
         credential_kind           = EXCLUDED.credential_kind,
         merchant_key_id           = EXCLUDED.merchant_key_id,
         merchant_secret_encrypted = EXCLUDED.merchant_secret_encrypted,
         credential_last4          = EXCLUDED.credential_last4,
         credential_set_at         = NOW(),
         disabled_reason           = NULL,
         updated_at                = NOW()
       RETURNING ${ACCOUNT_COLUMNS}`,
      [
        params.userId,
        params.provider,
        params.mode,
        params.providerAccountRef,
        params.chargesEnabled ? 'active' : 'restricted',
        params.chargesEnabled,
        params.country,
        params.defaultCurrency,
        params.credentialKind,
        params.merchantKeyId,
        params.merchantSecretEncrypted,
        params.credentialLast4,
      ],
    );
    return result.rows[0]!;
  }

  async deleteAccount(id: string, userId: string): Promise<boolean> {
    const result = await this.db.query<Void>(
      `DELETE FROM payment_connect_accounts WHERE id = $1 AND user_id = $2`,
      [id, userId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  // --- Project configuration ------------------------------------------------

  async findConfigByProject(projectId: string): Promise<ProjectPaymentConfigRow | null> {
    const result = await this.db.query<ProjectPaymentConfigRow>(
      `SELECT ${CONFIG_COLUMNS} FROM project_payment_configs WHERE project_id = $1`,
      [projectId],
    );
    return result.rows[0] ?? null;
  }

  /**
   * Every project charging through one connected account.
   *
   * Usually exactly one, but a user may point several projects at the same
   * merchant account — which is why a webhook that carries only the account is
   * ambiguous and the relay prefers the project id stamped in metadata.
   */
  async findConfigsByAccountId(accountId: string): Promise<ProjectPaymentConfigRow[]> {
    const result = await this.db.query<ProjectPaymentConfigRow>(
      `SELECT ${CONFIG_COLUMNS} FROM project_payment_configs
       WHERE connect_account_id = $1 ORDER BY created_at`,
      [accountId],
    );
    return result.rows;
  }

  /** Config plus the account it charges through - one round trip for the broker. */
  async resolveConfig(projectId: string): Promise<ResolvedPaymentConfig | null> {
    const config = await this.findConfigByProject(projectId);
    if (config === null) return null;
    const account =
      config.connect_account_id === null
        ? null
        : await this.findAccountById(config.connect_account_id);
    return { config, account };
  }

  async upsertConfig(params: {
    projectId: string;
    userId: string;
    provider: ProviderId;
    connectAccountId: string | null;
    applicationFeeBps: number;
    maxOrderMinor: number;
    currencyAllowlist: string[];
  }): Promise<ProjectPaymentConfigRow> {
    const result = await this.db.query<ProjectPaymentConfigRow>(
      `INSERT INTO project_payment_configs
         (project_id, user_id, provider, mode, connect_account_id,
          application_fee_bps, max_order_minor, currency_allowlist)
       VALUES ($1, $2, $3, 'test', $4, $5, $6, $7)
       ON CONFLICT (project_id) DO UPDATE SET
         provider = EXCLUDED.provider,
         connect_account_id = EXCLUDED.connect_account_id,
         application_fee_bps = EXCLUDED.application_fee_bps,
         max_order_minor = EXCLUDED.max_order_minor,
         currency_allowlist = EXCLUDED.currency_allowlist,
         updated_at = NOW()
       RETURNING ${CONFIG_COLUMNS}`,
      [
        params.projectId,
        params.userId,
        params.provider,
        params.connectAccountId,
        params.applicationFeeBps,
        params.maxOrderMinor,
        params.currencyAllowlist,
      ],
    );
    return result.rows[0]!;
  }

  /**
   * Flip a project to live.
   *
   * Deliberately sets the actor and the origins in the same statement as the
   * mode change: the table's CHECK constraint refuses a live row without a
   * recorded decision, so these cannot drift apart.
   */
  async enableLiveMode(params: {
    projectId: string;
    actorUserId: string;
    allowedOrigins: string[];
    checklist: Record<string, unknown>;
  }): Promise<ProjectPaymentConfigRow> {
    const result = await this.db.query<ProjectPaymentConfigRow>(
      `UPDATE project_payment_configs
       SET mode = 'live', live_enabled_at = NOW(), live_enabled_by = $1,
           allowed_origins = $2, go_live_checklist = $3, updated_at = NOW()
       WHERE project_id = $4
       RETURNING ${CONFIG_COLUMNS}`,
      [
        params.actorUserId,
        params.allowedOrigins,
        JSON.stringify(params.checklist),
        params.projectId,
      ],
    );
    return result.rows[0]!;
  }

  async revertToTestMode(projectId: string): Promise<ProjectPaymentConfigRow> {
    const result = await this.db.query<ProjectPaymentConfigRow>(
      `UPDATE project_payment_configs
       SET mode = 'test', live_enabled_at = NULL, live_enabled_by = NULL,
           updated_at = NOW()
       WHERE project_id = $1
       RETURNING ${CONFIG_COLUMNS}`,
      [projectId],
    );
    return result.rows[0]!;
  }

  // --- Broker tokens --------------------------------------------------------

  /** Verification path: look up by hash alone, before we know the project. */
  async findLiveTokenByHash(tokenHash: string): Promise<ProjectPaymentTokenRow | null> {
    const result = await this.db.query<ProjectPaymentTokenRow>(
      `SELECT ${TOKEN_COLUMNS} FROM project_payment_tokens
       WHERE token_hash = $1 AND revoked_at IS NULL`,
      [tokenHash],
    );
    return result.rows[0] ?? null;
  }

  async findLiveToken(
    projectId: string,
    mode: PaymentMode,
  ): Promise<ProjectPaymentTokenRow | null> {
    const result = await this.db.query<ProjectPaymentTokenRow>(
      `SELECT ${TOKEN_COLUMNS} FROM project_payment_tokens
       WHERE project_id = $1 AND mode = $2 AND revoked_at IS NULL`,
      [projectId, mode],
    );
    return result.rows[0] ?? null;
  }

  /**
   * Revoke any existing token for the mode and insert the replacement in ONE
   * transaction, so the partial unique index can never see two live rows and a
   * failed rotation cannot leave a project with no token at all.
   */
  async rotateToken(params: {
    projectId: string;
    mode: PaymentMode;
    tokenHash: string;
    relaySecretEncrypted: string;
  }): Promise<ProjectPaymentTokenRow> {
    const client: PoolClient = await this.db.connect();
    try {
      await client.query<Void>('BEGIN');
      const previous = await client.query<{ id: string }>(
        `UPDATE project_payment_tokens SET revoked_at = NOW()
         WHERE project_id = $1 AND mode = $2 AND revoked_at IS NULL
         RETURNING id`,
        [params.projectId, params.mode],
      );
      const inserted = await client.query<ProjectPaymentTokenRow>(
        `INSERT INTO project_payment_tokens
           (project_id, mode, token_hash, relay_secret_encrypted, rotated_from)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING ${TOKEN_COLUMNS}`,
        [
          params.projectId,
          params.mode,
          params.tokenHash,
          params.relaySecretEncrypted,
          previous.rows[0]?.id ?? null,
        ],
      );
      await client.query<Void>('COMMIT');
      return inserted.rows[0]!;
    } catch (err) {
      await client.query<Void>('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /** Fire-and-forget: a failed touch must never fail the broker call it belongs to. */
  async touchToken(id: string): Promise<void> {
    await this.db.query<Void>(
      `UPDATE project_payment_tokens SET last_used_at = NOW() WHERE id = $1`,
      [id],
    );
  }

  // --- Intents --------------------------------------------------------------

  /**
   * Claim an idempotency key.
   *
   * Returns the EXISTING row when the key was already used, which is what makes
   * a retry safe: the caller returns the original result instead of creating a
   * second charge. `created` distinguishes the two cases without a second query.
   */
  async claimIntent(params: {
    projectId: string;
    provider: ProviderId;
    mode: PaymentMode;
    kind: IntentKind;
    amountMinor: number;
    presentmentCurrency: string;
    applicationFeeMinor: number;
    idempotencyKey: string;
    lineDigest: string;
  }): Promise<{ intent: AppPaymentIntentRow; created: boolean }> {
    const inserted = await this.db.query<AppPaymentIntentRow>(
      `INSERT INTO app_payment_intents
         (project_id, provider, mode, kind, amount_minor, presentment_currency,
          application_fee_minor, idempotency_key, line_digest)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (project_id, idempotency_key) DO NOTHING
       RETURNING ${INTENT_COLUMNS}`,
      [
        params.projectId,
        params.provider,
        params.mode,
        params.kind,
        params.amountMinor,
        params.presentmentCurrency,
        params.applicationFeeMinor,
        params.idempotencyKey,
        params.lineDigest,
      ],
    );
    const fresh = inserted.rows[0];
    if (fresh !== undefined) return { intent: fresh, created: true };

    const existing = await this.db.query<AppPaymentIntentRow>(
      `SELECT ${INTENT_COLUMNS} FROM app_payment_intents
       WHERE project_id = $1 AND idempotency_key = $2`,
      [params.projectId, params.idempotencyKey],
    );
    return { intent: existing.rows[0]!, created: false };
  }

  async completeIntent(
    id: string,
    params: { providerRef: string; status: string; settlementCurrency: string | null },
  ): Promise<void> {
    await this.db.query<Void>(
      `UPDATE app_payment_intents
       SET provider_ref = $1, status = $2, settlement_currency = $3, updated_at = NOW()
       WHERE id = $4`,
      [params.providerRef, params.status, params.settlementCurrency, id],
    );
  }

  async failIntent(id: string, errorCode: string): Promise<void> {
    await this.db.query<Void>(
      `UPDATE app_payment_intents
       SET status = 'failed', error_code = $1, updated_at = NOW()
       WHERE id = $2`,
      [errorCode, id],
    );
  }

  async listIntentsByProject(projectId: string, limit: number): Promise<AppPaymentIntentRow[]> {
    const result = await this.db.query<AppPaymentIntentRow>(
      `SELECT ${INTENT_COLUMNS} FROM app_payment_intents
       WHERE project_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [projectId, limit],
    );
    return result.rows;
  }

  // --- Webhook events -------------------------------------------------------

  /**
   * Record an inbound event.
   *
   * The unique index on (provider, provider_event_id) IS the dedup mechanism -
   * a check-then-write would race under a provider's retry burst. A conflict
   * returns `duplicate: true` and the caller stops.
   */
  async insertEvent(params: {
    provider: ProviderId;
    providerEventId: string;
    connectedAccountRef: string | null;
    projectId: string | null;
    mode: PaymentMode;
    eventType: string;
    nativeType: string | null;
    providerRef: string | null;
    payload: unknown;
    occurredAt: Date;
    status: WebhookEventStatus;
  }): Promise<{ event: AppPaymentWebhookEventRow | null; duplicate: boolean }> {
    const result = await this.db.query<AppPaymentWebhookEventRow>(
      `INSERT INTO app_payment_webhook_events
         (provider, provider_event_id, connected_account_ref, project_id, mode,
          event_type, native_type, provider_ref, payload, occurred_at, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (provider, provider_event_id) DO NOTHING
       RETURNING ${EVENT_COLUMNS}`,
      [
        params.provider,
        params.providerEventId,
        params.connectedAccountRef,
        params.projectId,
        params.mode,
        params.eventType,
        params.nativeType,
        params.providerRef,
        JSON.stringify(params.payload),
        params.occurredAt,
        params.status,
      ],
    );
    const row = result.rows[0];
    return row !== undefined ? { event: row, duplicate: false } : { event: null, duplicate: true };
  }

  async findEventById(id: string): Promise<AppPaymentWebhookEventRow | null> {
    const result = await this.db.query<AppPaymentWebhookEventRow>(
      `SELECT ${EVENT_COLUMNS} FROM app_payment_webhook_events WHERE id = $1`,
      [id],
    );
    return result.rows[0] ?? null;
  }

  async setEventStatus(id: string, status: WebhookEventStatus): Promise<void> {
    await this.db.query<Void>(
      `UPDATE app_payment_webhook_events SET status = $1 WHERE id = $2`,
      [status, id],
    );
  }

  async listEventsByProject(
    projectId: string,
    limit: number,
  ): Promise<AppPaymentWebhookEventRow[]> {
    const result = await this.db.query<AppPaymentWebhookEventRow>(
      `SELECT ${EVENT_COLUMNS} FROM app_payment_webhook_events
       WHERE project_id = $1 ORDER BY occurred_at DESC LIMIT $2`,
      [projectId, limit],
    );
    return result.rows;
  }

  // --- Relay deliveries -----------------------------------------------------

  async enqueueDelivery(params: {
    eventId: string;
    projectId: string;
    destinationKind: DestinationKind;
    destination: string;
  }): Promise<RelayDeliveryRow> {
    const result = await this.db.query<RelayDeliveryRow>(
      `INSERT INTO app_payment_relay_deliveries
         (event_id, project_id, destination_kind, destination)
       VALUES ($1, $2, $3, $4)
       RETURNING ${DELIVERY_COLUMNS}`,
      [params.eventId, params.projectId, params.destinationKind, params.destination],
    );
    return result.rows[0]!;
  }

  /**
   * Claim due deliveries for this worker.
   *
   * FOR UPDATE SKIP LOCKED is what lets several PM2 workers drain the same queue
   * without any two handling the same row. The alternative, an advisory lock
   * around the whole queue, would serialise delivery across the cluster.
   */
  async claimDueDeliveries(limit: number): Promise<RelayDeliveryRow[]> {
    const returning = DELIVERY_COLUMNS.split(',')
      .map((column) => `d.${column.trim()}`)
      .join(', ');
    const result = await this.db.query<RelayDeliveryRow>(
      `UPDATE app_payment_relay_deliveries d
       SET attempt = d.attempt + 1, updated_at = NOW()
       FROM (
         SELECT id FROM app_payment_relay_deliveries
         WHERE status = 'pending' AND next_attempt_at <= NOW()
         ORDER BY next_attempt_at
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       ) due
       WHERE d.id = due.id
       RETURNING ${returning}`,
      [limit],
    );
    return result.rows;
  }

  async markDelivered(id: string, responseCode: number): Promise<void> {
    await this.db.query<Void>(
      `UPDATE app_payment_relay_deliveries
       SET status = 'delivered', response_code = $1, delivered_at = NOW(), updated_at = NOW()
       WHERE id = $2`,
      [responseCode, id],
    );
  }

  async scheduleRetry(
    id: string,
    params: { nextAttemptAt: Date; responseCode: number | null; error: string },
  ): Promise<void> {
    await this.db.query<Void>(
      `UPDATE app_payment_relay_deliveries
       SET status = 'pending', next_attempt_at = $1, response_code = $2,
           error = $3, updated_at = NOW()
       WHERE id = $4`,
      [params.nextAttemptAt, params.responseCode, params.error, id],
    );
  }

  async markDead(id: string, error: string): Promise<void> {
    await this.db.query<Void>(
      `UPDATE app_payment_relay_deliveries
       SET status = 'dead', error = $1, updated_at = NOW()
       WHERE id = $2`,
      [error, id],
    );
  }

  async recordDeadLetter(params: {
    eventId: string;
    projectId: string | null;
    reason: string;
    attempts: number;
  }): Promise<void> {
    await this.db.query<Void>(
      `INSERT INTO app_payment_dead_letters (event_id, project_id, reason, attempts)
       VALUES ($1, $2, $3, $4)`,
      [params.eventId, params.projectId, params.reason, params.attempts],
    );
  }

  async listDeliveriesByProject(projectId: string, limit: number): Promise<RelayDeliveryRow[]> {
    const result = await this.db.query<RelayDeliveryRow>(
      `SELECT ${DELIVERY_COLUMNS} FROM app_payment_relay_deliveries
       WHERE project_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [projectId, limit],
    );
    return result.rows;
  }

  async countDeliveriesByStatus(projectId: string): Promise<Record<DeliveryStatus, number>> {
    const result = await this.db.query<{ status: DeliveryStatus; count: string }>(
      `SELECT status, COUNT(*)::text AS count FROM app_payment_relay_deliveries
       WHERE project_id = $1 GROUP BY status`,
      [projectId],
    );
    const counts: Record<DeliveryStatus, number> = { pending: 0, delivered: 0, failed: 0, dead: 0 };
    for (const row of result.rows) counts[row.status] = parseInt(row.count, 10);
    return counts;
  }

  // --- Audit ----------------------------------------------------------------

  async recordAudit(params: {
    actorUserId: string | null;
    projectId: string | null;
    action: AuditAction;
    before: unknown;
    after: unknown;
    ip: string | null;
  }): Promise<void> {
    await this.db.query<Void>(
      `INSERT INTO payment_audit_log
         (actor_user_id, project_id, action, before_state, after_state, ip)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        params.actorUserId,
        params.projectId,
        params.action,
        params.before === undefined || params.before === null ? null : JSON.stringify(params.before),
        params.after === undefined || params.after === null ? null : JSON.stringify(params.after),
        params.ip,
      ],
    );
  }

  // --- Cross-domain lookups -------------------------------------------------

  /** Ownership check. Callers 404 on null - never 403, so ids cannot be probed. */
  async findProjectOwnerId(projectId: string): Promise<string | null> {
    const result = await this.db.query<{ user_id: string }>(
      `SELECT user_id FROM projects WHERE id = $1`,
      [projectId],
    );
    return result.rows[0]?.user_id ?? null;
  }

  async findUserEmail(userId: string): Promise<string | null> {
    const result = await this.db.query<{ email: string }>(
      `SELECT email FROM users WHERE id = $1`,
      [userId],
    );
    return result.rows[0]?.email ?? null;
  }
}
