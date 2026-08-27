// Deterministic prompt -> 3D scene matcher for the web-experience build.
//
// The template ships 28 procedural react-three-fiber scenes, and until now the model picked one
// by guessing. It guessed badly: an abstract glass blob fits any brief, which is exactly why
// every generated site wore one. This module reads the build prompt on the HOST, before the
// container ever starts, and names the scene that DEPICTS what the site is about — a kettlebell
// for a gym, a plated dish for a bakery, a candlestick series for a fintech — together with the
// brand params to compose it with. Another agent injects `renderSceneMatchPrompt()` into the
// build prompt.
//
// THE CATALOGUE IS FROZEN. This block used to say the opposite in its second half — it named the
// closest catalogue scene and then, in the same breath, told the model that authoring a bespoke
// scene under `components/three/scenes/` was "ENCOURAGED, not a fallback plan". So the injected
// block contradicted itself, and it contradicted `THREE_D_RULE` in `pipeline.service.ts` and §3
// of the `react-three-fiber` skill, both of which ban exactly that. Three instructions, two
// answers, no tie-breaker: the model did whichever it felt like, run to run, and the one time it
// was measured (2026-08-15) it wrote `components/three/scenes/VantageWorkshop.tsx` over six edits
// and hand-edited `scene-params.ts` and `Hero3DLoader.tsx` to register it. The result was
// hand-written WebGL that looked hand-written.
//
// So the policy is now ONE policy, stated the same way in all three places: pick the closest
// catalogue scene and BRAND it through its parameters — `primary`/`accent`/`background`, `look`,
// `density`, `speed`, `variant`. An abstract scene in the right palette and grade reads as art
// direction; a hand-authored scene reads as broken. `scene-baseline.ts` is the deterministic
// host-side check that the library on disk is still the one the image shipped, because a prompt
// is a request and this one has already been ignored once.
//
// What this did NOT go back to is "already chosen, use exactly this" for every brief including
// the ones that scored zero — that is what once put the same hard-coded ShaderGradient on every
// unmatched site. When nothing matches the subject, the honest answer is still said out loud
// (`hasSubjectEvidence`), and the instruction is to pick the closest MOOD from the abstract ten
// and brand it, not to pretend the match is a depiction. `matchScene()` itself did not change: it
// is still the deterministic, no-model-call scorer other callers depend on (see
// `sceneMatchIsFallback` in `pipeline.service.ts`, which reads `rationale`'s format directly).
//
// Everything here is PURE — string scanning over an in-memory catalogue. No fs, no network, no
// clock, no `Math.random`: the same prompt always produces the same scene, on every machine and
// every rebuild, which is what stops a regenerate from re-skinning a site. Same purity contract
// as `motion-gates.ts`, and for the same reason: the caller owns all I/O.
//
// SYNC GUARD: `scene-catalog.test.ts` reads the template's scene directory off disk and asserts
// this catalogue and `components/three/scenes/*.tsx` are in exact bijection. Add a scene file
// without a catalogue row (or vice versa) and that test fails — the two cannot drift silently.

/**
 * Brand + theme parameters, mirroring the template's `components/three/scene-params.ts`.
 *
 * Deliberately re-declared rather than imported: the template is a separate app with its own
 * tsconfig and is not compiled as part of this service. The scene NAMES are kept honest by the
 * on-disk sync test; this shape is small, stable and documented on both sides.
 */
export interface SceneParams {
  /** Brand colour. Any CSS colour string — the scene feeds it to `THREE.Color`. */
  primary?: string;
  /** Second brand colour. Pulls the scene's hue-shifted swatches toward it. */
  accent?: string;
  /** Canvas clear colour. Omitted = transparent, which is the usual choice. */
  background?: string;
  /** Instance/particle budget. */
  density?: 'sparse' | 'normal' | 'dense';
  /** Ambient animation rate. */
  speed?: 'calm' | 'normal' | 'energetic';
  /** A scene-specific alternate. Only ever emit one the target scene actually understands. */
  variant?: string;
  /**
   * The GRADE — exposure, vignette, colour and depth of field, applied at the canvas over
   * whatever the scene drew, so it works on every scene without any of them knowing about it.
   * Omitted = the render each scene has always made.
   */
  look?: 'natural' | 'cinematic' | 'noir' | 'dreamy';
}

/** One row of the catalogue: a scene, what it depicts, and what it answers to. */
export interface SceneCatalogEntry {
  /** Scene name, exactly as the file in `components/three/scenes/` and the loader registry. */
  scene: string;
  /**
   * The words that MEAN this scene. Scored highest. An entry containing a space is matched as a
   * phrase and scores higher still, because "travel agency" is far stronger evidence than "travel".
   *
   * List ONE of singular/plural, not both: {@link matchWord} matches in both directions, so a
   * duplicate pair scores the same word twice and skews the ties catalogue order breaks. Irregular
   * plurals ("bakeries", "properties", "watches") are the exception — spell both of those out.
   */
  keywords: readonly string[];
  /**
   * Broader industry words the scene is a reasonable — not obvious — fit for. Scored low, so they
   * break ties between two scenes whose primary keywords both fired without ever outvoting one.
   */
  domains: readonly string[];
  /**
   * The params this scene wants for this kind of brief. Never sets `primary` — brand colours do.
   *
   * `look` is set only where the grade DESCRIBES what the scene already shows — a night city is
   * noir, a lit plinth is cinematic, a plant in soft light is dreamy. Most rows leave it off:
   * absent means "render it exactly as it was designed", which is always a defensible answer, and
   * a grade fighting the scene is worse than no grade at all.
   */
  paramHints: SceneParams;
  /** One line, written to be pasted into the build prompt. Say what you SEE. */
  description: string;
  /** The `variant` strings this scene understands. First is its default. */
  variants?: readonly string[];
}

/**
 * The catalogue. Order is load-bearing: an exact score tie is broken by position, so the more
 * specific scene of a pair sits first. The sixteen classics come first (matching the loader's
 * registry order), then the twelve domain scenes.
 */
export const SCENE_CATALOG: readonly SceneCatalogEntry[] = [
  // ── The classics: ten abstract moods ───────────────────────────────────────────────────────
  {
    scene: 'GlassBlob',
    keywords: ['glass blob', 'sculpture', 'sculptural', 'organic form', 'liquid glass'],
    // NOT 'brand' / 'agency' / 'landing page' / 'minimal': words that appear in almost every
    // brief would let an abstract scene tie with — and, on catalogue order, beat — the subject
    // scene the page is actually about. Format and tone words are never evidence of a subject;
    // tone is handled separately by `applyTone`.
    domains: ['consultancy', 'boutique', 'portfolio'],
    paramHints: {},
    description:
      'a thick sculpted blob of glass drifting in a lightformer studio, refracting a cluster of coloured glow orbs',
  },
  {
    scene: 'ParticleGalaxy',
    keywords: ['galaxy', 'cosmic', 'nebula', 'universe', 'astronomy', 'stellar', 'constellation'],
    domains: ['immersive', 'nightlife', 'cinematic', 'science'],
    paramHints: { density: 'dense' },
    description:
      'a spiral galaxy of sixteen thousand additive stars turning under sparkles and a deep star field',
  },
  {
    scene: 'ShaderGradient',
    keywords: ['gradient', 'colour field', 'color field', 'wallpaper', 'ambient backdrop'],
    // Deliberately almost empty: this is the FALLBACK scene, so it must never out-score a real
    // subject. It wins by default when nothing else scores at all, not by collecting stray points.
    domains: ['abstract'],
    paramHints: {},
    description:
      'a flowing domain-warped colour field, vignetted and grained — the cheapest scene in the set',
  },
  {
    scene: 'FloatingGrid',
    keywords: ['lattice', 'modular', 'building blocks', 'design system', 'components'],
    domains: ['product', 'infrastructure', 'toolkit', 'framework'],
    paramHints: {},
    description:
      'a lattice of polished rounded blocks drifting over a mirror floor under studio softboxes',
  },
  {
    scene: 'FogFloor',
    keywords: ['fog', 'mist', 'haze', 'meditation', 'mindfulness', 'stillness'],
    domains: ['therapy', 'counselling', 'retreat', 'spa'],
    paramHints: { speed: 'calm', look: 'dreamy' },
    description:
      'an infinite hairline grid dissolving into haze, with a few soft distorted solids floating above it',
  },
  {
    scene: 'WireframeTerrain',
    keywords: ['wireframe', 'topography', 'contour', 'synthwave', 'vaporwave', 'retrowave'],
    domains: ['retro', 'kinetic', 'demoscene'],
    paramHints: {},
    description: 'a glowing wireframe landscape undulating over an infinite ground grid',
  },
  {
    scene: 'EnergySphere',
    keywords: ['plasma', 'reactor', 'fusion', 'battery', 'power grid', 'electricity', 'voltage'],
    domains: ['energy', 'utilities', 'charging', 'immersive'],
    paramHints: {},
    description:
      'a noise-displaced orb with a fresnel rim, plasma veins and a glowing core, lit by a live cube probe',
  },
  {
    scene: 'CursorField',
    keywords: ['generative', 'creative coding', 'interactive hero', 'particle field'],
    domains: ['experiment', 'playful', 'digital art'],
    paramHints: { density: 'dense' },
    description:
      'thousands of GPU points swimming through curl noise and parting around the pointer',
  },
  {
    scene: 'RefractionGems',
    keywords: ['gemstone', 'refraction', 'dispersion', 'iridescent', 'optics', 'lens'],
    domains: ['crystal', 'glassware', 'optical'],
    paramHints: { look: 'cinematic' },
    description: 'slow-tumbling cut gemstones with real refraction, dispersion and caustics',
  },
  {
    scene: 'AuroraWaves',
    keywords: ['aurora', 'northern lights', 'ethereal', 'curtains of light'],
    domains: ['poetry', 'nordic'],
    paramHints: { speed: 'calm', look: 'dreamy' },
    description: 'layered additive aurora curtains rippling over a star field — the lightest animated scene',
  },

  // ── The classics: six subject scenes ───────────────────────────────────────────────────────
  {
    scene: 'RocketVehicle',
    // Singular forms only: `matchWord` matches plurals both ways, so listing both would score
    // "rockets" twice and let this row beat a more specific one on a tie.
    keywords: [
      'rocket',
      'launch vehicle',
      'spaceflight',
      'satellite',
      'aerospace',
      'aviation',
      'aircraft',
      'propulsion',
      'astronaut',
      'payload',
      'orbital',
      'drone',
    ],
    domains: ['space', 'defence', 'defense', 'engineering', 'launch'],
    paramHints: { speed: 'energetic' },
    description:
      'a launch vehicle: tapered airframe, gridfins, an engine cluster, a throttling plume and embers',
  },
  {
    scene: 'GlobeNetwork',
    keywords: [
      'logistics',
      'shipping',
      'freight',
      'supply chain',
      'fleet',
      'routing',
      'delivery',
      'courier',
      'telecom',
      'worldwide',
      'international',
      'global network',
      'cdn',
      'warehousing',
      'customs',
    ],
    domains: ['network', 'api', 'infrastructure', 'connectivity', 'trade', 'export'],
    paramHints: {},
    description:
      'a turning globe of land dots under a lat/long cage, with route arcs flying between cities',
  },
  {
    scene: 'KeyboardArray',
    keywords: ['keyboard', 'keycap', 'mechanical keyboard', 'peripheral'],
    domains: ['hardware', 'machined', 'workshop', 'artisan', 'cnc', 'maker'],
    paramHints: { look: 'cinematic' },
    description: 'a modelled 60% mechanical keyboard: sculpted caps, an anodised case, underglow',
  },
  {
    scene: 'DeviceShowcase',
    // 'app', 'saas', 'platform' and 'software' are DOMAINS, not keywords, and that demotion is
    // load-bearing: they are near-stopwords in a software brief, so at full keyword weight this
    // row tied with — and, sitting earlier in the catalogue, beat — the scene the site is
    // actually about. "a SaaS platform for gyms" is a gym. What still MEANS this scene is a
    // device: a phone, a tablet, a laptop with a UI on it.
    keywords: [
      'mobile app',
      'devtool',
      'developer tool',
      'phone',
      'tablet',
      'laptop',
      'ios',
      'android',
      'crm',
      'productivity',
    ],
    domains: [
      'app',
      'saas',
      'platform',
      'software',
      'dashboard',
      'startup',
      'b2b',
      'onboarding',
      'ecommerce',
      'e commerce',
      'subscription',
    ],
    paramHints: { look: 'cinematic' },
    description:
      'a floating device slab — metal chassis, black glass, a live procedural UI on the screen',
  },
  {
    scene: 'CityGrid',
    keywords: [
      'real estate',
      'property',
      'properties',
      'realtor',
      'housing',
      'apartment',
      'skyline',
      'downtown',
      'landlord',
      'rental',
      'lettings',
      'urban planning',
    ],
    domains: ['city', 'urban', 'development', 'construction', 'mortgage', 'relocation'],
    // The one scene that is already a noir photograph: night, wet asphalt, lit windows, and
    // reflections doing the work. The grade is describing what is on screen, not overriding it.
    paramHints: { look: 'noir' },
    description: 'a city block on wet asphalt: towers, lit windows, moving traffic and reflections',
  },
  {
    scene: 'DataTowers',
    keywords: [
      'analytics',
      'metrics',
      'business intelligence',
      'big data',
      'telemetry',
      'observability',
      'data warehouse',
      'reporting',
      'forecasting',
      'machine learning',
    ],
    // 'ai' and 'ml' are domains, not keywords: "AI-powered" is a prefix on half the briefs
    // written today and says nothing about what the site SHOWS. "an AI-powered bakery" is a
    // bakery. The phrase 'machine learning' above is specific enough to stay a keyword.
    domains: ['ai', 'ml', 'data', 'insight', 'kpi', 'benchmark', 'measurement'],
    paramHints: {},
    description: 'extruded glass columns rising off a mirror plate — a skyline built out of metrics',
  },

  // ── The domain set ─────────────────────────────────────────────────────────────────────────
  {
    scene: 'FitnessRig',
    keywords: [
      'gym',
      'fitness',
      'workout',
      'personal trainer',
      'personal training',
      'crossfit',
      'strength',
      'bodybuilding',
      'pilates',
      'yoga',
      'athlete',
      'athletic',
      'supplement',
      'physiotherapy',
      'physio',
      'kettlebell',
      'barbell',
      'dumbbell',
    ],
    domains: ['sport', 'training', 'coaching', 'wellness', 'recovery', 'activewear'],
    paramHints: { density: 'dense', speed: 'energetic' },
    description:
      'a cast-iron kettlebell working through an endless rep above a rubber mat, with a loaded plate rack behind it',
    variants: ['kettlebell', 'barbell', 'plates'],
  },
  {
    scene: 'CulinaryTable',
    keywords: [
      'restaurant',
      // 'bakeries' is NOT the `bakery` + s that `matchWord` derives, so both forms have to be
      // spelled out. Same for 'properties' and 'watches' elsewhere in this file.
      'bakery',
      'bakeries',
      'baker',
      'pastry',
      'patisserie',
      'cafe',
      'coffee',
      'chef',
      'kitchen',
      'recipe',
      'menu',
      'catering',
      'dining',
      'bistro',
      'brunch',
      'pizza',
      'sushi',
      'butcher',
      'brewery',
      'winery',
      'sourdough',
      'food truck',
    ],
    domains: ['food', 'drink', 'hospitality', 'grocery', 'delivery kitchen', 'nutrition'],
    paramHints: { speed: 'calm', look: 'cinematic' },
    description:
      'a plated dish on a dark table under a warm overhead, with steam rising off it and garnish settling into place',
    variants: ['plate', 'bowl', 'board'],
  },
  {
    scene: 'FinanceFlow',
    keywords: [
      'fintech',
      'finance',
      'financial',
      'trading',
      'trader',
      'investment',
      'investing',
      'investor',
      // 'portfolio' alone is NOT this scene: a designer, a photographer and an architect all have
      // one, and at keyword weight it pulled every one of them onto a candlestick chart. The
      // phrase is unambiguous; the bare word is not, so it is not here at all.
      'investment portfolio',
      'banking',
      'bank',
      'payments',
      'stock market',
      'stocks',
      'equities',
      'crypto',
      'wealth',
      'accounting',
      'invoicing',
      'insurance',
      'hedge fund',
      'brokerage',
      'mortgage lender',
      'treasury',
    ],
    domains: ['analytics', 'platform', 'dashboard', 'metrics', 'market', 'capital', 'ledger', 'compliance'],
    paramHints: {},
    description:
      'a candlestick time series marching left to right, up and down bars colour-coded, with moving-average ribbons carrying travelling pulses above them',
    variants: ['candles', 'ribbon', 'both'],
  },
  {
    scene: 'TravelHorizon',
    keywords: [
      'travel',
      'travel agency',
      'tour',
      'tourism',
      'tourist',
      'holiday',
      'vacation',
      'itinerary',
      'destination',
      'hotel',
      'resort',
      'hostel',
      'safari',
      'cruise',
      'backpacking',
      'expedition',
      'national park',
      'hiking',
      'trekking',
      'road trip',
    ],
    domains: ['adventure', 'outdoors', 'landscape', 'wanderlust', 'booking', 'guide'],
    paramHints: { look: 'cinematic' },
    description:
      'receding flat-shaded low-poly ridges under a sun tracking its arc, with the whole palette warming and cooling as it moves',
    variants: ['dawn', 'dusk', 'alpine'],
  },
  {
    scene: 'AudioWaves',
    keywords: [
      'music',
      'music production',
      'audio',
      'sound',
      'podcast',
      'recording studio',
      'record label',
      'dj',
      'concert',
      'festival',
      'band',
      'album',
      'song',
      'mixing',
      'mastering',
      'speaker',
      'headphone',
      'vinyl',
      'radio',
      'soundtrack',
    ],
    domains: ['streaming', 'entertainment', 'nightlife', 'performance', 'acoustics'],
    // Nightlife: a lit stage in a dark room. `noir` drains, it does not desaturate — the brand
    // hue still comes through the bars, which is the whole reason `primary` exists.
    paramHints: { density: 'dense', speed: 'energetic', look: 'noir' },
    description:
      'a radial spectrum analyser built from real geometry — concentric rings of instanced bars playing a live-looking spectrum around a pulsing core',
    variants: ['radial', 'linear', 'sphere'],
  },
  {
    scene: 'FashionFabric',
    keywords: [
      'fashion',
      'apparel',
      'clothing',
      'textile',
      'fabric',
      'garment',
      'couture',
      'runway',
      'streetwear',
      'tailoring',
      'tailor',
      'lingerie',
      'denim',
      'knitwear',
      'upholstery',
      'curtains',
      'interior design',
      'bedding',
    ],
    domains: ['boutique', 'lookbook', 'collection', 'wardrobe', 'silk', 'linen'],
    paramHints: { speed: 'calm', look: 'cinematic' },
    description:
      'a large sheet of satin cloth flowing on travelling folds, its sheen sliding across the surface as it unfurls',
    variants: ['silk', 'linen', 'velvet'],
  },
  {
    scene: 'ArchStructure',
    keywords: [
      'architecture',
      'architect',
      'architectural',
      'structural',
      'civil engineering',
      'construction',
      'contractor',
      'builder',
      'pavilion',
      'facade',
      'surveying',
      'joinery',
      'renovation',
    ],
    domains: ['interiors', 'planning', 'blueprint', 'masonry'],
    paramHints: { look: 'cinematic' },
    description:
      "a building's structural frame from inside — a colonnade of bays marching away, assembling one bay at a time as light rakes down it",
    variants: ['colonnade', 'truss', 'dome'],
  },
  {
    scene: 'EduOrbit',
    keywords: [
      'school',
      'education',
      'educational',
      'course',
      'coding school',
      'learning',
      'elearning',
      'e learning',
      'tutor',
      'tutoring',
      'university',
      'college',
      'academy',
      'bootcamp',
      'curriculum',
      'student',
      'teacher',
      'classroom',
      'kids',
      'children',
      'library',
      'certification',
      'workshop series',
      // The scene IS a stack of books, so the book trade belongs to it outright — without these
      // a publisher's brief fell through to whatever else its copy happened to mention.
      'book',
      'bookshop',
      'bookstore',
      'publisher',
      'publishing',
    ],
    domains: ['training', 'knowledge', 'reading', 'literacy', 'research'],
    paramHints: {},
    description:
      'a stack of books with rings of knowledge orbiting it, the top cover lifting open on its spine as the orbits spread',
    variants: ['library', 'atom', 'graduation'],
  },
  {
    scene: 'MedicalHelix',
    keywords: [
      'healthcare',
      'health',
      'medical',
      'clinic',
      'hospital',
      'doctor',
      'dentist',
      'dental',
      'pharmacy',
      'pharma',
      'biotech',
      'laboratory',
      'genomics',
      'dna',
      'diagnostics',
      'nurse',
      'patient',
      'telehealth',
      'vaccine',
      'surgery',
      'veterinary',
      'therapist',
    ],
    domains: ['wellbeing', 'science', 'research', 'care', 'insurance claim', 'trial'],
    paramHints: {},
    description:
      'a DNA double helix turning on its axis, its base-pair rungs colour-coded, with electron rings orbiting around it',
    variants: ['dna', 'molecule', 'pulse'],
  },
  {
    scene: 'GameGrid',
    keywords: [
      'game',
      'gaming',
      'gamer',
      'esports',
      'video game',
      'game studio',
      'arcade',
      'metaverse',
      'twitch',
      'streamer',
      'console',
      'multiplayer',
      'speedrun',
      'indie game',
      'level design',
    ],
    domains: ['vr', 'entertainment', 'community', 'leaderboard', 'tournament', 'neon'],
    paramHints: { density: 'dense', speed: 'energetic' },
    description:
      'a neon voxel arena: a floor of instanced cubes rolling on a wave under bloom, with a bright player voxel running its lap',
    variants: ['arena', 'tunnel', 'maze'],
  },
  {
    scene: 'EcoBloom',
    keywords: [
      'plant',
      'nursery',
      'garden',
      'gardening',
      'botanical',
      'florist',
      'flower',
      'seeds',
      'greenhouse',
      'organic',
      'sustainability',
      'sustainable',
      'renewable',
      'permaculture',
      'farm',
      'farming',
      'agriculture',
      'compost',
      'skincare',
      'landscaping',
      'forestry',
    ],
    domains: ['eco', 'environment', 'green', 'climate', 'solar', 'natural', 'wellness'],
    paramHints: { speed: 'calm', look: 'dreamy' },
    description:
      'a plant growing out of the ground — branches recursing outward, leaves unfurling and swaying on the wind',
    variants: ['sapling', 'vine', 'fern'],
  },
  {
    scene: 'LuxuryPrism',
    keywords: [
      'luxury',
      'luxury brand',
      'luxury watch',
      'watch',
      'watches',
      'watchmaker',
      'jewellery',
      'jewelry',
      'jeweller',
      'perfume',
      'fragrance',
      'diamond',
      'champagne',
      'whisky',
      'whiskey',
      'bespoke',
      'atelier',
      'haute',
      'heirloom',
    ],
    domains: ['premium', 'flagship', 'boutique', 'craftsmanship', 'gift', 'collector'],
    paramHints: { density: 'sparse', speed: 'calm', look: 'cinematic' },
    description:
      'faceted crystal on a polished plinth under a jewellery-counter light rig, glints travelling across the cuts as light shafts rake down',
    variants: ['obelisk', 'cluster', 'facet'],
  },
];

/**
 * The safety net when a brief names no recognisable subject: cheapest scene in the set, and the
 * one a model that ignores every instruction in `renderSceneMatchPrompt()` still mounts something
 * valid with. It is NOT presented as "the choice" — see `renderSceneMatchPrompt()`, which says
 * plainly that no catalogue scene DEPICTS this subject, and asks for the closest abstract mood,
 * branded, rather than for a depiction the catalogue does not contain.
 */
const DEFAULT_SCENE = 'ShaderGradient';
/** The runner-up named alongside {@link DEFAULT_SCENE} as a second craft reference to read. */
const DEFAULT_RUNNER_UP = 'GlassBlob';

/**
 * Shortest keyword that may match as a PREFIX (`education` -> `educational`).
 *
 * Six, not four: at four, `watch` would fire on "watching", `game` on "gamer's" and `plant` on
 * "planting a flag". Every shorter form that genuinely matters is spelled out in the lists above,
 * which is slower to write and far more predictable to read.
 */
const PREFIX_MIN = 6;

/**
 * Shortest keyword that may be de-pluralised (`payments` -> `payment`).
 *
 * Four, so stemming can never manufacture a fragment: `ads` -> `ad` and `ios` -> `io` are exactly
 * the kind of two-letter stub that collides with something real. Words ending `ss` are exempt for
 * the same reason — `fitness` -> `fitnes` is not a stem, and `business` -> `busines` is worse.
 */
const SINGULAR_MIN = 4;

/** Scoring weights. Phrases outrank words, and a word you MEAN outranks a domain you merely touch. */
const WEIGHT = {
  keywordPhrase: 8,
  keywordExact: 5,
  keywordPrefix: 4,
  domainPhrase: 3,
  domainExact: 2,
  domainPrefix: 2,
} as const;

/** Tone words that override a scene's own `speed` hint. Deliberately short lists. */
const CALM_WORDS: readonly string[] = ['calm', 'minimal', 'minimalist', 'serene', 'understated', 'quiet', 'zen', 'subtle'];
const ENERGETIC_WORDS: readonly string[] = ['energetic', 'dynamic', 'bold', 'vibrant', 'loud', 'intense', 'punchy'];
/**
 * Tone words that override a scene's own `density` hint.
 *
 * NOTHING here may also be an {@link ENERGETIC_WORDS} entry. `bold` and `vibrant` used to be in
 * both, so the two most common words in marketing copy silently pushed a brief to the MAXIMUM
 * instance count AND the maximum rate together — the most expensive scene in the set, chosen by
 * an adjective. They mean energy, not quantity, so energy is where they live. Every word below
 * genuinely describes how MUCH is on screen.
 */
const DENSE_WORDS: readonly string[] = ['dense', 'maximal', 'busy', 'packed', 'layered', 'rich'];
/** The other end of the same axis. */
const SPARSE_WORDS: readonly string[] = ['minimal', 'minimalist', 'sparse', 'understated', 'spare', 'airy'];

/** The prompt, reduced to the two forms every rule below is written against. */
interface Normalized {
  /** Lower-case alphanumeric tokens, punctuation gone. */
  readonly tokens: readonly string[];
  /** `tokens` joined by single spaces, padded at both ends so phrase matching gets word boundaries. */
  readonly padded: string;
}

function normalize(prompt: string): Normalized {
  const tokens = prompt
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return { tokens, padded: ` ${tokens.join(' ')} ` };
}

/** `phrase` appears as a whole run of words. `'real estate'` also catches "real-estate". */
function hasPhrase(text: Normalized, phrase: string): boolean {
  return text.padded.indexOf(` ${phrase} `) !== -1;
}

/**
 * How a single word matched, or `null`. Exact, plural and singular all beat a prefix.
 *
 * Matching is SYMMETRIC: `book` matches the token "books" and `payments` matches the token
 * "payment". Pluralising forward only — which is what this did — meant every plural-only keyword
 * in the catalogue ("payments", "books", "flowers") was dead against a singular brief, so "payment
 * processing" matched nothing at all. Because it is symmetric, a row needs ONE of the two forms:
 * carrying both double-counts the same word and skews the ties that catalogue order breaks.
 */
function matchWord(text: Normalized, word: string): 'exact' | 'prefix' | null {
  const plural = `${word}s`;
  const singular =
    word.length >= SINGULAR_MIN && word.endsWith('s') && !word.endsWith('ss')
      ? word.slice(0, -1)
      : null;

  let prefixed = false;
  for (const token of text.tokens) {
    if (token === word || token === plural || (singular !== null && token === singular)) {
      return 'exact';
    }
    if (word.length >= PREFIX_MIN && token.length > word.length && token.startsWith(word)) {
      prefixed = true;
    }
  }
  return prefixed ? 'prefix' : null;
}

/** One scene's score, plus the terms that earned it — the rationale is built from these. */
interface Scored {
  readonly entry: SceneCatalogEntry;
  readonly score: number;
  readonly matched: readonly string[];
}

function scoreEntry(entry: SceneCatalogEntry, text: Normalized): Scored {
  let score = 0;
  const matched: string[] = [];

  for (const keyword of entry.keywords) {
    if (keyword.indexOf(' ') !== -1) {
      if (hasPhrase(text, keyword)) {
        score += WEIGHT.keywordPhrase;
        matched.push(keyword);
      }
      continue;
    }
    const how = matchWord(text, keyword);
    if (how === 'exact') {
      score += WEIGHT.keywordExact;
      matched.push(keyword);
    } else if (how === 'prefix') {
      score += WEIGHT.keywordPrefix;
      matched.push(keyword);
    }
  }

  for (const domain of entry.domains) {
    if (domain.indexOf(' ') !== -1) {
      if (hasPhrase(text, domain)) score += WEIGHT.domainPhrase;
      continue;
    }
    const how = matchWord(text, domain);
    if (how === 'exact') score += WEIGHT.domainExact;
    else if (how === 'prefix') score += WEIGHT.domainPrefix;
  }

  return { entry, score, matched };
}

/** Tone modifiers read straight off the brief. They override the scene's own hints. */
function applyTone(text: Normalized, params: SceneParams): void {
  if (ENERGETIC_WORDS.some((word) => matchWord(text, word) !== null)) params.speed = 'energetic';
  else if (CALM_WORDS.some((word) => matchWord(text, word) !== null)) params.speed = 'calm';

  if (DENSE_WORDS.some((word) => matchWord(text, word) !== null)) params.density = 'dense';
  else if (SPARSE_WORDS.some((word) => matchWord(text, word) !== null)) params.density = 'sparse';
}

/** Options for {@link matchScene}. */
export interface MatchSceneOptions {
  /**
   * Brand colours already extracted from the brief, most important first. `[0]` becomes
   * `params.primary` and `[1]` becomes `params.accent`. Any CSS colour string is fine.
   */
  brandColors?: readonly string[];
}

/** What {@link matchScene} returns. */
export interface SceneMatch {
  /** The winning scene name. Always a real, mountable scene. */
  scene: string;
  /** The params to compose it with. Plain, serialisable, safe to `JSON.stringify` into a prompt. */
  params: SceneParams;
  /** The next-best scene, offered as the one alternative the model may take instead. */
  runnerUp: string;
  /** Human-readable "why", for logs and for the prompt block. */
  rationale: string;
}

/**
 * Choose the scene a brief is ABOUT, and the params to wear it in.
 *
 * Deterministic and total: it always returns a mountable scene, falling back to the abstract
 * gradient when the brief names nothing showable (a consultancy, a personal site). Scoring is
 * weighted keyword matching — phrases outrank single words, words a scene MEANS outrank domains it
 * merely touches, and an exact score tie is broken by catalogue order, so the same prompt is
 * guaranteed to produce the same answer forever.
 *
 * @example
 * matchScene('a gym landing page');
 * // { scene: 'FitnessRig', params: { density: 'dense', speed: 'energetic' }, runnerUp: …, rationale: … }
 *
 * @example
 * matchScene('artisan bakery', { brandColors: ['#8b5e34', '#f4e3c1'] });
 * // { scene: 'CulinaryTable', params: { speed: 'calm', look: 'cinematic', primary: '#8b5e34', … }, … }
 */
export function matchScene(prompt: string, opts?: MatchSceneOptions): SceneMatch {
  const text = normalize(prompt ?? '');

  // Stable by construction: `map` preserves catalogue order, and the reduction below only
  // replaces the leader on a STRICTLY higher score, so ties keep the earlier (more specific) row.
  const scored = SCENE_CATALOG.map((entry) => scoreEntry(entry, text));

  let best: Scored | null = null;
  let second: Scored | null = null;
  for (const candidate of scored) {
    if (candidate.score <= 0) continue;
    if (best === null || candidate.score > best.score) {
      second = best;
      best = candidate;
    } else if (second === null || candidate.score > second.score) {
      second = candidate;
    }
  }

  const params: SceneParams = {};
  let scene = DEFAULT_SCENE;
  let runnerUp = DEFAULT_RUNNER_UP;
  let rationale: string;

  if (best === null) {
    // No "(score N)" in this string is load-bearing: `sceneMatchIsFallback` in
    // `pipeline.service.ts` and `renderSceneMatchPrompt()`'s own confidence check both key off
    // that substring's absence to mean "nothing matched" — do not add one here.
    rationale =
      'no scene keywords matched the brief — no catalog scene names this subject, so ShaderGradient is offered only as a safety net, not a recommendation';
  } else {
    scene = best.entry.scene;
    runnerUp = second === null ? (scene === DEFAULT_SCENE ? DEFAULT_RUNNER_UP : DEFAULT_SCENE) : second.entry.scene;

    const hints = best.entry.paramHints;
    if (hints.density !== undefined) params.density = hints.density;
    if (hints.speed !== undefined) params.speed = hints.speed;
    if (hints.variant !== undefined) params.variant = hints.variant;
    if (hints.background !== undefined) params.background = hints.background;
    if (hints.look !== undefined) params.look = hints.look;

    // Only KEYWORDS are collected into `matched`, so a scene that won purely on domain words has
    // nothing to quote — say so rather than emitting "matched  (score 2)" into the build prompt.
    const terms = best.matched.slice(0, 4).map((term) => `"${term}"`).join(', ');
    rationale =
      (terms === ''
        ? `matched this brief's domain (score ${best.score})`
        : `matched ${terms} (score ${best.score})`) +
      (second === null ? '' : `; runner-up ${second.entry.scene} scored ${second.score}`);
  }

  applyTone(text, params);

  const brandColors = opts?.brandColors;
  if (brandColors && brandColors.length > 0) {
    const primary = brandColors[0];
    if (typeof primary === 'string' && primary.length > 0) params.primary = primary;
    const accent = brandColors[1];
    if (typeof accent === 'string' && accent.length > 0) params.accent = accent;
  }

  return { scene, params, runnerUp, rationale };
}

/**
 * Look a catalogue row up by scene name.
 *
 * @example
 * findSceneEntry('FitnessRig')?.variants; // ['kettlebell', 'barbell', 'plates']
 */
export function findSceneEntry(scene: string): SceneCatalogEntry | undefined {
  return SCENE_CATALOG.find((entry) => entry.scene === scene);
}

/** Every scene name in the catalogue, in catalogue order. */
export function sceneCatalogNames(): string[] {
  return SCENE_CATALOG.map((entry) => entry.scene);
}

/**
 * Render `params` as the JSX prop the template actually accepts: `params={{ … }}`.
 *
 * Hand-written rather than `JSON.stringify`ed so the output is valid JSX object-literal syntax —
 * single-quoted strings, unquoted keys — which is what the model has to copy verbatim.
 */
function renderParams(params: SceneParams): string {
  const parts: string[] = [];
  if (params.primary !== undefined) parts.push(`primary: '${params.primary}'`);
  if (params.accent !== undefined) parts.push(`accent: '${params.accent}'`);
  if (params.background !== undefined) parts.push(`background: '${params.background}'`);
  if (params.density !== undefined) parts.push(`density: '${params.density}'`);
  if (params.speed !== undefined) parts.push(`speed: '${params.speed}'`);
  if (params.variant !== undefined) parts.push(`variant: '${params.variant}'`);
  if (params.look !== undefined) parts.push(`look: '${params.look}'`);
  return parts.length === 0 ? '' : ` params={{ ${parts.join(', ')} }}`;
}

/**
 * True when the brief itself gave `matchScene` a real KEYWORD to key off, as opposed to a bare
 * DOMAIN overlap or an outright miss.
 *
 * Read straight off `rationale` instead of adding a field to `SceneMatch`: that return type is a
 * contract `pipeline.service.ts` already depends on (`sceneMatchIsFallback` parses this exact same
 * string for a related but different question — "did anything match at all"), and this module was
 * told not to change it without updating every caller. `scoreEntry` only ever pushes a term into
 * `matched` for a KEYWORD hit, never a domain one, so `rationale` starts with a quoted term
 * (`matched "kettlebell" …`) if and only if a keyword fired. A domain-only win ("an AI-powered
 * furniture store" ties DataTowers's `domains` list without the brief being about analytics) and a
 * total miss (the ShaderGradient safety net) both fail this check — and both deserve the same
 * honesty in the prompt: the catalogue has nothing confident to say about this brief's subject.
 */
function hasSubjectEvidence(match: SceneMatch): boolean {
  return /^matched "/.test(match.rationale);
}

/** The copy-paste JSX line every branch of {@link renderSceneMatchPrompt} ends up offering. */
function heroJsx(match: SceneMatch, props: string): string[] {
  return ['```tsx', `<Hero3D scene="${match.scene}"${props} className="h-[80vh]" />`, '```'];
}

/**
 * The one-line policy statement, verbatim in both branches below and asserted by
 * `scene-catalog.test.ts`.
 *
 * Deliberately a shared constant rather than two hand-written sentences: the whole defect this
 * rewrite fixes was two halves of one prompt block saying different things, and two copies of a
 * rule are exactly how that happens again.
 */
export const SCENE_POLICY_SENTENCE =
  'The 28-scene catalogue is FROZEN: pick the closest catalogue scene and BRAND it through ' +
  '`params`. Do NOT create a file under `components/three/scenes/`, do NOT edit `scene-params.ts` ' +
  'or `Hero3DLoader.tsx`, and do NOT hand-write geometry, materials, shaders or a `<Canvas>`.';

/**
 * The prompt block: names the catalogue scene this brief gets, the params to brand it with, and
 * the frozen-catalogue policy that governs both.
 *
 * IT IS AN INSTRUCTION, and that is the fix. The previous version presented the match as "a
 * reference, not a mandate" and then offered authoring a bespoke scene as an equally legitimate
 * second path — "ENCOURAGED, not a fallback plan" — while `THREE_D_RULE` and the
 * `react-three-fiber` skill both banned it outright. A model given two contradictory rules and no
 * tie-breaker picks one at random, and the measured outcome (2026-08-15) was six edits' worth of
 * hand-written WebGL plus two edited registry files.
 *
 * What this function owns deterministically, and now states without hedging: which catalogue scene
 * is closest, which params fit the brief's brand and tone, and — when nothing in the catalogue
 * DEPICTS the subject — that this is a mood choice rather than a depiction, which is honest
 * without being an invitation to invent one. The JSX is copy-paste ready and uses the real prop
 * names on `<Hero3D>` / `<Product3D>` / `<Scene3DStory>` / `<Scene3DBackdrop>` (`scene`, `params`).
 *
 * @example
 * const block = renderSceneMatchPrompt(matchScene('a gym landing page'));
 * // '## 3D scene — the catalogue is frozen …  <Hero3D scene="FitnessRig" params={{ density: 'dense', … }} … />'
 */
export function renderSceneMatchPrompt(match: SceneMatch): string {
  const entry = findSceneEntry(match.scene);
  const props = renderParams(match.params);
  const confident = hasSubjectEvidence(match);

  const lines: string[] = ['## 3D scene — the catalogue is frozen; brand this one', ''];

  if (confident) {
    lines.push(
      `Your scene: **${match.scene}**${entry ? ` — ${entry.description}.` : '.'}`,
      `Why: ${match.rationale}.`,
      '',
      SCENE_POLICY_SENTENCE,
      '',
      `Compose \`${match.scene}\` and use these params verbatim — they are this brief's brand fit, ` +
        'not a starting point to improve on:',
      '',
      ...heroJsx(match, props),
    );
  } else {
    lines.push(
      `No catalogue scene DEPICTS this brief's subject — ${match.rationale}. That is normal: ` +
        'eighteen of the 28 scenes depict something and the other ten are abstract on purpose, ' +
        'because not every product is a thing you can show.',
      '',
      SCENE_POLICY_SENTENCE,
      '',
      `So this is a MOOD choice, not a depiction. \`${match.scene}\` is the closest the catalogue ` +
        `has, \`${match.runnerUp}\` is the runner-up, and the palette and grade are what make ` +
        'either of them this brand rather than any other. An abstract scene in the right colours ' +
        'and the right grade reads as deliberate art direction; a hand-authored one reads as ' +
        'broken, every time, and costs you the build time the page needed.',
      '',
      ...heroJsx(match, props),
    );
  }

  lines.push(
    '',
    `- \`params\` is optional on every scene, and every field inside it is optional. ${
      match.params.primary !== undefined
        ? 'Pass at least the brand colours above: an unbranded scene is a wasted one.'
        : "Pass the brand's colours as `primary` / `accent` once the brief gives you any: an unbranded scene is a wasted one."
    }`,
    `- Use \`<Product3D scene="${match.scene}"${props} title="…" />\` instead of \`<Hero3D>\` when ` +
      'the scene depicts the thing the site sells: it gives the object the frame instead of ' +
      'putting copy over it.',
    `- Use \`<Scene3DStory scene="…"${props} steps={[…]} />\` for a scroll-driven section, and give ` +
      'it a DIFFERENT catalogue scene from the hero.',
    '- Never write your own `<Canvas>` and never import `three` / `@react-three/*` directly in ' +
      'PAGE code — compose `components/three/*` there. Those imports live inside the catalogue ' +
      'scene files, which you are not editing.',
  );

  if (entry?.variants && entry.variants.length > 1) {
    lines.push(
      '',
      `- **Variant — the cheapest lever for making \`${match.scene}\` specific to this brief.** It ` +
        `accepts \`variant\`: ${entry.variants
          .map((name) => `\`'${name}'\``)
          .join(' | ')} (default \`'${entry.variants[0]}'\`). Re-read the brief for which of these ` +
        'it actually describes — only use one of those strings.',
    );
  }

  lines.push(
    '',
    'Two more levers decide whether that scene reads as a component on a page or as the page ' +
      'itself. Both are optional and both are yours to pick from the brief:',
    '',
    `- **Framing.** \`<Hero3D>\` / \`<Product3D>\` / \`<Scene3DStory>\` take \`frame="bleed"\` — no border, no rounding, edge to edge — and \`<Scene3DBackdrop scene="${match.scene}"${props}>\` takes the WHOLE PAGE as its children and pins the scene behind every section. Use them when the scene is the site's one idea and the copy is short enough to live over it; keep the default \`frame="card"\` when the page has real reading to do.`,
    `- **Grade.** \`look\` is the render's exposure, vignette and depth of field: \`'natural'\` (unchanged) | \`'cinematic'\` | \`'noir'\` | \`'dreamy'\`. ${
      match.params.look === undefined
        ? 'This brief has no obvious grade, so none is set — leaving it off is a perfectly good answer.'
        : `\`'${match.params.look}'\` is already in the params above; only change it if the brief clearly asks for a different mood.`
    }`,
    '',
    `Second-closest scene in the catalogue, if the brief reads better as that one: ${match.runnerUp}. ` +
      'Those two are the choice. There is no third option, and there is no file to write.',
  );

  return lines.join('\n');
}
