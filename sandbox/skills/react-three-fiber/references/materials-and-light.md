# Materials and light — making a surface read as a real thing

> The craft manual behind `react-three-fiber/SKILL.md` §5. Every property, prop name and number
> here was checked against the pinned `three@0.170.0` / `@react-three/drei@9.122.0` in the
> template's own `node_modules`. Nothing here fetches anything.

The contract is in SKILL.md. This file answers the question SKILL.md deliberately does not:
**which numbers make a surface look like glass, brushed aluminium, car paint, satin or a
gemstone**, and how to light it with zero files.

Two constraints frame everything:

- **No images.** No HDRI, no matcap, no normal map, no roughness map, no colour texture. Every
  map slot on every material below is therefore off the table (§4 of SKILL.md). What is left is
  the *scalar* half of PBR — and the scalar half is where most of the look actually lives.
- **WebGL2 + GLSL.** `MeshStandardNodeMaterial`, `three/webgpu`, `three/tsl` and every
  `*Node` property do not work here (SKILL.md §7). Reach for `ShaderMaterial` instead —
  `references/shader-recipes.md`.

---

## 1. The material set you actually have

| Material | What it is for | Cost |
|---|---|---|
| `<meshBasicMaterial>` | unlit flat colour — UI-ish planes, glow shells, wireframes, anything that must not respond to light | free |
| `<meshStandardMaterial>` | the default PBR workhorse: `color` + `roughness` + `metalness` + `emissive` | low |
| `<meshPhysicalMaterial>` | Standard **plus** clearcoat, transmission, iridescence, sheen, anisotropy, dispersion, ior | medium; transmission is high |
| `<meshLambertMaterial>` / `<meshPhongMaterial>` | cheap non-PBR shading. Useful for tens of thousands of instances where PBR is wasted | very low |
| `<meshNormalMaterial>` | normals as colour. A debugging tool, and occasionally a look | free |
| `<meshToonMaterial>` | banded cel shading. Needs a gradient map for real control, so keep it to the default two-tone | low |
| `<pointsMaterial>` | sprites for `<points>`. Fine for a few thousand; write a `ShaderMaterial` past that | low |
| drei `<MeshTransmissionMaterial>` | proper thick glass — refraction, chromatic aberration, roughness blur. Far better looking than `transmission` on physical | **high** (renders the scene to an FBO) |
| drei `<MeshReflectorMaterial>` | mirror / wet floor. Real planar reflection with blur | medium–high |
| drei `<MeshRefractionMaterial>` | cut gemstones, real internal bounces. **Requires an `envMap`** — build one with `<CubeCamera>` | high |
| drei `<MeshDistortMaterial>` / `<MeshWobbleMaterial>` | animated organic surface distortion on top of Standard | low |
| `THREE.ShaderMaterial` | anything else. 27 of the 28 shipped scenes use one | you decide |

> [!warning]
> `<MeshTransmissionMaterial>`, `<MeshReflectorMaterial>` and `<MeshRefractionMaterial>` each
> render the scene an extra time. **One of them per canvas.** Two mirror floors, or a mirror
> floor plus thick glass, is the reliable way to make a hero drop below 30 fps on a laptop.

---

## 2. The parameter map

### `meshStandardMaterial` — four numbers do 90% of the work

| Prop | Range | What it actually controls |
|---|---|---|
| `color` | any CSS colour | the **albedo**. On a metal (`metalness: 1`) this tints the *reflection*; on a dielectric it is the diffuse colour |
| `roughness` | `0`–`1` | how wide the highlight spreads. `0` = mirror, `0.15` = polished, `0.35` = satin, `0.6` = matte plastic, `1` = chalk |
| `metalness` | `0`–`1` | **binary in reality.** Use `0` or `1`. Values in between exist only for blend maps you do not have, and read as dirty plastic |
| `emissive` + `emissiveIntensity` | colour, `0`–∞ | self-illumination. Unaffected by lights. Drive `emissiveIntensity` above `1` to feed a `<Bloom>` pass |
| `envMapIntensity` | `0`–∞ | how strongly the `<Environment>` reflects in this surface. The cheapest "make it look expensive" knob there is |
| `flatShading` | bool | faceted, low-poly look. Also removes the need for a smooth normal budget |
| `side` | `FrontSide` \| `BackSide` \| `DoubleSide` | `BackSide` on an outer shell is how you build an atmosphere / glow hull |
| `transparent` + `opacity` | bool, `0`–`1` | alpha blending. **Order-dependent** — pair with `depthWrite={false}` for additive layers |
| `blending` | `NormalBlending` \| `AdditiveBlending` | additive + `depthWrite={false}` is the recipe for every glow, plume, aurora and particle field |
| `toneMapped` | bool | set `false` on a UI-ish or neon surface whose colour must survive ACES exactly |

### `meshPhysicalMaterial` — the extras, all verified present in `three@0.170.0`

| Prop | Range | Use it for |
|---|---|---|
| `clearcoat` / `clearcoatRoughness` | `0`–`1` | a second lacquer layer over the base. Car paint, piano black, nail polish, coated plastic |
| `transmission` | `0`–`1` | see-through refractive solid. **Leave `transparent` false** — transmission renders in its own pass and `transparent` breaks it |
| `thickness` | world units | how far light travels inside a transmissive solid. Drives how much it bends and absorbs |
| `attenuationColor` / `attenuationDistance` | colour, units | Beer–Lambert tint: the colour a thick part of the glass goes. This — not `color` — is what makes coloured glass read as glass |
| `ior` | `1.0`–`2.333` | index of refraction. Air `1.0`, water `1.33`, glass `1.5`, sapphire `1.77`, diamond `2.42` (clamps at `2.333`) |
| `dispersion` | `0`–`~5` | splits refraction into rainbow fringes. Only meaningful with `transmission > 0`. `0.05`–`0.3` is tasteful; higher is a prism |
| `iridescence` / `iridescenceIOR` / `iridescenceThicknessRange` | `0`–`1`, `1`–`2.333`, `[nm, nm]` | thin-film interference — soap bubbles, oil slicks, anodised titanium, beetle shells |
| `sheen` / `sheenColor` / `sheenRoughness` | `0`–`1`, colour, `0`–`1` | retroreflective fuzz at grazing angles. Velvet, satin, suede, brushed felt |
| `anisotropy` / `anisotropyRotation` | `0`–`1`, radians | stretches the highlight along one axis. Brushed metal, hair, vinyl, machined aluminium |
| `specularIntensity` / `specularColor` | `0`–`1`, colour | how reflective the *dielectric* half is. Lower it to kill plastic shine on cloth or paper |
| `reflectivity` | `0`–`1` | a friendlier alias over `ior` for dielectrics |

---

## 3. Recipes — start here, then taste

Every one of these is lit by a `<Environment>` + `<Lightformer>` rig (§4). Materials look flat
without one no matter how good the numbers are.

```tsx
// Polished metal — a machined chassis, a kettlebell, a rocket airframe.
<meshStandardMaterial color="#b8bcc4" metalness={1} roughness={0.18} envMapIntensity={1.4} />

// Brushed / machined aluminium — the highlight smears along the grain.
<meshPhysicalMaterial color="#c9ced6" metalness={1} roughness={0.34}
  anisotropy={0.8} anisotropyRotation={Math.PI / 2} envMapIntensity={1.2} />

// Car paint / piano black / anodised case — deep base under a hard lacquer.
<meshPhysicalMaterial color="#12141a" metalness={0.2} roughness={0.55}
  clearcoat={1} clearcoatRoughness={0.06} envMapIntensity={1.1} />

// Matte injection-moulded plastic — deliberately boring, which is the point.
<meshStandardMaterial color="#e8e6e1" metalness={0} roughness={0.72} />

// Glazed ceramic — a plate, a tile, a vase.
<meshPhysicalMaterial color="#f3efe7" metalness={0} roughness={0.14}
  clearcoat={0.6} clearcoatRoughness={0.2} specularIntensity={0.9} />

// Thick coloured glass, the CHEAP way (no extra scene render).
<meshPhysicalMaterial color="#ffffff" transmission={1} thickness={1.2} roughness={0.05}
  ior={1.5} attenuationColor="#3fa2ff" attenuationDistance={1.6} metalness={0} />

// Thick glass, the GOOD way — one per canvas. (GlassBlob's actual numbers.)
<MeshTransmissionMaterial samples={6} resolution={192} thickness={1.15} roughness={0.06}
  ior={1.42} chromaticAberration={0.3} anisotropicBlur={0.4} distortion={0.35}
  distortionScale={0.4} temporalDistortion={0.16}
  attenuationDistance={2.6} attenuationColor="#7ab8ff" />

// Gemstone with dispersion — luxury, jewellery, a faceted logo form.
<meshPhysicalMaterial color="#ffffff" transmission={1} thickness={0.9} roughness={0}
  ior={2.1} dispersion={0.22} metalness={0} />
// …or, with a <CubeCamera> env map, the real thing:
<MeshRefractionMaterial envMap={cubeMap} bounces={3} ior={2.4}
  fresnel={0.9} aberrationStrength={0.02} toneMapped={false} />

// Satin / silk — sheen is what stops fabric reading as plastic.
<meshPhysicalMaterial color="#7d1b2e" metalness={0} roughness={0.42}
  sheen={1} sheenRoughness={0.28} sheenColor="#ff9fb0" specularIntensity={0.35} />

// Velvet — same idea, rougher, sheen fighting a dark base.
<meshPhysicalMaterial color="#1b1030" metalness={0} roughness={0.85}
  sheen={1} sheenRoughness={0.6} sheenColor="#9d7bff" />

// Soap bubble / oil slick / anodised titanium.
<meshPhysicalMaterial color="#0a0a0f" metalness={0.9} roughness={0.1}
  iridescence={1} iridescenceIOR={1.35} iridescenceThicknessRange={[120, 520]} />

// A glowing core that feeds <Bloom>. emissiveIntensity ABOVE 1 is what crosses the threshold.
<meshStandardMaterial color="#000000" emissive="#ff5a1f" emissiveIntensity={3} toneMapped={false} />

// A glow HULL around it: back faces only, additive, no depth write.
<meshBasicMaterial color="#ff5a1f" transparent opacity={0.35}
  side={THREE.BackSide} blending={THREE.AdditiveBlending} depthWrite={false} />
```

**The two mistakes that make a generated scene look generic:**

1. **`metalness={0.5}`.** Real surfaces are metal or they are not. Halfway is grey plastic.
2. **No `<Environment>`.** PBR is a reflection model. With nothing to reflect, a mirror-smooth
   metal renders as a flat silhouette and looks *worse* than matte plastic. Lighting first,
   material second.

---

## 4. Lighting rigs, with no files

### Light intensities are physical in `three@0.170.0`

`useLegacyLights` is gone. That changes what the numbers mean:

- `<ambientLight>` / `<hemisphereLight>` — a plain multiplier. `0.15`–`0.6` is the working band.
  Above that everything flattens out.
- `<directionalLight>` — parallel light, no distance falloff. `1`–`5` is the working band; the
  shipped scenes cluster on `1.4`–`3`.
- `<pointLight>` / `<spotLight>` — **candela, with `decay = 2` (inverse square)**. `intensity={1}`
  is invisible two units away. Real shipped values: `intensity={7} distance={6}` for a sweeping
  kicker, `intensity={16} distance={13}` for city windows, `intensity={26} distance={22}` for a
  room-scale glow. Always set `distance` — it bounds the light's reach, which is both an art
  control and a perf control.

### The three-point rig, in R3F

```tsx
<ambientLight intensity={0.35} />
<directionalLight position={[4, 6, 5]} intensity={2.4} color="#ffffff" />   {/* key */}
<directionalLight position={[-5, 2, -3]} intensity={0.9} color="#8ab4ff" /> {/* fill, cool */}
<directionalLight position={[0, 3, -6]} intensity={1.8} color="#ffd9a0" />  {/* rim, warm */}
```

Key : fill of roughly **3 : 1** is the difference between "lit" and "modelled". Give the fill a
different hue from the key — cool fill under a warm key is the single oldest trick in product
photography and it works instantly in a renderer.

### The procedural studio — this is what makes surfaces reflect

`<Environment>` with `<Lightformer>` **children** and **no `preset` / `files`** renders those
children into a cube render target and uses it as the scene's environment map. It is a
zero-fetch HDRI you built yourself, and it is why 20+ of the shipped scenes look expensive.

```tsx
<Environment resolution={256}>
  <Lightformer form="rect"   intensity={5}   color="#ffffff" scale={[9, 3, 1]} position={[0, 6, -7]} />
  <Lightformer form="rect"   intensity={3}   color="#4f7dff" scale={[4, 6, 1]} position={[-7, 1, 2]} />
  <Lightformer form="rect"   intensity={2.4} color="#ff6a3d" scale={[4, 6, 1]} position={[7, -1, 1]} />
  <Lightformer form="circle" intensity={4}   color="#ffffff" scale={4}         position={[2, -6, 3]} />
</Environment>
```

| Knob | Notes |
|---|---|
| `form` | `'rect'` (softbox — the default choice) · `'circle'` (round catchlight) · `'ring'` · `'plane'` · `'box'` |
| `scale` | **the shape of the highlight.** A tall narrow rect gives a long vertical streak down a cylinder; a big square gives a broad soft sheet. This matters more than intensity |
| `intensity` | `2`–`6` is the working band for a rect at these scales |
| `color` | two or three tinted lightformers is how brand colour reaches a *metal*, which has no diffuse colour of its own |
| `target` | point the formers at the subject instead of leaving them axis-aligned |
| `<Environment resolution>` | `256` is the house value. `128` is fine for a rough scene, `512` only if a mirror surface shows the seams |
| `<Environment frames>` | leave it alone for static lightformers; set `frames={Infinity}` only if a lightformer moves and its reflection must follow |

**Brand colour into a metal scene**: `params.primary` on a metal surface does almost nothing —
tint the *lightformers* with it instead. `scene-params-three.tsx`'s `createSwatchFactory()` is
how the shipped scenes derive a palette from `params.primary` / `params.accent`; use it rather
than hard-coding a hex.

### Shadows — pick exactly one strategy

| Strategy | Look | Cost | When |
|---|---|---|---|
| drei `<ContactShadows>` | a soft blurred pool under the subject | low | **the default.** Grounds an object instantly, no shadow maps, no light setup |
| `<mesh castShadow receiveShadow>` + `shadows` on the canvas | real directional shadows with direction and shape | medium | a scene where the shadow's *shape* is part of the composition |
| drei `<AccumulativeShadows>` + `<RandomizedLight>` | photographic soft shadows | high (many frames) | a still hero on a `demand` canvas only |
| drei `<SoftShadows>` | PCSS on real shadow maps | high | rarely worth it here |

```tsx
<ContactShadows position={[0, -1.2, 0]} opacity={0.55} scale={12} blur={2.6} far={4} resolution={512} frames={1} />
```

`frames={1}` renders the shadow once — correct for anything that is not moving vertically, and
it takes the cost to zero after the first frame.

> [!warning]
> `shadows` on the canvas **plus** `<AccumulativeShadows>` **plus** a big `<EffectComposer>` is
> the documented way to kill a mid-range GPU (SKILL.md §6). One shadow strategy.

### Reflections with zero files

- **`<CubeCamera>`** renders the live scene into a cube map you can hand to any material's
  `envMap` or to `<MeshRefractionMaterial>`. `EnergySphere` and `RefractionGems` build a small
  equirectangular `DataTexture` in code, bind it as the background *only while the probe
  renders*, and use the result. Copy that pattern.
- **`<MeshReflectorMaterial>`** on a ground plane gives a real planar reflection.
  `mirror={0.6} blur={[300, 100]} mixBlur={1} mixStrength={2} resolution={512}` is a good wet-floor
  start; drop `resolution` to `256` before you drop anything else.

---

## 5. Exposure, tone mapping and colour

The canvas is already ACES: R3F v8 defaults `gl.toneMapping = ACESFilmicToneMapping` and
`outputColorSpace = SRGBColorSpace`, and `R3FCanvas` does not override either.

| Lever | Where |
|---|---|
| `toneMappingExposure` | what `params.look` sets — `natural` 1.0, `cinematic` 1.12, `noir` 0.92, `dreamy` 1.2 |
| ACES inside a composer | a mounted `<EffectComposer>` forces `NoToneMapping` on the renderer. A composer-owning scene that wants ACES must add `<ToneMapping mode={ToneMappingMode.ACES_FILMIC} />` as the **last** effect |
| `toneMapped={false}` on a material | opts one surface out — the right call for a neon sign, a UI panel or an emissive core whose hue must survive exactly |
| `<Canvas flat>` / `<Canvas linear>` | disable tone mapping / sRGB output entirely. **Do not** — the shipped look assumes both are on |

**Emissive and bloom are one system.** `<Bloom luminanceThreshold={t}>` only lifts pixels
brighter than `t` *after* tone mapping. So an emissive that should glow needs
`emissiveIntensity` above `1` (2–4 is the usual band) and `toneMapped={false}` if you want it
predictable. An emissive at `1` under ACES lands around 0.8 and never crosses a `0.9` threshold —
that is the usual reason a "glowing" object does not glow. More in
`references/postprocessing-and-grade.md`.

---

## 6. Cost, roughly

| Thing | Relative cost | Note |
|---|---|---|
| `meshBasicMaterial` / `meshLambertMaterial` | ~0 | use for the tens-of-thousands case |
| `meshStandardMaterial` | 1× | the baseline |
| `meshPhysicalMaterial` (clearcoat / sheen / iridescence) | 1.5–2× | each feature adds shader branches |
| `meshPhysicalMaterial` with `transmission` | **+1 scene render** | budget it like a second canvas |
| `<MeshTransmissionMaterial>` | +1 scene render at `resolution`, ×`samples` | `samples={4}`–`6`, `resolution={192}`–`256` |
| `<MeshReflectorMaterial>` | +1 scene render at `resolution` | `blur` costs on top |
| `<Environment>` with lightformers | one cube render at mount | ~free afterwards with static formers |
| `<ContactShadows frames={1}>` | one render at mount | ~free afterwards |
| real shadow maps | +1 depth render **per shadow-casting light per frame** | one caster, always |

---

## 7. Checklist

- Is there an `<Environment>` with `<Lightformer>` children, or real lights? A PBR material with
  nothing to reflect always looks worse than the same object in flat colour.
- Is `metalness` exactly `0` or exactly `1`?
- Does the key light have a different hue from the fill, at roughly 3:1?
- Do point and spot lights have an `intensity` in the right order of magnitude (5–30) **and** a
  `distance`?
- Is there at most ONE of `<MeshTransmissionMaterial>` / `<MeshReflectorMaterial>` /
  `<MeshRefractionMaterial>` / `transmission > 0` in the canvas?
- Does anything meant to glow have `emissiveIntensity > 1`?
- Is `transparent` left **false** on a `transmission` material?
- One shadow strategy, and `frames={1}` wherever the subject does not move vertically?
- Zero `map` / `normalMap` / `roughnessMap` / `envMap` props pointing at a file (§4 of SKILL.md)?
- Every material and geometry created imperatively is `useMemo`'d and disposed on unmount?
