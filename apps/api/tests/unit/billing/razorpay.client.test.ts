import { RazorpayClient } from '../../../src/services/billing/gateway/razorpay.client.js';

const MOCK_KEY_ID = 'rzp_test_abc123';
const MOCK_KEY_SECRET = 'test_secret';

function makeMockFetch(responseBody: unknown, ok = true) {
  return vi.fn().mockResolvedValue({
    ok,
    status: ok ? 200 : 400,
    json: () => Promise.resolve(responseBody),
  });
}

describe('RazorpayClient', () => {
  describe('constructor validation', () => {
    it('throws immediately if RAZORPAY_KEY_ID is empty', () => {
      expect(() => new RazorpayClient({ keyId: '', keySecret: MOCK_KEY_SECRET })).toThrow(
        'RAZORPAY_KEY_ID is not configured',
      );
    });

    it('throws immediately if RAZORPAY_KEY_SECRET is empty', () => {
      expect(() => new RazorpayClient({ keyId: MOCK_KEY_ID, keySecret: '' })).toThrow(
        'RAZORPAY_KEY_SECRET is not configured',
      );
    });
  });

  describe('createPlan', () => {
    it('calls POST /v1/plans with correct body and returns plan_id', async () => {
      const mockFetch = makeMockFetch({ id: 'plan_test123', entity: 'plan' });
      const client = new RazorpayClient({ keyId: MOCK_KEY_ID, keySecret: MOCK_KEY_SECRET, fetch: mockFetch });

      const result = await client.createPlan({ name: 'Pro Monthly', amountPaise: 237500, period: 'monthly' });

      expect(result).toEqual({ plan_id: 'plan_test123' });
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.razorpay.com/v1/plans',
        expect.objectContaining({ method: 'POST' }),
      );
      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body).toMatchObject({
        period: 'monthly',
        interval: 1,
        item: { name: 'Pro Monthly', amount: 237500, currency: 'INR' },
      });
    });

    it('throws on non-ok response', async () => {
      const mockFetch = makeMockFetch({ error: { description: 'bad request' } }, false);
      const client = new RazorpayClient({ keyId: MOCK_KEY_ID, keySecret: MOCK_KEY_SECRET, fetch: mockFetch });

      await expect(client.createPlan({ name: 'Pro', amountPaise: 237500, period: 'monthly' })).rejects.toThrow(
        'Razorpay createPlan failed',
      );
    });
  });

  describe('createSubscriptionCheckoutSession', () => {
    it('calls POST /v1/subscriptions and returns payment_url and rzp_subscription_id', async () => {
      const mockFetch = makeMockFetch({
        id: 'sub_test123',
        short_url: 'https://rzp.io/rzp/AbCdEf',
        status: 'created',
      });
      const client = new RazorpayClient({ keyId: MOCK_KEY_ID, keySecret: MOCK_KEY_SECRET, fetch: mockFetch });

      const result = await client.createSubscriptionCheckoutSession({
        userId: 'user_1',
        subscriptionId: 'internal_sub_1',
        razorpayPlanId: 'plan_test123',
        totalCount: 120,
      });

      expect(result).toEqual({
        payment_url: 'https://rzp.io/rzp/AbCdEf',
        rzp_subscription_id: 'sub_test123',
      });
      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body).toMatchObject({
        plan_id: 'plan_test123',
        total_count: 120,
        notes: { user_id: 'user_1', subscription_id: 'internal_sub_1' },
      });
    });

    it('throws when short_url is missing from response', async () => {
      const mockFetch = makeMockFetch({ id: 'sub_test123', status: 'created' });
      const client = new RazorpayClient({ keyId: MOCK_KEY_ID, keySecret: MOCK_KEY_SECRET, fetch: mockFetch });

      await expect(
        client.createSubscriptionCheckoutSession({
          userId: 'user_1',
          subscriptionId: 'internal_sub_1',
          razorpayPlanId: 'plan_test123',
          totalCount: 120,
        }),
      ).rejects.toThrow('Razorpay subscription response missing short_url');
    });
  });

  describe('createTopupPaymentLink', () => {
    it('calls POST /v1/payment_links with correct amount and returns payment_url', async () => {
      const mockFetch = makeMockFetch({
        id: 'plink_test123',
        short_url: 'https://rzp.io/i/AbCdEf',
        status: 'created',
      });
      const client = new RazorpayClient({ keyId: MOCK_KEY_ID, keySecret: MOCK_KEY_SECRET, fetch: mockFetch });

      const result = await client.createTopupPaymentLink({
        userId: 'user_1',
        topupId: 'topup_1',
        amountPaise: 237500,
        callbackUrl: 'https://app.example.com/billing/topup/return',
      });

      expect(result).toEqual({
        payment_url: 'https://rzp.io/i/AbCdEf',
        rzp_payment_link_id: 'plink_test123',
      });
      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.amount).toBe(237500);
      expect(body.currency).toBe('INR');
      expect(body.notes).toMatchObject({ topup_id: 'topup_1', user_id: 'user_1' });
      expect(body.callback_url).toBe('https://app.example.com/billing/topup/return');
    });

    it('throws when short_url is missing from payment link response', async () => {
      const mockFetch = makeMockFetch({ id: 'plink_test123', status: 'created' }); // no short_url
      const client = new RazorpayClient({ keyId: MOCK_KEY_ID, keySecret: MOCK_KEY_SECRET, fetch: mockFetch });

      await expect(
        client.createTopupPaymentLink({
          userId: 'user_1',
          topupId: 'topup_1',
          amountPaise: 237500,
          callbackUrl: 'https://app.example.com/billing/topup/return',
        }),
      ).rejects.toThrow('Razorpay payment link response missing short_url');
    });
  });

  describe('Basic Auth header', () => {
    it('sends correct Authorization header', async () => {
      const mockFetch = makeMockFetch({ id: 'plan_x', entity: 'plan' });
      const client = new RazorpayClient({ keyId: MOCK_KEY_ID, keySecret: MOCK_KEY_SECRET, fetch: mockFetch });
      await client.createPlan({ name: 'Test', amountPaise: 100, period: 'monthly' });

      const expectedAuth = 'Basic ' + Buffer.from(`${MOCK_KEY_ID}:${MOCK_KEY_SECRET}`).toString('base64');
      expect(mockFetch.mock.calls[0][1].headers['Authorization']).toBe(expectedAuth);
    });
  });
});
