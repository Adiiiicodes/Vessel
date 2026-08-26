// Real-image sourcing (A5) — Unsplash search/curation for generated apps.
// Public surface: the orchestrator (resolveImageAssets + renderImageAssetsPrompt)
// is what the generation pipeline calls; the client + planner are exported for
// direct use and testing.

export {
  searchPhotos,
  triggerDownload,
  type UnsplashPhoto,
  type UnsplashOrientation,
  type SearchPhotosConfig,
  type TriggerDownloadConfig,
  type ImageLogger,
} from './unsplash.client.js';

export {
  planImageQueries,
  parseImageQueries,
  type ImageQuery,
  type PlanImageQueriesConfig,
} from './image-plan.js';

export {
  resolveImageAssets,
  renderImageAssetsPrompt,
  type ImageAsset,
  type ResolveImageAssetsConfig,
} from './image-asset.service.js';

// Candidate search (image→video hero): N photos the USER picks between, with the
// Unsplash download trigger deferred to the chosen one.
export {
  searchImageCandidates,
  triggerChosenDownload,
  DEFAULT_CANDIDATE_COUNT,
  MAX_CANDIDATE_COUNT,
  type CandidateSearchConfig,
} from './candidate-search.js';
