import * as React from 'react';

import { cn } from '@/lib/utils';

/**
 * Art direction for {@link Poster}.
 *
 * - `brand` (default) — saturated primary/accent wash. Follows the page theme.
 * - `dark` — pins the dark token scope (adds the `dark` class), deep cinematic glow.
 * - `light` — airy, low-contrast wash. Follows the page theme.
 */
export type PosterVariant = 'dark' | 'light' | 'brand';

export interface PosterProps extends React.ComponentPropsWithoutRef<'div'> {
  /** Art direction. Defaults to `'brand'`. */
  variant?: PosterVariant;
}

interface PosterRecipe {
  /** Token scope + base surface classes for the root element. */
  scope: string;
  /** Broad multi-stop wash painted across the whole surface. */
  wash: string;
  /** Slow conic sheen sitting behind the blobs. */
  sheen: string;
  /** Three soft blurred blobs: top-left, right, bottom. */
  blobs: readonly [string, string, string];
  /** Edge darkening so overlaid text always has contrast. */
  vignette: string;
  /** Tailwind opacity class for the film grain. */
  grain: string;
}

/** Code-drawn film grain: one inline feTurbulence tile, no network, no asset file. */
const GRAIN =
  `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='160'` +
  `%3E%3Cfilter id='g'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.85' numOctaves='3'` +
  ` stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='160' height='160' filter='url(%23g)'` +
  ` opacity='0.55'/%3E%3C/svg%3E")`;

/** Hairline technical grid, faded out toward the edges by the mask below. */
const GRID =
  'repeating-linear-gradient(to right, hsl(var(--border) / 0.55) 0 1px, transparent 1px 72px),' +
  'repeating-linear-gradient(to bottom, hsl(var(--border) / 0.55) 0 1px, transparent 1px 72px)';

const GRID_MASK = 'radial-gradient(75% 60% at 50% 40%, #000 0%, transparent 78%)';

const RECIPES: Record<PosterVariant, PosterRecipe> = {
  brand: {
    scope: 'bg-background',
    wash:
      'radial-gradient(115% 85% at 10% 5%, hsl(var(--primary) / 0.28), transparent 60%),' +
      'radial-gradient(85% 75% at 90% 12%, hsl(var(--accent) / 0.55), transparent 62%),' +
      'radial-gradient(120% 95% at 45% 105%, hsl(var(--ring) / 0.30), transparent 60%)',
    sheen:
      'conic-gradient(from 195deg at 50% 50%, hsl(var(--primary) / 0.30), hsl(var(--accent) / 0.55),' +
      ' hsl(var(--muted) / 0.35), hsl(var(--ring) / 0.28), hsl(var(--primary) / 0.30))',
    blobs: [
      'radial-gradient(circle at 50% 50%, hsl(var(--primary) / 0.40), transparent 68%)',
      'radial-gradient(circle at 50% 50%, hsl(var(--accent) / 0.65), transparent 70%)',
      'radial-gradient(circle at 50% 50%, hsl(var(--ring) / 0.35), transparent 70%)',
    ],
    vignette: 'radial-gradient(115% 90% at 50% 25%, transparent 40%, hsl(var(--background) / 0.85) 100%)',
    grain: 'opacity-[0.14]',
  },
  dark: {
    scope: 'dark bg-background text-foreground',
    wash:
      'radial-gradient(110% 85% at 15% 0%, hsl(var(--primary) / 0.16), transparent 55%),' +
      'radial-gradient(85% 80% at 88% 10%, hsl(var(--ring) / 0.28), transparent 60%),' +
      'radial-gradient(130% 110% at 50% 112%, hsl(var(--accent) / 0.55), transparent 62%)',
    sheen:
      'conic-gradient(from 220deg at 50% 50%, hsl(var(--ring) / 0.30), hsl(var(--primary) / 0.16),' +
      ' hsl(var(--accent) / 0.55), hsl(var(--ring) / 0.30))',
    blobs: [
      'radial-gradient(circle at 50% 50%, hsl(var(--primary) / 0.22), transparent 68%)',
      'radial-gradient(circle at 50% 50%, hsl(var(--ring) / 0.38), transparent 70%)',
      'radial-gradient(circle at 50% 50%, hsl(var(--accent) / 0.60), transparent 70%)',
    ],
    vignette: 'radial-gradient(120% 95% at 50% 20%, transparent 35%, hsl(var(--background) / 0.92) 100%)',
    grain: 'opacity-[0.18]',
  },
  light: {
    scope: 'bg-background',
    wash:
      'radial-gradient(110% 85% at 12% 8%, hsl(var(--muted) / 0.90), transparent 60%),' +
      'radial-gradient(90% 80% at 88% 15%, hsl(var(--accent) / 0.70), transparent 62%),' +
      'radial-gradient(120% 100% at 50% 108%, hsl(var(--secondary) / 0.80), transparent 60%)',
    sheen:
      'conic-gradient(from 180deg at 50% 50%, hsl(var(--accent) / 0.55), hsl(var(--muted) / 0.75),' +
      ' hsl(var(--secondary) / 0.65), hsl(var(--accent) / 0.55))',
    blobs: [
      'radial-gradient(circle at 50% 50%, hsl(var(--muted) / 0.90), transparent 68%)',
      'radial-gradient(circle at 50% 50%, hsl(var(--accent) / 0.75), transparent 70%)',
      'radial-gradient(circle at 50% 50%, hsl(var(--secondary) / 0.70), transparent 70%)',
    ],
    vignette: 'radial-gradient(115% 90% at 50% 30%, transparent 45%, hsl(var(--background) / 0.70) 100%)',
    grain: 'opacity-[0.10]',
  },
};

/**
 * The code-drawn hero fallback: layered gradients, soft blobs, a hairline grid and
 * SVG grain — no images, no fonts, no network. It is shown while a 3D scene is still
 * loading and whenever WebGL is unavailable, so it is usually the LCP element and has
 * to look good on its own.
 *
 * Pure presentation: no hooks, no state, no browser APIs, so it renders on the server
 * too. It fills its parent (`absolute inset-0`), so give the parent `relative` and a
 * height. Pass `className="relative"` to place it in normal flow instead.
 *
 * @example
 * // Standalone hero background
 * <section className="relative h-[70vh]">
 *   <Poster variant="dark" />
 *   <div className="relative z-10 flex h-full items-center justify-center">
 *     <h1 className="text-5xl font-semibold text-foreground">Ship something beautiful</h1>
 *   </div>
 * </section>
 *
 * @example
 * // Fallback for a 3D canvas
 * <R3FCanvas poster={<Poster variant="brand" />}>{scene}</R3FCanvas>
 */
export function Poster({ className, variant = 'brand', children, ...props }: PosterProps) {
  const recipe = RECIPES[variant];

  return (
    <div
      className={cn(
        'pointer-events-none absolute inset-0 h-full w-full overflow-hidden',
        recipe.scope,
        className,
      )}
      aria-hidden={children == null ? true : undefined}
      {...props}
    >
      <div className="absolute inset-0" style={{ backgroundImage: recipe.wash }} />
      <div
        className="absolute left-1/2 top-1/2 aspect-square w-[150%] -translate-x-1/2 -translate-y-1/2 rounded-full opacity-70 blur-3xl"
        style={{ backgroundImage: recipe.sheen }}
      />
      <div
        className="absolute -left-[12%] top-[4%] h-[52%] w-[52%] rounded-full blur-3xl"
        style={{ backgroundImage: recipe.blobs[0] }}
      />
      <div
        className="absolute -right-[10%] top-[26%] h-[46%] w-[46%] rounded-full blur-3xl"
        style={{ backgroundImage: recipe.blobs[1] }}
      />
      <div
        className="absolute -bottom-[16%] left-[20%] h-[48%] w-[48%] rounded-full blur-3xl"
        style={{ backgroundImage: recipe.blobs[2] }}
      />
      <div
        className="absolute inset-0 opacity-60"
        style={{ backgroundImage: GRID, maskImage: GRID_MASK, WebkitMaskImage: GRID_MASK }}
      />
      <div
        className={cn('absolute inset-0 mix-blend-soft-light', recipe.grain)}
        style={{ backgroundImage: GRAIN, backgroundSize: '160px 160px' }}
      />
      <div className="absolute inset-0" style={{ backgroundImage: recipe.vignette }} />
      {children == null ? null : (
        <div className="pointer-events-auto relative h-full w-full">{children}</div>
      )}
    </div>
  );
}
