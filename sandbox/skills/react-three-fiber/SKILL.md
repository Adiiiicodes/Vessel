---
name: react-three-fiber
description: Author custom procedural 3D for web-experience builds from the brief and supplied images, using the installed React Three Fiber rendering and scroll infrastructure.
---

# Original 3D scenes

For every new interactive 3D build, author `components/three/CustomScene.tsx` and mount `scene="custom"`. There is no finished scene catalog. Never deliver the empty scaffold, import an old stock scene, or recreate the example object from another project.

## Plan the object and page together

Read [design-from-brief.md](references/design-from-brief.md) before writing. Record every field required by the injected ORIGINAL 3D DESIGN block, including Fidelity tier, Modeling track, silhouette/orientation, named subassemblies, materials, world-space hotspots, camera keyframes and story transformations. The user brief and supplied images determine the composition. A vague brief delegates design choices to you; it does not choose a default light page, font pair, object or section list.

Inspect reference images using the provided image context or available image-reading tool. For recreation preserve visible proportions, silhouette, color blocking and defining details; for inspiration extract visual principles and build a new composition. Follow explicit prompt wording when it distinguishes these. Identify uncertainty about hidden geometry instead of claiming an exact reconstruction.

## Choose the modeling track

Use procedural R3F for mathematically constructible forms such as abstract compositions, cards, simple devices, bottles, furniture and logos. For complex organic or highly detailed product forms such as footwear, apparel, anatomy, people or animals, author a new local GLB with headless Blender instead of approximating the entire subject with generic rounded primitives.

For the Blender track, write a brief-specific script under `/app/scripts/mesh/`, read the output path from the last argument after `--`, clear the default scene, create the named subassemblies and export one self-contained binary glTF. Invoke `/usr/local/bin/generate-mesh <script.py> /app/public/models/<subject>.glb`; keep the script as provenance and load only that validated local file with `useGLTF('/models/<subject>.glb')`. Never download or copy a finished model, invent a path before generation succeeds, reference a remote URL, enable Draco/meshopt compression, or depend on external textures. The wrapper enforces a four-minute run and a 32 MiB output ceiling. After one focused script repair, fall back honestly to shaped procedural surfaces if export still fails.

## Author the scene

Keep the default export, CustomSceneProps and `onReady` forwarding to R3FCanvas. Author geometry and materials here; the loader, canvas, scroll helpers and stage implementation stay frozen. The page uses the existing wrappers, never raw Canvas or a custom renderer.

1. Establish bounds and camera framing; include every defining mass in a blockout, whether it lives in JSX or the authored Blender script.
2. Shape each part with the appropriate operation: lathe profiles, curved/tapered sweeps, bevelled extrusions, deformed surfaces, or instances. Read [procedural-form.md](references/procedural-form.md) for the relevant operation. Avoid assembling a detailed subject from generic spheres and tori when its silhouette calls for a shaped surface.
3. Add details that survive the intended camera distance. Complexity follows the subject: there is no fixed mesh quota. Keep mathematically regular objects regular; seeded variation suits organic forms, not precision hardware.
4. Coordinate surfaces and lighting with the page. Read [materials-and-light.md](references/materials-and-light.md). StudioStage is the reliable base; tune supported props. premiumMaterials is an optional starting helper, not a restriction to four finishes. Custom physical materials may express the brief; memoize and dispose owned resources.
5. Add purposeful movement using the existing stage or scroll helpers. Read [shader-recipes.md](references/shader-recipes.md) only when a custom surface effect helps. Use [postprocessing-and-grade.md](references/postprocessing-and-grade.md) for grading; effects should preserve form and readable text.

## Compose the page

- Hero3D: DOM children over a scene. Choose responsive className height and framing.
- Product3D: a subject stage with supported product controls/highlights.
- Configurator3D: optional configuration UI only when the brief calls for it; never pass a server callback to a client component.
- Scene3DBackdrop: a fixed scene behind page children.
- Scene3DStory: scroll-scrubbed chapters; its steps are content, not a compulsory section list.

Use at most one standing canvas plus one optional story. A second story state is authored in CustomScene via params.variant or scene progress. No catalog fallback, no duplicate stock object. Choose the surrounding layout, typography, theme and density from the brief. Read actual wrapper props before using them; no invented id, children or sizing props.

If a film is staged, follow its media contract: ScrollVideoBackground outside Scene3DBackdrop, transparent geometry over the film and no second standing canvas. Interactive 3D off means no 3D wrapper. Preserve the working film and scroll behavior.

## Runtime contract

Versions are frozen: three 0.170.0, R3F 8.18.0, drei 9.122.0 and React 18.3.1. Use WebGL and GLSL; never three/webgpu, three/tsl or NodeMaterial. No dependency installs.

Read [runtime-safety.md](references/runtime-safety.md) before using an unfamiliar drei helper or animation API. In particular:

- The offline sandbox cannot fetch HDRI presets, remote textures, model decoders or fonts. Use procedural lighting and actual staged local images. Do not invent asset paths.
- R3FCanvas owns SSR isolation, context loss, posters, DPR and reduced motion. Forward onReady or the poster never retires.
- React context does not cross the R3F v8 canvas boundary. StudioStage already bridges scene progress; for bespoke scroll logic read useSceneProgress outside Canvas and pass values into its children, using scene-progress-frame helpers for invalidation.
- Never setState in useFrame, allocate geometry every frame, or use runtime randomness during render. Dispose imperative resources on unmount.
- Reduced motion must preserve a complete visible object; the DOM and CTA remain accessible without WebGL.

## Verify and repair

Run typecheck and build:verify. Inspect the rendered page at desktop and mobile sizes when preview tooling is available. Check the subject against the reference, from more than the front view; fix silhouette, proportions and camera before decorative effects. Check readable type, material separation, contrast, drag/scroll behavior and reduced motion. An unchanged placeholder or a poster over a blank canvas is unfinished. Report unavailable visual verification honestly; compilation alone cannot establish visual fidelity.
