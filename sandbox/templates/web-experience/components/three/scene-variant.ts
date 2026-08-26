/**
 * `pickVariant` — the one helper every scene uses to resolve `params.variant` against its own
 * finite list of scene-specific alternates.
 *
 * `SceneParams.variant` is deliberately a bare `string`: `resolveSceneParams()` hands it through
 * unresolved because only the scene itself knows which strings it understands (`FitnessRig` knows
 * `'kettlebell' | 'barbell' | 'plates'`; `ShaderGradient` knows something else entirely). This is
 * the other half of that contract — the lookup every scene author would otherwise hand-roll.
 *
 * Plain module (no `'use client'`, no `three`) on purpose, same reason as `scene-params.ts`: it is
 * pure data plumbing, safe to import from anywhere, and must never be the thing that pulls three.js
 * into a bundle that does not already need it.
 *
 * @example
 * type Variant = 'kettlebell' | 'barbell' | 'plates';
 * const VARIANTS: readonly Variant[] = ['kettlebell', 'barbell', 'plates'];
 * const rig = pickVariant(variant, VARIANTS); // 'kettlebell' when unset or unrecognised
 */
export function pickVariant<T extends string>(
  variant: string | undefined,
  options: readonly T[],
): T {
  if (variant !== undefined && (options as readonly string[]).indexOf(variant) !== -1) {
    return variant as T;
  }
  // options[0] is the scene's default arrangement — same "unrecognised = default" contract
  // `resolveSceneParams` and `lookPreset` both keep, so a stale param can never blank a scene.
  return options[0] as T;
}
