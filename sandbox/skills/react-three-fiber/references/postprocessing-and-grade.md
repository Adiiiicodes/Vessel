# Post-processing and the grade

> The craft manual behind `react-three-fiber/SKILL.md` §5 and the `params.look` contract in §1.
> Every component, prop name and default here was read out of the pinned
> `@react-three/postprocessing@2.19.1` / `postprocessing@6.39.3` in the template's
> `node_modules`. Nothing here fetches anything.

Post-processing is where a scene stops looking like a WebGL demo and starts looking like a
photograph. It is also the fastest way to halve the frame rate. Two rules before anything else:

1. **One `<EffectComposer>` per canvas.** Two composers double the full-screen cost and the
   second silently drops the first one's effects.
2. **One or two effects.** Every effect is a full-screen pass at canvas resolution. A hero with
   bloom + DoF + grain + CA + AA is five, and it will stutter on the laptop the reviewer uses.

---

## 1. The composer contract

```tsx
import { Bloom, EffectComposer, ToneMapping, Vignette } from '@react-three/postprocessing';
import { ToneMappingMode } from 'postprocessing';

<EffectComposer multisampling={4}>
  <Bloom mipmapBlur luminanceThreshold={0.85} luminanceSmoothing={0.2} intensity={0.9} radius={0.7} />
  <Vignette offset={0.32} darkness={0.55} />
  <ToneMapping mode={ToneMappingMode.ACES_FILMIC} />
</EffectComposer>
```

| `<EffectComposer>` prop | Default | Notes |
|---|---|---|
| `multisampling` | `8` | MSAA samples. **Drop to `4` or `2`** — 8 is expensive and the visual difference at DPR 2 is small. `0` disables it (then add `<SMAA>` or `<FXAA>` if edges crawl) |
| `frameBufferType` | `HalfFloatType` | leave it. The half-float buffer is what preserves values above `1`, which is what makes `luminanceThreshold` and emissive glow work at all |
| `resolutionScale` | `1` | the real performance knob — `0.75` on a heavy chain is usually invisible and ~2× cheaper |
| `enabled` | `true` | flip to `false` under reduced motion or on a low-power device rather than unmounting the tree |
| `enableNormalPass` | `false` | leave it off unless an effect demands it — it is an extra scene render |
| `depthBuffer` / `stencilBuffer` / `autoClear` / `renderPriority` / `camera` / `scene` | — | rarely needed here |

> [!important]
> **A mounted composer sets `gl.toneMapping = NoToneMapping`.** The canvas is normally ACES
> filmic (R3F v8's default), so a scene that mounts its own composer *loses ACES* unless it adds
> `<ToneMapping mode={ToneMappingMode.ACES_FILMIC} />` as the **last** child. A scene that looks
> right without a composer and blown out with one is almost always this.

### How this interacts with `params.look`

`look` is applied by `R3FCanvas`, not by the scene (SKILL.md §1 step 3):

| Half of the grade | Where it lives | Skipped when |
|---|---|---|
| exposure (`gl.toneMappingExposure`) + depth of field | a composer `R3FCanvas` mounts itself | the scene already owns an `<EffectComposer>` (17 of the 28 do), or the device is low-power (coarse pointer + ≤4 cores) |
| vignette + CSS colour grade | a DOM layer over the canvas | never — this is why `look` is never a complete no-op |

The four presets, as the numbers they actually apply (`components/three/scene-look.ts`):

| `look` | exposure | vignette | CSS filter | DoF `bokehScale` / `focusRatio` |
|---|---|---|---|---|
| `natural` | 1.0 | 0 | none | none |
| `cinematic` | 1.12 | 0.42 | `contrast(1.06) saturate(1.06)` | 2 / 0.55 |
| `noir` | 0.92 | 0.62 | `saturate(0.35) contrast(1.24)` | 2.4 / 0.45 |
| `dreamy` | 1.20 | 0.28 | `saturate(1.14) brightness(1.03)` | 3 / 0.72 |

Those numbers are also the calibration to judge a grade by: `contrast(1.06) saturate(1.06)` at
exposure 1.12 is a tasteful "cinematic", and anything much stronger reads as a filter. You set a
grade by passing `look` — the scene files themselves are frozen (§3 of the skill) and are not
where a grade is applied.

---

## 2. The installed effect inventory

The complete set exported by `@react-three/postprocessing@2.19.1`. **Every one below is
code-only and offline-safe unless the Offline column says otherwise.**

| Component | Key props | Cost | Offline |
|---|---|---|---|
| `Bloom` | `intensity` `luminanceThreshold` `luminanceSmoothing` `mipmapBlur` `radius` `levels` | medium | safe |
| `SelectiveBloom` | same, plus `selection` `lights` `selectionLayer` `inverted` `ignoreBackground` | medium+ | safe |
| `GodRays` | `sun` (a mesh ref) `samples` `density` `decay` `weight` `exposure` `blur` | high | safe |
| `DepthOfField` | `focusDistance` `focalLength` `focusRange` `bokehScale` `worldFocusDistance` `worldFocusRange` `resolutionScale` | high | safe |
| `Autofocus` | `target` `smoothTime` + DoF props | high | safe |
| `TiltShift` / `TiltShift2` | `blur` `taper` `offset` `rotation` `focusArea` `feather` | medium | safe |
| `N8AO` | `aoRadius` `distanceFalloff` `intensity` `quality` `aoSamples` `denoiseSamples` `color` `halfRes` | high | safe (bundled) |
| `SSAO` | `samples` `radius` `intensity` `luminanceInfluence` | high | safe |
| `Depth` | — (debug view) | low | safe |
| `ToneMapping` | `mode` (`ToneMappingMode`) `adaptive` `resolution` `whitePoint` `middleGrey` | low | safe |
| `HueSaturation` | `hue` (radians) `saturation` (−1..1) | very low | safe |
| `BrightnessContrast` | `brightness` `contrast` | very low | safe |
| `ColorAverage` / `ColorDepth` / `Sepia` | `blendFunction` / `bits` / `intensity` | very low | safe |
| `Vignette` | `offset` `darkness` `eskil` `technique` | very low | safe |
| `Noise` | `opacity` `premultiply` `blendFunction` | very low | safe |
| `ChromaticAberration` | `offset` (`Vector2`) `radialModulation` `modulationOffset` | low | safe |
| `Scanline` | `density` `opacity` | very low | safe |
| `DotScreen` | `angle` `scale` | very low | safe |
| `Pixelation` | `granularity` | very low | safe |
| `ASCII` | `characters` `fontSize` `cellSize` `color` | low | safe (draws its own atlas) |
| `Glitch` | `delay` `duration` `strength` `mode` `active` `ratio` | medium | safe |
| `ShockWave` | `position` `speed` `maxRadius` `waveSize` `amplitude` | low | safe |
| `Outline` | `selection` `edgeStrength` `visibleEdgeColor` `hiddenEdgeColor` `blur` `pulseSpeed` | medium | safe |
| `Grid` | `scale` `lineWidth` | very low | safe |
| `Ramp` | gradient overlay | very low | safe |
| `SMAA` / `FXAA` | — | low / very low | safe |
| `LUT` | `lut` (a 3D texture) | low | **needs a file — banned (SKILL.md §4)** |
| `Texture` | `map` / `url` | low | **needs a file — banned** |
| `Water` | `normalMap` | medium | **needs a file — banned** |
| `LensFlare` | textures + a light source | medium | **needs assets — banned** |
| `SSR` | reflection params | very high | avoid — cost, and it needs a normal pass |

The scenes that ship in the template use only `EffectComposer`, `Bloom`, `Vignette`,
`ChromaticAberration`, `ToneMapping` and `DepthOfField`. That is not a limit — it is the taste
level. Everything else on this list should answer a specific brief.

---

## 3. Ordering

Effects run **top to bottom** in JSX order. The order that reads as photographic:

1. **Ambient occlusion** (`N8AO` / `SSAO`) — it darkens the render before anything brightens it.
2. **Depth of field** — blur before you add glow, or the bloom smears into focus.
3. **Bloom / god rays** — light spilling out of the bright parts.
4. **Colour grade** (`HueSaturation`, `BrightnessContrast`, `Sepia`, `ColorAverage`).
5. **Lens artefacts** (`ChromaticAberration`, `Noise`, `Scanline`, `Vignette`) — these belong to
   the *lens*, so they sit over everything the lens saw.
6. **Tone mapping** (`ToneMapping`) — the HDR→display step, last.
7. **Anti-aliasing** (`SMAA` / `FXAA`) — after tone mapping, if `multisampling={0}`.

Grain before the vignette makes the corners grainier; grain after makes the grain uniform. Both
are defensible — uniform is the safer default.

---

## 4. Bloom, properly

`Bloom` is the single most over-used and most badly-tuned effect in generated 3D. The failure
mode is either *nothing glows* or *the whole page is a smear*.

```tsx
<Bloom mipmapBlur luminanceThreshold={0.9} luminanceSmoothing={0.25} intensity={0.8} radius={0.7} />
```

| Prop | What it does | Working band |
|---|---|---|
| `luminanceThreshold` | pixels dimmer than this do not bloom at all | `0.8`–`1.0` for "only the light sources"; `0.2`–`0.5` for a hazy, everything-glows dream look |
| `luminanceSmoothing` | softens the threshold edge so objects fade into blooming | `0.1`–`0.3`. At `0` objects pop in and out as they move |
| `intensity` | how much is added back | `0.5`–`1.5`. Above ~2 it stops reading as light |
| `mipmapBlur` | mip-chain blur instead of a fixed kernel — wider, softer, **cheaper**. Turn it on | boolean, on |
| `radius` | spread, with `mipmapBlur` | `0.4`–`0.9` |
| `levels` | mip levels | leave default |

**Nothing glows?** The object's emissive is not above the threshold. Fix it in the *material*,
not by dropping the threshold to `0.1`: `emissiveIntensity={2.5}` and `toneMapped={false}` — see
`references/materials-and-light.md` §5. Lowering the threshold instead blooms the whole scene,
which is the smear.

**Only *some* things should glow?** That is what `SelectiveBloom` is for — the WebGL answer to
the source material's MRT/emissive-target technique:

```tsx
import { EffectComposer, SelectiveBloom, Select, Selection } from '@react-three/postprocessing';

<Selection>
  <EffectComposer multisampling={4}>
    <SelectiveBloom selection={glowRefs} intensity={1.4} luminanceThreshold={0} mipmapBlur />
  </EffectComposer>

  <Select enabled>{/* only these meshes bloom */}<mesh …/></Select>
  <mesh …/>{/* this one never blooms, however bright it gets */}
</Selection>
```

With a selection, `luminanceThreshold={0}` is correct — the selection *is* the filter, so a white
surface next to the glowing object stays clean.

---

## 5. Depth of field

The strongest cinematic cue available, and the easiest to get wrong: too much and the subject
looks like a miniature.

```tsx
<DepthOfField focusDistance={0.02} focalLength={0.05} bokehScale={2.2} resolutionScale={0.5} />
```

- `focusDistance` and `focusRange` are **normalised 0–1 across the camera frustum**, not world
  units. If the subject sits at z=6 with `near=0.1, far=100`, the focus point is a small number.
  Prefer `worldFocusDistance` / `worldFocusRange` when you know the subject's distance in world
  units — far easier to reason about, and it is what `look` uses via its `focusRatio`.
- `bokehScale` is a taste knob, not a performance one — the kernel has a fixed sample count.
  `1.5`–`3` is the working band; `look` uses 2 / 2.4 / 3.
- `resolutionScale={0.5}` halves the DoF pass and is nearly invisible on a blurred image. **This**
  is the performance knob.
- Skip DoF entirely on a low-power device (`isLowPowerDevice()` in `components/three/webgl.ts`);
  that is exactly what the `look` grade already does.

---

## 6. Grain, vignette, aberration — the lens layer

```tsx
<Noise opacity={0.035} premultiply />                                  {/* 0.02–0.06 */}
<Vignette offset={0.3} darkness={0.5} />                               {/* darkness 0.3–0.7 */}
<ChromaticAberration offset={new THREE.Vector2(0.0008, 0.0008)} radialModulation modulationOffset={0.3} />
```

- `Noise` with `premultiply` multiplies the grain into the image instead of adding it, so dark
  areas stay dark. Almost always what you want.
- Chromatic aberration above ~`0.002` reads as a broken monitor. `radialModulation` keeps the
  centre clean and fringes only the edges, which is what a real lens does.
- A vignette drawn in post is stronger than the CSS one `look` applies; do not stack both at
  full strength.

---

## 7. Budget

| Chain | Verdict |
|---|---|
| nothing | always fine, and the right answer for most scenes |
| `Bloom` alone | the house default. 17 of 28 shipped scenes are this or close to it |
| `Bloom` + `Vignette` | fine |
| `Bloom` + `ChromaticAberration` + `Vignette` | the practical ceiling for a hero |
| anything + `DepthOfField` | only with `resolutionScale ≤ 0.5`, and not on a low-power device |
| anything + `N8AO`/`SSAO`/`SSR`/`GodRays` | one of these, alone, and only if the brief needs it |
| two `<EffectComposer>`s in one canvas | broken. Never |

Also drop `multisampling` to `4` before you drop anything else, and remember DPR is already
clamped to `[1, 2]` / `[1, 1.5]` by `R3FCanvas` (SKILL.md §3) — do not fight it.

---

## 8. What has no equivalent here

Techniques from WebGPU/TSL material that **cannot** be reproduced on this stack, and what to do
instead:

| Not available | Do this instead |
|---|---|
| MRT (`mrt()`, `setMRT`, per-target bloom) | `SelectiveBloom` with `<Selection>` / `<Select>` |
| Velocity-buffer motion blur | fake it in the scene: trail geometry, or a stretched additive quad |
| TRAA (temporal AA) | `SMAA`, or `multisampling` on the composer |
| SSGI, `denoise` | none. Bake the look into your materials and lights |
| `transition()` between two scenes | cross-fade two mounted scenes in the DOM, or scrub one scene with `progress` (SKILL.md §2) |
| Compute-shader effects | `references/shader-recipes.md` §4 |

---

## 9. Checklist

- Exactly one `<EffectComposer>` in the canvas?
- Two effects or fewer, and can you justify each one from the brief?
- If the scene owns a composer, is `<ToneMapping mode={ToneMappingMode.ACES_FILMIC} />` the last
  child, so it does not lose the canvas's ACES?
- `multisampling` at `4` or lower?
- If `Bloom` is present: is `luminanceThreshold` in the `0.8`–`1.0` band with the glowing
  material's `emissiveIntensity` above `1` — rather than the threshold dragged to the floor?
- If `DepthOfField` is present: `resolutionScale ≤ 0.5`, and disabled on a low-power device?
- Zero `LUT` / `Texture` / `Water` / `LensFlare` — those need files, and the sandbox is offline?
- Does the scene still look complete with the composer removed? Under
  `prefers-reduced-motion` and on the poster, it has to.
