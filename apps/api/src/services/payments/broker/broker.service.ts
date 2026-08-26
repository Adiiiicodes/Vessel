// The payments broker.
//
// A generated app cannot hold the credential that authorises a charge: Stripe
// Connect and Razorpay Partner both require a PLATFORM credential, and a
// connected account's own keys are not obtainable by a platform. So the app
// keeps the business logic, its own database and its checkout UI, and calls this
// service to make the provider call on its behalf.
//
// The app authenticates with a project-scoped token that is useless anywhere
// else, revocable, and safe to sit in a container's .env.local.
//
// Four independent checks stand between a request and a provider:
//
//   1. TOKEN     identifies the project, and its mode is fixed at mint time.
//   2. MODE      a preview only ever holds a test token, so a preview cannot
//                move real money even if the generated code tries. Live mode
//                additionally requires the request to come from a deployed
//                origin we recorded at go-live.
//   3. SIGNATURE the body is HMAC'd with the project's relay secret, which only
//                the app SERVER has. A browser cannot construct a valid request,
//                so a client cannot choose its own price.
//   4. ENVELOPE  per-project order ceiling and currency allowlist, applied
//                regardless of what the app asked for. This is the bound on a
//                leaked token.
//
// Every call is recorded in app_payment_intents BEFORE it reaches the provider,
// keyed on the caller's idempotency key, so a retry returns the original result
// instead of charging twice.

import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../../config/index.js';
import type { PaymentsService } from '../payments.service.js';
import type { PaymentsRepository } from '../payments.repository.js';
import type {
  CheckoutHandoff,
  CheckoutLine,
  PaymentMode,
} from '../provider/types.js';
import { money, multiplyMoney, sumMoney, applicationFee, type Money } from '../provider/money.js';
import { PaymentError } from '../provider/errors.js';
import { hashProjectToken, verifyPayloadSignature, signPayload } from '../crypto.util.js';
import { PROJECT_METADATA_KEY } from '../provider/stripe.provider.js';
import {
  InvalidBrokerTokenError,
  InvalidLineSignatureError,
  LiveModeInPreviewError,
  OrderLimitExceededError,
  CurrencyNotAllowedError,
  PaymentsNotConfiguredError,
} from '../payments.errors.js';
import type { ResolvedPaymentConfig, IntentKind } from '../types/payments.types.js';

/** What a verified broker request is allowed to do. */
export interface BrokerCaller {
  projectId: string;
  mode: PaymentMode;
  tokenId: string;
  relaySecret: string;
  resolved: ResolvedPaymentConfig;
}

export interface BrokerLineInput {
  name: string;
  unitAmountMinor: number;
  currency: string;
  quantity: number;
}

export interface CheckoutRequest {
  idempotencyKey: string;
  lines: BrokerLineInput[];
  customer: { email?: string; name?: string; providerCustomerRef?: string };
  successUrl: string;
  cancelUrl: string;
  metadata?: Record<string, string>;
}

export interface SubscriptionRequest {
  idempotencyKey: string;
  planRef: string;
  quantity: number;
  customer: { email?: string; name?: string; providerCustomerRef?: string };
  successUrl: string;
  cancelUrl: string;
  trialDays?: number;
  metadata?: Record<string, string>;
}

export interface BrokerCheckoutResult {
  providerRef: string;
  handoff: CheckoutHandoff;
  amountMinor: number;
  currency: string;
  /** True when this call replayed an earlier one under the same idempotency key. */
  replayed: boolean;
}

export class BrokerService {
  private readonly repo: PaymentsRepository;

  constructor(
    private readonly payments: PaymentsService,
    private readonly config: AppConfig,
    private readonly log: FastifyBaseLogger,
  ) {
    this.repo = payments.repository;
  }

  // --- Authentication -------------------------------------------------------

  /**
   * Verify a project token and the body signature, and resolve what the caller
   * may do.
   *
   * `origin` is the request's Origin header. A live-mode call must come from an
   * origin recorded at go-live; a test-mode call is unrestricted, because it
   * cannot move money.
   */
  async authenticate(params: {
    bearer: string | undefined;
    signature: string | undefined;
    rawBody: string;
    origin: string | undefined;
  }): Promise<BrokerCaller> {
    const token = extractBearer(params.bearer);
    if (token === null) throw new InvalidBrokerTokenError();

    const tokenRow = await this.repo.findLiveTokenByHash(
      hashProjectToken(token, this.config.payments.brokerTokenPepper),
    );
    if (tokenRow === null) throw new InvalidBrokerTokenError();

    const resolved = await this.repo.resolveConfig(tokenRow.project_id);
    if (resolved === null) throw new PaymentsNotConfiguredError();

    const mode = tokenRow.mode;

    // A live token is only honoured when the project is actually in live mode
    // AND the call came from a recorded deployed origin. Both must hold: a
    // project reverted to test must stop accepting its old live token.
    if (mode === 'live') {
      if (resolved.config.mode !== 'live') throw new LiveModeInPreviewError();
      const origin = params.origin ?? '';
      if (!resolved.config.allowed_origins.includes(origin)) {
        this.log.warn(
          { projectId: tokenRow.project_id, origin },
          'payments_broker_live_origin_rejected',
        );
        throw new LiveModeInPreviewError();
      }
    }

    const relaySecret = await this.payments.getRelaySecret(tokenRow.project_id, mode);
    if (relaySecret === null) throw new InvalidBrokerTokenError();

    // The signature is what makes "the app's server computed this price" true.
    // Without it a browser holding a leaked token could name its own amount.
    if (
      params.signature === undefined ||
      !verifyPayloadSignature(params.rawBody, relaySecret, params.signature)
    ) {
      throw new InvalidLineSignatureError();
    }

    // Best-effort: a failed touch must never fail the payment it belongs to.
    void this.repo.touchToken(tokenRow.id).catch(() => undefined);

    return { projectId: tokenRow.project_id, mode, tokenId: tokenRow.id, relaySecret, resolved };
  }

  // --- Checkout -------------------------------------------------------------

  async createCheckout(
    caller: BrokerCaller,
    request: CheckoutRequest,
  ): Promise<BrokerCheckoutResult> {
    const lines = this.toCheckoutLines(caller, request.lines);
    const total = sumMoney(lines.map((line) => multiplyMoney(line.amount, line.quantity)));
    this.enforceEnvelope(caller, total);

    const fee = applicationFee(total, caller.resolved.config.application_fee_bps);
    const claim = await this.claim(caller, {
      kind: 'payment',
      amount: total,
      fee,
      idempotencyKey: request.idempotencyKey,
      lineDigest: signPayload(JSON.stringify(request.lines), caller.relaySecret).slice(0, 64),
    });

    if (!claim.created && claim.intent.provider_ref !== null) {
      // Replay: the provider already has this. Returning the original result is
      // the only correct answer to "did my first request go through?".
      return {
        providerRef: claim.intent.provider_ref,
        handoff: { kind: 'no_action_required' },
        amountMinor: Number(claim.intent.amount_minor),
        currency: claim.intent.presentment_currency,
        replayed: true,
      };
    }

    const ctx = await this.payments.resolveConnectContext(caller.resolved, caller.mode);
    const adapter = this.payments.providers.get(caller.resolved.config.provider);

    try {
      const record = await adapter.createCheckout({
        ctx,
        lines,
        customer: request.customer,
        successUrl: request.successUrl,
        cancelUrl: request.cancelUrl,
        idempotencyKey: request.idempotencyKey,
        // Stamped on everything we create so a webhook can name its project
        // directly. One merchant account can back several of a user's projects,
        // and then the account alone does not identify which one an event is for.
        metadata: { ...request.metadata, [PROJECT_METADATA_KEY]: caller.projectId },
      });

      await this.repo.completeIntent(claim.intent.id, {
        providerRef: record.providerRef,
        status: 'created',
        settlementCurrency: caller.resolved.config.provider === 'razorpay' ? 'INR' : null,
      });

      return {
        providerRef: record.providerRef,
        handoff: record.handoff,
        amountMinor: record.amount.amountMinor,
        currency: record.amount.currency,
        replayed: false,
      };
    } catch (err) {
      await this.failIntent(claim.intent.id, err);
      throw err;
    }
  }

  async createSubscription(
    caller: BrokerCaller,
    request: SubscriptionRequest,
  ): Promise<BrokerCheckoutResult> {
    const adapter = this.payments.providers.get(caller.resolved.config.provider);
    if (!adapter.capabilities.subscriptions || adapter.createSubscriptionCheckout === undefined) {
      throw new PaymentError(
        'unsupported_operation',
        `${adapter.id} does not support subscriptions`,
        { provider: adapter.id },
      );
    }

    // A subscription's amount lives on the plan, so there is no basket to price
    // here and the envelope check does not apply. The plan itself was created on
    // the merchant's own account.
    const claim = await this.claim(caller, {
      kind: 'subscription',
      amount: money(0, 'USD'),
      fee: money(0, 'USD'),
      idempotencyKey: request.idempotencyKey,
      lineDigest: signPayload(request.planRef, caller.relaySecret).slice(0, 64),
    });

    if (!claim.created && claim.intent.provider_ref !== null) {
      return {
        providerRef: claim.intent.provider_ref,
        handoff: { kind: 'no_action_required' },
        amountMinor: 0,
        currency: claim.intent.presentment_currency,
        replayed: true,
      };
    }

    const ctx = await this.payments.resolveConnectContext(caller.resolved, caller.mode);

    try {
      const record = await adapter.createSubscriptionCheckout({
        ctx,
        planRef: request.planRef,
        quantity: request.quantity,
        customer: request.customer,
        successUrl: request.successUrl,
        cancelUrl: request.cancelUrl,
        idempotencyKey: request.idempotencyKey,
        ...(request.trialDays !== undefined ? { trialDays: request.trialDays } : {}),
        metadata: { ...request.metadata, [PROJECT_METADATA_KEY]: caller.projectId },
      });

      await this.repo.completeIntent(claim.intent.id, {
        providerRef: record.providerRef,
        status: 'created',
        settlementCurrency: caller.resolved.config.provider === 'razorpay' ? 'INR' : null,
      });

      return {
        providerRef: record.providerRef,
        handoff: record.handoff,
        amountMinor: record.amount.amountMinor,
        currency: record.amount.currency,
        replayed: false,
      };
    } catch (err) {
      await this.failIntent(claim.intent.id, err);
      throw err;
    }
  }

  /**
   * Authoritative status for the app's return page.
   *
   * The return page polls this rather than trusting the redirect, because a
   * redirect is a UX signal and the webhook is the only thing allowed to write
   * "paid".
   */
  async getPaymentStatus(
    caller: BrokerCaller,
    providerRef: string,
  ): Promise<{ status: string; amountMinor: number; currency: string; failureCode?: string }> {
    const ctx = await this.payments.resolveConnectContext(caller.resolved, caller.mode);
    const adapter = this.payments.providers.get(caller.resolved.config.provider);
    const record = await adapter.getPayment(providerRef, ctx);
    return {
      status: record.status,
      amountMinor: record.amount.amountMinor,
      currency: record.amount.currency,
      ...(record.failureCode !== undefined ? { failureCode: record.failureCode } : {}),
    };
  }

  async refund(
    caller: BrokerCaller,
    request: { paymentRef: string; amountMinor?: number; currency?: string; reason?: string; idempotencyKey: string },
  ): Promise<{ providerRef: string; status: string }> {
    const ctx = await this.payments.resolveConnectContext(caller.resolved, caller.mode);
    const adapter = this.payments.providers.get(caller.resolved.config.provider);

    const amount =
      request.amountMinor !== undefined && request.currency !== undefined
        ? money(request.amountMinor, request.currency)
        : undefined;

    const record = await adapter.refundPayment({
      ctx,
      paymentRef: request.paymentRef,
      idempotencyKey: request.idempotencyKey,
      ...(amount !== undefined ? { amount } : {}),
      ...(request.reason !== undefined ? { reason: request.reason } : {}),
    });
    return { providerRef: record.providerRef, status: record.status };
  }

  // --- Internals ------------------------------------------------------------

  /**
   * Convert wire lines into priced Money.
   *
   * `money()` rejects floats, negatives and the three-decimal-currency trap, so
   * a malformed amount fails here rather than as an opaque provider 400.
   */
  private toCheckoutLines(caller: BrokerCaller, lines: readonly BrokerLineInput[]): CheckoutLine[] {
    if (lines.length === 0) {
      throw new OrderLimitExceededError(Number(caller.resolved.config.max_order_minor), 0);
    }
    return lines.map((line) => ({
      name: line.name.slice(0, 250),
      amount: money(line.unitAmountMinor, line.currency),
      quantity: line.quantity,
    }));
  }

  /** Per-project ceiling and currency allowlist. The bound on a leaked token. */
  private enforceEnvelope(caller: BrokerCaller, total: Money): void {
    const max = Number(caller.resolved.config.max_order_minor);
    if (total.amountMinor > max) {
      throw new OrderLimitExceededError(max, total.amountMinor);
    }
    const allowlist = caller.resolved.config.currency_allowlist;
    if (allowlist.length > 0 && !allowlist.includes(total.currency)) {
      throw new CurrencyNotAllowedError(total.currency, allowlist);
    }
  }

  private async claim(
    caller: BrokerCaller,
    params: {
      kind: IntentKind;
      amount: Money;
      fee: Money;
      idempotencyKey: string;
      lineDigest: string;
    },
  ): Promise<Awaited<ReturnType<PaymentsRepository['claimIntent']>>> {
    return this.repo.claimIntent({
      projectId: caller.projectId,
      provider: caller.resolved.config.provider,
      mode: caller.mode,
      kind: params.kind,
      amountMinor: params.amount.amountMinor,
      presentmentCurrency: params.amount.currency,
      applicationFeeMinor: params.fee.amountMinor,
      idempotencyKey: params.idempotencyKey,
      lineDigest: params.lineDigest,
    });
  }

  private async failIntent(intentId: string, err: unknown): Promise<void> {
    const code = err instanceof PaymentError ? err.code : 'unknown';
    await this.repo.failIntent(intentId, code).catch(() => undefined);
  }
}

function extractBearer(header: string | undefined): string | null {
  if (header === undefined) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}
