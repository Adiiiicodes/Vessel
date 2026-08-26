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

export { transitions, stagger, distance, revealVariants, REDUCED_MOTION_VARIANTS } from './theme';
export type { TransitionName, StaggerName, DistanceName, RevealDirection } from './theme';

export {
  ART_DIRECTIONS,
  SCENE_NAMES,
  SUBJECT_SCENES,
  pickArtDirection,
  pickScene,
  pickSubjectScene,
} from './presets';
export type { ArtDirection, ArtDirectionSpec, SceneName, SubjectSceneRule } from './presets';
