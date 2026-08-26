// Unit tests for the fal.ai image→video queue client. Stubs global fetch
// (mirrors images/__tests__/unsplash.client.test.ts) and asserts the submit →
// poll → result protocol, the auth/body shape, tolerant output-URL extraction
// across the three known model response shapes, and degraded-safe null on every
// failure mode. No real network, ever.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  generateVideoFromImage,
  extractVideoUrl,
  runFalQueueJob,
  type FalVideoConfig,
  snapClipDuration,
  FAL_CLIP_DURATIONS,
} from '../fal.client.js';

function okJson(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}
function notOk(status: number): Response {
  return { ok: false, status, json: async () => ({}) } as unknown as Response;
}

const STATUS_URL = 'https://queue.fal.run/fal-ai/model/requests/req-1/status';
const RESPONSE_URL = 'https://queue.fal.run/fal-ai/model/requests/req-1';
const VIDEO_URL = 'https://cdn.fal.media/files/out.mp4';

const submitBody = {
  request_id: 'req-1',
  status_url: STATUS_URL,
  response_url: RESPONSE_URL,
};

// Tiny poll interval so the loop never dawdles, and a budget with real headroom:
// the client FLOORS every inter-poll sleep at 250ms (a near-zero interval would
// otherwise hot-spin fal's status endpoint), so a multi-poll test needs a budget
// comfortably larger than 250ms x the number of polls.
const cfg: FalVideoConfig = {
  apiKey: 'fal-key',
  model: 'fal-ai/model/image-to-video',
  timeoutMs: 5_000,
  pollIntervalMs: 2,
};

const input = {
  imageUrl: 'https://images.unsplash.com/photo-x?w=1080',
  motionPrompt: 'slow dolly-in, one continuous shot, no cuts',
  durationSeconds: 5,
};

describe('extractVideoUrl()', () => {
  it('reads response.video.url (kling shape)', () => {
    expect(extractVideoUrl({ video: { url: VIDEO_URL } })).toBe(VIDEO_URL);
  });

  it('reads a flat response.video_url', () => {
    expect(extractVideoUrl({ video_url: VIDEO_URL })).toBe(VIDEO_URL);
  });

  it('reads a nested response.output.video.url', () => {
    expect(extractVideoUrl({ output: { video: { url: VIDEO_URL } } })).toBe(VIDEO_URL);
  });

  it('returns null for an unrecognised or empty shape', () => {
    expect(extractVideoUrl({ images: [{ url: 'x' }] })).toBeNull();
    expect(extractVideoUrl({ video: { url: '   ' } })).toBeNull();
    expect(extractVideoUrl(null)).toBeNull();
    expect(extractVideoUrl('nope')).toBeNull();
  });
});

describe('generateVideoFromImage()', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('returns null with no api key and never calls fetch', async () => {
    expect(await generateVideoFromImage(input, { ...cfg, apiKey: '' })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns null for an empty image url and never calls fetch', async () => {
    expect(await generateVideoFromImage({ ...input, imageUrl: '  ' }, cfg)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('submits, polls through IN_QUEUE/IN_PROGRESS, then fetches the result', async () => {
    fetchMock
      .mockResolvedValueOnce(okJson(submitBody))
      .mockResolvedValueOnce(okJson({ status: 'IN_QUEUE' }))
      .mockResolvedValueOnce(okJson({ status: 'IN_PROGRESS' }))
      .mockResolvedValueOnce(okJson({ status: 'COMPLETED', response_url: RESPONSE_URL }))
      .mockResolvedValueOnce(okJson({ video: { url: VIDEO_URL } }));

    const out = await generateVideoFromImage(input, cfg);
    expect(out).toEqual({ videoUrl: VIDEO_URL });
    expect(fetchMock).toHaveBeenCalledTimes(5);

    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls[0]).toBe('https://queue.fal.run/fal-ai/model/image-to-video');
    expect(urls[1]).toBe(STATUS_URL);
    expect(urls[4]).toBe(RESPONSE_URL);
  });

  it('sends the Key auth header and a generic image-to-video body', async () => {
    fetchMock
      .mockResolvedValueOnce(okJson(submitBody))
      .mockResolvedValueOnce(okJson({ status: 'COMPLETED' }))
      .mockResolvedValueOnce(okJson({ video: { url: VIDEO_URL } }));

    await generateVideoFromImage(input, cfg);
    const [, init] = fetchMock.mock.calls[0]! as [unknown, RequestInit];
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({ Authorization: 'Key fal-key' });
    expect(JSON.parse(String(init.body))).toEqual({
      prompt: 'slow dolly-in, one continuous shot, no cuts',
      image_url: 'https://images.unsplash.com/photo-x?w=1080',
      duration: 5,
    });
    // Every subsequent call carries the same auth.
    const [, statusInit] = fetchMock.mock.calls[1]! as [unknown, RequestInit];
    expect(statusInit.method).toBe('GET');
    expect(statusInit.headers).toMatchObject({ Authorization: 'Key fal-key' });
  });

  it('extracts a flat video_url result shape', async () => {
    fetchMock
      .mockResolvedValueOnce(okJson(submitBody))
      .mockResolvedValueOnce(okJson({ status: 'COMPLETED' }))
      .mockResolvedValueOnce(okJson({ video_url: VIDEO_URL }));
    expect(await generateVideoFromImage(input, cfg)).toEqual({ videoUrl: VIDEO_URL });
  });

  it('extracts a nested output.video.url result shape', async () => {
    fetchMock
      .mockResolvedValueOnce(okJson(submitBody))
      .mockResolvedValueOnce(okJson({ status: 'COMPLETED' }))
      .mockResolvedValueOnce(okJson({ output: { video: { url: VIDEO_URL } } }));
    expect(await generateVideoFromImage(input, cfg)).toEqual({ videoUrl: VIDEO_URL });
  });

  it('returns null and logs the raw shape when no video url is present', async () => {
    const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    fetchMock
      .mockResolvedValueOnce(okJson(submitBody))
      .mockResolvedValueOnce(okJson({ status: 'COMPLETED' }))
      .mockResolvedValueOnce(okJson({ images: [{ url: 'not-a-video' }] }));

    expect(await generateVideoFromImage(input, { ...cfg, log })).toBeNull();
    expect(log.debug).toHaveBeenCalledWith(
      expect.objectContaining({ raw: { images: [{ url: 'not-a-video' }] } }),
      'fal_result_shape',
    );
  });

  it('returns null on a 4xx from the submit call', async () => {
    fetchMock.mockResolvedValueOnce(notOk(401));
    expect(await generateVideoFromImage(input, cfg)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // A FAILED STATUS POLL IS NOT A FAILED JOB. By the time polling starts the
  // clip is already queued and already billed, so abandoning on the first bad
  // response threw away paid work over a single edge blip. The client now
  // tolerates up to 3 CONSECUTIVE poll failures and gives up on the 4th.
  it('abandons only after 4 consecutive failed status polls', async () => {
    fetchMock
      .mockResolvedValueOnce(okJson(submitBody))
      .mockResolvedValueOnce(notOk(502))
      .mockResolvedValueOnce(notOk(502))
      .mockResolvedValueOnce(notOk(502))
      .mockResolvedValueOnce(notOk(502))
      // Would have succeeded — but we have already given up by here.
      .mockResolvedValue(okJson({ status: 'COMPLETED', response_url: RESPONSE_URL }));

    const log = { info: vi.fn(), warn: vi.fn() };
    expect(await generateVideoFromImage(input, { ...cfg, log })).toBeNull();
    // 1 submit + 4 status polls, and no result fetch.
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'fal', failures: 4 }),
      'fal_status_poll_failed_repeatedly',
    );
  }, 10_000);

  it('recovers from a transient poll blip and still returns the video', async () => {
    fetchMock
      .mockResolvedValueOnce(okJson(submitBody))
      .mockResolvedValueOnce(notOk(502)) // blip 1
      .mockRejectedValueOnce(new Error('socket hang up')) // blip 2
      .mockResolvedValueOnce(okJson({ status: 'COMPLETED', response_url: RESPONSE_URL }))
      .mockResolvedValueOnce(okJson({ video: { url: VIDEO_URL } }));

    expect(await generateVideoFromImage(input, cfg)).toEqual({ videoUrl: VIDEO_URL });
  }, 10_000);

  it('resets the blip counter after a good poll (no accumulation to an abort)', async () => {
    fetchMock
      .mockResolvedValueOnce(okJson(submitBody))
      .mockResolvedValueOnce(notOk(502))
      .mockResolvedValueOnce(notOk(502))
      .mockResolvedValueOnce(notOk(502))
      .mockResolvedValueOnce(okJson({ status: 'IN_PROGRESS' })) // resets the counter
      .mockResolvedValueOnce(notOk(502))
      .mockResolvedValueOnce(notOk(502))
      .mockResolvedValueOnce(notOk(502))
      .mockResolvedValueOnce(okJson({ status: 'COMPLETED', response_url: RESPONSE_URL }))
      .mockResolvedValueOnce(okJson({ video: { url: VIDEO_URL } }));

    expect(await generateVideoFromImage(input, { ...cfg, timeoutMs: 20_000 })).toEqual({
      videoUrl: VIDEO_URL,
    });
  }, 20_000);

  it('never retries an EXPLICIT terminal status — that is an answer, not a blip', async () => {
    fetchMock
      .mockResolvedValueOnce(okJson(submitBody))
      .mockResolvedValueOnce(okJson({ status: 'ERROR' }));
    expect(await generateVideoFromImage(input, cfg)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // A NaN pollIntervalMs (what a set-but-empty env var used to produce) makes
  // Math.min/Math.max NaN and setTimeout(NaN) fire on the next tick — a ~1000/s
  // hammer on fal's status endpoint for the whole budget. The floor must hold.
  it('does not hot-spin the status endpoint when pollIntervalMs is NaN', async () => {
    fetchMock.mockImplementation(async (url: unknown) =>
      String(url).endsWith('/status') ? okJson({ status: 'IN_PROGRESS' }) : okJson(submitBody),
    );
    const out = await generateVideoFromImage(input, {
      ...cfg,
      timeoutMs: 900,
      pollIntervalMs: NaN,
    });
    expect(out).toBeNull();
    // Floored at 250ms ⇒ a handful of polls, not hundreds.
    expect(fetchMock.mock.calls.length).toBeLessThan(10);
  }, 10_000);

  it('cannot outlive the overall deadline while retrying poll failures', async () => {
    // Every poll fails; the budget must end the run, not the failure counter.
    fetchMock.mockImplementation(async (url: unknown) =>
      String(url).endsWith('/status') ? notOk(502) : okJson(submitBody),
    );
    const startedAt = Date.now();
    expect(await generateVideoFromImage(input, { ...cfg, timeoutMs: 300 })).toBeNull();
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  }, 10_000);

  it('returns null when the submit response has no status_url', async () => {
    fetchMock.mockResolvedValueOnce(okJson({ request_id: 'req-1' }));
    expect(await generateVideoFromImage(input, cfg)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns null on an unexpected queue state (e.g. FAILED) without polling on', async () => {
    fetchMock
      .mockResolvedValueOnce(okJson(submitBody))
      .mockResolvedValueOnce(okJson({ status: 'FAILED' }));
    expect(await generateVideoFromImage(input, cfg)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('returns null when the overall timeout elapses while still IN_PROGRESS', async () => {
    fetchMock.mockImplementation(async (url: unknown) =>
      String(url).endsWith('/status')
        ? okJson({ status: 'IN_PROGRESS' })
        : okJson(submitBody),
    );
    const out = await generateVideoFromImage(input, {
      ...cfg,
      timeoutMs: 40,
      pollIntervalMs: 5,
    });
    expect(out).toBeNull();
  });

  it('returns null on a network error / abort (never throws)', async () => {
    fetchMock.mockRejectedValueOnce(new Error('network down'));
    await expect(generateVideoFromImage(input, cfg)).resolves.toBeNull();
  });

  // NEVER-THROWS: the imageUrl/motionPrompt trims used to sit outside any guard,
  // so a malformed call from a non-TypeScript caller threw past the caller
  // instead of degrading to "no video hero".
  it('never throws on malformed input or config', async () => {
    await expect(
      generateVideoFromImage(undefined as unknown as typeof input, cfg),
    ).resolves.toBeNull();
    await expect(
      generateVideoFromImage({ ...input, imageUrl: null as unknown as string }, cfg),
    ).resolves.toBeNull();
    await expect(
      generateVideoFromImage({ ...input, motionPrompt: 7 as unknown as string }, {
        ...cfg,
        model: undefined as unknown as string,
      }),
    ).resolves.toBeNull();
    await expect(
      generateVideoFromImage(input, undefined as unknown as FalVideoConfig),
    ).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // The shared queue runner's ONE throwing statement is JSON.stringify of the
  // request body. It is serialised before the deadline starts, so an
  // unserialisable body degrades to null like every other failure.
  it('returns null for an unserialisable request body, without calling fetch', async () => {
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    const log = { info: vi.fn(), warn: vi.fn() };
    await expect(
      runFalQueueJob(circular, { ...cfg, log }),
    ).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'fal' }),
      'fal_submit_body_unserializable',
    );
  });

  it('returns null when a body is not valid JSON', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('bad json');
      },
    } as unknown as Response);
    expect(await generateVideoFromImage(input, cfg)).toBeNull();
  });
});

/**
 * THE DURATION ENUM — the defect that broke every film run for two days.
 *
 * fal's `duration` is an ENUM, not a number: kling v2.5-turbo/pro accepts `5`
 * and `10` and rejects everything else. `SCROLL_VIDEO_DURATION_SECONDS` was
 * raised to 8 on 2026-08-14 to give the camera journey more room, and from that
 * moment every clip was refused.
 *
 * The failure was invisible from outside: `poster.webp` stages synchronously, so
 * the page rendered with a background image that simply never scrubbed. Five
 * test runs were spent looking for the cause in the component, the prompt, the
 * ffmpeg binary and the fal key.
 */
describe('snapClipDuration — fal accepts an enum, not a number', () => {
  it('passes the two values fal actually allows straight through', () => {
    expect(snapClipDuration(5)).toBe(5);
    expect(snapClipDuration(10)).toBe(10);
    expect(FAL_CLIP_DURATIONS).toEqual([5, 10]);
  });

  it('snaps the value that shipped broken', () => {
    // 8 was the configured default for two days. It must never reach fal again.
    expect(snapClipDuration(8)).toBe(10);
  });

  it('never returns a value fal would reject, for ANY input', () => {
    // The property that matters. Anything an operator can put in the env var —
    // or any future default someone picks without reading fal's schema — has to
    // come out of here as a legal value.
    for (const raw of [0, 1, 3, 4, 6, 7, 9, 11, 30, 1000, -5, 7.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(FAL_CLIP_DURATIONS).toContain(snapClipDuration(raw));
    }
  });

  it('breaks ties toward the LONGER clip', () => {
    // 7.5 is equidistant. A knob whose purpose is giving the camera room to
    // travel should err long, not short.
    expect(snapClipDuration(7.5)).toBe(10);
  });

  it('falls back to the shortest legal clip for nonsense', () => {
    // Not the longest: garbage should not silently double the bill.
    expect(snapClipDuration(Number.NaN)).toBe(5);
    expect(snapClipDuration(-1)).toBe(5);
  });
});
