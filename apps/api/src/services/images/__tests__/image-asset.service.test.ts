// Unit tests for the image-asset orchestrator: plan → search → de-dupe →
// download-trigger, and the prompt-block renderer. A single fetch mock routes by
// URL across the OpenRouter (planning), Unsplash search, and download endpoints,
// so the whole pipeline is exercised end-to-end without module mocking.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  resolveImageAssets,
  renderImageAssetsPrompt,
  type ImageAsset,
  type ResolveImageAssetsConfig,
} from '../image-asset.service.js';

function okJson(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

/** A raw Unsplash result whose id/alt derive from the search query. */
function photoFor(query: string, id = query.replace(/\s+/g, '-')): Record<string, unknown> {
  return {
    id,
    alt_description: query,
    width: 3000,
    height: 2000,
    urls: {
      regular: `https://images.unsplash.com/photo-${id}?w=1080`,
      small: `https://images.unsplash.com/photo-${id}?w=400`,
    },
    links: { download_location: `https://api.unsplash.com/photos/${id}/download?ixid=1` },
    user: { name: 'Ansel', links: { html: 'https://unsplash.com/@ansel' } },
  };
}

const baseCfg: ResolveImageAssetsConfig = {
  enabled: true,
  accessKey: 'unsplash-key',
  timeoutMs: 1000,
  maxImages: 6,
  openrouterApiKey: 'or-key',
  classifierModel: 'classifier',
  llmTimeoutMs: 1000,
  appUrl: 'http://app',
  platform: 'web',
};

describe('resolveImageAssets()', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let downloadUrls: string[];

  function installRouter(queriesJson: string, searchResults: (q: string) => unknown[]): void {
    downloadUrls = [];
    fetchMock.mockImplementation(async (input: unknown) => {
      const url = String(input);
      if (url.includes('/chat/completions')) {
        return okJson({ choices: [{ message: { content: queriesJson } }], usage: {} });
      }
      if (url.includes('/search/photos')) {
        const q = new URL(url).searchParams.get('query') ?? '';
        return okJson({ results: searchResults(q) });
      }
      if (url.includes('/download')) {
        downloadUrls.push(url);
        return okJson({ url: 'https://images.unsplash.com/x' });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
  }

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('returns [] and calls nothing when the feature is disabled', async () => {
    const out = await resolveImageAssets('a pizza site', { ...baseCfg, enabled: false });
    expect(out).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns [] when the Unsplash key is missing', async () => {
    const out = await resolveImageAssets('a pizza site', { ...baseCfg, accessKey: '' });
    expect(out).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns [] when the OpenRouter key is missing', async () => {
    const out = await resolveImageAssets('a pizza site', { ...baseCfg, openrouterApiKey: '' });
    expect(out).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('resolves one photo per query, tags slots, and triggers a download per photo', async () => {
    installRouter(
      '{"queries":[{"query":"margherita pizza","slot":"hero"},{"query":"trattoria interior","slot":"gallery"}]}',
      (q) => [photoFor(q)],
    );
    const out = await resolveImageAssets('a cozy pizza restaurant', baseCfg);
    expect(out).toHaveLength(2);
    expect(out.map((a) => a.slot)).toEqual(['hero', 'gallery']);
    expect(out[0]!.url).toContain('photo-margherita-pizza');
    expect(out[1]!.alt).toBe('trattoria interior');
    // Unsplash ToS: one download trigger per used photo.
    expect(downloadUrls).toHaveLength(2);
  });

  it('de-duplicates when two queries surface the same photo id', async () => {
    installRouter(
      '{"queries":[{"query":"pizza","slot":"hero"},{"query":"pizza pie","slot":"card"}]}',
      () => [photoFor('shared', 'dup-id')],
    );
    const out = await resolveImageAssets('a pizza site', baseCfg);
    expect(out).toHaveLength(1);
    expect(out[0]!.id).toBe('dup-id');
    expect(downloadUrls).toHaveLength(1);
  });

  it('returns [] for a functional app (empty query set) without hitting Unsplash', async () => {
    installRouter('{"queries":[]}', (q) => [photoFor(q)]);
    const out = await resolveImageAssets('an internal admin dashboard', baseCfg);
    expect(out).toEqual([]);
    // Only the planning call happened — no search/download.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('drops a query whose search finds nothing but keeps the others', async () => {
    installRouter(
      '{"queries":[{"query":"pizza","slot":"hero"},{"query":"obscurething","slot":"gallery"}]}',
      (q) => (q === 'pizza' ? [photoFor(q)] : []),
    );
    const out = await resolveImageAssets('a pizza site', baseCfg);
    expect(out).toHaveLength(1);
    expect(out[0]!.slot).toBe('hero');
  });
});

describe('renderImageAssetsPrompt()', () => {
  const assets: ImageAsset[] = [
    {
      id: 'a1',
      url: 'https://images.unsplash.com/photo-a1?w=1080',
      thumbUrl: 'https://images.unsplash.com/photo-a1?w=400',
      // Server-side only — generated markup still hotlinks `url`. See the
      // fullUrl docs on UnsplashPhoto.
      fullUrl: 'https://images.unsplash.com/photo-a1?w=1920',
      alt: 'margherita pizza',
      width: 3000,
      height: 2000,
      photographer: 'Jane',
      photographerUrl: 'https://unsplash.com/@jane?utm_source=microdolphin&utm_medium=referral',
      downloadLocation: 'https://api.unsplash.com/photos/a1/download',
      attribution: 'Photo by Jane on Unsplash',
      slot: 'hero',
    },
  ];

  it('returns an empty string for no assets', () => {
    expect(renderImageAssetsPrompt([], 'web')).toBe('');
  });

  it('renders a web block that steers plain <img> and lists url + slot + alt', () => {
    const block = renderImageAssetsPrompt(assets, 'web');
    expect(block).toContain('REAL IMAGES');
    expect(block).toContain('<img');
    expect(block).toContain('[hero]');
    expect(block).toContain('https://images.unsplash.com/photo-a1?w=1080');
    expect(block).toContain('alt: "margherita pizza"');
    expect(block).toContain('Photo by Jane on Unsplash');
  });

  it('renders a mobile block that steers React Native <Image> with dimensions', () => {
    const block = renderImageAssetsPrompt(assets, 'mobile');
    expect(block).toContain('<Image');
    expect(block).toContain('uri');
    expect(block).toContain('(3000x2000)');
  });
});
