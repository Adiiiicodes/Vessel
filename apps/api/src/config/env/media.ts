// media/ — Generated and sourced media: stock photography, text-to-image, text-to-video, and the ffmpeg step that turns a clip into scroll frames.
//
// One slice of the environment schema. Composed into the whole in
// ./index.ts; nothing imports a slice directly.

import { Type } from '@sinclair/typebox';

export const mediaEnvSchema = {
  // ── Real images (Unsplash) — A5 ─────────────────────────────────────────
  // Host-side pre-fetch: core-services derives image search queries from the
  // build prompt, fetches matching Unsplash photos, and injects the exact
  // hotlink URLs into the generation prompt so generated apps embed REAL
  // photography instead of gray placeholders. ALL optional so the server boots
  // and generations run normally when unset — an empty UNSPLASH_ACCESS_KEY
  // disables the feature (the pre-fetch returns []). Get a key at
  // https://unsplash.com/oauth/applications (host api.unsplash.com).
  UNSPLASH_ACCESS_KEY: Type.String({ default: '' }),
  // Kill-switch independent of the key (e.g. temporarily disable without
  // clearing the secret). Effective-enabled also requires a non-empty key.
  UNSPLASH_ENABLED: Type.String({ default: 'true' }),
  // Per-Unsplash-request timeout (ms). Bounds the pre-build critical path.
  UNSPLASH_TIMEOUT_MS: Type.String({ default: '6000' }),
  // Hard cap on photos fetched per generation (bounds latency + API spend;
  // Unsplash production limit is 5000 req/hr, so ≤6/gen is comfortable).
  UNSPLASH_MAX_IMAGES: Type.String({ default: '6' }),
  // ── AI scroll-video hero (fal.ai + ffmpeg) ──────────────────────────────
  // Host-side pre-fetch, same posture as the Unsplash block above: core-services
  // turns a chosen still image into a ~5s continuous clip via fal.ai, then
  // ffmpeg decodes it into WebP frames + a poster that are staged into the
  // generated site as LOCAL files (the build sandbox has zero network egress, so
  // a remote video URL would render nothing). ALL optional so the server boots
  // and generations run normally when unset — an empty FAL_API_KEY disables the
  // feature (the pre-fetch returns null), never a boot failure.
  FAL_API_KEY: Type.String({ default: '' }),
  // Kill-switch independent of the key (disable without clearing the secret).
  // Effective-enabled also requires a non-empty key AND SCROLL_VIDEO_ENABLED.
  FAL_ENABLED: Type.String({ default: 'true' }),
  // Image-to-video model slug on fal's queue API. SWAPPABLE: the client builds
  // a generic image-to-video body ({ prompt, image_url, duration }), so pointing
  // this at another fal image-to-video model needs no code change. The exact
  // slug below is validated at E2E time against a live fal account — treat it
  // as the intended default, not a verified one.
  FAL_VIDEO_MODEL: Type.String({ default: 'fal-ai/kling-video/v2.5-turbo/pro/image-to-video' }),
  // Requested output resolution, sent to fal as `resolution` when non-empty.
  // THE quality lever: a measured kling-class default returned 1280x854, and
  // the frame extractor never upscales, so asking the model is the only way to
  // ship a sharper film. Models without the field ignore it, so this is safe
  // across FAL_VIDEO_MODEL swaps. Empty ⇒ the model's own default.
  FAL_VIDEO_RESOLUTION: Type.String({ default: '1080p' }),
  // ── Generated hero keyframe (fal text-to-image) ───────────────────────────
  // The A1 change. The source still for the film used to be an Unsplash keyword
  // search, which is why a brief asking for "Mercedes S-Class interior at dusk,
  // ambient lighting" came back as a daylight A-Class: no downstream prompt
  // fixes a wrong photograph. With this on, the still is GENERATED from the
  // planner's photographic brief instead, and the film inherits its art
  // direction. Off (or on any failure) the Unsplash + image-choice path is
  // unchanged — this is strictly additive.
  //
  // Text-to-image model slug on fal's queue API. SWAPPABLE: the client builds a
  // generic text-to-image body ({ prompt, num_images, image_size? }), so
  // pointing this at another fal text-to-image model needs no code change. The
  // exact slug below is validated at E2E time against a live fal account — treat
  // it as the intended default, not a verified one. Flux Pro 1.1 is the
  // photoreal/editorial default; `fal-ai/flux-pro/v1.1-ultra` and
  // `fal-ai/bytedance/seedream/v3/text-to-image` are the higher-resolution
  // alternatives (both prefer `aspect_ratio` over `image_size`).
  // MEASURED against the real API before choosing: `flux-pro/v1.1` returns
  // 1024x576 for landscape_16_9, which is smaller than the 1080p clip we ask
  // the video model for — i.e. the hero still would be the quality floor of the
  // whole film. `v1.1-ultra` returned 2752x1536 in 12s for the same brief, so
  // the still stops being the bottleneck. Swap freely; the client sends both
  // `image_size` and `aspect_ratio` and fal ignores whichever a model lacks.
  FAL_IMAGE_MODEL: Type.String({ default: 'fal-ai/flux-pro/v1.1-ultra' }),
  // Kill-switch independent of the key, so the generated-keyframe step can be
  // turned off (falling back to Unsplash) without disabling the film itself.
  // Effective-enabled also requires a non-empty FAL_API_KEY.
  FAL_IMAGE_ENABLED: Type.String({ default: 'true' }),
  // Requested output size, sent to fal as `image_size` when non-empty. The
  // Flux-family enum value for a 16:9 landscape frame — which is what a
  // full-page scroll-scrub background wants. Models without the field ignore it
  // (fal's schemas are permissive). Empty ⇒ the model's own default.
  FAL_IMAGE_SIZE: Type.String({ default: 'landscape_16_9' }),
  // Overall budget for one fal generate (submit + poll + fetch result). Video
  // models are slow; 4 minutes is generous but bounded. NOTE: the hero-image
  // call shares this knob but caps itself at HERO_IMAGE_TIMEOUT_CAP_MS
  // (image-gen.client.ts) because it sits on the SYNCHRONOUS build path.
  FAL_TIMEOUT_MS: Type.String({ default: '240000' }),
  // Delay between fal queue-status polls.
  FAL_POLL_INTERVAL_MS: Type.String({ default: '5000' }),
  // Feature switch for the scroll-scrub hero as a whole (independent of the fal
  // credentials, so the media pipeline can be turned off in one place).
  SCROLL_VIDEO_ENABLED: Type.String({ default: 'true' }),
  // Hard cap on clips produced per generation (bounds latency + fal spend —
  // video is by far the most expensive asset in a build).
  SCROLL_VIDEO_MAX_PER_GENERATION: Type.String({ default: '1' }),
  // CREDITS charged for ONE generated clip (the fal call is the priciest single
  // asset in a build, and it shipped unmetered until this knob existed).
  //
  // DERIVED, not guessed — from the house scale in cost-pricing.util.ts: one
  // credit is 4 cents of MARKED-UP provider cost, i.e. ~3.08 cents of raw spend
  // once the 30% margin (BILLING_MARGIN_BPS) is stripped. That basis is what
  // makes the flagship `full_web_app` 5 credits at its ~$0.157 measured LLM
  // cost. An image-to-video clip on the kling-class FAL_VIDEO_MODEL default is
  // ~$0.04-0.06 of provider spend PER SECOND, so the same arithmetic on the 8s
  // clip SCROLL_VIDEO_DURATION_SECONDS now asks for gives
  //   ceil(40 cents x 1.3 / 4) = 13 ... ceil(32 cents x 1.3 / 4) = 11
  // → 12. RAISED from 8 with the clip length: 8 was derived from a 5s clip at
  // ~$0.25, and leaving it there would have sold a 60%-longer clip at the old
  // price on every generation.
  //
  // The exact fal price is NOT yet confirmed against a real invoice (no live
  // fal key has run E2E), which is precisely why this is an env knob: correct
  // it per environment the day the first bill lands, no deploy required.
  //
  // Read in TWO places, and they must keep the same default: raw
  // `process.env` in `credit-calculator.util.ts` (like every other pricing
  // knob — see loadPricingConfigFromEnv) and `config.media.creditCost` in
  // app.config.ts. Change them together.
  SCROLL_VIDEO_CREDIT_COST: Type.String({ default: '23' }),
  // What fal charges US, in USD, for one clip / one generated hero image.
  //
  // These are for REPORTING, not billing — the user is charged in credits
  // (SCROLL_VIDEO_CREDIT_COST above). They exist because the cost we show a
  // user for a generation has to be the whole bill: the OpenRouter spend the
  // Controller meters exactly, PLUS whatever the run bought from fal. Without
  // them a run with a film reported only its LLM half and read as suspiciously
  // cheap.
  //
  // Like the credit knob these are list-price estimates, not invoice figures —
  // fal's queue API does not return a per-job price — which is exactly why they
  // are env knobs: correct them the day the first bill lands, no deploy needed.
  // The video default matches the $0.04-0.06/second basis the credit derivation
  // above uses, at SCROLL_VIDEO_DURATION_SECONDS=8; the image default is the
  // flux-pro/v1.1-ultra list price. RAISED from 0.25 with the clip length —
  // this figure is what the per-generation cost panel adds to the LLM spend, so
  // leaving it at the 5s price would under-report every build with a film.
  FAL_VIDEO_USD_PER_CLIP: Type.String({ default: '0.70' }),
  FAL_IMAGE_USD_PER_IMAGE: Type.String({ default: '0.06' }),
  // Requested clip length in seconds.
  //
  // RAISED from 5. The clip is stretched across the WHOLE document scroll, so
  // its length is the reader's whole scroll budget: at 5s a camera journey with
  // three phases (see services/media/camera-choreography.ts) gets under two
  // seconds a phase, which the video model renders as one hurried move. 8s is
  // the longest single take the kling-class default will produce in one call —
  // past it the model stitches, and a stitch is a CUT, which breaks the scrub.
  SCROLL_VIDEO_DURATION_SECONDS: Type.String({ default: '10' }),
  // Target frames across the clip (~30fps over 8s). The ACTUAL count written is
  // reported back by the extractor and can differ by ±1-2.
  //
  // RAISED from 120, which was the measured cause of "it looks choppy": 120
  // frames over a ~500vh page is a new image every ~37px of scroll and the eye
  // reads the steps. 240 halves that, and ScrollVideoFrames' SUBFRAME_STEPS
  // cross-fade divides it again to ~4px — the two changes are a pair, and the
  // component's MAX_FRAMES ceiling (300) must stay above this number or the
  // manifest is silently truncated and the end of the film never plays.
  SCROLL_VIDEO_FRAME_COUNT: Type.String({ default: '240' }),
  // Frame/poster width in px; height follows the source aspect ratio.
  // 1920 = full-HD ceiling; the extract filter never upscales past the source
  // (`scale='min(iw,W)'`), so a 720p/1080p clip stays at its native width and
  // only a larger source is bounded. Quality outranks payload here by
  // explicit user directive.
  SCROLL_VIDEO_FRAME_WIDTH: Type.String({ default: '1920' }),
  // Width of the phone-sized copy of the sequence, written to `m/` beside the
  // full-size frames. Set to 0 (or anything >= SCROLL_VIDEO_FRAME_WIDTH) to
  // ship one sequence for every device, as this did before the rung existed.
  //
  // WHY IT EXISTS: the whole sequence downloads before the scrub can start, so
  // the frame set is the page's weight — 240 frames at 1920px is ~25 MB, which
  // a phone on cellular never finishes. Those frames were then cover-fitted
  // down to a ~780px backing store on that device anyway (viewport CSS px x a
  // devicePixelRatio the component clamps to 2), so almost all of it was
  // decoded and discarded. 960 covers that backing store exactly and costs
  // about a quarter of the bytes.
  //
  // Costs a SECOND ffmpeg pass over the same clip (~10-30s, host-side, off the
  // generation's critical path). The pass is non-fatal: if it fails the
  // manifest simply omits `mobile`.
  SCROLL_VIDEO_MOBILE_FRAME_WIDTH: Type.String({ default: '960' }),
  // Absolute path to an ffmpeg binary. Empty ⇒ fall back to the bundled
  // `ffmpeg-static`. NOTE: this repo's .npmrc sets `ignore-scripts=true`, so
  // ffmpeg-static's postinstall download does NOT run and its binary is absent
  // — in practice this must point at a real ffmpeg (image-provided or a manually
  // fetched static build) for frame extraction to work. Unset simply degrades to
  // "no video hero". (ffprobe ships inside `ffprobe-static` and needs nothing.)
  FFMPEG_PATH: Type.String({ default: '' }),

  // Override for the fal.ai queue host. Empty = the public queue. An escape
  // hatch for pointing tests or a proxy somewhere else.
  FAL_BASE_URL: Type.String({ default: '' }),
  // Explicit ffprobe binary. Empty = fall back to the bundled ffprobe-static,
  // mirroring FFMPEG_PATH.
  FFPROBE_PATH: Type.String({ default: '' }),
};
