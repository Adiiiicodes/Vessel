// Unit tests for the image-CANDIDATE search path (image→video scroll hero).
// Stubs global fetch like unsplash.client.test.ts and pins the two properties
// that distinguish this module from image-asset.service: N candidates back, and
// NO Unsplash download trigger until one of them is chosen.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  searchImageCandidates,
  triggerChosenDownload,
  DEFAULT_CANDIDATE_COUNT,
  MAX_CANDIDATE_COUNT,
} from '../candidate-search.js';
import type { UnsplashPhoto } from '../unsplash.client.js';

function okJson(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}
function notOk(status: number): Response {
  return { ok: false, status, json: async () => ({}) } as unknown as Response;
}

function apiPhoto(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    alt_description: `photo ${id}`,
    width: 4000,
    height: 3000,
    urls: {
      regular: `https://images.unsplash.com/photo-${id}?w=1080`,
      small: `https://images.unsplash.com/photo-${id}?w=400`,
    },
    links: { download_location: `https://api.unsplash.com/photos/${id}/download?ixid=xyz` },
    user: { name: 'Jane Doe', links: { html: 'https://unsplash.com/@jane' } },
    ...overrides,
  };
}

const CFG = { accessKey: 'key', timeoutMs: 1000 };

describe('searchImageCandidates()', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('returns 4 fully-mapped candidates with thumbnails, landscape by default', async () => {
    fetchMock.mockResolvedValueOnce(
      okJson({ results: [apiPhoto('a'), apiPhoto('b'), apiPhoto('c'), apiPhoto('d')] }),
    );
    const out = await searchImageCandidates('mountain sunrise', 4, CFG);

    expect(out).toHaveLength(4);
    expect(out.map((p) => p.id)).toEqual(['a', 'b', 'c', 'd']);
    for (const photo of out) {
      expect(photo.url).toContain('w=1080');
      expect(photo.thumbUrl).toContain('w=400');
      expect(photo.alt).toBeTruthy();
      expect(photo.downloadLocation).toContain('/download');
    }

    const [url] = fetchMock.mock.calls[0]! as [unknown];
    expect(String(url)).toContain('per_page=4');
    expect(String(url)).toContain('orientation=landscape');
  });

  it('defaults to DEFAULT_CANDIDATE_COUNT when count is undefined', async () => {
    fetchMock.mockResolvedValueOnce(okJson({ results: [] }));
    await searchImageCandidates('sunset', undefined, CFG);
    const [url] = fetchMock.mock.calls[0]! as [unknown];
    expect(String(url)).toContain(`per_page=${DEFAULT_CANDIDATE_COUNT}`);
  });

  it('honours an explicit orientation and clamps an absurd count', async () => {
    fetchMock.mockResolvedValueOnce(okJson({ results: [] }));
    await searchImageCandidates('portrait', 500, { ...CFG, orientation: 'portrait' });
    const [url] = fetchMock.mock.calls[0]! as [unknown];
    expect(String(url)).toContain(`per_page=${MAX_CANDIDATE_COUNT}`);
    expect(String(url)).toContain('orientation=portrait');
  });

  it('de-duplicates repeated photo ids', async () => {
    fetchMock.mockResolvedValueOnce(
      okJson({ results: [apiPhoto('a'), apiPhoto('a'), apiPhoto('b'), apiPhoto('b')] }),
    );
    const out = await searchImageCandidates('coffee', 4, CFG);
    expect(out.map((p) => p.id)).toEqual(['a', 'b']);
  });

  it('does NOT trigger the Unsplash download endpoint during search (ToS: trigger on use)', async () => {
    fetchMock.mockResolvedValueOnce(okJson({ results: [apiPhoto('a'), apiPhoto('b')] }));
    const out = await searchImageCandidates('city', 4, CFG);
    expect(out).toHaveLength(2);
    // Exactly one HTTP call — the search. No /download hits for the candidates.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes('/download'))).toBe(false);
  });

  it('returns [] with no access key, an empty query, or a non-positive count — no fetch', async () => {
    expect(await searchImageCandidates('x', 4, { accessKey: '', timeoutMs: 10 })).toEqual([]);
    expect(await searchImageCandidates('   ', 4, CFG)).toEqual([]);
    expect(await searchImageCandidates('x', 0, CFG)).toEqual([]);
    expect(await searchImageCandidates('x', -3, CFG)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns [] on a non-2xx, a network error, and a bad body — never throws', async () => {
    fetchMock.mockResolvedValueOnce(notOk(403));
    await expect(searchImageCandidates('x', 4, CFG)).resolves.toEqual([]);

    fetchMock.mockRejectedValueOnce(new Error('network down'));
    await expect(searchImageCandidates('x', 4, CFG)).resolves.toEqual([]);

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('bad json');
      },
    } as unknown as Response);
    await expect(searchImageCandidates('x', 4, CFG)).resolves.toEqual([]);
  });

  it('returns [] rather than throwing when the config itself is unusable', async () => {
    await expect(
      searchImageCandidates('x', 4, undefined as unknown as typeof CFG),
    ).resolves.toEqual([]);
  });

  it('still returns the candidates when the caller-supplied logger throws', async () => {
    const throwingLog = {
      info: () => {
        throw new Error('logger down');
      },
      warn: () => {
        throw new Error('logger down');
      },
    };
    fetchMock.mockResolvedValueOnce(okJson({ results: [apiPhoto('a'), apiPhoto('b')] }));
    const out = await searchImageCandidates('x', 4, { ...CFG, log: throwingLog });
    expect(out.map((p) => p.id)).toEqual(['a', 'b']);

    fetchMock.mockRejectedValueOnce(new Error('network down'));
    await expect(
      searchImageCandidates('x', 4, { ...CFG, log: throwingLog }),
    ).resolves.toEqual([]);
  });
});

describe('triggerChosenDownload()', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  const photo: UnsplashPhoto = {
    id: 'abc',
    url: 'https://images.unsplash.com/photo-abc?w=1080',
    thumbUrl: 'https://images.unsplash.com/photo-abc?w=400',
    fullUrl: 'https://images.unsplash.com/photo-abc?w=1920',
    alt: 'a photo',
    width: 4000,
    height: 3000,
    photographer: 'Jane Doe',
    photographerUrl: 'https://unsplash.com/@jane',
    downloadLocation: 'https://api.unsplash.com/photos/abc/download?ixid=1',
    attribution: 'Photo by Jane Doe on Unsplash',
  };

  it('GETs the chosen photo download_location with the Client-ID header', async () => {
    fetchMock.mockResolvedValueOnce(okJson({ url: 'https://images.unsplash.com/abc' }));
    await triggerChosenDownload(photo, CFG);
    const [url, init] = fetchMock.mock.calls[0]! as [unknown, unknown];
    expect(String(url)).toBe('https://api.unsplash.com/photos/abc/download?ixid=1');
    expect((init as RequestInit).headers).toMatchObject({ Authorization: 'Client-ID key' });
  });

  it('is a no-op for a null photo, a photo with no download location, or no key', async () => {
    await triggerChosenDownload(null, CFG);
    await triggerChosenDownload(undefined, CFG);
    await triggerChosenDownload({ ...photo, downloadLocation: '' }, CFG);
    await triggerChosenDownload(photo, { accessKey: '', timeoutMs: 10 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('swallows network failures (never throws)', async () => {
    fetchMock.mockRejectedValueOnce(new Error('boom'));
    await expect(triggerChosenDownload(photo, CFG)).resolves.toBeUndefined();
  });
});
