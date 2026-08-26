// B-M5-03 — big-diff delivery hardening: bounded blob concurrency +
// secondary-rate-limit backoff. Drives githubFetch / mapWithConcurrency directly
// with a mocked global fetch; Retry-After is "0" so retries are instant.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import { githubFetch, mapWithConcurrency, BLOB_CONCURRENCY } from '../github.service.js';

const log = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(),
} as unknown as FastifyBaseLogger;

function jsonResponse(body: unknown, init?: { status?: number; headers?: Record<string, string> }): Response {
    return new Response(JSON.stringify(body), {
        status: init?.status ?? 200,
        headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
    });
}

describe('mapWithConcurrency', () => {
    it('preserves order and never exceeds the concurrency limit', async () => {
        let inFlight = 0;
        let peak = 0;
        const items = Array.from({ length: 50 }, (_, i) => i);
        const out = await mapWithConcurrency(items, 8, async (n) => {
            inFlight += 1;
            peak = Math.max(peak, inFlight);
            await new Promise((r) => setTimeout(r, 1));
            inFlight -= 1;
            return n * 2;
        });
        expect(out).toEqual(items.map((n) => n * 2));
        expect(peak).toBeLessThanOrEqual(8);
        expect(peak).toBeGreaterThan(1); // actually ran concurrently
    });

    it('handles an empty list and a limit larger than the list', async () => {
        expect(await mapWithConcurrency([], 8, async () => 1)).toEqual([]);
        expect(await mapWithConcurrency([1, 2], 99, async (n) => n + 1)).toEqual([2, 3]);
    });

    it('exposes a conservative default blob concurrency', () => {
        expect(BLOB_CONCURRENCY).toBeGreaterThan(0);
        expect(BLOB_CONCURRENCY).toBeLessThanOrEqual(10);
    });
});

describe('githubFetch — secondary rate-limit backoff', () => {
    let fetchMock: ReturnType<typeof vi.fn>;
    beforeEach(() => {
        fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
    });
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.clearAllMocks();
    });

    it('retries a 403 secondary rate limit (Retry-After) then succeeds', async () => {
        fetchMock
            .mockResolvedValueOnce(
                jsonResponse(
                    { message: 'You have exceeded a secondary rate limit' },
                    { status: 403, headers: { 'Retry-After': '0' } },
                ),
            )
            .mockResolvedValueOnce(jsonResponse({ sha: 'blob-sha' }));

        const result = await githubFetch<{ sha: string }>(
            'https://api.github.com/repos/o/r/git/blobs',
            { method: 'POST', body: { content: 'x' } },
            'tok',
            log,
        );
        expect(result.sha).toBe('blob-sha');
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('retries a 429 with Retry-After then succeeds', async () => {
        fetchMock
            .mockResolvedValueOnce(jsonResponse({ message: 'too many' }, { status: 429, headers: { 'Retry-After': '0' } }))
            .mockResolvedValueOnce(jsonResponse({ ok: true }));
        await expect(
            githubFetch('https://api.github.com/x', {}, 'tok', log),
        ).resolves.toEqual({ ok: true });
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('gives up after the retry budget and throws', async () => {
        fetchMock.mockResolvedValue(
            jsonResponse(
                { message: 'You have exceeded a secondary rate limit' },
                { status: 403, headers: { 'Retry-After': '0' } },
            ),
        );
        await expect(githubFetch('https://api.github.com/x', {}, 'tok', log)).rejects.toThrow(/GitHub API error 403/);
        // initial attempt + MAX_RATE_LIMIT_RETRIES retries
        expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(6);
    });

    it('does NOT retry an ordinary 404', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ message: 'Not Found' }, { status: 404 }));
        await expect(githubFetch('https://api.github.com/x', {}, 'tok', log)).rejects.toThrow(/GitHub API error 404/);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('throws GitHubRateLimitError when the primary budget is exhausted', async () => {
        const resetEpoch = Math.floor(Date.now() / 1000) + 60;
        fetchMock.mockResolvedValueOnce(
            jsonResponse(
                { message: 'rate limited' },
                { status: 403, headers: { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(resetEpoch) } },
            ),
        );
        await expect(githubFetch('https://api.github.com/x', {}, 'tok', log)).rejects.toThrow(/rate limit/i);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });
});
