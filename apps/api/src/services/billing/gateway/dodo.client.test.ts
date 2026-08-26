// Unit tests for the Dodo Payments REST client. Fetch is injected via the
// constructor (mirrors razorpay.client.ts) so nothing here touches the
// network. `process.env` is snapshotted/restored per test because the
// client intentionally reads it at call time (see dodo.client.ts header).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { DodoGateway } from './dodo.client.js';

const ENV_KEYS = [
  'DODO_PAYMENTS_API_KEY',
  'DODO_ENVIRONMENT',
  'APP_FRONTEND_URL',
  'APP_BASE_URL',
] as const;
let envSnapshot: Record<string, string | undefined>;

function setEnv(overrides: Partial<Record<(typeof ENV_KEYS)[number], string>>): void {
  for (const key of ENV_KEYS) {
    if (overrides[key] !== undefined) process.env[key] = overrides[key];
    else delete process.env[key];
  }
}

function okJson(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function okEmpty(): Response {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => ({}),
    text: async () => '',
  } as unknown as Response;
}

function notOk(status: number, body: Record<string, unknown> = {}): Response {
  return {
    ok: false,
    status,
    statusText: 'Error',
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

describe('DodoGateway', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let gateway: DodoGateway;

  beforeEach(() => {
    envSnapshot = {};
    for (const key of ENV_KEYS) envSnapshot[key] = process.env[key];
    setEnv({ DODO_PAYMENTS_API_KEY: 'sk_test_123', APP_FRONTEND_URL: 'https://app.microdolphin.com' });
    fetchMock = vi.fn();
    gateway = new DodoGateway({ fetch: fetchMock as unknown as typeof fetch });
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (envSnapshot[key] === undefined) delete process.env[key];
      else process.env[key] = envSnapshot[key];
    }
    vi.clearAllMocks();
  });

  describe('isConfigured()', () => {
    it('is true when the API key is set, false otherwise', () => {
      expect(gateway.isConfigured()).toBe(true);
      setEnv({ APP_FRONTEND_URL: 'https://app.microdolphin.com' });
      expect(gateway.isConfigured()).toBe(false);
    });
  });

  describe('base URL selection', () => {
    it('uses test.dodopayments.com by default and when DODO_ENVIRONMENT is anything but live_mode', async () => {
      fetchMock.mockResolvedValueOnce(okJson({ customer_id: 'cus_1' }));
      await gateway.createCustomer({ email: 'a@example.com' });
      const [url] = fetchMock.mock.calls[0]! as [string, unknown];
      expect(url).toBe('https://test.dodopayments.com/customers');
    });

    it('uses live.dodopayments.com when DODO_ENVIRONMENT=live_mode', async () => {
      setEnv({
        DODO_PAYMENTS_API_KEY: 'sk_live_123',
        APP_BASE_URL: 'https://app.microdolphin.com',
        DODO_ENVIRONMENT: 'live_mode',
      });
      fetchMock.mockResolvedValueOnce(okJson({ customer_id: 'cus_1' }));
      await gateway.createCustomer({ email: 'a@example.com' });
      const [url] = fetchMock.mock.calls[0]! as [string, unknown];
      expect(url).toBe('https://live.dodopayments.com/customers');
    });
  });

  describe('dodo_not_configured', () => {
    it('is thrown by every network-hitting method when the API key is unset', async () => {
      setEnv({ APP_BASE_URL: 'https://app.microdolphin.com' });

      await expect(gateway.createCustomer({ email: 'a@example.com' })).rejects.toThrow(
        'dodo_not_configured',
      );
      await expect(
        gateway.createPortalSession({ customerId: 'cus_1' }),
      ).rejects.toThrow('dodo_not_configured');
      await expect(gateway.getSubscription('sub_1')).rejects.toThrow('dodo_not_configured');
      await expect(
        gateway.changePlan({
          subscriptionId: 'sub_1',
          productId: 'pdt_1',
          quantity: 1,
          prorationMode: 'difference_immediately',
        }),
      ).rejects.toThrow('dodo_not_configured');
      await expect(
        gateway.previewChangePlan({
          subscriptionId: 'sub_1',
          productId: 'pdt_1',
          quantity: 1,
          prorationMode: 'difference_immediately',
        }),
      ).rejects.toThrow('dodo_not_configured');
      await expect(gateway.cancelScheduledChange('sub_1')).rejects.toThrow('dodo_not_configured');
      await expect(
        gateway.cancelSubscription({ subscriptionId: 'sub_1', atPeriodEnd: true }),
      ).rejects.toThrow('dodo_not_configured');
      await expect(
        gateway.createOnDemandMandate({
          userId: 'u1',
          productId: 'pdt_payg',
          customerId: 'cus_1',
          countryCode: 'US',
          capCents: 5000,
        }),
      ).rejects.toThrow('dodo_not_configured');
      await expect(
        gateway.chargeOnDemand({
          subscriptionId: 'sub_1',
          amountCents: 500,
          overflowChargeId: 'ovf_1',
          userId: 'u1',
        }),
      ).rejects.toThrow('dodo_not_configured');

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('createSubscriptionCheckout and createTopupCheckout also throw dodo_not_configured', async () => {
      setEnv({ APP_BASE_URL: 'https://app.microdolphin.com' });
      await expect(
        gateway.createSubscriptionCheckout({
          userId: 'u1',
          subscriptionId: 'sub_db_1',
          productId: 'pdt_pro_monthly',
          customerId: 'cus_1',
          countryCode: 'US',
        }),
      ).rejects.toThrow('dodo_not_configured');
      await expect(
        gateway.createTopupCheckout({
          userId: 'u1',
          topupId: 'topup_1',
          productId: 'pdt_topup_100',
          customerId: 'cus_1',
          countryCode: 'US',
          credits: 100,
        }),
      ).rejects.toThrow('dodo_not_configured');
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('error mapping on non-2xx', () => {
    it('throws dodo_api_error with status and message from the response body', async () => {
      fetchMock.mockResolvedValueOnce(notOk(402, { message: 'card_declined' }));
      await expect(gateway.getSubscription('sub_1')).rejects.toThrow(
        'dodo_api_error: 402 card_declined',
      );
    });

    it('falls back to the `error` field, then statusText, when message is absent', async () => {
      fetchMock.mockResolvedValueOnce(notOk(500, { error: 'internal' }));
      await expect(gateway.getSubscription('sub_1')).rejects.toThrow('dodo_api_error: 500 internal');

      fetchMock.mockResolvedValueOnce(notOk(503, {}));
      await expect(gateway.getSubscription('sub_1')).rejects.toThrow('dodo_api_error: 503 Error');
    });

    it('does not throw when the error body is not valid JSON', async () => {
      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        json: async () => {
          throw new Error('bad json');
        },
      } as unknown as Response);
      await expect(gateway.getSubscription('sub_1')).rejects.toThrow(
        'dodo_api_error: 500 Internal Server Error',
      );
    });
  });

  describe('return-URL base resolution', () => {
    /**
     * Return URLs point at FRONTEND pages (`/billing/subscribe/return`), so
     * they must be built from `APP_FRONTEND_URL`. `APP_BASE_URL` is the API
     * origin: on the testing box it is `https://testing.microdolphin.com`
     * while the app is served from `https://app.microdolphin.com`, so building
     * from it sent every paying customer to a 404 after checkout.
     */
    it('builds the subscription return_url from APP_FRONTEND_URL, not the API origin', async () => {
      setEnv({
        DODO_PAYMENTS_API_KEY: 'sk_test_123',
        APP_FRONTEND_URL: 'https://app.microdolphin.com',
        APP_BASE_URL: 'https://testing.microdolphin.com',
      });
      fetchMock.mockResolvedValue(okJson({ session_id: 'cks_1', checkout_url: 'https://pay' }));

      await gateway.createSubscriptionCheckout({
        userId: 'u1',
        subscriptionId: 'sub_db_1',
        productId: 'pdt_pro_monthly',
        customerId: 'cus_1',
        countryCode: 'US',
      });

      const body = JSON.parse(
        (fetchMock.mock.calls[0]?.[1] as { body: string }).body,
      ) as { return_url: string };
      expect(body.return_url).toContain('https://app.microdolphin.com/billing/subscribe/return');
      expect(body.return_url).not.toContain('testing.microdolphin.com');
    });

    it('falls back to APP_BASE_URL when APP_FRONTEND_URL is unset', async () => {
      setEnv({
        DODO_PAYMENTS_API_KEY: 'sk_test_123',
        APP_BASE_URL: 'https://legacy.example.test',
      });
      fetchMock.mockResolvedValue(okJson({ session_id: 'cks_1', checkout_url: 'https://pay' }));

      await gateway.createTopupCheckout({
        userId: 'u1',
        topupId: 'topup_1',
        productId: 'pdt_topup_100',
        customerId: 'cus_1',
        countryCode: 'US',
        credits: 100,
      });

      const body = JSON.parse(
        (fetchMock.mock.calls[0]?.[1] as { body: string }).body,
      ) as { return_url: string };
      expect(body.return_url).toContain('https://legacy.example.test/billing/topup/return');
    });

    it('throws a clear error from createSubscriptionCheckout when neither is set', async () => {
      setEnv({ DODO_PAYMENTS_API_KEY: 'sk_test_123' });
      await expect(
        gateway.createSubscriptionCheckout({
          userId: 'u1',
          subscriptionId: 'sub_db_1',
          productId: 'pdt_pro_monthly',
          customerId: 'cus_1',
          countryCode: 'US',
        }),
      ).rejects.toThrow('APP_FRONTEND_URL is not configured');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('throws a clear error from createTopupCheckout when neither is set', async () => {
      setEnv({ DODO_PAYMENTS_API_KEY: 'sk_test_123' });
      await expect(
        gateway.createTopupCheckout({
          userId: 'u1',
          topupId: 'topup_1',
          productId: 'pdt_topup_100',
          customerId: 'cus_1',
          countryCode: 'US',
          credits: 100,
        }),
      ).rejects.toThrow('APP_FRONTEND_URL is not configured');
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('createCustomer()', () => {
    it('POSTs email/name and returns customer_id', async () => {
      fetchMock.mockResolvedValueOnce(okJson({ customer_id: 'cus_abc' }));
      const out = await gateway.createCustomer({ email: 'a@example.com', name: 'Ann' });
      expect(out).toEqual({ customer_id: 'cus_abc' });
      const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
      expect(url).toBe('https://test.dodopayments.com/customers');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body as string)).toEqual({ email: 'a@example.com', name: 'Ann' });
      expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk_test_123');
    });

    it('omits name when not given', async () => {
      fetchMock.mockResolvedValueOnce(okJson({ customer_id: 'cus_abc' }));
      await gateway.createCustomer({ email: 'a@example.com' });
      const [, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
      expect(JSON.parse(init.body as string)).toEqual({ email: 'a@example.com' });
    });
  });

  describe('createPortalSession()', () => {
    it('POSTs to the customer-portal/session path and returns the link', async () => {
      fetchMock.mockResolvedValueOnce(okJson({ link: 'https://test.checkout.dodopayments.com/portal/x' }));
      const out = await gateway.createPortalSession({ customerId: 'cus_1' });
      expect(out).toEqual({ link: 'https://test.checkout.dodopayments.com/portal/x' });
      const [url] = fetchMock.mock.calls[0]! as [string, unknown];
      expect(url).toBe('https://test.dodopayments.com/customers/cus_1/customer-portal/session');
    });

    it('appends return_url as a query param when given', async () => {
      fetchMock.mockResolvedValueOnce(okJson({ link: 'https://x' }));
      await gateway.createPortalSession({ customerId: 'cus_1', returnUrl: 'https://app.microdolphin.com/billing' });
      const [url] = fetchMock.mock.calls[0]! as [string, unknown];
      expect(url).toBe(
        'https://test.dodopayments.com/customers/cus_1/customer-portal/session?return_url=https%3A%2F%2Fapp.microdolphin.com%2Fbilling',
      );
    });
  });

  describe('createSubscriptionCheckout()', () => {
    it('builds the checkout body with customer_id, billing_address, metadata, and a return_url carrying subscription_id', async () => {
      fetchMock.mockResolvedValueOnce(
        okJson({ session_id: 'cks_1', checkout_url: 'https://test.checkout.dodopayments.com/session/cks_1' }),
      );
      const out = await gateway.createSubscriptionCheckout({
        userId: 'u1',
        subscriptionId: 'sub_db_1',
        productId: 'pdt_pro_monthly',
        customerId: 'cus_1',
        countryCode: 'US',
      });
      expect(out).toEqual({
        session_id: 'cks_1',
        checkout_url: 'https://test.checkout.dodopayments.com/session/cks_1',
      });
      const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
      expect(url).toBe('https://test.dodopayments.com/checkouts');
      const body = JSON.parse(init.body as string) as Record<string, unknown>;
      expect(body).toEqual({
        product_cart: [{ product_id: 'pdt_pro_monthly', quantity: 1 }],
        customer: { customer_id: 'cus_1' },
        billing_address: { country: 'US' },
        return_url: 'https://app.microdolphin.com/billing/subscribe/return?subscription_id=sub_db_1',
        metadata: { user_id: 'u1', subscription_id: 'sub_db_1', kind: 'subscription' },
      });
    });

    it('falls back to { email } when no customerId is given', async () => {
      fetchMock.mockResolvedValueOnce(okJson({ session_id: 'cks_1', checkout_url: 'https://x' }));
      await gateway.createSubscriptionCheckout({
        userId: 'u1',
        subscriptionId: 'sub_db_1',
        productId: 'pdt_pro_monthly',
        customerEmail: 'a@example.com',
        countryCode: 'US',
      });
      const [, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
      const body = JSON.parse(init.body as string) as Record<string, unknown>;
      expect(body.customer).toEqual({ email: 'a@example.com' });
    });

    it('throws dodo_checkout_missing_customer when neither customerId nor customerEmail is given', async () => {
      await expect(
        gateway.createSubscriptionCheckout({
          userId: 'u1',
          subscriptionId: 'sub_db_1',
          productId: 'pdt_pro_monthly',
          countryCode: 'US',
        }),
      ).rejects.toThrow('dodo_checkout_missing_customer');
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('createTopupCheckout()', () => {
    it('builds the checkout body with credits in metadata and a return_url carrying topup_id', async () => {
      fetchMock.mockResolvedValueOnce(
        okJson({ session_id: 'cks_2', checkout_url: 'https://test.checkout.dodopayments.com/session/cks_2' }),
      );
      const out = await gateway.createTopupCheckout({
        userId: 'u1',
        topupId: 'topup_1',
        productId: 'pdt_topup_100_mid',
        customerId: 'cus_1',
        countryCode: 'US',
        credits: 100,
      });
      expect(out.session_id).toBe('cks_2');
      const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
      expect(url).toBe('https://test.dodopayments.com/checkouts');
      const body = JSON.parse(init.body as string) as Record<string, unknown>;
      expect(body).toEqual({
        product_cart: [{ product_id: 'pdt_topup_100_mid', quantity: 1 }],
        customer: { customer_id: 'cus_1' },
        billing_address: { country: 'US' },
        return_url: 'https://app.microdolphin.com/billing/topup/return?topup_id=topup_1',
        metadata: { user_id: 'u1', topup_id: 'topup_1', kind: 'topup', credits: '100' },
      });
    });
  });

  describe('getSubscription()', () => {
    it('GETs /subscriptions/{id}', async () => {
      fetchMock.mockResolvedValueOnce(okJson({ subscription_id: 'sub_1', status: 'active' }));
      const out = await gateway.getSubscription('sub_1');
      expect(out).toEqual({ subscription_id: 'sub_1', status: 'active' });
      const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
      expect(url).toBe('https://test.dodopayments.com/subscriptions/sub_1');
      expect(init.method).toBe('GET');
    });
  });

  describe('changePlan()', () => {
    // Verified 2026-08-01 against the Dodo API reference: change-plan is POST.
    // It was implemented (and asserted here) as PATCH, which would have failed
    // every upgrade/downgrade at the gateway.
    it('POSTs change-plan with product_id, quantity, and proration_billing_mode', async () => {
      fetchMock.mockResolvedValueOnce(okEmpty());
      await gateway.changePlan({
        subscriptionId: 'sub_1',
        productId: 'pdt_business_monthly',
        quantity: 1,
        prorationMode: 'difference_immediately',
      });
      const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
      expect(url).toBe('https://test.dodopayments.com/subscriptions/sub_1/change-plan');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body as string)).toEqual({
        product_id: 'pdt_business_monthly',
        quantity: 1,
        proration_billing_mode: 'difference_immediately',
      });
    });
  });

  describe('previewChangePlan()', () => {
    // Verified path is /change-plan/preview, and quantity +
    // proration_billing_mode are REQUIRED alongside product_id.
    it('POSTs change-plan/preview with the full body and returns the preview', async () => {
      fetchMock.mockResolvedValueOnce(okJson({ total_amount: 1234, currency: 'USD' }));
      const out = await gateway.previewChangePlan({
        subscriptionId: 'sub_1',
        productId: 'pdt_business_monthly',
        quantity: 1,
        prorationMode: 'difference_immediately',
      });
      expect(out).toEqual({ total_amount: 1234, currency: 'USD' });
      const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
      expect(url).toBe('https://test.dodopayments.com/subscriptions/sub_1/change-plan/preview');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body as string)).toEqual({
        product_id: 'pdt_business_monthly',
        quantity: 1,
        proration_billing_mode: 'difference_immediately',
      });
    });
  });

  describe('cancelScheduledChange()', () => {
    // Verified: DELETE /subscriptions/{id}/change-plan/scheduled -> 204.
    it('DELETEs change-plan/scheduled with no body', async () => {
      fetchMock.mockResolvedValueOnce(okEmpty());
      await gateway.cancelScheduledChange('sub_1');
      const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
      expect(url).toBe('https://test.dodopayments.com/subscriptions/sub_1/change-plan/scheduled');
      expect(init.method).toBe('DELETE');
      expect(init.body).toBeUndefined();
    });
  });

  describe('cancelSubscription()', () => {
    it('PATCHes cancel_at_next_billing_date=true when atPeriodEnd is true', async () => {
      fetchMock.mockResolvedValueOnce(okEmpty());
      await gateway.cancelSubscription({ subscriptionId: 'sub_1', atPeriodEnd: true });
      const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
      expect(url).toBe('https://test.dodopayments.com/subscriptions/sub_1');
      expect(init.method).toBe('PATCH');
      expect(JSON.parse(init.body as string)).toEqual({ cancel_at_next_billing_date: true });
    });

    // Verified 2026-08-01: PATCH /subscriptions/{id} accepts `status`, whose
    // SubscriptionStatus enum includes `cancelled`. Immediate cancellation was
    // previously a hard throw because the plan excerpt only documented
    // cancel_at_next_billing_date.
    it('PATCHes status=cancelled when atPeriodEnd is false', async () => {
      fetchMock.mockResolvedValueOnce(okEmpty());
      await gateway.cancelSubscription({ subscriptionId: 'sub_1', atPeriodEnd: false });
      const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
      expect(url).toBe('https://test.dodopayments.com/subscriptions/sub_1');
      expect(init.method).toBe('PATCH');
      expect(JSON.parse(init.body as string)).toEqual({ status: 'cancelled' });
    });
  });

  describe('updateSubscriptionQuantity()', () => {
    // `quantity` is NOT a field on PatchSubscriptionRequest — a bare
    // { quantity } PATCH never re-priced the maintenance subscription. It now
    // routes through change-plan with the same product.
    it('routes through POST change-plan with the same product and prorated_immediately', async () => {
      fetchMock.mockResolvedValueOnce(okEmpty());
      await gateway.updateSubscriptionQuantity({
        subscriptionId: 'sub_maint_1',
        productId: 'pdt_maintenance',
        quantity: 3,
      });
      const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
      expect(url).toBe('https://test.dodopayments.com/subscriptions/sub_maint_1/change-plan');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body as string)).toEqual({
        product_id: 'pdt_maintenance',
        quantity: 3,
        proration_billing_mode: 'prorated_immediately',
      });
    });
  });

  describe('createOnDemandMandate()', () => {
    it('POSTs /subscriptions with on_demand.mandate_only=true and product_price=capCents', async () => {
      fetchMock.mockResolvedValueOnce(
        okJson({ subscription_id: 'sub_payg_1', payment_link: 'https://test.checkout.dodopayments.com/x' }),
      );
      const out = await gateway.createOnDemandMandate({
        userId: 'u1',
        productId: 'pdt_payg_mandate',
        customerId: 'cus_1',
        countryCode: 'US',
        capCents: 10000,
      });
      expect(out).toEqual({
        subscription_id: 'sub_payg_1',
        payment_link: 'https://test.checkout.dodopayments.com/x',
      });
      const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
      expect(url).toBe('https://test.dodopayments.com/subscriptions');
      expect(JSON.parse(init.body as string)).toEqual({
        product_id: 'pdt_payg_mandate',
        quantity: 1,
        customer: { customer_id: 'cus_1' },
        billing: { country: 'US' },
        metadata: { user_id: 'u1', kind: 'payg' },
        on_demand: { mandate_only: true, product_price: 10000 },
      });
    });
  });

  describe('chargeOnDemand()', () => {
    it('POSTs /subscriptions/{id}/charge with the Idempotency-Key header overflow_<id>', async () => {
      fetchMock.mockResolvedValueOnce(okJson({ payment_id: 'pay_1' }));
      const out = await gateway.chargeOnDemand({
        subscriptionId: 'sub_payg_1',
        amountCents: 750,
        overflowChargeId: 'ovf_42',
        userId: 'u1',
      });
      expect(out).toEqual({ payment_id: 'pay_1' });
      const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
      expect(url).toBe('https://test.dodopayments.com/subscriptions/sub_payg_1/charge');
      expect((init.headers as Record<string, string>)['Idempotency-Key']).toBe('overflow_ovf_42');
      expect(JSON.parse(init.body as string)).toEqual({
        product_price: 750,
        metadata: { user_id: 'u1', overflow_charge_id: 'ovf_42', kind: 'payg' },
      });
    });

    it('does not send an Idempotency-Key header on other methods (e.g. getSubscription)', async () => {
      fetchMock.mockResolvedValueOnce(okJson({ subscription_id: 'sub_1', status: 'active' }));
      await gateway.getSubscription('sub_1');
      const [, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
      expect((init.headers as Record<string, string>)['Idempotency-Key']).toBeUndefined();
    });
  });
});
