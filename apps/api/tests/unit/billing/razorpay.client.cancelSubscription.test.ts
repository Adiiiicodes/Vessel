import { describe, it, expect, vi } from 'vitest';
import { RazorpayClient } from '../../../src/services/billing/gateway/razorpay.client.js';

const MOCK_KEY_ID = 'rzp_test_abc123';
const MOCK_KEY_SECRET = 'test_secret';

function makeMockFetch(ok = true, status = 200) {
  return vi.fn().mockResolvedValue({
    ok,
    status,
    json: () => Promise.resolve({ id: 'sub_test123', status: 'cancelled' }),
  });
}

describe('RazorpayClient.cancelSubscription', () => {
  it('calls POST /v1/subscriptions/:id/cancel with empty body', async () => {
    const mockFetch = makeMockFetch();
    const client = new RazorpayClient({ keyId: MOCK_KEY_ID, keySecret: MOCK_KEY_SECRET, fetch: mockFetch });

    await client.cancelSubscription('sub_test123');

    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.razorpay.com/v1/subscriptions/sub_test123/cancel',
      expect.objectContaining({ method: 'POST' }),
    );
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).toEqual({});
  });

  it('resolves void on success', async () => {
    const mockFetch = makeMockFetch();
    const client = new RazorpayClient({ keyId: MOCK_KEY_ID, keySecret: MOCK_KEY_SECRET, fetch: mockFetch });

    await expect(client.cancelSubscription('sub_test123')).resolves.toBeUndefined();
  });

  it('throws on non-ok response', async () => {
    const mockFetch = makeMockFetch(false, 404);
    const client = new RazorpayClient({ keyId: MOCK_KEY_ID, keySecret: MOCK_KEY_SECRET, fetch: mockFetch });

    await expect(client.cancelSubscription('sub_test123')).rejects.toThrow('Razorpay cancelSubscription failed');
  });

  it('sends correct Authorization header', async () => {
    const mockFetch = makeMockFetch();
    const client = new RazorpayClient({ keyId: MOCK_KEY_ID, keySecret: MOCK_KEY_SECRET, fetch: mockFetch });
    await client.cancelSubscription('sub_xyz');

    const expectedAuth = 'Basic ' + Buffer.from(`${MOCK_KEY_ID}:${MOCK_KEY_SECRET}`).toString('base64');
    expect(mockFetch.mock.calls[0][1].headers['Authorization']).toBe(expectedAuth);
  });
});
