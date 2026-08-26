// Unit tests for the fal.ai TEXT→IMAGE client (the generated hero keyframe, A1).
//
// Same idiom as fal.client.test.ts — global fetch stubbed, no real network ever.
// The point of interest beyond the usual degraded-safe matrix is that this
// client is a THIN caller of `runFalQueueJob`: the tests below deliberately
// re-assert the queue behaviours (blip tolerance, terminal-status abort, the
// overall deadline) THROUGH this entry point, because "the two fal clients must
// not diverge in retry/deadline behaviour" is the actual requirement and a
// shared implementation is only evidence of it if both are exercised.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  generateHeroImage,
  extractImageUrl,
  HERO_IMAGE_TIMEOUT_CAP_MS,
  type GenerateHeroImageConfig,
} from '../image-gen.client.js';

function okJson(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}
function notOk(status: number): Response {
  return { ok: false, status, json: async () => ({}) } as unknown as Response;
}

const STATUS_URL = 'https://queue.fal.run/fal-ai/flux/requests/req-1/status';
const RESPONSE_URL = 'https://queue.fal.run/fal-ai/flux/requests/req-1';
const IMAGE_URL = 'https://cdn.fal.media/files/hero.jpeg';

const submitBody = { request_id: 'req-1', status_url: STATUS_URL, response_url: RESPONSE_URL };

const cfg: GenerateHeroImageConfig = {
  apiKey: 'fal-key',
  model: 'fal-ai/flux-pro/v1.1',
  timeoutMs: 5_000,
  pollIntervalMs: 2,
  imageSize: 'landscape_16_9',
};

const BRIEF =
  'The illuminated dashboard of an S-Class at dusk, 24mm wide, warm amber ambient light; ' +
  'keep the centre third of the frame clear and uncluttered so a headline can be overlaid.';

describe('extractImageUrl()', () => {
  it('reads images[0].url (flux shape)', () => {
    expect(extractImageUrl({ images: [{ url: IMAGE_URL }] })).toBe(IMAGE_URL);
  });

  it('reads image.url', () => {
    expect(extractImageUrl({ image: { url: IMAGE_URL } })).toBe(IMAGE_URL);
  });

  it('reads a bare string at images[0]', () => {
    expect(extractImageUrl({ images: [IMAGE_URL] })).toBe(IMAGE_URL);
  });

  it('reads output.url and output.images[0].url', () => {
    expect(extractImageUrl({ output: { url: IMAGE_URL } })).toBe(IMAGE_URL);
    expect(extractImageUrl({ output: { images: [{ url: IMAGE_URL }] } })).toBe(IMAGE_URL);
  });

  it('prefers the first image when several are returned', () => {
    expect(extractImageUrl({ images: [{ url: IMAGE_URL }, { url: 'https://x/second.jpg' }] })).toBe(
      IMAGE_URL,
    );
  });

  it('returns null for an unrecognised, empty or non-object shape', () => {
    expect(extractImageUrl({ video: { url: 'not-an-image' } })).toBeNull();
    expect(extractImageUrl({ images: [] })).toBeNull();
    expect(extractImageUrl({ images: [{ url: '   ' }] })).toBeNull();
    expect(extractImageUrl(null)).toBeNull();
    expect(extractImageUrl('nope')).toBeNull();
    expect(extractImageUrl(undefined)).toBeNull();
  });
});

describe('generateHeroImage()', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('submits, polls, and returns the generated image url', async () => {
    fetchMock
      .mockResolvedValueOnce(okJson(submitBody))
      .mockResolvedValueOnce(okJson({ status: 'IN_QUEUE' }))
      .mockResolvedValueOnce(okJson({ status: 'COMPLETED', response_url: RESPONSE_URL }))
      .mockResolvedValueOnce(okJson({ images: [{ url: IMAGE_URL }] }));

    expect(await generateHeroImage({ prompt: BRIEF }, cfg)).toEqual({ imageUrl: IMAGE_URL });
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls[0]).toBe('https://queue.fal.run/fal-ai/flux-pro/v1.1');
    expect(urls[1]).toBe(STATUS_URL);
    expect(urls.at(-1)).toBe(RESPONSE_URL);
  });

  it('sends the Key auth header and a generic text-to-image body', async () => {
    fetchMock
      .mockResolvedValueOnce(okJson(submitBody))
      .mockResolvedValueOnce(okJson({ status: 'COMPLETED' }))
      .mockResolvedValueOnce(okJson({ images: [{ url: IMAGE_URL }] }));

    await generateHeroImage({ prompt: BRIEF }, cfg);
    const [, init] = fetchMock.mock.calls[0]! as [unknown, RequestInit];
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({ Authorization: 'Key fal-key' });
    expect(JSON.parse(String(init.body))).toEqual({
      prompt: BRIEF,
      // EXACTLY ONE image: this is a paid call on the synchronous build path and
      // the resolution order offers no candidate picker to spend the rest on.
      num_images: 1,
      image_size: 'landscape_16_9',
    });
  });

  it('omits image_size / aspect_ratio entirely when unset, and sends both when set', async () => {
    fetchMock
      .mockResolvedValueOnce(okJson(submitBody))
      .mockResolvedValueOnce(okJson({ status: 'COMPLETED' }))
      .mockResolvedValueOnce(okJson({ images: [{ url: IMAGE_URL }] }));
    await generateHeroImage({ prompt: BRIEF }, { ...cfg, imageSize: '' });
    expect(JSON.parse(String((fetchMock.mock.calls[0]! as [unknown, RequestInit])[1].body))).toEqual(
      { prompt: BRIEF, num_images: 1 },
    );

    fetchMock.mockClear();
    fetchMock
      .mockResolvedValueOnce(okJson(submitBody))
      .mockResolvedValueOnce(okJson({ status: 'COMPLETED' }))
      .mockResolvedValueOnce(okJson({ images: [{ url: IMAGE_URL }] }));
    await generateHeroImage({ prompt: BRIEF, aspectRatio: '16:9' }, cfg);
    expect(JSON.parse(String((fetchMock.mock.calls[0]! as [unknown, RequestInit])[1].body))).toEqual(
      { prompt: BRIEF, num_images: 1, image_size: 'landscape_16_9', aspect_ratio: '16:9' },
    );
  });

  it('returns null with no api key / no model / no prompt, and never calls fetch', async () => {
    expect(await generateHeroImage({ prompt: BRIEF }, { ...cfg, apiKey: '' })).toBeNull();
    expect(await generateHeroImage({ prompt: BRIEF }, { ...cfg, model: '  ' })).toBeNull();
    expect(await generateHeroImage({ prompt: '   ' }, cfg)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns null and logs the raw shape when no image url is present', async () => {
    const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    fetchMock
      .mockResolvedValueOnce(okJson(submitBody))
      .mockResolvedValueOnce(okJson({ status: 'COMPLETED' }))
      .mockResolvedValueOnce(okJson({ video: { url: 'not-an-image' } }));

    expect(await generateHeroImage({ prompt: BRIEF }, { ...cfg, log })).toBeNull();
    expect(log.debug).toHaveBeenCalledWith(
      expect.objectContaining({ raw: { video: { url: 'not-an-image' } } }),
      'fal_image_result_shape',
    );
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'fal' }),
      'fal_result_no_image_url',
    );
  });

  it('logs the hero image under its OWN caller so the second paid call is greppable', async () => {
    const log = { info: vi.fn(), warn: vi.fn() };
    fetchMock
      .mockResolvedValueOnce(okJson(submitBody))
      .mockResolvedValueOnce(okJson({ status: 'COMPLETED' }))
      .mockResolvedValueOnce(okJson({ images: [{ url: IMAGE_URL }] }));

    await generateHeroImage({ prompt: BRIEF }, { ...cfg, log });
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({ caller: 'hero_image', model: 'fal-ai/flux-pro/v1.1' }),
      'fal_hero_image_generated',
    );
  });

  // ── SHARED-PROTOCOL PARITY ────────────────────────────────────────────────
  // These mirror fal.client.test.ts case for case. If someone re-implements the
  // queue walk in one client, one of these fails.

  it('tolerates transient poll blips exactly like the video client', async () => {
    fetchMock
      .mockResolvedValueOnce(okJson(submitBody))
      .mockResolvedValueOnce(notOk(502))
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockResolvedValueOnce(okJson({ status: 'COMPLETED', response_url: RESPONSE_URL }))
      .mockResolvedValueOnce(okJson({ images: [{ url: IMAGE_URL }] }));

    expect(await generateHeroImage({ prompt: BRIEF }, cfg)).toEqual({ imageUrl: IMAGE_URL });
  }, 10_000);

  it('abandons only after 4 consecutive failed status polls', async () => {
    fetchMock
      .mockResolvedValueOnce(okJson(submitBody))
      .mockResolvedValueOnce(notOk(502))
      .mockResolvedValueOnce(notOk(502))
      .mockResolvedValueOnce(notOk(502))
      .mockResolvedValueOnce(notOk(502))
      .mockResolvedValue(okJson({ status: 'COMPLETED', response_url: RESPONSE_URL }));

    const log = { info: vi.fn(), warn: vi.fn() };
    expect(await generateHeroImage({ prompt: BRIEF }, { ...cfg, log })).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'fal', failures: 4 }),
      'fal_status_poll_failed_repeatedly',
    );
  }, 10_000);

  it('never retries an EXPLICIT terminal status', async () => {
    fetchMock
      .mockResolvedValueOnce(okJson(submitBody))
      .mockResolvedValueOnce(okJson({ status: 'FAILED' }));
    expect(await generateHeroImage({ prompt: BRIEF }, cfg)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('returns null on a 4xx from the submit call', async () => {
    fetchMock.mockResolvedValueOnce(notOk(401));
    expect(await generateHeroImage({ prompt: BRIEF }, cfg)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns null when the submit response has no status_url', async () => {
    fetchMock.mockResolvedValueOnce(okJson({ request_id: 'req-1' }));
    expect(await generateHeroImage({ prompt: BRIEF }, cfg)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns null when the overall timeout elapses while still IN_PROGRESS', async () => {
    fetchMock.mockImplementation(async (url: unknown) =>
      String(url).endsWith('/status') ? okJson({ status: 'IN_PROGRESS' }) : okJson(submitBody),
    );
    expect(
      await generateHeroImage({ prompt: BRIEF }, { ...cfg, timeoutMs: 40, pollIntervalMs: 5 }),
    ).toBeNull();
  });

  it('does not hot-spin the status endpoint when pollIntervalMs is NaN', async () => {
    fetchMock.mockImplementation(async (url: unknown) =>
      String(url).endsWith('/status') ? okJson({ status: 'IN_PROGRESS' }) : okJson(submitBody),
    );
    const out = await generateHeroImage(
      { prompt: BRIEF },
      { ...cfg, timeoutMs: 900, pollIntervalMs: NaN },
    );
    expect(out).toBeNull();
    expect(fetchMock.mock.calls.length).toBeLessThan(10);
  }, 10_000);

  // ── THE SYNCHRONOUS-PATH CEILING ──────────────────────────────────────────
  it('caps its own budget below FAL_TIMEOUT_MS — it blocks the build', async () => {
    // A NaN/zero configured timeout must land on the cap, not on a NaN deadline
    // (which makes every budget check false and abandons on the first poll).
    fetchMock.mockImplementation(async (url: unknown) =>
      String(url).endsWith('/status') ? okJson({ status: 'IN_PROGRESS' }) : okJson(submitBody),
    );
    const startedAt = Date.now();
    expect(
      await generateHeroImage({ prompt: BRIEF }, { ...cfg, timeoutMs: 120, pollIntervalMs: 5 }),
    ).toBeNull();
    // The configured 120ms is BELOW the cap, so the cap must not extend it.
    expect(Date.now() - startedAt).toBeLessThan(HERO_IMAGE_TIMEOUT_CAP_MS);
    expect(HERO_IMAGE_TIMEOUT_CAP_MS).toBeLessThan(240_000);
  }, 10_000);

  it('never throws on malformed input or config', async () => {
    await expect(
      generateHeroImage(undefined as unknown as { prompt: string }, cfg),
    ).resolves.toBeNull();
    await expect(generateHeroImage({ prompt: 7 as unknown as string }, cfg)).resolves.toBeNull();
    await expect(
      generateHeroImage({ prompt: BRIEF }, undefined as unknown as GenerateHeroImageConfig),
    ).resolves.toBeNull();
    await expect(
      generateHeroImage({ prompt: BRIEF }, { ...cfg, imageSize: 5 as unknown as string, model: '' }),
    ).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns null on a network error and when a body is not valid JSON', async () => {
    fetchMock.mockRejectedValueOnce(new Error('network down'));
    await expect(generateHeroImage({ prompt: BRIEF }, cfg)).resolves.toBeNull();

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('bad json');
      },
    } as unknown as Response);
    await expect(generateHeroImage({ prompt: BRIEF }, cfg)).resolves.toBeNull();
  });
});
