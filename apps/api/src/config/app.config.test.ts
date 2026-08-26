// Config assembly guards.
//
// The env schema types every numeric as `Type.String({ default })`, and TypeBox
// only applies a default when the key is ABSENT. A key that is PRESENT but EMPTY
// — `FAL_TIMEOUT_MS=` in a .env, or an unset placeholder injected by a deploy
// template — validates fine and then `parseInt('', 10)` hands the app NaN.
//
// NaN is uniquely nasty here because nothing downstream rejects it: `setTimeout(NaN)`
// fires immediately, `frameCount <= 0` is false for NaN, and the symptom is a
// feature that silently never works rather than a boot error anyone would notice.
//
// The config module reads process.env at import time, so every assertion below
// goes through resetModules + a fresh dynamic import.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SCROLL_VIDEO_CLIP_CREDITS_DEFAULT } from '../services/billing/utils/credit-calculator.util.js';

/** The minimum env a `parseEnv()` needs to get past validation. */
const REQUIRED_ENV: Record<string, string> = {
  DATABASE_URL: 'postgres://user:pass@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  JWT_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----',
  JWT_PUBLIC_KEY: '-----BEGIN PUBLIC KEY-----\nx\n-----END PUBLIC KEY-----',
  INTERNAL_SHARED_SECRET: 'test-secret',
  SUPABASE_S3_ENDPOINT: 'https://s3.test',
  SUPABASE_S3_ACCESS_KEY_ID: 'key',
  SUPABASE_S3_SECRET_ACCESS_KEY: 'secret',
};

async function loadConfig(
  overrides: Record<string, string> = {},
): Promise<typeof import('./app.config.js')> {
  for (const [key, value] of Object.entries({ ...REQUIRED_ENV, ...overrides })) {
    vi.stubEnv(key, value);
  }
  vi.resetModules();
  return import('./app.config.js');
}

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('positiveInt()', () => {
  it('parses a normal positive integer', async () => {
    const { positiveInt } = await loadConfig();
    expect(positiveInt('240000', 99)).toBe(240_000);
    expect(positiveInt('1', 99)).toBe(1);
  });

  it('falls back for an empty string — the set-but-empty env var case', async () => {
    const { positiveInt } = await loadConfig();
    expect(positiveInt('', 1280)).toBe(1280);
    expect(positiveInt('   ', 1280)).toBe(1280);
  });

  it('falls back for undefined, non-numeric, zero and negative values', async () => {
    const { positiveInt } = await loadConfig();
    expect(positiveInt(undefined, 5)).toBe(5);
    expect(positiveInt('abc', 5)).toBe(5);
    expect(positiveInt('0', 5)).toBe(5);
    expect(positiveInt('-10', 5)).toBe(5);
    expect(positiveInt('NaN', 5)).toBe(5);
  });

  it('never returns NaN', async () => {
    const { positiveInt } = await loadConfig();
    for (const raw of ['', '   ', 'abc', 'NaN', undefined, '0', '-1']) {
      expect(Number.isFinite(positiveInt(raw, 7))).toBe(true);
    }
  });

  it('takes the leading integer of a trailing-garbage value (parseInt semantics)', async () => {
    const { positiveInt } = await loadConfig();
    expect(positiveInt('120px', 99)).toBe(120);
  });
});

describe('config.media numerics', () => {
  it('uses the documented defaults when the vars are absent', async () => {
    const { config } = await loadConfig();
    expect(config.media.timeoutMs).toBe(240_000);
    expect(config.media.pollIntervalMs).toBe(5_000);
    expect(config.media.maxPerGeneration).toBe(1);
    expect(config.media.durationSeconds).toBe(10);
    expect(config.media.frameCount).toBe(240);
    expect(config.media.frameWidth).toBe(1920);
    // Must equal credit-calculator.util.ts's SCROLL_VIDEO_CLIP_CREDITS_DEFAULT
    // — both read SCROLL_VIDEO_CREDIT_COST, and a drift between them would mean
    // the logged clip price and the charged one disagree.
    expect(config.media.creditCost).toBe(SCROLL_VIDEO_CLIP_CREDITS_DEFAULT);
    expect(config.media.creditCost).toBe(23);
  });

  /**
   * THE TEMPLATE CEILING. `ScrollVideoFrames` clamps `frameCount` to its own
   * MAX_FRAMES when it reads the manifest, so a pipeline default above that
   * ceiling does not error — it silently truncates, and the last part of the
   * film simply never plays. The two numbers live in different repositories'
   * worth of code (backend config vs the sandbox template), which is exactly
   * why the relationship is asserted rather than left to memory.
   */
  it('keeps the frame default inside the template ScrollVideoFrames ceiling', async () => {
    const { config } = await loadConfig();
    // MAX_FRAMES in
    // sandbox-base/resources/templates/web-experience/components/media/ScrollVideoFrames.tsx
    const TEMPLATE_MAX_FRAMES = 300;
    expect(config.media.frameCount).toBeLessThanOrEqual(TEMPLATE_MAX_FRAMES);
  });

  // THE BUG THIS GUARDS: every one of these was NaN before positiveInt. For
  // creditCost specifically, NaN would be a NaN credit charge.
  it('falls back to the defaults when the vars are PRESENT BUT EMPTY', async () => {
    const { config } = await loadConfig({
      FAL_TIMEOUT_MS: '',
      FAL_POLL_INTERVAL_MS: '',
      SCROLL_VIDEO_MAX_PER_GENERATION: '',
      SCROLL_VIDEO_DURATION_SECONDS: '',
      SCROLL_VIDEO_FRAME_COUNT: '',
      SCROLL_VIDEO_FRAME_WIDTH: '',
      SCROLL_VIDEO_CREDIT_COST: '',
    });

    for (const value of Object.values({
      timeoutMs: config.media.timeoutMs,
      pollIntervalMs: config.media.pollIntervalMs,
      maxPerGeneration: config.media.maxPerGeneration,
      durationSeconds: config.media.durationSeconds,
      frameCount: config.media.frameCount,
      frameWidth: config.media.frameWidth,
      creditCost: config.media.creditCost,
    })) {
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThan(0);
    }

    expect(config.media.timeoutMs).toBe(240_000);
    expect(config.media.frameCount).toBe(240);
    expect(config.media.frameWidth).toBe(1920);
  });

  it('falls back for garbage and non-positive values too', async () => {
    const { config } = await loadConfig({
      FAL_TIMEOUT_MS: 'soon',
      SCROLL_VIDEO_FRAME_COUNT: '0',
      SCROLL_VIDEO_FRAME_WIDTH: '-1280',
      SCROLL_VIDEO_CREDIT_COST: '-3',
    });
    expect(config.media.timeoutMs).toBe(240_000);
    expect(config.media.frameCount).toBe(240);
    expect(config.media.frameWidth).toBe(1920);
    expect(config.media.creditCost).toBe(23);
  });

  it('honours a real override', async () => {
    const { config } = await loadConfig({
      SCROLL_VIDEO_FRAME_COUNT: '60',
      SCROLL_VIDEO_FRAME_WIDTH: '960',
      SCROLL_VIDEO_CREDIT_COST: '16',
    });
    expect(config.media.frameCount).toBe(60);
    expect(config.media.frameWidth).toBe(960);
    expect(config.media.creditCost).toBe(16);
  });
});

/**
 * The GENERATED HERO KEYFRAME switch (A1). `imageEnabled` is a paid second fal
 * call per generation, so the interesting property is that it is CONJUNCTIVE:
 * every clause that turns the film off must also turn the keyframe off, or a
 * build could pay for an image it then has no clip to animate.
 */
describe('config.media.imageEnabled (generated hero keyframe)', () => {
  it('is off by default because there is no fal key', async () => {
    const { config } = await loadConfig();
    expect(config.media.imageEnabled).toBe(false);
    // …and the defaults it would use are documented, not empty.
    expect(config.media.imageModel).toBe('fal-ai/flux-pro/v1.1-ultra');
    expect(config.media.imageSize).toBe('landscape_16_9');
  });

  it('is on with a fal key and the flags at their defaults', async () => {
    const { config } = await loadConfig({ FAL_API_KEY: 'fal-key' });
    expect(config.media.enabled).toBe(true);
    expect(config.media.imageEnabled).toBe(true);
  });

  it('is off whenever ANY gating clause is off', async () => {
    for (const off of [
      { FAL_IMAGE_ENABLED: 'false' },
      { FAL_ENABLED: 'false' },
      { SCROLL_VIDEO_ENABLED: 'false' },
      { FAL_IMAGE_MODEL: '' },
      { FAL_API_KEY: '' },
    ]) {
      const { config } = await loadConfig({ FAL_API_KEY: 'fal-key', ...off });
      expect(config.media.imageEnabled).toBe(false);
    }
  });

  it('can be disabled WITHOUT disabling the film — the whole point of its own flag', async () => {
    const { config } = await loadConfig({ FAL_API_KEY: 'fal-key', FAL_IMAGE_ENABLED: 'false' });
    expect(config.media.imageEnabled).toBe(false);
    // The Unsplash + image-choice path still runs and still produces a clip.
    expect(config.media.enabled).toBe(true);
  });

  it('honours a model and size override', async () => {
    const { config } = await loadConfig({
      FAL_API_KEY: 'fal-key',
      FAL_IMAGE_MODEL: 'fal-ai/bytedance/seedream/v3/text-to-image',
      FAL_IMAGE_SIZE: '',
    });
    expect(config.media.imageModel).toBe('fal-ai/bytedance/seedream/v3/text-to-image');
    // Empty is a legitimate value: "let the model choose its own size".
    expect(config.media.imageSize).toBe('');
    expect(config.media.imageEnabled).toBe(true);
  });
});
