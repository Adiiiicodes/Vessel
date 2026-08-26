# Shader recipes — GLSL craft for the pinned stack

> The craft manual behind `react-three-fiber/SKILL.md` §5 and §6. Everything here is **GLSL 1.00
> in a `THREE.ShaderMaterial`**, which is what `three@0.170.0` + `@react-three/fiber@8.18.0`
> compile. 27 of the 28 shipped scenes are built this way — read one next to this file.

Reach for a shader when the effect is **per-pixel or per-vertex and continuous**: a flowing
gradient, a fresnel rim, a dissolve, a displaced surface, a field of 20 000 particles. Do *not*
reach for one when a `<meshPhysicalMaterial>` with the right numbers would do it
(`references/materials-and-light.md`) — a hand-written shader loses lighting, shadows and the
environment map, and getting those back costs more than it saves.

---

## 1. The house pattern

Copy this shape exactly. It is what every shipped scene does, and every line is load-bearing.

```tsx
'use client';
import * as React from 'react';
import * as THREE from 'three';
import { useFrame } from '@react-three/fiber';

const VERTEX_SHADER = /* glsl */ `
  varying vec2 vUv;
  varying vec3 vNormalW;
  varying vec3 vPositionW;

  void main() {
    vUv = uv;
    vNormalW = normalize(mat3(modelMatrix) * normal);
    vec4 world = modelMatrix * vec4(position, 1.0);
    vPositionW = world.xyz;
    gl_Position = projectionMatrix * viewMatrix * world;
  }
`;

const FRAGMENT_SHADER = /* glsl */ `
  uniform float uTime;
  uniform float uProgress;
  uniform vec3  uColorA;
  uniform vec3  uColorB;

  varying vec2 vUv;

  void main() {
    float t = sin(vUv.x * 6.2831 + uTime) * 0.5 + 0.5;
    vec3 color = mix(uColorA, uColorB, t);

    gl_FragColor = vec4(color, 1.0);

    // MANDATORY on a raw ShaderMaterial. Without these two the surface renders
    // in the wrong colour space and ignores the canvas tone mapping, so it will
    // not match any built-in material next to it.
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

function Surface({ progress }: { progress: number }) {
  // Uniforms live in a ref-like memo: created ONCE, mutated in useFrame.
  const uniforms = React.useMemo(
    () => ({
      uTime: { value: 0 },
      uProgress: { value: 0 },
      uColorA: { value: new THREE.Color('#4f7dff') },
      uColorB: { value: new THREE.Color('#ff6a3d') },
    }),
    [],
  );

  const material = React.useMemo(
    () =>
      new THREE.ShaderMaterial({
        uniforms,
        vertexShader: VERTEX_SHADER,
        fragmentShader: FRAGMENT_SHADER,
      }),
    [uniforms],
  );

  // You created it imperatively, so you dispose it.
  React.useEffect(() => () => material.dispose(), [material]);

  useFrame((_, delta) => {
    uniforms.uTime.value += delta;      // never setState here
    uniforms.uProgress.value = progress;
  });

  return (
    <mesh material={material}>
      <planeGeometry args={[2, 2]} />
    </mesh>
  );
}
```

### The four rules

1. **`#include <tonemapping_fragment>` and `#include <colorspace_fragment>`** as the last two
   lines of `main()`. three does not add them to a custom `ShaderMaterial` for you. Miss them and
   the surface reads washed out or over-saturated beside every other material in the scene.
2. **Uniform objects are created once and mutated.** Rebuilding the `uniforms` object on a
   render recompiles the program. Put it in `useMemo(…, [])` and touch only `.value`.
3. **Never `setState` in `useFrame`** (SKILL.md §6). Mutate `.value`.
4. **`/* glsl */` before the template literal.** It is what gives you syntax highlighting and it
   is the house convention; keep it.

### The drei `shaderMaterial()` variant

Terser for a simple material, but it needs a TS declaration to typecheck under `strict`:

```tsx
import { shaderMaterial } from '@react-three/drei';
import { extend } from '@react-three/fiber';

const RibbonMaterial = shaderMaterial(
  { uTime: 0, uColor: new THREE.Color('#4f7dff') },
  VERTEX_SHADER,
  FRAGMENT_SHADER,
);
extend({ RibbonMaterial });

declare global {
  namespace JSX {
    interface IntrinsicElements {
      ribbonMaterial: JSX.IntrinsicElements['shaderMaterial'] & {
        uTime?: number;
        uColor?: THREE.ColorRepresentation;
      };
    }
  }
}

// <mesh><planeGeometry /><ribbonMaterial ref={ref} uColor="#4f7dff" /></mesh>
```

### Patching a built-in material instead

When you want PBR lighting, shadows and the environment map **and** a bit of custom vertex
motion, do not write a whole material — patch the standard one:

```tsx
const material = React.useMemo(() => {
  const m = new THREE.MeshStandardMaterial({ color: '#c9ced6', roughness: 0.3, metalness: 1 });
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = uniforms.uTime;                    // share the same uniform object
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n uniform float uTime;`)
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
         transformed.y += sin(transformed.x * 3.0 + uTime) * 0.12;`,
      );
  };
  return m;
}, [uniforms]);
```

`transformed` is the vertex position three expects you to modify; `#include <begin_vertex>` is
where it is declared. Changing `onBeforeCompile` after first compile requires
`material.needsUpdate = true`.

---

## 2. The GLSL toolkit

Paste these above `main()`. They are deterministic — no `Math.random()`, so SSR, hydration and
every rebuild agree (SKILL.md §6).

```glsl
// ---- hashes -------------------------------------------------------------
float hash11(float p) {
  p = fract(p * 0.1031);
  p *= p + 33.33;
  return fract(p * (p + p));
}
float hash21(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

// ---- 2D value noise + fBm ----------------------------------------------
float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);          // smoothstep
  return mix(
    mix(hash21(i + vec2(0.0, 0.0)), hash21(i + vec2(1.0, 0.0)), u.x),
    mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}
float fbm(vec2 p) {
  float sum = 0.0, amp = 0.5;
  for (int i = 0; i < 5; i++) {              // constant bounds only in GLSL 1.00
    sum += noise(p) * amp;
    p = p * 2.02 + 17.3;                     // irrational-ish, avoids axis banding
    amp *= 0.5;
  }
  return sum;
}

// ---- shaping ------------------------------------------------------------
float remap(float v, float a, float b, float c, float d) {
  return c + (v - a) * (d - c) / (b - a);
}
float pulse(float t, float centre, float width) {                // a soft band
  return smoothstep(centre - width, centre, t) - smoothstep(centre, centre + width, t);
}
float tri(float t)  { return abs(fract(t) * 2.0 - 1.0); }        // triangle 0..1
float saw(float t)  { return fract(t); }                          // sawtooth 0..1
float sq(float t)   { return step(0.5, fract(t)); }               // square 0 or 1
float osc(float t)  { return sin(t * 6.2831853) * 0.5 + 0.5; }    // sine 0..1
```

**Domain warping** is what turns flat fBm into liquid, expensive-looking flow — call the noise
with a position that is itself offset by noise:

```glsl
vec2 q = vec2(fbm(p + uTime * 0.06), fbm(p + vec2(5.2, 1.3)));
vec2 r = vec2(fbm(p + 4.0 * q + vec2(1.7, 9.2)), fbm(p + 4.0 * q + vec2(8.3, 2.8)));
float field = fbm(p + 4.0 * r);
```

For a proper simplex noise, **copy the Ashima/Gustavson `snoise` already inlined in
`components/three/scenes/ShaderGradient.tsx`** rather than writing one from memory.

---

## 3. Recipes

### Fresnel rim — the single highest-value effect per line of code

```glsl
// needs vNormalW and vPositionW from the vertex shader above
vec3  viewDir = normalize(cameraPosition - vPositionW);
float fres    = pow(1.0 - clamp(dot(normalize(vNormalW), viewDir), 0.0, 1.0), 3.0);
vec3  color   = base + uRimColor * fres * uRimStrength;
```

`cameraPosition` is a built-in uniform three provides — do not declare it. Power 2 is a broad
sheen, 3–5 is a tight edge light. This is the whole trick behind glowing orbs, energy shells,
holograms and "sci-fi" surfaces.

### Atmosphere / glow hull

A second, slightly larger sphere, back faces only, additive, driven by the same fresnel:

```tsx
<mesh scale={1.15}>
  <sphereGeometry args={[1, 48, 48]} />
  <shaderMaterial
    /* fragment: gl_FragColor = vec4(uGlow, fres * uStrength); */
    transparent
    depthWrite={false}
    side={THREE.BackSide}
    blending={THREE.AdditiveBlending}
  />
</mesh>
```

`side={THREE.BackSide}` is what makes the shell surround the object instead of hiding it.

### Dissolve with a burning edge

```glsl
float n = fbm(vUv * 8.0);
if (n < uThreshold) discard;                                   // eat the surface away
float edge = 1.0 - smoothstep(uThreshold, uThreshold + 0.06, n);
vec3 color = mix(uBaseColor, uEdgeColor * 3.0, edge);          // >1 so <Bloom> catches it
```

Animate `uThreshold` from `0` to `1`. `discard` is expensive on mobile GPUs — fine for one hero
object, wrong for a field of thousands.

### Vertex displacement (waves, breathing, terrain)

```glsl
// vertex shader
float wave = sin(position.x * uFreq + uTime * uSpeed) * cos(position.z * uFreq * 0.7 - uTime * 0.4);
vec3  displaced = position + normal * wave * uAmp;
gl_Position = projectionMatrix * modelViewMatrix * vec4(displaced, 1.0);
```

The displaced surface now has **wrong normals**, so it lights flat. Two fixes: recompute the
normal from two nearby samples of the same displacement function, or accept it and use
`flatShading` / an unlit look. `WireframeTerrain` takes the second route on purpose.

### Triplanar colour — procedural surface with no UVs and no seams

```glsl
vec3 blend = normalize(abs(vNormalW));
blend = blend / (blend.x + blend.y + blend.z);
float cx = fbm(vPositionW.yz * uScale);
float cy = fbm(vPositionW.xz * uScale);
float cz = fbm(vPositionW.xy * uScale);
float pattern = cx * blend.x + cy * blend.y + cz * blend.z;
```

The right answer for any procedurally generated geometry (extrusions, CSG-ish shapes, marching
forms) where UVs are meaningless.

### Day/night terminator — a lit sphere with no textures

The best idea in the source material, and it works with zero files if the "land" is procedural:

```glsl
float sunDot   = dot(normalize(vNormalW), normalize(uSunDirection));   // -1..1
float daylight = smoothstep(-0.12, 0.22, sunDot);                      // soft terminator
float land     = step(0.55, fbm(vUv * 5.0));                           // procedural continents

vec3 dayColor   = mix(uOcean, uLand, land);
vec3 nightColor = uNight + uCityLights * land * pow(1.0 - daylight, 2.0);
vec3 color      = mix(nightColor, dayColor, daylight);

// warm twilight band exactly at the terminator
color += uTwilight * pulse(sunDot, 0.0, 0.18);
```

The `pulse()` band at the terminator is what sells it. Same structure works for a moon, a
planet, a lit sphere logo, or any "one light source, hard shadow line" subject.

### Screen-space vignette / grain inside a scene shader

Cheaper than a whole `<EffectComposer>` when only one surface needs it:

```glsl
float vig   = 1.0 - smoothstep(0.35, 0.95, length(vUv - 0.5) * 1.4);
float grain = (hash21(vUv * uResolution + uTime) - 0.5) * uGrain;
color = color * vig + grain;
```

### Scanlines / CRT

```glsl
float scan = 0.92 + 0.08 * sin(vUv.y * uResolution.y * 1.5);
color *= scan;
color.r = texture2D(uMap, vUv + vec2(0.0015, 0.0)).r;   // only if you already have a map
```

For a full-screen version use `<Scanline>` / `<DotScreen>` / `<Pixelation>` from
`@react-three/postprocessing` instead — see `references/postprocessing-and-grade.md`.

---

## 4. Particles and instancing

**There are no compute shaders here.** WebGL2 has none, and `three/webgpu`'s `instancedArray()` /
`.compute()` do not exist on this stack (SKILL.md §7). Three routes remain, in order of
preference:

### Route A — static attributes, animated in the vertex shader (the house route)

Tens of thousands of particles at zero JS cost per frame. `ParticleGalaxy` and `CursorField` both
do this. Build every per-particle constant once in `useMemo`, ship it as an attribute, and let
the vertex shader turn `uTime` into motion.

```tsx
const { positions, seeds } = React.useMemo(() => {
  const rng = makeRng(1337);                    // seeded — SKILL.md §6
  const positions = new Float32Array(COUNT * 3);
  const seeds = new Float32Array(COUNT);
  for (let i = 0; i < COUNT; i++) {
    const r = 1.5 + rng() * 6;
    const a = rng() * Math.PI * 2;
    positions[i * 3] = Math.cos(a) * r;
    positions[i * 3 + 1] = (rng() - 0.5) * 0.6;
    positions[i * 3 + 2] = Math.sin(a) * r;
    seeds[i] = rng();
  }
  return { positions, seeds };
}, []);

<points>
  <bufferGeometry>
    <bufferAttribute attach="attributes-position" args={[positions, 3]} />
    <bufferAttribute attach="attributes-aSeed" args={[seeds, 1]} />
  </bufferGeometry>
  <primitive object={material} attach="material" />
</points>
```

```glsl
// vertex
attribute float aSeed;
varying float vFade;

void main() {
  float life = fract(uTime * uRate + aSeed);           // 0..1, wraps = respawn, free
  vFade = 1.0 - life;                                   // fade out over the lifetime
  vec3 p = position + vec3(0.0, life * uRise, 0.0);
  p.xz += vec2(sin(aSeed * 40.0 + uTime), cos(aSeed * 31.0 + uTime)) * uDrift;

  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  gl_PointSize = uSize * (300.0 / -mv.z);               // perspective size attenuation
  gl_Position = projectionMatrix * mv;
}
```

```glsl
// fragment — a round soft dot with no texture
float d = length(gl_PointCoord - 0.5);
float mask = smoothstep(0.5, 0.05, d);
if (mask <= 0.001) discard;
gl_FragColor = vec4(uColor, mask * vFade);
```

Material: `transparent`, `depthWrite={false}`, `blending={THREE.AdditiveBlending}`. Additive
without `depthWrite={false}` produces the classic square-black-holes artefact.

**Pointer interaction** without any physics: pass the pointer as a uniform and push in the
vertex shader.

```glsl
vec3  toPointer = p - uPointer;
float force     = uForce / (1.0 + dot(toPointer, toPointer) * 6.0);   // smooth inverse-square-ish
p += normalize(toPointer) * force;
```

Update `uPointer` from `useFrame((state) => …state.pointer…)` and call `invalidate()` if the
canvas is on `demand`.

### Route B — `InstancedMesh` for hundreds of real solids

One draw call, real geometry, real lighting. drei's `<Instances>` / `<Instance>` is the ergonomic
form; the imperative form is `mesh.setMatrixAt(i, matrix)` + `instanceMatrix.needsUpdate = true`
in `useFrame`. Per-instance colour: `<instancedMesh>` supports `setColorAt` / `instanceColor`.
Budget: **hundreds**, not tens of thousands — the JS matrix loop is the cost.

### Route C — GPGPU ping-pong (`GPUComputationRenderer` from `three-stdlib`)

It **is** installed and it is the only way to run true iterative per-particle physics (flocking,
fluid, N-body) on this stack: state lives in float textures, a fragment shader advances it, and
two render targets swap each frame. It is also two extra full-screen passes per variable per
frame plus a float-texture support check. **Do not reach for it on a marketing page.** Route A
covers everything a hero scene needs; Route C is for a genuine simulation the brief asked for.

---

## 5. TSL → this stack

Model training data is full of `three/webgpu` + `three/tsl` node-material code. It does not run
here (SKILL.md §7). The knowledge still transfers — translate it:

| TSL / WebGPU | Here |
|---|---|
| `import * as THREE from 'three/webgpu'` | `import * as THREE from 'three'` |
| `MeshStandardNodeMaterial` | `THREE.MeshStandardMaterial`, or `ShaderMaterial` if you need full control |
| `material.colorNode = …` | `material.color` + `onBeforeCompile`, or a `ShaderMaterial` |
| `material.positionNode = positionLocal.add(…)` | displace `transformed` in the vertex shader (§1, patching) |
| `material.emissiveNode = …` | `emissive` + `emissiveIntensity`, or write it in the fragment shader |
| `uniform(x)` / `.value` | `uniforms: { uX: { value: x } }`, mutated in `useFrame` |
| `time`, `deltaTime` | a `uTime` uniform you advance yourself, or `state.clock.elapsedTime` |
| `oscSine/oscTriangle/oscSawtooth/oscSquare` | `osc()` / `tri()` / `saw()` / `sq()` in §2 |
| `Fn(([a, b]) => …)` | a plain GLSL `float myFn(float a, float b) { … }` |
| `If(...).ElseIf(...).Else(...)` / `select(c, a, b)` | GLSL `if/else`, or `mix(a, b, step(…))` — branchless is faster |
| `Loop(n, ({ i }) => …)` | `for (int i = 0; i < N; i++)` with a **constant** bound |
| `.toVar()` / `.assign()` | ordinary GLSL locals and `=` |
| `Discard()` | `discard;` |
| `positionLocal` / `positionWorld` / `normalWorld` | `position` / a `vPositionW` varying / a `vNormalW` varying |
| `cameraPosition` | `cameraPosition` (three provides it — identical name) |
| `uv()` | `uv` in the vertex shader, passed through as `varying vec2 vUv` |
| `screenUV` | `gl_FragCoord.xy / uResolution` |
| `hash()`, `mix`, `smoothstep`, `clamp`, `remap` | `hash21()` (§2), and GLSL's own `mix`/`smoothstep`/`clamp` |
| `instancedArray()` + `.compute()` | Route A above, or `GPUComputationRenderer` (Route C) |
| `pass(scene, camera)` + `renderPipeline.outputNode` | `<EffectComposer>` + effect components |
| `bloom()`, `dof()`, `fxaa()`, `film()`, `sepia()`, `saturation()`, `hue()` | `<Bloom>`, `<DepthOfField>`, `<FXAA>`, `<Noise>`, `<Sepia>`, `<HueSaturation>` |
| `wgslFn()` / any WGSL | not available. Write GLSL |

---

## 6. Pitfalls that cost a whole scene

| Symptom | Cause |
|---|---|
| Surface looks washed out or too dark next to other materials | missing `#include <tonemapping_fragment>` + `#include <colorspace_fragment>` |
| The whole mesh vanishes | one `NaN` in a position attribute or a uniform. Guard every `divide`, `normalize` of a possibly-zero vector, `pow` of a negative, and `sqrt` of a negative |
| Shader recompiles every frame, page stutters | the `uniforms` object or the material is being rebuilt on render — memoise it |
| `for` loop fails to compile | GLSL 1.00 needs a **constant** loop bound. `for (int i = 0; i < uCount; i++)` is illegal; use a constant and `break` |
| Works on desktop, banded/broken on phone | default `mediump` precision in fragment shaders. Keep values near 1.0, or declare `precision highp float;` and accept the cost |
| Additive particles show black boxes | missing `depthWrite={false}` |
| Scene freezes on frame one inside a `<Scene3DStory>` | missing `useInvalidateOnProgress(progress)` — SKILL.md §2 |
| Composition changes on every rebuild | `Math.random()` / `Date.now()` during render. Use a seeded PRNG — SKILL.md §6 |
| Memory climbs on route change | an imperatively created `ShaderMaterial` / geometry / `DataTexture` never disposed |

Also: `varying`s are a scarce resource (8 `vec4`s is the guaranteed floor). Pack. And there is no
`#version 300 es` here unless you explicitly set `glslVersion: THREE.GLSL3` on the material —
none of the shipped scenes do, so write GLSL 1.00 (`varying`, `attribute`, `texture2D`,
`gl_FragColor`) and stay consistent with them.
