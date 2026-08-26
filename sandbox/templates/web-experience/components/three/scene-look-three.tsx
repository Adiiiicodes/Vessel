'use client';

// The three.js half of `scene-look.ts`. Imported ONLY by `R3FCanvas`, which is only ever reached
// from a lazily loaded scene chunk — so nothing here can land in an initial page bundle. The
// data, the context and the DOM-side helpers live in `scene-look.ts`, which is three-free because
// the four entry points import it.
import * as React from 'react';
import { useFrame, useStore, useThree } from '@react-three/fiber';
import { DepthOfField, EffectComposer, ToneMapping } from '@react-three/postprocessing';
import { ToneMappingMode, type DepthOfFieldEffect } from 'postprocessing';

import type { SceneDofPreset, SceneLookPreset } from './scene-look';
import { isLowPowerDevice } from './webgl';

/**
 * MSAA samples for the grade composer.
 *
 * Not optional and not free: a composer renders the scene into a render target, and the canvas's
 * own `antialias: true` does not apply to one. Dropping to `0` would put stair-stepped edges on
 * every scene the moment a look was set. `4` is the compromise — visually indistinguishable from
 * the canvas default at these subject sizes, and materially cheaper than postprocessing's own
 * default of `8`.
 */
const MULTISAMPLING = 4;

/**
 * The bokeh passes run at HALF resolution. This is the depth-of-field performance knob that
 * actually matters: the circle-of-confusion blur and both bokeh fill passes are fragment-bound,
 * so halving each axis is a ~4x saving on the most expensive part of the effect, and a blur is
 * the one thing that survives being computed at half resolution without anyone noticing.
 */
const DOF_RESOLUTION_SCALE = 0.5;

/** Never let the sharp band collapse to nothing on a scene modelled very close to the origin. */
const MIN_FOCUS_RANGE = 0.05;

/**
 * The grade composer: depth of field, then tone mapping.
 *
 * Tone mapping is NOT optional here. `@react-three/postprocessing` sets
 * `gl.toneMapping = NoToneMapping` for as long as a composer is mounted (and three skips tone
 * mapping when rendering into a render target anyway), so without this effect a scene would lose
 * the ACES curve R3F gives it by default the instant a look was applied — the colours would shift
 * for a reason nobody could see in the diff. `ACES_FILMIC` restores exactly that curve, and it
 * reads `gl.toneMappingExposure` from the renderer, which is how {@link SceneGrade}'s exposure
 * survives the switch to composed rendering.
 */
function GradeComposer({ dof }: { dof: SceneDofPreset }) {
  const effect = React.useRef<DepthOfFieldEffect | null>(null);
  const invalidate = useThree((state) => state.invalidate);

  // On `frameloop="demand"` (a static scene, or reduced motion) nothing else will schedule a
  // frame once the scene has settled, so the composer would mount and never get to draw — the
  // canvas would keep showing the last UNGRADED render. Pull one frame on mount.
  React.useEffect(() => invalidate(), [invalidate]);

  // Autofocus. `target` makes the effect recompute the focus DISTANCE from the camera to the
  // world origin every update, which is where every scene in this library composes its subject.
  // The focus RANGE has no equivalent, so it is driven here — relative to that same distance, so
  // one preset works on a 4-unit gradient plane and a 30-unit city flyover alike.
  //
  // Priority 0, so it runs BEFORE the composer's own priority-1 callback: R3F sorts frame
  // subscribers ascending, so this frame's range is always the one the composer renders with.
  useFrame((state) => {
    const instance = effect.current;
    if (instance === null) return;
    const distance = state.camera.position.length();
    instance.cocMaterial.focusRange = Math.max(distance * dof.focusRatio, MIN_FOCUS_RANGE);
  });

  return (
    <EffectComposer multisampling={MULTISAMPLING}>
      <DepthOfField
        ref={effect}
        target={[0, 0, 0]}
        bokehScale={dof.bokehScale}
        resolutionScale={DOF_RESOLUTION_SCALE}
      />
      <ToneMapping mode={ToneMappingMode.ACES_FILMIC} />
    </EffectComposer>
  );
}

export interface SceneGradeProps {
  /** The resolved grade. Every field is applied independently, so a neutral preset is a no-op. */
  preset: SceneLookPreset;
}

/**
 * The in-canvas half of a look: exposure, and depth of field where it is safe to add it.
 *
 * Mount it as the LAST child of a `<Canvas>` — `R3FCanvas` already does. It renders no geometry
 * and it never touches the scene graph.
 *
 * ## Why depth of field is conditional
 *
 * Seventeen of the twenty-eight scenes mount their OWN `<EffectComposer>` (bloom, grain,
 * chromatic aberration — the look each was authored with). A second composer in the same canvas
 * is not additive: both subscribe at render priority 1, both render the raw scene to the screen,
 * and the later one simply wins — so the scene would silently lose its own effects AND pay for
 * two full composed renders per frame.
 *
 * There is no need to hard-code which scenes those are. A composer is exactly a frame subscriber
 * with a non-zero priority, and R3F counts those in `internal.priority` — it is also how R3F
 * decides to stop calling `gl.render()` itself. Reading it from a PASSIVE effect (which always
 * runs after every child's layout effect, and `useFrame` subscribes from a layout effect) answers
 * "did the scene take over rendering?" for any scene, including one written later.
 *
 * The answer is latched into state, so mounting our own composer — which of course raises
 * `internal.priority` itself — cannot start a mount/unmount loop.
 */
export function SceneGrade({ preset }: SceneGradeProps) {
  const gl = useThree((state) => state.gl);
  const invalidate = useThree((state) => state.invalidate);
  const store = useStore();

  // Layout effect, so the exposure is in place before the first frame compiles any material:
  // three only pushes `toneMappingExposure` to a program when that program is refreshed, so a
  // value set after the first draw would not appear until something else dirtied the material.
  React.useLayoutEffect(() => {
    const previous = gl.toneMappingExposure;
    if (previous === preset.exposure) return;
    gl.toneMappingExposure = preset.exposure;
    invalidate();
    return () => {
      gl.toneMappingExposure = previous;
    };
  }, [gl, invalidate, preset.exposure]);

  // `null` = not decided yet (first commit), `true` = the scene renders itself, `false` = ours to
  // compose. Never re-evaluated: see the note above.
  const [sceneRenders, setSceneRenders] = React.useState<boolean | null>(null);
  React.useEffect(() => {
    setSceneRenders((decided) => (decided === null ? store.getState().internal.priority > 0 : decided));
  }, [store]);

  // Depth of field is six extra fragment passes. A phone with four cores is already spending its
  // whole budget on the scene itself, and the honest trade there is the sharp render.
  const [affordable] = React.useState(() => !isLowPowerDevice());

  if (preset.dof === null || sceneRenders !== false || !affordable) return null;
  return <GradeComposer dof={preset.dof} />;
}

export default SceneGrade;
