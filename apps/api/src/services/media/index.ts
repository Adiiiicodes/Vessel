// AI scroll-video hero — host-side media production for generated sites.
// Public surface: the orchestrator (resolveScrollVideo + renderScrollVideoPrompt)
// is what the generation pipeline calls; the fal client, intent planner, and
// ffmpeg helpers are exported for direct use and testing.
//
// Why host-side: the build sandbox has zero network egress and no ffmpeg, so
// the clip is generated, downloaded and decoded here and staged into the
// project as plain local files.

export {
  generateVideoFromImage,
  extractVideoUrl,
  runFalQueueJob,
  type MediaLogger,
  type GenerateVideoInput,
  type FalQueueConfig,
  type FalQueueJobResult,
  type FalVideoConfig,
  type FalVideoResult,
} from './fal.client.js';

export {
  generateHeroImage,
  extractImageUrl,
  HERO_IMAGE_TIMEOUT_CAP_MS,
  HERO_IMAGE_DOWNLOAD_TIMEOUT_MS,
  type GenerateHeroImageInput,
  type GenerateHeroImageConfig,
  type HeroImageResult,
} from './image-gen.client.js';

export {
  planHeroImageSource,
  type HeroImageSource,
  type HeroImageSourceInput,
  type HeroImageSourcePlan,
} from './hero-image-source.js';

export {
  pickCameraMove,
  renderMotionPrompt,
  NO_CUTS_CLAUSE,
  DEFAULT_CAMERA_MOVE,
  type CameraMove,
  type CameraMoveChoice,
  withNoCuts,
} from './camera-moves.js';

export {
  renderChoreography,
  resolveChoreography,
  normalizeBeats,
  beatRole,
  isShotBeat,
  ALL_SHOT_BEATS,
  DEFAULT_CHOREOGRAPHY,
  CONTINUOUS_JOURNEY_CLAUSE,
  MIN_BEATS,
  MAX_BEATS,
  type ShotBeat,
  type BeatRole,
  type RenderChoreographyInput,
} from './camera-choreography.js';

export {
  briefRequestsVideo,
  planMediaIntent,
  parseMediaIntent,
  NO_SCROLL_VIDEO,
  type MediaIntent,
  type PlanMediaIntentConfig,
} from './media-plan.js';

export {
  downloadToFile,
  probeDurationSeconds,
  extractFrames,
  extractPoster,
  resolveFfmpegPath,
  resolveFfprobePath,
  formatFps,
  MAX_DOWNLOAD_BYTES,
  PROBE_TIMEOUT_MS,
  POSTER_TIMEOUT_MS,
  FRAMES_TIMEOUT_MS,
  type DownloadToFileOptions,
  type ProbeOptions,
  type ExtractFramesOptions,
  type ExtractPosterOptions,
} from './ffmpeg.js';

export {
  resolveScrollVideo,
  renderScrollVideoPrompt,
  DEFAULT_OVERALL_TIMEOUT_MS,
  type ScrollVideoAsset,
  type ScrollVideoManifest,
  type ResolveScrollVideoConfig,
  type ResolveScrollVideoInput,
  type RenderScrollVideoPromptOptions,
} from './media-asset.service.js';
