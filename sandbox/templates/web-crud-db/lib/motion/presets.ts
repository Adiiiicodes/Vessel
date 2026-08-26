import type { StaggerName, TransitionName } from '@/lib/motion/theme';

/**
 * Art-direction presets.
 *
 * An art direction is a COORDINATED whole-page decision: type scale, spacing
 * rhythm and motion intensity all chosen together. Picking one preset and
 * applying it consistently is what makes a generated site look art-directed
 * instead of like a pile of default components.
 *
 * Pure data: no React, no browser APIs, no side effects, no randomness.
 */

/**
 * The five art directions. Each is a distinct point of view, not a theme swap.
 *
 * @example
 * const dir: ArtDirection = 'editorial';
 */
export type ArtDirection = 'editorial' | 'kinetic' | 'immersive-dark' | 'product' | 'minimal';

/**
 * All art-direction ids, in a stable order. Used for deterministic selection.
 *
 * @example
 * ART_DIRECTION_NAMES.map((id) => ART_DIRECTIONS[id].label);
 */
export const ART_DIRECTION_NAMES: readonly ArtDirection[] = [
  'editorial',
  'kinetic',
  'immersive-dark',
  'product',
  'minimal',
];

/**
 * The full specification for one art direction. Every field is a directly
 * usable value — Tailwind class strings for type and rhythm, token names from
 * `@/lib/motion/theme` for motion.
 *
 * @example
 * const spec: ArtDirectionSpec = ART_DIRECTIONS.product;
 * <section className={spec.rhythm.section}>
 *   <div className={spec.rhythm.container}>
 *     <h1 className={spec.typeScale.display}>Title</h1>
 *     <p className={spec.typeScale.body}>Body copy</p>
 *   </div>
 * </section>
 */
export interface ArtDirectionSpec {
  /** Stable id, matches the key in `ART_DIRECTIONS`. */
  id: ArtDirection;
  /** Short human label for UI and logs. */
  label: string;
  /** One sentence on what this direction is and when to reach for it. */
  description: string;
  /** Adjectives that describe the feeling. Useful as writing guidance too. */
  mood: string;
  /** Tailwind class strings for the four type roles. Apply verbatim. */
  typeScale: { display: string; h1: string; h2: string; body: string };
  /** Tailwind spacing classes: vertical section padding, intra-group gap, page container. */
  rhythm: { section: string; gap: string; container: string };
  /** Motion budget for the whole page, expressed in theme tokens. */
  motion: {
    intensity: 'subtle' | 'medium' | 'high';
    defaultTransition: TransitionName;
    defaultStagger: StaggerName;
  };
  /** Short guidance on how to use colour within the semantic token set. */
  accents: string;
}

/**
 * The preset library. Keyed by `ArtDirection` so lookup is total and typed.
 *
 * @example
 * import { ART_DIRECTIONS, pickArtDirection } from '@/lib/motion/presets';
 * const spec = ART_DIRECTIONS[pickArtDirection('acme-coffee', 'blog')];
 */
export const ART_DIRECTIONS: Record<ArtDirection, ArtDirectionSpec> = {
  editorial: {
    id: 'editorial',
    label: 'Editorial',
    description:
      'A print-inspired direction: serif display type, a narrow measure, and a lot of quiet space. Motion is restrained so the words carry the page.',
    mood: 'considered, literary, unhurried, authoritative',
    typeScale: {
      display: 'font-serif text-5xl sm:text-6xl lg:text-7xl font-normal leading-[1.05] tracking-tight text-balance',
      h1: 'font-serif text-4xl sm:text-5xl font-normal leading-[1.1] tracking-tight text-balance',
      h2: 'font-serif text-2xl sm:text-3xl font-normal leading-snug tracking-tight',
      body: 'text-base sm:text-lg leading-relaxed text-muted-foreground',
    },
    rhythm: {
      section: 'py-24 sm:py-32 lg:py-40',
      gap: 'gap-8 sm:gap-10',
      container: 'mx-auto w-full max-w-3xl px-6',
    },
    motion: { intensity: 'subtle', defaultTransition: 'gentle', defaultStagger: 'loose' },
    accents:
      'Near-monochrome. Foreground on background for everything; spend the single accent on a rule, a drop cap, or a link underline. Never tint whole blocks.',
  },
  kinetic: {
    id: 'kinetic',
    label: 'Kinetic',
    description:
      'Loud, confident and grid-locked: heavy uppercase sans, hard edges, tight gutters and motion that snaps. Built for brands that want to be heard.',
    mood: 'bold, brutalist, energetic, unapologetic',
    typeScale: {
      display: 'font-sans text-6xl sm:text-7xl lg:text-8xl font-black uppercase leading-[0.85] tracking-tighter',
      h1: 'font-sans text-4xl sm:text-6xl font-extrabold uppercase leading-[0.9] tracking-tight',
      h2: 'font-sans text-2xl sm:text-4xl font-bold uppercase leading-none tracking-tight',
      body: 'text-base sm:text-lg font-medium leading-snug tracking-tight',
    },
    rhythm: {
      section: 'py-16 sm:py-20 lg:py-24',
      gap: 'gap-4 sm:gap-6',
      container: 'mx-auto w-full max-w-7xl px-4 sm:px-6',
    },
    motion: { intensity: 'high', defaultTransition: 'lively', defaultStagger: 'tight' },
    accents:
      'High contrast blocks. Fill entire panels with bg-primary text-primary-foreground and let them collide with plain background panels. Borders are structural, not decorative.',
  },
  'immersive-dark': {
    id: 'immersive-dark',
    label: 'Immersive Dark',
    description:
      'Cinematic dark canvas with generous glow and depth. Scroll drives ambient motion so the page feels like one continuous shot.',
    mood: 'atmospheric, premium, nocturnal, cinematic',
    typeScale: {
      display: 'font-sans text-5xl sm:text-7xl lg:text-8xl font-semibold leading-[0.95] tracking-tighter text-balance',
      h1: 'font-sans text-4xl sm:text-6xl font-semibold leading-tight tracking-tight text-balance',
      h2: 'font-sans text-2xl sm:text-4xl font-medium leading-tight tracking-tight',
      body: 'text-base sm:text-lg leading-relaxed text-muted-foreground',
    },
    rhythm: {
      section: 'py-28 sm:py-36 lg:py-44',
      gap: 'gap-10 sm:gap-14',
      container: 'mx-auto w-full max-w-6xl px-6',
    },
    motion: { intensity: 'high', defaultTransition: 'gentle', defaultStagger: 'normal' },
    accents:
      'Apply the dark class at the root. Keep surfaces near-black (bg-background / bg-card) and let one saturated accent hue supply every highlight — used as glow, gradient edges and hairline borders.',
  },
  product: {
    id: 'product',
    label: 'Product',
    description:
      'Clean, light and precise — the SaaS landing page done properly. Tasteful micro-motion on interactive parts, one hero moment, nothing else moves.',
    mood: 'trustworthy, crisp, engineered, calm',
    typeScale: {
      display: 'font-sans text-4xl sm:text-5xl lg:text-6xl font-semibold leading-[1.05] tracking-tight text-balance',
      h1: 'font-sans text-3xl sm:text-4xl lg:text-5xl font-semibold leading-tight tracking-tight text-balance',
      h2: 'font-sans text-xl sm:text-2xl font-semibold leading-snug tracking-tight',
      body: 'text-base leading-relaxed text-muted-foreground',
    },
    rhythm: {
      section: 'py-20 sm:py-24 lg:py-28',
      gap: 'gap-6 sm:gap-8',
      container: 'mx-auto w-full max-w-6xl px-6',
    },
    motion: { intensity: 'medium', defaultTransition: 'ui', defaultStagger: 'tight' },
    accents:
      'Light neutral base. Cards are bg-card with a border-border hairline; the accent appears only on the primary CTA, active states and small status dots. Resist gradients on text.',
  },
  minimal: {
    id: 'minimal',
    label: 'Minimal',
    description:
      'Near-static and extremely spare. Almost nothing animates, so the single signature moment lands hard. Whitespace is the design.',
    mood: 'quiet, exact, confident, gallery-like',
    typeScale: {
      display: 'font-sans text-4xl sm:text-5xl font-medium leading-[1.1] tracking-tight text-balance',
      h1: 'font-sans text-3xl sm:text-4xl font-medium leading-tight tracking-tight text-balance',
      h2: 'font-sans text-lg sm:text-xl font-medium leading-snug tracking-tight',
      body: 'text-base leading-relaxed text-muted-foreground',
    },
    rhythm: {
      section: 'py-32 sm:py-40',
      gap: 'gap-12 sm:gap-16',
      container: 'mx-auto w-full max-w-2xl px-6',
    },
    motion: { intensity: 'subtle', defaultTransition: 'gentle', defaultStagger: 'loose' },
    accents:
      'Two values only: foreground and background. Borders instead of fills, muted-foreground for anything secondary. One reveal on the hero is the entire motion budget.',
  },
};

/** Industry keyword families, checked in order. First match wins. */
interface IndustryRule {
  readonly directions: readonly ArtDirection[];
  readonly keywords: readonly string[];
}

const INDUSTRY_RULES: readonly IndustryRule[] = [
  {
    directions: ['product'],
    keywords: [
      'finance',
      'fintech',
      'bank',
      'banking',
      'payments',
      'invoice',
      'insurance',
      'saas',
      'dashboard',
      'analytics',
      'devtool',
      'developer',
      'enterprise',
      'crm',
      'b2b',
      'api',
      'security',
      'logistics',
      'health',
      'medical',
      'clinic',
    ],
  },
  {
    directions: ['immersive-dark', 'kinetic'],
    keywords: [
      'music',
      'band',
      'label',
      'art',
      'artist',
      'gallery',
      'game',
      'gaming',
      'esports',
      'creative',
      'agency',
      'studio',
      'film',
      'video',
      'motion',
      'fashion',
      'streetwear',
      'nightclub',
      'festival',
      'entertainment',
      'crypto',
      'web3',
      'design',
      'photography',
    ],
  },
  {
    directions: ['editorial'],
    keywords: [
      'blog',
      'news',
      'editorial',
      'magazine',
      'journal',
      'publishing',
      'newsletter',
      'law',
      'lawyer',
      'legal',
      'attorney',
      'advocacy',
      'nonprofit',
      'charity',
      'school',
      'university',
      'education',
      'research',
      'museum',
      'book',
      'author',
      'writer',
      'restaurant',
      'winery',
    ],
  },
  {
    directions: ['minimal'],
    keywords: ['portfolio', 'personal', 'resume', 'cv', 'archive', 'docs', 'documentation', 'wiki', 'handbook', 'manifesto'],
  },
];

/**
 * Deterministic 32-bit FNV-1a string hash. No `Math.random`, no `Date.now` —
 * the same input always yields the same number on the server and the client,
 * so anything derived from it is hydration-safe.
 *
 * @example
 * const index = stableHash('acme-coffee') % items.length;
 */
export function stableHash(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/** Find the art-direction family suggested by an industry hint, if any. */
function matchIndustry(hint: string): readonly ArtDirection[] | null {
  const normalized = hint.toLowerCase();
  const tokens = normalized.split(/[^a-z0-9]+/).filter(Boolean);
  const rule = INDUSTRY_RULES.find((candidate) =>
    candidate.keywords.some(
      (keyword) =>
        tokens.indexOf(keyword) !== -1 ||
        // Only match long keywords as substrings, so 'art' cannot match 'party'.
        (keyword.length >= 5 && normalized.indexOf(keyword) !== -1),
    ),
  );
  return rule ? rule.directions : null;
}

/**
 * Choose an art direction for a project. Deterministic: the same `seed` always
 * produces the same direction (so a rebuild never re-skins the site), while
 * different projects spread across the five directions.
 *
 * When `industryHint` matches a known family, the pick is confined to that
 * family — finance/SaaS leans `product`, creative/music/games leans
 * `immersive-dark` or `kinetic`, blog/news/law leans `editorial`.
 *
 * @example
 * const direction = pickArtDirection('acme-coffee');                  // stable across builds
 * const forBank = pickArtDirection('northgate', 'fintech dashboard'); // 'product'
 */
export function pickArtDirection(seed: string, industryHint?: string): ArtDirection {
  const matched = industryHint ? matchIndustry(industryHint) : null;
  const pool = matched && matched.length > 0 ? matched : ART_DIRECTION_NAMES;
  const key = seed.length > 0 ? seed : 'astra';
  return pool[stableHash(key) % pool.length];
}
