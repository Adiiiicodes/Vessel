# The build gates — every rule, and what each one wants instead

Three static gates scan the generated source after `npm run build` and append their findings to the
audit turn as repair instructions. They exist because they catch what `tsc` and `next build` are
structurally blind to: code that compiles perfectly and then janks, leaks a GL context, ignores
`prefers-reduced-motion`, hangs forever offline, or ships a page that reads like a template.

Read this file when you want the exact rule text. The short version is in SKILL.md §3 and §8.

---

## Scope

Scanned: every `.ts` `.tsx` `.js` `.jsx` `.mjs` `.cjs` (plus `.css` `.json` `.html` for the offline
gate) under the app root, four directories deep, excluding `node_modules`, `.next`, `dist`, `build`.

**Exempt — the curated library, and only at the app root:**

```
/components/motion/**
/components/three/**
/components/media/**
/lib/motion/**
```

Root-relative and load-bearing. Writing `app/components/media/Hero.tsx` does **not** exempt you —
the prefix is anchored, precisely so a directory name cannot be used to opt out of the contract.

A commented-out import is still a finding. Prose mentioning an import inside a comment is not — the
gate distinguishes a real statement from documentation.

---

## Gate 1 — compose enforcement

The model must compose the pre-built components rather than hand-writing motion/WebGL code.

| Rule | Fires on | What to do instead |
|---|---|---|
| `no-direct-motion-import` | `import … from 'motion/react'`, `'motion/react-m'`, `'framer-motion'` | Use `<Reveal>`, `<RevealGroup>`, `<KineticHeading>`, `<AnimatedCounter>`, `<Marquee>`, `<ParallaxLayer>`, `<MagneticButton>`, `<StickyScrollSection>`. For in-page interactive UI use `tailwindcss-animate` classes |
| `no-direct-gsap-import` | `import … from 'gsap'`, `'@gsap/react'` | The curated components own every timeline. If you truly need one, add the component **inside** `components/motion/` and compose it |
| `no-direct-three-import` | `three`, `@react-three/fiber`, `@react-three/drei`, `@react-three/postprocessing` | Compose `<Hero3D>`, `<Product3D>`, `<Scene3DStory>`, `<Scene3DBackdrop>` from `components/three/*` |
| `no-webgl-renderer` | `new THREE.WebGLRenderer(` / `new WebGLRenderer(` | `<R3FCanvas>` owns the WebGL context and its lifecycle |
| `no-raw-canvas` | a lowercase `<canvas` **in a file that also shows 3D intent** | If it is a 3D scene, delete the canvas and render `<Hero3D scene="…" />`. If it is genuinely a 2D drawing (chart, sparkline, signature pad) **keep the canvas** and remove the 3D code from that file — `<R3FCanvas>` cannot draw 2D |
| `no-raf-loop` | `requestAnimationFrame(` in code (not in a string or comment) | Use `components/motion/*` for DOM animation, or `useFrame` inside a scene rendered by `<R3FCanvas>` |
| `no-hand-rolled-frame-scrub` | a raw `<canvas` **plus** `drawImage(` in a file that is scroll-driven, with no 3D and no `<video>` | That is exactly `<ScrollVideoSection>` / `<ScrollVideoBackground>`: they own the sticky track, the frame preload pool and its decode budget, the poster fallback, not-yet-generated frames, partial-drop retry, retina sizing and reduced motion |
| `no-hand-rolled-video-scrub` | a write to `.currentTime` (dotted or computed) or `fastSeek()` in a scroll-driven file | Same fix. Seeking a compressed stream stutters on every keyframe and fights the browser's scrolling. A plain `<video autoPlay muted loop playsInline>` hero, a lightbox rewind and a seek bar are all fine — only *scroll-driven* seeking is a finding |

Note how narrow the last three are: **both** signals must be present. A 2D chart canvas, an autoplay
video and a slider-driven seek bar are all legitimate and none of them fire.

### Why the contract exists

Every curated component already solves: reduced motion, SSR/hydration, the missing-provider case,
`will-change` placement, viewport thresholds for tall targets, StrictMode double-mounts, HMR
cleanup, WebGL detection and context loss, poster fallbacks, and offline-safe asset handling. A
hand-rolled equivalent silently reintroduces the whole set — and it typechecks and builds while
doing it.

---

## Gate 2 — offline assets

The container has **no network egress**. A remote reference does not error; it hangs forever. The
build stays green, `<Suspense>` never resolves, and the page renders blank.

| Rule | Fires on | Fix |
|---|---|---|
| `no-remote-asset` | an `http(s)` URL on a known asset/CDN host (any host with a `cdn` label counts) | Use a local file under `public/`, a CSS gradient, or an inline SVG / `data:` URI |
| `no-next-font-google` | `import … from 'next/font/google'` | Use the font stack already configured in `app/globals.css` |
| `no-environment-preset` | `<Environment preset="…">` or `useEnvironment({ preset })` | `preset` downloads an HDRI. Drop it and light the scene with `<Lightformer>` children inside `<Environment>` — see `components/three/scenes/GlassBlob.tsx` |
| `no-remote-loader` | remote/dynamic/decoder-backed `useGLTF`; all `useFBX`, `useKTX2`, `useMatcapTexture`, `useNormalTexture` | Use only a self-contained uncompressed mesh generated for this brief at a literal `/models/<name>.glb` or `.gltf` path. Otherwise build geometry and materials procedurally. |
| `no-remote-texture` | `useTexture('https://…')` or any URL-ish string literal | Produce the look with material properties or a shader. A local file under `public/` is fine |

For `useGLTF`, only a literal root-relative path under `/models/` is accepted; relative paths,
traversal, query strings, dynamic values and decoder arguments are flagged. `data:` URIs are never
flagged. A plain hyperlink (`href="https://…"`) is a navigation, not a fetch, and is not flagged.

---

## Gate 3 — cinematic quality (scored, not pass/fail)

This one asks a different question: *does the page read like a film, or like a SaaS landing page that
happens to have a film behind it?* Every rule is a taste failure that typechecks, builds, renders and
ships. It produces a 0–100 score; firing a rule costs its full weight once.

| Rule | Weight | Fires when |
|---|---|---|
| `film-hidden` | 6 | With a full-page painter (`<ScrollVideoBackground>` / `<Scene3DBackdrop>`) and 4+ sections: **every** section is solid (the film is never visible) — or, once the page carries ≥250 words, **no** section provides a reading surface |
| `boxed-hero` | 5 | `<Hero3D>`, `<Scene3DStory>` or `<Scene3DBackdrop>` wrapped in `rounded-*` + `border` framing. (`<Product3D>` is exempt — its frame is the design and it ships its own) |
| `pacing` | 4 | A pinned track outside **150–400vh** (a stepped `<StickyScrollSection>` / `<Scene3DStory>` only fires past **700vh**); a pin in `[100, 150)vh` is flagged as too short; more than **3 consecutive pinned blocks** with no release section between them |
| `copy-too-long` | 4 | More than **500 rendered words** on the page, or more than **250** in one section. The count includes headings, nav labels, button text, card titles and copy inside mapped data constants |
| `convergence` | 1 | **3 consecutive** sections with the same heading construct and the same reveal props |
| `motion-pileup` | 1 | **4+ distinct DOM motion families** in one section. Families: `Reveal`/`RevealGroup` (one), `KineticHeading`, `Marquee`, `AnimatedCounter`, `ParallaxLayer`, `MagneticButton`, `StickyScrollSection`. 3D and film are **not** counted — a scene is the substrate, not a competitor. Page chrome (`ScrollProgress`, `SmoothScroll`, `PageTransition`, `CustomCursor`) is not counted either |

### Background classification, as the gate sees it

- **solid** — `bg-background`, `bg-card`, `bg-popover`, `bg-muted`, `bg-secondary`, `bg-black`,
  `bg-white`, `bg-neutral-900`, `bg-[#0b0b0b]` … with **no** opacity modifier. The film is hidden.
- **scrim** — any `bg-*` with an opacity modifier (`bg-background/70`, `bg-black/60`,
  `bg-white/[0.02]`), any `backdrop-blur`, any `bg-gradient-*`. Copy is legible and the film still
  reads. This is usually the right answer for a section with a paragraph.
- **transparent** — no background at all. The film is the section.

The rule fires only at the two ends of the range: *never visible*, or *never readable*. Anything in
between is a design decision the gate has no opinion about. There is no required section count, no
required alternation, and no mandated component list.

---

## Reading a repair block

Findings arrive grouped by file as `line — rule` plus the offending source line, followed by one fix
instruction per distinct rule. Treat them as authoritative: they were produced by scanning your own
output, and the fix advice names the exact component to compose instead. Fix all of them in the same
turn — each unresolved rule costs another build.
