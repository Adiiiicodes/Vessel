// Unit tests for the Unsplash search/curation client. Stubs global fetch
// (mirrors github.service.test.ts) and asserts mapping, degraded-safe [] on
// every failure mode, header/param shape, and the download trigger.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  MAX_FULL_WIDTH,
  searchPhotos,
  triggerDownload,
  type UnsplashPhoto,
} from '../unsplash.client.js';

function okJson(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}
function notOk(status: number): Response {
  return { ok: false, status, json: async () => ({}) } as unknown as Response;
}

/** One well-formed Unsplash /search/photos result. */
function apiPhoto(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'abc123',
    alt_description: 'a slice of margherita pizza',
    description: null,
    width: 4000,
    height: 3000,
    urls: {
      regular: 'https://images.unsplash.com/photo-abc?w=1080',
      small: 'https://images.unsplash.com/photo-abc?w=400',
    },
    links: { download_location: 'https://api.unsplash.com/photos/abc123/download?ixid=xyz' },
    user: { name: 'Jane Doe', links: { html: 'https://unsplash.com/@jane' } },
    ...overrides,
  };
}

describe('searchPhotos()', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('returns [] with no access key and never calls fetch', async () => {
    const out = await searchPhotos('pizza', 3, { accessKey: '', timeoutMs: 1000 });
    expect(out).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns [] for an empty query or non-positive count', async () => {
    expect(await searchPhotos('   ', 3, { accessKey: 'k', timeoutMs: 1000 })).toEqual([]);
    expect(await searchPhotos('pizza', 0, { accessKey: 'k', timeoutMs: 1000 })).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('maps a well-formed result: url, alt, dimensions, attribution, UTM profile link', async () => {
    fetchMock.mockResolvedValueOnce(okJson({ results: [apiPhoto()] }));
    const out = await searchPhotos('margherita pizza', 1, { accessKey: 'key', timeoutMs: 1000 });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      id: 'abc123',
      url: 'https://images.unsplash.com/photo-abc?w=1080',
      thumbUrl: 'https://images.unsplash.com/photo-abc?w=400',
      alt: 'a slice of margherita pizza',
      width: 4000,
      height: 3000,
      photographer: 'Jane Doe',
      downloadLocation: 'https://api.unsplash.com/photos/abc123/download?ixid=xyz',
      attribution: 'Photo by Jane Doe on Unsplash',
    });
    expect(out[0]!.photographerUrl).toBe(
      'https://unsplash.com/@jane?utm_source=microdolphin&utm_medium=referral',
    );
  });

  it('falls back to the query for alt when the photo has no description', async () => {
    fetchMock.mockResolvedValueOnce(
      okJson({ results: [apiPhoto({ alt_description: null, description: null })] }),
    );
    const out = await searchPhotos('sunset beach', 1, { accessKey: 'key', timeoutMs: 1000 });
    expect(out[0]!.alt).toBe('sunset beach');
  });

  it('drops results missing a regular url or download_location', async () => {
    fetchMock.mockResolvedValueOnce(
      okJson({
        results: [
          apiPhoto({ urls: { small: 'x' } }), // no regular
          apiPhoto({ id: 'no-dl', links: {} }), // no download_location
          apiPhoto({ id: 'good' }),
        ],
      }),
    );
    const out = await searchPhotos('pizza', 5, { accessKey: 'key', timeoutMs: 1000 });
    expect(out.map((p) => p.id)).toEqual(['good']);
  });

  it('maps a 4-result page for the candidate picker — distinct ids and thumbnails', async () => {
    fetchMock.mockResolvedValueOnce(
      okJson({
        results: ['a', 'b', 'c', 'd'].map((id) =>
          apiPhoto({
            id,
            alt_description: `photo ${id}`,
            urls: {
              regular: `https://images.unsplash.com/photo-${id}?w=1080`,
              small: `https://images.unsplash.com/photo-${id}?w=400`,
            },
            links: { download_location: `https://api.unsplash.com/photos/${id}/download` },
          }),
        ),
      }),
    );
    const out = await searchPhotos('mountain sunrise', 4, { accessKey: 'key', timeoutMs: 1000 });
    expect(out).toHaveLength(4);
    expect(out.map((p) => p.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(out.map((p) => p.thumbUrl)).toEqual([
      'https://images.unsplash.com/photo-a?w=400',
      'https://images.unsplash.com/photo-b?w=400',
      'https://images.unsplash.com/photo-c?w=400',
      'https://images.unsplash.com/photo-d?w=400',
    ]);
    expect(String(fetchMock.mock.calls[0]![0])).toContain('per_page=4');
  });

  it('falls back to urls.thumb, then to the regular url, for thumbUrl', async () => {
    fetchMock.mockResolvedValueOnce(
      okJson({
        results: [
          apiPhoto({
            id: 'thumb-only',
            urls: { regular: 'https://images.unsplash.com/r?w=1080', thumb: 'https://t/thumb' },
          }),
          apiPhoto({ id: 'regular-only', urls: { regular: 'https://images.unsplash.com/r2' } }),
        ],
      }),
    );
    const out = await searchPhotos('pizza', 2, { accessKey: 'key', timeoutMs: 1000 });
    expect(out.map((p) => p.thumbUrl)).toEqual([
      'https://t/thumb',
      'https://images.unsplash.com/r2',
    ]);
  });

  /**
   * `fullUrl` — the SERVER-SIDE variant. `url` (urls.regular, 1080px) is what
   * generated markup hotlinks; `fullUrl` is what gets fed to another model, and
   * today that is fal's image→video call for the scroll hero. The clip can only
   * be as sharp as the still it animates, and the result is now scrubbed across
   * a full-page background where a 1080px source is visibly soft.
   */
  describe('fullUrl (the high-res source for image→video)', () => {
    async function firstPhoto(urls: Record<string, string>): Promise<UnsplashPhoto> {
      fetchMock.mockResolvedValueOnce(okJson({ results: [apiPhoto({ urls })] }));
      const out = await searchPhotos('pizza', 1, { accessKey: 'key', timeoutMs: 1000 });
      return out[0]!;
    }

    it('prefers urls.full and pins the width to the cap', async () => {
      const photo = await firstPhoto({
        raw: 'https://images.unsplash.com/photo-abc?ixid=xyz',
        full: 'https://images.unsplash.com/photo-abc?ixid=xyz&q=85&fm=jpg',
        regular: 'https://images.unsplash.com/photo-abc?w=1080',
        small: 'https://images.unsplash.com/photo-abc?w=400',
      });
      const parsed = new URL(photo.fullUrl);
      expect(parsed.searchParams.get('w')).toBe(String(MAX_FULL_WIDTH));
      // The imgix params the API supplied are preserved, not rebuilt.
      expect(parsed.searchParams.get('q')).toBe('85');
      expect(parsed.searchParams.get('ixid')).toBe('xyz');
      // …and it is a genuine upgrade over the 1080px display URL.
      expect(photo.fullUrl).not.toBe(photo.url);
    });

    it('falls back to urls.raw when there is no full', async () => {
      const photo = await firstPhoto({
        raw: 'https://images.unsplash.com/photo-abc?ixid=xyz',
        regular: 'https://images.unsplash.com/photo-abc?w=1080',
      });
      expect(photo.fullUrl).toContain('ixid=xyz');
      expect(new URL(photo.fullUrl).searchParams.get('w')).toBe(String(MAX_FULL_WIDTH));
    });

    it('degrades to the regular url — never empty — when neither full nor raw exists', async () => {
      // 1080 < the cap, so it is left exactly as served rather than asking
      // imgix to upscale: the clamp only ever narrows.
      const photo = await firstPhoto({ regular: 'https://images.unsplash.com/photo-abc?w=1080' });
      expect(new URL(photo.fullUrl).searchParams.get('w')).toBe('1080');
    });

    it('never widens a url that already declares a smaller width', async () => {
      const photo = await firstPhoto({
        full: 'https://images.unsplash.com/photo-abc?w=1200&q=85',
        regular: 'https://images.unsplash.com/photo-abc?w=1080',
      });
      expect(new URL(photo.fullUrl).searchParams.get('w')).toBe('1200');
    });

    it('caps an oversized or unparseable declared width', async () => {
      const huge = await firstPhoto({
        full: 'https://images.unsplash.com/photo-abc?w=6000',
        regular: 'https://images.unsplash.com/photo-abc?w=1080',
      });
      expect(new URL(huge.fullUrl).searchParams.get('w')).toBe(String(MAX_FULL_WIDTH));
      const junk = await firstPhoto({
        full: 'https://images.unsplash.com/photo-abc?w=not-a-number',
        regular: 'https://images.unsplash.com/photo-abc?w=1080',
      });
      expect(new URL(junk.fullUrl).searchParams.get('w')).toBe(String(MAX_FULL_WIDTH));
    });

    it('returns a non-URL value untouched rather than throwing', async () => {
      // This module's contract is that nothing in it ever throws — a relative
      // path or a future API change must degrade, not take the search down.
      const photo = await firstPhoto({
        full: '/relative/path.jpg',
        regular: 'https://images.unsplash.com/photo-abc?w=1080',
      });
      expect(photo.fullUrl).toBe('/relative/path.jpg');
    });
  });

  it('caps returned photos to the requested count', async () => {
    fetchMock.mockResolvedValueOnce(
      okJson({ results: [apiPhoto({ id: '1' }), apiPhoto({ id: '2' }), apiPhoto({ id: '3' })] }),
    );
    const out = await searchPhotos('pizza', 2, { accessKey: 'key', timeoutMs: 1000 });
    expect(out).toHaveLength(2);
  });

  it('sends the Client-ID auth header and orientation/content_filter params', async () => {
    fetchMock.mockResolvedValueOnce(okJson({ results: [] }));
    await searchPhotos('cafe', 1, { accessKey: 'mykey', timeoutMs: 1000, orientation: 'portrait' });
    const [url, init] = fetchMock.mock.calls[0]! as [unknown, unknown];
    expect(String(url)).toContain('https://api.unsplash.com/search/photos?');
    expect(String(url)).toContain('orientation=portrait');
    expect(String(url)).toContain('content_filter=high');
    expect(String(url)).toContain('query=cafe');
    expect((init as RequestInit).headers).toMatchObject({
      Authorization: 'Client-ID mykey',
      'Accept-Version': 'v1',
    });
  });

  it('returns [] on a non-2xx response', async () => {
    fetchMock.mockResolvedValueOnce(notOk(403));
    expect(await searchPhotos('pizza', 1, { accessKey: 'key', timeoutMs: 1000 })).toEqual([]);
  });

  it('returns [] on a network error / abort (never throws)', async () => {
    fetchMock.mockRejectedValueOnce(new Error('network down'));
    await expect(searchPhotos('pizza', 1, { accessKey: 'key', timeoutMs: 1000 })).resolves.toEqual(
      [],
    );
  });

  it('returns [] when the body is not valid JSON', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('bad json');
      },
    } as unknown as Response);
    expect(await searchPhotos('pizza', 1, { accessKey: 'key', timeoutMs: 1000 })).toEqual([]);
  });
});

describe('triggerDownload()', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('is a no-op with no key or no location', async () => {
    await triggerDownload('https://api.unsplash.com/photos/x/download', { accessKey: '' });
    await triggerDownload('', { accessKey: 'k' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('GETs the download location with the Client-ID header', async () => {
    fetchMock.mockResolvedValueOnce(okJson({ url: 'https://images.unsplash.com/x' }));
    await triggerDownload('https://api.unsplash.com/photos/abc/download?ixid=1', { accessKey: 'k' });
    const [url, init] = fetchMock.mock.calls[0]! as [unknown, unknown];
    expect(String(url)).toBe('https://api.unsplash.com/photos/abc/download?ixid=1');
    expect((init as RequestInit).headers).toMatchObject({ Authorization: 'Client-ID k' });
  });

  it('swallows errors (never throws)', async () => {
    fetchMock.mockRejectedValueOnce(new Error('boom'));
    await expect(
      triggerDownload('https://api.unsplash.com/photos/x/download', { accessKey: 'k' }),
    ).resolves.toBeUndefined();
  });
});
