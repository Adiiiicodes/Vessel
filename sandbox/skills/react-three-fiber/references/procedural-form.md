# Procedural form — building an object, not a blob

Read this when you are **authoring** `components/three/CustomScene.tsx` (or any bespoke scene)
for the current brief. SKILL.md says which entry point and which params; this
says how the geometry gets good.

Keep StudioStage's implementation and lifecycle helpers intact. Tune its props and choose
materials for this subject; premiumMaterials is a convenience, not a required finish palette.
Geometry and material decisions belong to the authored scene.

The pass order is fixed. Do not skip forward: a mass missing at blockout is never recovered by
detail later, and every hour spent detailing a wrong silhouette is thrown away.

| Pass | You produce | Done when |
|---|---|---|
| 0 — inventory | the `Object:` line, the sub-assembly manifest, the bounding box, the small-feature list (§3) | every defining mass and visible detail has a planned implementation |
| 1 — blockout | every silhouette-defining mass, in boxes/cylinders/spheres only | a stranger names the object from the blockout alone |
| 2 — structure | the right primitive per part (§2), real proportions, seams closed | nothing abuts; nothing is a slab (§2.4) |
| 3 — detail | the tiered small features (§3) | every feature in the list exists as geometry |
| 4 — review | the recount and §4/§5 | planned defining features are present, no §4 diagnostic failing |

---

## 1. Blockout first

The blockout contains **every silhouette-defining mass** — every part that changes the outline
seen from the front, the side or three-quarters. Nothing else: no bevels, no fasteners, no
grooves, no material thought.

- Work at the real bounding box (world units, wide × tall × deep, standing on `y = 0`), and place
  masses by their measured share of it, not by eye against each other.
- A mirrored pair is ONE geometry mapped over `[-1, 1]`, never a copy-pasted block.
- Preserve matching dimensions for repeated manufactured parts; use irregularity only when the subject calls for it.
- Stop and look from three-quarters before continuing. The straight-on view hides everything
  that goes wrong later (§2.4).

**The test:** if the silhouette does not read as the object in grey boxes, no amount of §2 or
§3 work will rescue it. Go back and add the mass you left out.

---

## 2. Geometry by part

An object built only from cylinders, spheres and tori looks like one. That choice is most of
the distance between 4/10 and 8/10 fidelity.

| Geometry | The parts it serves |
|---|---|
| `boxGeometry` / `RoundedBoxGeometry` (three-stdlib) | panels, plinths, chassis, machinery, furniture, blockout masses. The rounded one for anything moulded — a sharp box reads as a die |
| `sphereGeometry` (scale it to an ellipsoid) | knobs, organic joints, domes, stones, heads, berries |
| `cylinderGeometry` / `coneGeometry` / `capsuleGeometry` | trunks, pipes, posts, handles, hinges, pads, grips, limbs, bottles, nozzles |
| `torusGeometry` | rings, tyres, coils, trim, gaskets, loops, halos |
| `THREE.ExtrudeGeometry` **with a bevel** | brackets, yokes, plates, keys, logos, leaves, flat ornament — and only when the part really is flat (§2.4) |
| `THREE.LatheGeometry` | anything turned on an axis: bases, shades, cups, bottles, bowls, cushions, wheels, spindles, vases |
| `THREE.TubeGeometry` along a `THREE.CatmullRomCurve3` | cables, hoses, straps, roots, branches, a genuinely bent arm or headband — **constant radius**, so never for anything that narrows |
| tapered sweep (rings of shrinking radius along a curve — §2.1) | tips, claws, horns, spires, filaments, tapering arms, blade points, hair locks |
| `<instancedMesh>` / drei `<Instances>` | fasteners, rivets, slats, fins, teeth, needles, scales, pebbles, repeated ornament (§2.2) |
| `planeGeometry` card | **last resort.** Without an alpha texture — and this template has no textures — a card is an opaque rectangle. Use it for a floor, a backdrop or a shadow catcher, never for a leaf, a feather or a label |

### 2.1 A tube never comes to a point

`TubeGeometry` has one radius for its whole length. A claw, a spire or a filament built from it
reads as a noodle. Sweep rings yourself instead:

```tsx
const tapered = React.useMemo(() => {
  const spine = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, 0, 0),
    new THREE.Vector3(0.15, 0.55, 0.05),
    new THREE.Vector3(0.05, 1.1, -0.05),
  ]);
  const STATIONS = 24;
  const RADIALS = 10;
  const positions: number[] = [];
  const indices: number[] = [];
  const up = new THREE.Vector3(0, 1, 0);

  for (let s = 0; s <= STATIONS; s++) {
    const t = s / STATIONS;
    const centre = spine.getPointAt(t);
    const dir = spine.getTangentAt(t);
    // parallel transport, not a Frenet frame: Frenet flips 180° at an inflection
    const side = new THREE.Vector3().crossVectors(dir, up).normalize();
    const upN = new THREE.Vector3().crossVectors(side, dir).normalize();
    const r = 0.1 * Math.pow(1 - t, 0.8);        // the taper — reaches 0 at the tip
    for (let a = 0; a < RADIALS; a++) {
      const th = (a / RADIALS) * Math.PI * 2;
      const p = centre
        .clone()
        .addScaledVector(side, Math.cos(th) * r)
        .addScaledVector(upN, Math.sin(th) * r);
      positions.push(p.x, p.y, p.z);
    }
  }
  for (let s = 0; s < STATIONS; s++) {
    for (let a = 0; a < RADIALS; a++) {
      const a0 = s * RADIALS + a;
      const a1 = s * RADIALS + ((a + 1) % RADIALS);
      const b0 = a0 + RADIALS;
      const b1 = a1 + RADIALS;
      indices.push(a0, b0, b1, a0, b1, a1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  g.setIndex(indices);
  g.computeVertexNormals();
  return g;
}, []);
React.useEffect(() => () => tapered.dispose(), [tapered]);
```

Vary the profile exponent per part: `pow(1 - t, 0.8)` is a lean taper, `pow(1 - t, 2)` a needle,
`1 - t*t` a bulged one. A taper that is linear on every part of the object looks authored.

### 2.2 Instance repeated geometry; preserve intentional regularity

Use `<instancedMesh>` for many repeats. Manufactured parts need accurate regular spacing. Organic surfaces may benefit from small **seeded** variation, for example:

```tsx
const rng = makeRng(0xb017);        // mulberry32, SKILL.md §6 — never Math.random()
for (let i = 0; i < COUNT; i++) {
  const a = (i / COUNT) * Math.PI * 2 + (rng() - 0.5) * 0.06;  // ±3% angular jitter
  m.makeRotationY(a);
  m.setPosition(Math.cos(a) * R, y + (rng() - 0.5) * 0.004, Math.sin(a) * R);
  m.scale(new THREE.Vector3(1, 0.94 + rng() * 0.12, 1));       // ±6% size jitter
  mesh.setMatrixAt(i, m);
}
mesh.instanceMatrix.needsUpdate = true;
```

Jitter budget: **1–3%** of the spacing for machined repeats (bolts on a flange), **8–15%** for
natural ones (pebbles, shards, filaments). More than that and it reads as a mistake.

### 2.3 Parts overlap, they never abut

Adjacent parts **overlap by 0.02–0.05 world units** at their shared seam. A yoke that stops
0.01 short of its cup reads as two floating objects, and the gap is invisible in the source and
obvious in the render. Check it arithmetically, per axis: `partA.end >= partB.start`.

A seam is also a *feature* — one thin recessed groove or raised ridge along the join (§3) is
what makes the overlap read as construction rather than interpenetration.

### 2.4 Slab, not solid — the commonest silent failure

An `ExtrudeGeometry` of constant thickness nails the straight-on view and turns to cardboard the
moment the scene rotates. It is silent: the silhouette is right, the colour is right, every
straight-on check passes, and the turntable exposes it in the first second.

**Self-check:** for each mesh, ask how many **distinct depth values** its surface takes across
the face of the part. A flat extrusion with a bevel has essentially two planes plus the bevel
ring, whatever its triangle count. Any part with a profile — a plate, a shell, a bracket, a
blade, a fin, a cushion — must vary in depth:

- a `LatheGeometry` if the part is turned,
- a stack of rings of changing width swept along the part (§2.1) if it is lofted,
- a real bevel plus a tapered back face if it is genuinely plate-like.

Triangle count is not evidence of form. Depth variation is.

---

## 3. The detail inventory

Small marks are what make an object look **made** rather than assembled, and they are the first
thing skipped because "add detail" is not a countable instruction. So count them.

List the visible defining details and attach each to a named sub-assembly. Choose detail density for the reference and viewing distance; there is no fixed count. A planned defining feature must be implemented or explicitly simplified for the target scale.

| Kind | What it is | How it is built here |
|---|---|---|
| **bevel** | a real chamfer that catches a bright rim under grazing light | geometry, never a shaded fake: `RoundedBoxGeometry`, `ExtrudeGeometry` with `bevelEnabled`, or a chamfer ring in a lathe profile. Radius 0.02–0.08 of the part |
| **groove** | a recessed channel along a path | a thin dark inset ring/box subtracted visually — a narrow `torusGeometry` or box slightly inside the surface, given the darker `soft` finish so it reads as shadow |
| **ridge** | the inverse: raised relief along a path | a narrow raised ring or bar, given the `accent` finish so its crest catches the key light |
| **fastener** | screws, rivets, bolts, studs | For many repeats, `<instancedMesh>` (§2.2) — a short cylinder plus a hemisphere or hex head, `accent` finish, regular for manufactured parts; varied only if appropriate |
| **seam** | the construction line where two parts meet | a groove **or** a ridge along the join, on top of the 0.02–0.05 overlap (§2.3) |
| **stitch** | a fabric seam's thread | an instanced row of tiny capsules along the seam path, finer spacing than a fastener row, `soft` finish |
| **emissive** | an LED, a screen edge, an ember, a glow line | a small mesh with the `glow` finish. Keep it SMALL — a large emissive area blows out under the stage's lifted exposure and eats the form |
| **hole** | a real opening or socket, so it changes the silhouette | real geometry: a ring of material around the opening plus a recessed interior face, not a dark patch. If the cavity is visible it needs its own darker finish |
| **decal-as-geometry** | a badge, a label, a logo plate | a thin raised `ExtrudeGeometry` plate standing 0.005–0.01 off the surface. There are NO textures in this template, so a decal is geometry or it does not exist |

Two kinds that exist in the wider taxonomy and are **not available here**, so do not plan for
them: painted linework and stains/scratches/patina. Both are texture work, and this template
ships no textures and no texture authoring. Express the same intent with a groove, a ridge, or a
different finish on a neighbouring part.

---

## 4. Material and lighting diagnostics

You do not author the rig or the finishes. You diagnose the result and fix the cause.

| Symptom | Verdict | The actual cause, and the fix |
|---|---|---|
| One flat albedo across the whole object, no roughness variation | **fail** | Every mesh got the same finish. Assign per part: `body` for shells, `accent` for trim/rings/fasteners, `soft` for cushions/felt/cable, `glow` only for emissive marks |
| A finish that is only convincing from one angle | **fail** | It has not passed. Judge it from a three-quarter view as well as straight on; a surface that reads as metal only when the key light hits it flat is reading its highlight, not its material |
| The object is a dark shape on a dark page | **fail — lighting, not colour** | Body colour darker than about `#2a2a2a` on a dark background, or no rim behind the subject. `<StudioStage>` provides the rim and `premiumMaterials()` lifts a too-dark body; if it is still dark you painted over them |
| Every edge perfectly sharp, or every edge perfectly smooth | **fail** | Real objects mix. Bevel the edges that are machined, leave the moulded ones round, keep the cast ones soft |
| The whole shell is the brand colour | **fail** | Brand through the **accent** — rings, trim, bolts, hinges, a glow line. A shell painted the brand colour is a toy in that colour |
| Lighting hides the form instead of explaining it | **fail** | Usually a mass in the wrong place, not a light: the form has no plane facing the key. Re-check the blockout |
| Organic repeats look unnaturally identical | inspect | §2.2 — add seeded variation only if the subject calls for it |
| Close-up detail added triangles but not recognizability | **fail** | You detailed before the silhouette was right. Go back to §1 |
| Emissive marks bloom over the form | **fail** | Emissive area too large. Shrink it; the stage's exposure is already lifted |

**Judge on a three-quarter view, always.** A straight-on check is blind to cross-section,
edge treatment and material response — it is exactly the view a flat extrusion passes.

---

## 5. Self-correction — which thing to fix

When the render is wrong, decide **what** is wrong before you edit. These route to different
files and mixing them up is how a run burns its budget.

| What you see | Root cause | Fix |
|---|---|---|
| A component is missing, or you invented one the brief never named | the plan | **Fix the manifest** in DESIGN.md first, then build to it |
| Wrong primitive family (a lathe part built as a box, a tapering part built as a tube) | the plan | **Fix the manifest** — record the right geometry per part, then rebuild that part |
| Proportions wrong, or the object does not sit in its stated bounding box | the plan | **Fix the manifest** — the bounding box and the per-part shares |
| Small features missing from the list entirely | the plan | **Fix the manifest** — tier and list them (§3) |
| The manifest is right and the geometry does not match it | the code | **Fix the JSX** in `CustomScene.tsx` |
| Parts float, interpenetrate, or a seam gaps | the code | **Fix the JSX** — overlaps and pivots (§2.3) |
| Normals inside-out, a part invisible, a NaN blanking the scene | the code | **Fix the JSX** — check for a `[top, bottom]` passed where `[min, max]` was wanted; a negative height renders inside-out without ever throwing |
| It is right and the remaining gap needs assets you do not have | neither | **Say so.** Name what is approximate in DESIGN.md rather than faking confidence |

Never report "done" on the strength of a gate passing. State what changed, with the values that
changed, and name what still does not match.

---

## 6. Effects cookbook — ambient and abstract scenes

For a brief with no physical product, the scene is a **named** composition (SKILL.md §1 and the
3D prompt rule both require the name first). These twelve are proven techniques, written for
this stack. They are starting points, not components: name your piece, pick the technique whose
motion matches it, then tune the constants to the brand.

**Every recipe here obeys, without exception:**

- WebGL2 GLSL only — no `three/webgpu`, no `three/tsl`, no `*NodeMaterial`.
- No fetched assets of any kind. No textures, no fonts, no HDRIs.
- Any `ShaderMaterial`'s `main()` ends with `#include <tonemapping_fragment>` then
  `#include <colorspace_fragment>`.
- Seeded `makeRng(seed)` (SKILL.md §6) for every random value. Never `Math.random()`.
- No `setState` in `useFrame` — mutate `uniforms.*.value` and refs.
- Geometry, typed arrays, materials and uniforms all built in `useMemo`; disposed in a
  `useEffect` cleanup.
- Mounted inside `<R3FCanvas>` with `onReady` forwarded, and inside `<StudioStage>` when the
  piece has real surfaces to light. A pure shader field does not need the stage.
- Reduced motion holds a fully-formed still frame.
- Additive blending always with `depthWrite={false}`, or you get square black holes.

Progress plumbing for a scroll-driven variant is SKILL.md §2 (`useSceneProgress` outside the
canvas, `useProgressReader` + `useInvalidateOnProgress` inside). Where a recipe says "pointer",
read it from `useFrame((state) => state.pointer)` and lerp it — never jump to it.

### 6.1 Warp tunnel — flying through a corridor of streaks

Reach for it when the brand idea is speed, arrival or transit.

- **Geometry:** one `<lineSegments>` of 400–1200 pairs, each pair a short segment along `-z`.
  Build both endpoints of every streak in `useMemo`.
- **Driver:** a JS conveyor, not a shader: advance every streak's `z` by `speed * delta`, and when
  `z > 2` recycle it to a seeded random `z` in `[-60, -30]`. Wrapping is free respawn.
- **Motion:** streak length scales with speed, so the same geometry reads faster when you raise
  `speed`. Add a slow `cos(t * drift + phase)` lateral wander per streak so the field is not rigid.
- **Colour:** two or three brand hues chosen per streak at build time from the seeded rng, on a
  `LineBasicMaterial` with `AdditiveBlending`, `depthWrite={false}`.
- **Watch:** without recycling, everything passes the camera in two seconds and the scene empties.

### 6.2 Woven cloth — a rippling textile plane

Reach for it for fabric, craft, softness, a banner.

- **Geometry:** one `planeGeometry(w, h, 40, 26)`. Pin the top row of vertices; everything else
  is simulated.
- **Driver:** Verlet on the position attribute, in `useFrame`, mutating the `Float32Array`
  directly and setting `needsUpdate`. `v = (cur - prev) * 0.985`, `cur += v + a * dt * dt`, with
  gravity around `-3` and `dt` fixed at `1/60` — never the real delta, or the sim explodes on a
  dropped frame.
- **Wind:** `fz = (sin(travel + x * 3.3) + 0.5 * sin(travel * 1.7 + x * 6)) * amp`, where
  `travel = t * 1.7 - y * 4.2` so the gust visibly crosses the cloth.
- **Constraints:** 3 relaxation passes per frame over the edge springs, each correcting
  `(d - rest) / d * 0.5`. Fewer and it sags; more and it costs the frame.
- **Finish:** `premiumMaterials().soft`, and `computeVertexNormals()` after each update or the
  lighting will not follow the ripple.

### 6.3 Vortex particles — a spiral drawn inward

Reach for it for convergence, focus, a funnel, "everything into one place".

- **Geometry:** `<points>`, 8–15k, attributes `aAngle`, `aRadius`, `aSeed`. Route A of
  `shader-recipes.md` §4 — zero JS per frame.
- **Vertex maths:** `float u = fract(uTime * (0.045 + life * 0.06) + aSeed);` is the particle's
  age; `float r = aRadius * (1.0 - u * 0.82);` pulls it in; angular speed rises as it closes:
  `theta = aAngle + uTime * (0.55 + life * 0.55) / (r * 0.9 + 0.12)`. That `1/r` term is what
  makes it read as a vortex rather than a turning disc.
- **Turbulence:** add `sin(theta * 3.0 + aSeed * 10.0 + uTime * 0.8) * 0.022`.
- **Fragment:** `float m = smoothstep(0.5, 0.05, length(gl_PointCoord - 0.5));` — a soft round
  dot with no texture. `discard` below 0.001.
- **Colour:** `mix(brandDeep, brandBright, 1.0 - u)` so particles brighten as they arrive;
  additive, `depthWrite={false}`, `depthTest={false}`.

### 6.4 Ember storm — rising sparks

Same plumbing as 6.3, different field. Reach for it for heat, energy, craft, a forge.

- **Vertex maths:** rise instead of converge — `p.y += u * uRise`, with a lateral
  `sin(aSeed * 40.0 + uTime)` drift, and radius *growing* slightly with height.
- **Heat:** carry `vHeat = 1.0 - u` and a `vCore = pow(1.0 - u, 6.0)` to the fragment.
- **Colour:** `mix(deepRed, amber, vHeat)` then `mix(that, white, vCore * 0.85)` — the
  white-hot core is what sells an ember. Alpha `mask * (0.28 + 0.85 * vHeat) * flicker`, where
  `flicker = 0.8 + 0.2 * sin(uTime * 9.0 + aSeed * 20.0)`.
- **Watch:** 12k additive sparks over a light background is a white wash. This one needs a dark
  or mid ground.

### 6.5 Ribbon field — undulating bands of light

Reach for it for calm, signal, flow, a soft ambient hero.

- **Geometry:** one full-screen `planeGeometry(2, 2)` on an orthographic-feeling front plane, or
  a plane sized to the section. All the work is in the fragment shader.
- **Fragment maths:** per ribbon `i`, a wavy centre line
  `y = 0.55 + 0.20 * sin(uv.x * 2.15 + phase) + 0.045 * sin(uv.x * 7.0 - phase * 0.7)` and a
  soft body `exp(-pow(uv.y - y, 2.0) / width)`. Three ribbons at different `phase`, `width`
  (0.002–0.02) and weight (1.14 / 1.05 / 0.48) is enough; four starts to mush.
- **Driver:** `phase = uTime * 0.22 + uPointer.x * 0.4`, pointer lerped at 0.035 per frame.
- **Colour:** sum each ribbon's brand hue additively into the accumulator, then blend over a
  near-black base. A faint `fract(gl_FragCoord.xy / 7.0)` dot grid at low amplitude kills the
  banding you get from smooth gradients.

### 6.6 Dot-matrix depth field — a pulsing grid

Reach for it for data, systems, precision, a technical backdrop.

- **Geometry:** one plane, fragment shader. Do NOT instance thousands of dot meshes for this —
  the grid is free in a fragment.
- **Fragment maths:** `vec2 g = fract(uv * uGrid);`, `vec2 id = floor(uv * uGrid);`,
  `float d = length(g - 0.5);`, `float pulse = sin(uTime * uSpeed + (id.x + id.y) * 0.05) * 0.5 + 0.5;`
  then `alpha = smoothstep(r, r - 0.05, d)` with `r = 0.08 + pulse * uRadius`.
- **Depth:** multiply by `smoothstep(1.2, 0.1, length(uv - 0.5 - uPointer * 0.1))` so the field
  falls off toward the edges and follows the pointer slightly. That radial fade is the whole
  reason it reads as depth rather than wallpaper.
- **Colour:** one brand hue times `pulse`; plain alpha blending over transparent.

### 6.7 Liquid form — a morphing metallic blob

Reach for it when the idea is transformation or a material you cannot name. **No marching
cubes**: displace a sphere.

- **Geometry:** `icosahedronGeometry(1.6, 6)` — high enough tessellation for the displacement
  to read, low enough to stay cheap. (Ray-marching an SDF in a full-screen shader is the other
  route; it is more expensive and cannot be lit by the stage, so prefer this.)
- **Vertex maths:** `vec3 p = position * (1.0 + morph * uMorph);` where `morph` is three octaves
  of 3D simplex noise at frequencies `0.8`, `1.5`, `3.0` times `uNoiseScale`, each with its own
  time rate. Recompute the normal by central differences of the same noise function, or the
  lighting will be flat on a bumpy surface.
- **Finish:** `premiumMaterials().body` patched via `onBeforeCompile`, or a `ShaderMaterial` with
  a Fresnel term `pow(1.0 - dot(n, viewDir), 4.0)` mixed toward the accent — the Fresnel rim is
  what makes it read as liquid metal.
- **Watch:** displacing more than ~25% of the radius turns the sphere inside out at the poles.

### 6.8 Stream convergence — bands meeting at a vanishing point

Reach for it for integration, merging, "many into one".

- **Geometry:** one plane, fragment shader.
- **Fragment maths:** rotate the UV first — `p = rot(0.55) * (uv * 2.0 - 1.0)` — so the bands run
  diagonally, which is what makes them converge rather than stripe. Per band `i` of 3:
  `y = p.y + (1.0 - float(i)) * spread + sin(p.x * 2.5 - uTime * 1.5) * 0.12`, then
  `band = smoothstep(0.85, 0.99, sin(y * 6.0 + uTime * 2.0) * 0.5 + 0.5)`.
- **Driver:** `spread = 0.3 + p * 0.7` from the scroll progress, so scrolling pulls the streams
  together. This is the one recipe here that is *better* scroll-linked than ambient.
- **Colour:** give each band a different brand hue and sum, times a vignette
  `exp(-length(uv * 2.0 - 1.0) * 0.8)`.

### 6.9 Topography contour plane — drifting terrain lines

Reach for it for mapping, analysis, terrain, quiet technical texture.

- **Geometry:** one plane, fragment shader. (A displaced high-poly plane is the 3D version and
  costs 50× more for a similar read.)
- **Fragment maths:** `float n = snoise(uv * 1.4 + vec2(uTime * 0.015, uTime * 0.025));` then band
  it: `float v = abs(fract(n * 10.0) - 0.5) * 2.0;`, `float line = smoothstep(0.02, 0.0, v);`.
  The `abs(fract() - 0.5)` triangle wave is what gives evenly weighted contours instead of a
  ramp.
- **Grid:** a separate 1px `fract(gl_FragCoord.xy / 48.0)` lattice at ~0.12 alpha under the
  contours, which stops the noise reading as smoke.
- **Colour:** monochrome — brand-tinted white lines on near-black. Contours in two colours look
  like a mistake. Keep drift slow: above `uTime * 0.05` it reads as flowing liquid.

### 6.10 Constellation node-links — a live network

Reach for it for connection, graphs, community, infrastructure.

- **Geometry:** `<points>` for 40–90 nodes **plus** one `<lineSegments>` whose position array you
  rewrite in `useFrame`. Allocate the line buffer at `maxLinks * 2 * 3` once and set
  `geometry.setDrawRange(0, usedVertices)` each frame — never recreate the geometry.
- **Driver:** integrate node velocities in JS (this is only ~90 nodes), bounce at the bounds, and
  pull nodes gently toward the lerped pointer inside a radius.
- **Links:** O(n²) distance test is fine at this count. Link when `dist < LINK`, and set the
  segment's alpha (or a per-vertex colour attribute) to `0.22 + (1 - dist / LINK) * 0.55` so
  links fade in rather than pop.
- **Colour:** one accent hue for both nodes and links. Draw each node twice — a large soft halo
  at low alpha and a small bright core, with `pulse = 0.78 + sin(t + seed) * 0.22` — to fake
  glow without a post pass.
- **Watch:** popping links are the giveaway. The fade is not optional.

### 6.11 Orbital shells — a particle sphere in rings

Reach for it for scale, reach, a platform, a network of places.

- **Geometry:** `<points>` of 8–15k on a **Fibonacci sphere**
  (`phi = acos(-1 + 2 * i / N)`, `theta = sqrt(N * PI) * phi`) — a uniform grid on a sphere
  clumps at the poles and looks wrong. Plus 4–6 `<line>` loops for the orbits, each 91 points
  with a `sin(angle * 4) * 0.1` warp in z so they are not flat circles.
- **Surface:** cull and displace by a cheap 3D pattern —
  `n = sin(x * 3.5) * cos(y * 3.5) * sin(z * 3.5) + cos(x * 6.0) * 0.4`, drop points below a
  threshold, and scale the rest by `1 + n * 0.1`. That is what turns a smooth ball into a
  speckled world.
- **Driver:** rotate the whole group slowly (`y += 0.0008`, `x += 0.0003`) and each orbit ring on
  its own axis, alternating direction by index parity.
- **Colour:** node colour lerped along the same `n`, so the speckle is coloured by the same field
  that shaped it. Orbits in the accent, additive, `depthWrite={false}`.

### 6.12 Halftone advection — a rippling dot grid

Reach for it for print-adjacent, editorial, rhythmic brands.

- **Geometry:** `<points>` on a static grid, 41 × 41 ≈ 1700, spacing ~0.15 units. One
  `aScale` attribute per point (all 1 at build; it exists so you can mask a shape into the grid).
- **Vertex maths:** `float d = length(position.xy);`,
  `float s = aScale * (sin(d * 6.0 - uTime * 2.5) * 0.5 + 0.5);`,
  `gl_PointSize = s * 5.0 * uDpr;`. The ripple radiates because the phase depends on radius.
- **Fragment:** discard outside `length(gl_PointCoord - 0.5) > 0.5` for a real circle; alpha
  `s * 0.9` so small dots are also faint, which is what makes it read as a printed gradient.
- **Colour:** vertical `mix(paper, brand, (position.y + span) * 0.5)`. Standard alpha, not
  additive — additive destroys the halftone read.
- **Extension:** replace `d` with the distance to a shape you sample in `useMemo` (a ring, a
  letterform you draw as points) and the grid resolves into it.

---

## 7. Before you finish

- Mesh count read back from the file, compared with the manifest total.
- Blockout masses all present; nothing detailed while a mass was missing.
- Small-feature list fully built, at the tier you declared.
- No tube where something should taper; no abutting seams; no slab (§2.4).
- Repeated geometry instanced where useful; intentional manufacturing regularity preserved.
- §4's table walked, on a three-quarter view.
- No banned API, no `Math.random()`, no `setState` in `useFrame`, every imperative resource
  disposed.
- `npx tsc --noEmit` clean and the scene renders in `npm run dev`.

## Related

- `../SKILL.md` — the contract: scenes, entry points, `params`, the offline table
- `shader-recipes.md` — the house `ShaderMaterial` pattern, the GLSL toolkit, particle routes
- `materials-and-light.md` — PBR numbers and `<Lightformer>` rigs, for when you diagnose a finish
- `postprocessing-and-grade.md` — bloom and grade, if an effect above wants a composer
