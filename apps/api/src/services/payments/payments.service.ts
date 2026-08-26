// App payments orchestration: merchant onboarding, per-project configuration,
// and the test-to-live transition.
//
// The broker and the relay are separate services; this one owns everything a
// human does through the dashboard, plus resolving the ConnectContext they both
// need.

import type { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../config/index.js';
import { PaymentsRepository } from './payments.repository.js';
import { PaymentProviderRegistry, providerForCountry } from './provider/registry.js';
import type { ConnectContext, PaymentMode, ProviderId } from './provider/types.js';
import { PaymentError } from './provider/errors.js';
import {
  encryptSecret,
  decryptSecret,
  generateProjectToken,
  hashProjectToken,
  generateRelaySecret,
} from './crypto.util.js';
import {
  ProjectNotFoundError,
  PaymentsNotConfiguredError,
  ConnectAccountNotFoundError,
  GoLiveBlockedError,
  AccountNotReadyError,
  InvalidCredentialError,
} from './payments.errors.js';
import type {
  PaymentConnectAccountRow,
  ProjectPaymentConfigRow,
  ConnectAccountStatus,
  CredentialKind,
  ResolvedPaymentConfig,
} from './types/payments.types.js';

const RELAY_SECRET_PURPOSE = 'relay_secret';
const OAUTH_TOKEN_PURPOSE = 'provider_oauth_token';
const BYO_SECRET_PURPOSE = 'merchant_byo_secret';

/** Refresh a merchant token this long before it expires, not at expiry. */
const OAUTH_REFRESH_MARGIN_MS = 5 * 60 * 1000;

export interface StartConnectResult {
  accountId: string;
  provider: ProviderId;
  /** Null for providers with no hosted onboarding link (Razorpay). */
  onboardingUrl: string | null;
  /** What the user must do next when there is no link to send them to. */
  nextStep: string;
}

export interface ProjectPaymentsView {
  configured: boolean;
  provider: ProviderId | null;
  mode: PaymentMode;
  account: {
    id: string;
    provider: ProviderId;
    status: ConnectAccountStatus;
    chargesEnabled: boolean;
    payoutsEnabled: boolean;
    disabledReason: string | null;
    country: string | null;
  } | null;
  liveEnabledAt: Date | null;
  allowedOrigins: string[];
  goLiveChecklist: GoLiveChecklist;
}

export interface GoLiveChecklist {
  accountConnected: boolean;
  chargesEnabled: boolean;
  hasDeployedOrigin: boolean;
  /** True when every other item is true. */
  ready: boolean;
}

export class PaymentsService {
  private readonly repo: PaymentsRepository;
  private readonly registry: PaymentProviderRegistry;

  constructor(
    db: Pool,
    private readonly config: AppConfig,
    private readonly log: FastifyBaseLogger,
  ) {
    this.repo = new PaymentsRepository(db);
    this.registry = new PaymentProviderRegistry({
      stripe: {
        liveSecretKey: config.payments.stripe.platformSecretKey,
        testSecretKey: config.payments.stripe.platformSecretKeyTest,
      },
      razorpay: {
        liveKeyId: config.payments.razorpay.partnerKeyId,
        liveKeySecret: config.payments.razorpay.partnerKeySecret,
        testKeyId: config.payments.razorpay.partnerKeyIdTest,
        testKeySecret: config.payments.razorpay.partnerKeySecretTest,
      },
    });
  }

  /** Shared with the broker and relay so they use one adapter set. */
  get providers(): PaymentProviderRegistry {
    return this.registry;
  }

  get repository(): PaymentsRepository {
    return this.repo;
  }

  // --- Ownership ------------------------------------------------------------

  /**
   * 404 on both "no such project" and "not yours".
   *
   * Never 403: a distinguishable response lets someone enumerate project ids.
   */
  private async assertOwner(projectId: string, userId: string): Promise<void> {
    const ownerId = await this.repo.findProjectOwnerId(projectId);
    if (ownerId === null || ownerId !== userId) throw new ProjectNotFoundError();
  }

  // --- Merchant onboarding --------------------------------------------------

  async listAccounts(userId: string): Promise<PaymentConnectAccountRow[]> {
    return this.repo.findAccountsByUser(userId);
  }

  /**
   * Begin onboarding a merchant account.
   *
   * Always creates the TEST account first. A user should be able to build and
   * test a checkout without having completed KYC, which is the cliff that
   * BYO-key builders put in front of the first payment.
   */
  async startConnect(params: {
    userId: string;
    country: string;
    mode?: PaymentMode;
    returnUrl: string;
    refreshUrl: string;
    ip: string | null;
  }): Promise<StartConnectResult> {
    const provider = providerForCountry(params.country);
    const mode = params.mode ?? 'test';
    const adapter = this.registry.get(provider);

    const email = await this.repo.findUserEmail(params.userId);
    if (email === null) throw new ProjectNotFoundError();

    const account = await this.repo.upsertAccount({
      userId: params.userId,
      provider,
      mode,
      status: 'pending',
    });

    await this.repo.recordAudit({
      actorUserId: params.userId,
      projectId: null,
      action: 'connect_started',
      before: null,
      after: { provider, mode, country: params.country },
      ip: params.ip,
    });

    // Reuse the provider-side account across retries; a user who abandons
    // onboarding and comes back should not accumulate merchant accounts.
    let providerAccountRef = account.provider_account_ref;
    if (providerAccountRef === null) {
      const created = await adapter.createConnectedAccount({
        country: params.country,
        email,
        mode,
        referenceId: account.id,
      });
      providerAccountRef = created.providerAccountRef;
      await this.repo.attachProviderAccountRef(account.id, providerAccountRef);
    }

    try {
      const link = await adapter.createOnboardingLink(providerAccountRef, mode, {
        returnUrl: params.returnUrl,
        refreshUrl: params.refreshUrl,
      });
      return {
        accountId: account.id,
        provider,
        onboardingUrl: link.url,
        nextStep: 'Complete onboarding with the payment provider.',
      };
    } catch (err) {
      // Razorpay has no hosted onboarding link. That is a documented capability
      // gap, not a failure: the account exists and the merchant activates it
      // with the provider directly.
      if (err instanceof PaymentError && err.code === 'unsupported_operation') {
        this.log.info(
          { provider, accountId: account.id },
          'payments_connect_no_hosted_onboarding_link',
        );
        return {
          accountId: account.id,
          provider,
          onboardingUrl: null,
          nextStep:
            'Your merchant account has been created. Complete activation with the provider, ' +
            'then refresh this page.',
        };
      }
      throw err;
    }
  }

  /** Pull the provider's current view of an account. The only writer of charges_enabled. */
  async syncAccount(userId: string, accountId: string): Promise<PaymentConnectAccountRow> {
    const account = await this.repo.findAccountById(accountId);
    if (account === null || account.user_id !== userId) throw new ConnectAccountNotFoundError();
    if (account.provider_account_ref === null) return account;

    const adapter = this.registry.get(account.provider);
    const remote = await adapter.getConnectedAccount(account.provider_account_ref, account.mode);

    const status: ConnectAccountStatus = remote.chargesEnabled
      ? 'active'
      : remote.disabledReason !== undefined
        ? 'restricted'
        : 'onboarding';

    return this.repo.syncAccountStatus(account.id, {
      status,
      chargesEnabled: remote.chargesEnabled,
      payoutsEnabled: remote.payoutsEnabled,
      country: remote.country ?? null,
      defaultCurrency: remote.defaultCurrency ?? null,
      disabledReason: remote.disabledReason ?? null,
    });
  }

  async disconnectAccount(userId: string, accountId: string, ip: string | null): Promise<void> {
    const removed = await this.repo.deleteAccount(accountId, userId);
    if (!removed) throw new ConnectAccountNotFoundError();
    await this.repo.recordAudit({
      actorUserId: userId,
      projectId: null,
      action: 'account_disconnected',
      before: { accountId },
      after: null,
      ip,
    });
  }

  /**
   * Connect a merchant by their own API credentials.
   *
   * This is the path that needs no relationship with the provider: the account
   * belongs to the user, so nothing here depends on us being a Connect platform
   * or an approved partner.
   *
   * The credential is PROVED against the provider before it is stored. A typo or
   * a revoked key therefore fails in the settings dialog, not at a customer's
   * checkout — and the same call tells us the country and currency, so the row is
   * complete after one round trip.
   *
   * Connected once per account, it applies to every project the user points at it.
   */
  async connectByoCredential(params: {
    userId: string;
    provider: ProviderId;
    /** Stripe: restricted key. Razorpay: key_secret. */
    secret: string;
    /** Razorpay only: the key_id half. */
    keyId?: string;
    ip: string | null;
  }): Promise<PaymentConnectAccountRow> {
    const secret = params.secret.trim();
    const keyId = params.keyId?.trim() ?? '';

    const mode = inferModeFromKey(params.provider === 'razorpay' ? keyId : secret);
    if (mode === null) {
      throw new InvalidCredentialError(
        params.provider,
        'Could not tell whether this is a test or live key from its prefix.',
      );
    }

    const credentialKind: CredentialKind =
      params.provider === 'razorpay' ? 'byo_key_pair' : 'byo_secret_key';
    if (credentialKind === 'byo_key_pair' && keyId === '') {
      throw new InvalidCredentialError(params.provider, 'A Razorpay key_id is required.');
    }

    // Prove it before storing it. `connectedAccountRef` is a placeholder here —
    // the credential itself identifies the account, and the provider tells us
    // which one it is.
    const probeCtx: ConnectContext = {
      connectedAccountRef: keyId !== '' ? keyId : 'byo',
      mode,
      applicationFeeBps: 0,
      ...(credentialKind === 'byo_secret_key'
        ? { accessToken: secret }
        : { merchantKeyId: keyId, merchantKeySecret: secret }),
    };

    let verified;
    try {
      verified = await this.registry.get(params.provider).verifyMerchantCredential(probeCtx);
    } catch (err) {
      const detail =
        err instanceof PaymentError && err.code === 'authentication_failed'
          ? 'The provider rejected these credentials.'
          : err instanceof PaymentError
            ? err.message
            : 'Could not reach the provider to verify these credentials.';
      throw new InvalidCredentialError(params.provider, detail);
    }

    const account = await this.repo.saveByoCredential({
      userId: params.userId,
      provider: params.provider,
      mode,
      credentialKind,
      providerAccountRef: verified.providerAccountRef,
      merchantKeyId: keyId !== '' ? keyId : null,
      merchantSecretEncrypted: encryptSecret(secret, this.config.payments.kek, {
        ownerId: `${params.userId}:${params.provider}:${mode}`,
        purpose: BYO_SECRET_PURPOSE,
      }),
      credentialLast4: secret.slice(-4),
      chargesEnabled: verified.chargesEnabled,
      country: verified.country ?? null,
      defaultCurrency: verified.defaultCurrency ?? null,
    });

    await this.repo.recordAudit({
      actorUserId: params.userId,
      projectId: null,
      action: 'connect_completed',
      before: null,
      // Never the credential, not even encrypted — an audit row is read far more
      // widely than the account row it describes.
      after: { provider: params.provider, mode, last4: secret.slice(-4) },
      ip: params.ip,
    });

    return account;
  }

  /** Store a merchant OAuth token (Razorpay). Encrypted under the account's own context. */
  async storeMerchantOauthToken(params: {
    accountId: string;
    accessToken: string;
    refreshToken: string | null;
    expiresAt: Date | null;
  }): Promise<void> {
    const ctx = { ownerId: params.accountId, purpose: OAUTH_TOKEN_PURPOSE };
    await this.repo.storeOauthTokens(params.accountId, {
      tokenEncrypted: encryptSecret(params.accessToken, this.config.payments.kek, ctx),
      refreshEncrypted:
        params.refreshToken === null
          ? null
          : encryptSecret(params.refreshToken, this.config.payments.kek, ctx),
      expiresAt: params.expiresAt,
    });
  }

  // --- Per-project configuration -------------------------------------------

  async getProjectPayments(projectId: string, userId: string): Promise<ProjectPaymentsView> {
    await this.assertOwner(projectId, userId);
    const resolved = await this.repo.resolveConfig(projectId);

    if (resolved === null) {
      return {
        configured: false,
        provider: null,
        mode: 'test',
        account: null,
        liveEnabledAt: null,
        allowedOrigins: [],
        goLiveChecklist: {
          accountConnected: false,
          chargesEnabled: false,
          hasDeployedOrigin: false,
          ready: false,
        },
      };
    }

    return {
      configured: true,
      provider: resolved.config.provider,
      mode: resolved.config.mode,
      account:
        resolved.account === null
          ? null
          : {
              id: resolved.account.id,
              provider: resolved.account.provider,
              status: resolved.account.status,
              chargesEnabled: resolved.account.charges_enabled,
              payoutsEnabled: resolved.account.payouts_enabled,
              disabledReason: resolved.account.disabled_reason,
              country: resolved.account.country,
            },
      liveEnabledAt: resolved.config.live_enabled_at,
      allowedOrigins: resolved.config.allowed_origins,
      goLiveChecklist: buildGoLiveChecklist(resolved, resolved.config.allowed_origins),
    };
  }

  /**
   * Turn payments on for a project and mint its TEST broker token.
   *
   * Returns the token exactly once. It is stored only as a peppered hash, so
   * there is no second chance to read it — a caller that loses it must rotate.
   */
  async enablePayments(params: {
    projectId: string;
    userId: string;
    accountId: string;
    currencyAllowlist: string[];
    ip: string | null;
  }): Promise<{ config: ProjectPaymentConfigRow; token: string; relaySecret: string }> {
    await this.assertOwner(params.projectId, params.userId);

    const account = await this.repo.findAccountById(params.accountId);
    if (account === null || account.user_id !== params.userId) {
      throw new ConnectAccountNotFoundError();
    }

    const config = await this.repo.upsertConfig({
      projectId: params.projectId,
      userId: params.userId,
      provider: account.provider,
      connectAccountId: account.id,
      applicationFeeBps: this.config.payments.defaultApplicationFeeBps,
      maxOrderMinor: this.config.payments.maxOrderMinor,
      currencyAllowlist: params.currencyAllowlist,
    });

    const { token, relaySecret } = await this.mintToken(params.projectId, 'test');

    await this.repo.recordAudit({
      actorUserId: params.userId,
      projectId: params.projectId,
      action: 'payments_enabled',
      before: null,
      after: { provider: account.provider, accountId: account.id },
      ip: params.ip,
    });

    return { config, token, relaySecret };
  }

  /** Mint (or rotate to) a token for one mode, returning the plaintext once. */
  async mintToken(
    projectId: string,
    mode: PaymentMode,
  ): Promise<{ token: string; relaySecret: string }> {
    const token = generateProjectToken(mode);
    const relaySecret = generateRelaySecret();
    await this.repo.rotateToken({
      projectId,
      mode,
      tokenHash: hashProjectToken(token, this.config.payments.brokerTokenPepper),
      relaySecretEncrypted: encryptSecret(relaySecret, this.config.payments.kek, {
        ownerId: projectId,
        purpose: RELAY_SECRET_PURPOSE,
      }),
    });
    return { token, relaySecret };
  }

  async rotateToken(params: {
    projectId: string;
    userId: string;
    mode: PaymentMode;
    ip: string | null;
  }): Promise<{ token: string; relaySecret: string }> {
    await this.assertOwner(params.projectId, params.userId);
    const result = await this.mintToken(params.projectId, params.mode);
    await this.repo.recordAudit({
      actorUserId: params.userId,
      projectId: params.projectId,
      action: 'token_rotated',
      before: null,
      after: { mode: params.mode },
      ip: params.ip,
    });
    return result;
  }

  /** The per-project relay secret, decrypted. Used to sign and verify app traffic. */
  async getRelaySecret(projectId: string, mode: PaymentMode): Promise<string | null> {
    const token = await this.repo.findLiveToken(projectId, mode);
    if (token === null) return null;
    return decryptSecret(token.relay_secret_encrypted, this.config.payments.kek, {
      ownerId: projectId,
      purpose: RELAY_SECRET_PURPOSE,
    });
  }

  // --- Test to live ---------------------------------------------------------

  /**
   * Turn on real money for a project.
   *
   * Gated on all of: a connected account, that account being able to accept
   * charges according to the PROVIDER rather than our own optimism, and a
   * deployed origin to bind live mode to. A preview origin is never accepted,
   * so flipping to live cannot change what the sandbox does.
   */
  async goLive(params: {
    projectId: string;
    userId: string;
    deployedOrigin: string;
    ip: string | null;
  }): Promise<{ config: ProjectPaymentConfigRow; token: string; relaySecret: string }> {
    await this.assertOwner(params.projectId, params.userId);

    const resolved = await this.repo.resolveConfig(params.projectId);
    if (resolved === null) throw new PaymentsNotConfiguredError();

    // Re-sync rather than trusting our stored copy: a merchant's account can be
    // restricted by the provider at any time, and going live on a restricted
    // account produces failed charges in front of real customers.
    if (resolved.account !== null) {
      await this.syncAccount(params.userId, resolved.account.id);
    }
    const fresh = await this.repo.resolveConfig(params.projectId);
    if (fresh === null) throw new PaymentsNotConfiguredError();

    const origin = normaliseOrigin(params.deployedOrigin);
    const checklist = buildGoLiveChecklist(fresh, origin === null ? [] : [origin]);
    if (!checklist.ready) throw new GoLiveBlockedError({ ...checklist });

    const config = await this.repo.enableLiveMode({
      projectId: params.projectId,
      actorUserId: params.userId,
      allowedOrigins: [origin as string],
      checklist: { ...checklist },
    });

    // A separate live token, so the test one keeps working in preview and a
    // leak of either does not compromise the other.
    const { token, relaySecret } = await this.mintToken(params.projectId, 'live');

    await this.repo.recordAudit({
      actorUserId: params.userId,
      projectId: params.projectId,
      action: 'go_live',
      before: { mode: fresh.config.mode },
      after: { mode: 'live', origin },
      ip: params.ip,
    });

    this.log.warn(
      { projectId: params.projectId, userId: params.userId, origin },
      'payments_live_mode_enabled',
    );

    return { config, token, relaySecret };
  }

  async revertToTest(params: {
    projectId: string;
    userId: string;
    ip: string | null;
  }): Promise<ProjectPaymentConfigRow> {
    await this.assertOwner(params.projectId, params.userId);
    const config = await this.repo.revertToTestMode(params.projectId);
    await this.repo.recordAudit({
      actorUserId: params.userId,
      projectId: params.projectId,
      action: 'revert_to_test',
      before: { mode: 'live' },
      after: { mode: 'test' },
      ip: params.ip,
    });
    return config;
  }

  // --- Shared with the broker ----------------------------------------------

  /**
   * Build the ConnectContext a provider call needs.
   *
   * For Razorpay this decrypts the merchant's OAuth token; Stripe ignores that
   * field and authenticates with the platform key plus an account header.
   */
  async resolveConnectContext(
    resolved: ResolvedPaymentConfig,
    mode: PaymentMode,
  ): Promise<ConnectContext> {
    const account = resolved.account;
    if (account === null || account.provider_account_ref === null) {
      throw new PaymentsNotConfiguredError();
    }
    if (!account.charges_enabled && mode === 'live') {
      throw new AccountNotReadyError(account.disabled_reason);
    }

    const ctx: ConnectContext = {
      connectedAccountRef: account.provider_account_ref,
      mode,
      applicationFeeBps: resolved.config.application_fee_bps,
    };

    // BYO: the merchant's own credential, whatever the provider. Checked first
    // because a pasted key is a more recent statement of intent than a stored
    // partner token, and because it is the only path that works at all where we
    // cannot be a platform.
    if (account.credential_kind !== 'oauth') {
      if (account.merchant_secret_encrypted === null) {
        throw new AccountNotReadyError('merchant_credential_missing');
      }
      const secret = decryptSecret(account.merchant_secret_encrypted, this.config.payments.kek, {
        ownerId: `${account.user_id}:${account.provider}:${account.mode}`,
        purpose: BYO_SECRET_PURPOSE,
      });
      if (account.credential_kind === 'byo_key_pair') {
        ctx.merchantKeyId = account.merchant_key_id ?? account.provider_account_ref ?? '';
        ctx.merchantKeySecret = secret;
      } else {
        ctx.accessToken = secret;
      }
      return ctx;
    }

    if (account.provider === 'razorpay') {
      if (account.oauth_token_encrypted === null) {
        throw new AccountNotReadyError('merchant_authorisation_missing');
      }
      if (
        account.oauth_expires_at !== null &&
        account.oauth_expires_at.getTime() - OAUTH_REFRESH_MARGIN_MS <= Date.now()
      ) {
        // Refreshing needs the partner OAuth exchange, which is not wired yet.
        // Fail loudly rather than sending a token we know is expiring: a stale
        // token produces a 401 mid-checkout in front of a real customer.
        throw new AccountNotReadyError('merchant_token_expired');
      }
      ctx.accessToken = decryptSecret(account.oauth_token_encrypted, this.config.payments.kek, {
        ownerId: account.id,
        purpose: OAUTH_TOKEN_PURPOSE,
      });
    }

    return ctx;
  }
}

// --- Pure helpers -----------------------------------------------------------

/**
 * Normalise a URL to a bare origin.
 *
 * Live mode is bound to an origin, so `https://app.example.com/checkout?x=1` and
 * `https://app.example.com` must compare equal, and anything that is not a real
 * https origin is rejected rather than stored.
 */
export function normaliseOrigin(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * Which mode a pasted key belongs to, read from its prefix.
 *
 * Both providers encode this in the key itself (`sk_test_`/`rk_live_`,
 * `rzp_test_`/`rzp_live_`), which is the only trustworthy signal — asking the
 * user to also pick a mode invites the two to disagree, and a live key filed
 * under test would move real money from a preview.
 */
export function inferModeFromKey(key: string): PaymentMode | null {
  if (/^(sk|rk|pk)_test_/.test(key) || /^rzp_test_/.test(key)) return 'test';
  if (/^(sk|rk|pk)_live_/.test(key) || /^rzp_live_/.test(key)) return 'live';
  return null;
}

export function buildGoLiveChecklist(
  resolved: ResolvedPaymentConfig,
  origins: readonly string[],
): GoLiveChecklist {
  const accountConnected =
    resolved.account !== null && resolved.account.provider_account_ref !== null;
  const chargesEnabled = resolved.account?.charges_enabled ?? false;
  const hasDeployedOrigin = origins.length > 0;
  return {
    accountConnected,
    chargesEnabled,
    hasDeployedOrigin,
    ready: accountConnected && chargesEnabled && hasDeployedOrigin,
  };
}
