/**
 * Motion design tokens + art directions.
 *
 * ```ts
 * import { transitions, stagger, ART_DIRECTIONS, pickArtDirection } from '@/lib/motion';
 * ```
 *
 * Always pick a SEMANTIC transition (`snap` / `ui` / `gentle` / `lively` / `ambient`) rather
 * than inventing a duration, and pick ONE art direction per site and stay consistent with it.
 */

export {
  transitions,
  stagger,
  distance,
  revealVariants,
  staggerContainerVariants,
  getTransition,
  getStagger,
  REDUCED_MOTION_VARIANTS,
  REDUCED_MOTION_TRANSITION,
} from './theme';
export type { Ease, TransitionName, StaggerName, DistanceName, RevealDirection } from './theme';

export { ART_DIRECTIONS, ART_DIRECTION_NAMES, pickArtDirection, stableHash } from './presets';
export type { ArtDirection, ArtDirectionSpec } from './presets';
