// Unit tests for the Figma REST client — URL parsing, retry/backoff behavior,
// Retry-After handling, and node-fetch caching. Mirrors the vi.fn() mocking
// conventions of github.service.test.ts.

import { describe, it, expect, vi } from 'vitest';
import { parseFigmaUrl, FigmaClient, figmaAuthHeaders } from '../utils/figma-client.util.js';
import {
  FigmaInvalidUrlError,
  FigmaRateLimitError,
  FigmaUpstreamError,
} from '../utils/figma-errors.js';

// ─── figmaAuthHeaders ─────────────────────────────────────────────────────────

describe('figmaAuthHeaders()', () => {
  it('uses X-Figma-Token for a personal access token (figd_ prefix)', () => {
    // Figma rejects PATs sent as Bearer ("Invalid token"); they only work via
    // the X-Figma-Token header.
    expect(figmaAuthHeaders('figd_abc123')).toEqual({ 'X-Figma-Token': 'figd_abc123' });
  });

  it('uses Authorization: Bearer for an OAuth access token', () => {
    expect(figmaAuthHeaders('oauth-access-token-xyz')).toEqual({
      Authorization: 'Bearer oauth-access-token-xyz',
    });
  });
});

// ─── parseFigmaUrl ────────────────────────────────────────────────────────────

describe('parseFigmaUrl()', () => {
  it('parses a /design/ URL with a dash-form node-id', () => {
    const r = parseFigmaUrl('https://www.figma.com/design/ABC123/My-Site?node-id=1-23&t=xyz');
    expect(r).toEqual({ fileKey: 'ABC123', nodeId: '1:23' });
  });

  it('parses a legacy /file/ URL with a URL-encoded colon node-id', () => {
    const r = parseFigmaUrl('https://www.figma.com/file/DEF456/Legacy?node-id=1%3A23');
    expect(r).toEqual({ fileKey: 'DEF456', nodeId: '1:23' });
  });

  it('parses a /proto/ URL', () => {
    const r = parseFigmaUrl('https://www.figma.com/proto/GHI789/Proto?node-id=12-345');
    expect(r).toEqual({ fileKey: 'GHI789', nodeId: '12:345' });
  });

  it('parses a /board/ URL', () => {
    const r = parseFigmaUrl('https://figma.com/board/JKL012/Board?node-id=7-1');
    expect(r).toEqual({ fileKey: 'JKL012', nodeId: '7:1' });
  });

  it('rejects a URL without node-id with a "specific frame" message', () => {
    expect(() => parseFigmaUrl('https://www.figma.com/design/ABC123/My-Site')).toThrow(
      FigmaInvalidUrlError,
    );
    expect(() => parseFigmaUrl('https://www.figma.com/design/ABC123/My-Site')).toThrow(
      /paste a link to a specific frame/,
    );
  });

  it('rejects non-figma hosts', () => {
    expect(() => parseFigmaUrl('https://evil.com/design/ABC123?node-id=1-2')).toThrow(
      FigmaInvalidUrlError,
    );
  });

  it('rejects unknown path shapes and garbage input', () => {
    expect(() => parseFigmaUrl('https://www.figma.com/community/ABC123?node-id=1-2')).toThrow(
      FigmaInvalidUrlError,
    );
    expect(() => parseFigmaUrl('not a url')).toThrow(FigmaInvalidUrlError);
  });
});

// ─── FigmaClient ─────────────────────────────────────────────────────────────

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function makeClient(fetchImpl: typeof fetch): { client: FigmaClient; sleep: ReturnType<typeof vi.fn> } {
  const sleep = vi.fn().mockResolvedValue(undefined);
  const client = new FigmaClient({ fetchImpl, sleep });
  return { client, sleep };
}

describe('FigmaClient', () => {
  it('getFileNodes fetches, parses, and caches by fileKey+ids+depth', async () => {
    const body = { name: 'F', version: '1', nodes: { '1:2': { document: { id: '1:2', name: 'N', type: 'FRAME' } } } };
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(body));
    const { client } = makeClient(fetchMock as unknown as typeof fetch);

    const first = await client.getFileNodes('KEY', ['1:2'], 'tok', { depth: 4, userKey: 'u1' });
    expect(first.nodes['1:2']?.document.id).toBe('1:2');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const calledUrl = fetchMock.mock.calls[0]?.[0] as string;
    expect(calledUrl).toContain('/v1/files/KEY/nodes');
    expect(calledUrl).toContain('ids=1%3A2');
    expect(calledUrl).toContain('depth=4');

    // Second identical call is served from the in-memory cache.
    await client.getFileNodes('KEY', ['1:2'], 'tok', { depth: 4, userKey: 'u1' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries a 429 honoring Retry-After, then succeeds', async () => {
    const ok = { err: null, images: { '1:2': 'https://s3/img.png' } };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({}, 429, { 'Retry-After': '2' }))
      .mockResolvedValueOnce(jsonResponse(ok));
    const { client, sleep } = makeClient(fetchMock as unknown as typeof fetch);

    const result = await client.renderImages('KEY', ['1:2'], 'tok', { userKey: 'u1' });
    expect(result.images['1:2']).toBe('https://s3/img.png');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(2000);
  });

  it('fails 429-shaped immediately when Retry-After exceeds the 30s cap', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({}, 429, { 'Retry-After': '120' }));
    const { client } = makeClient(fetchMock as unknown as typeof fetch);

    await expect(client.getMe('tok')).rejects.toBeInstanceOf(FigmaRateLimitError);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    try {
      await client.getMe('tok');
    } catch (err) {
      expect((err as FigmaRateLimitError).retryAfter).toBe(120);
    }
  });

  it('retries 5xx with backoff and surfaces FigmaUpstreamError after exhaustion', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({}, 503));
    const { client, sleep } = makeClient(fetchMock as unknown as typeof fetch);

    await expect(client.getImageFills('KEY', 'tok')).rejects.toBeInstanceOf(FigmaUpstreamError);
    // initial attempt + 3 retries
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(sleep).toHaveBeenCalledTimes(3);
  });

  it('does NOT retry non-429 4xx errors', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ err: 'forbidden' }, 403));
    const { client } = makeClient(fetchMock as unknown as typeof fetch);

    await expect(client.getMe('tok')).rejects.toBeInstanceOf(FigmaUpstreamError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
