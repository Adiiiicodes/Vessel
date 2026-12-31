/**
 * Tailwind's view of the Vessel design system.
 *
 * ONE PALETTE, TWO VOCABULARIES. The `vessel` scale is the product palette. The
 * stock component names (`background`, `card`, `primary`, `border`, …) are what
 * the `components/ui/*` primitives are written against, and they are ALIASES of
 * the same variables — not a second set of values that somebody has to remember
 * to update. Change `--vessel-accent-rgb` in `globals.css` and `bg-primary`
 * moves with `bg-vessel-accent`, in both themes and under any editor theme.
 */

import typography from '@tailwindcss/typography';
import type { Config } from 'tailwindcss';
import animate from 'tailwindcss-animate';

/** A palette channel triple, with Tailwind's alpha slot. */
const channel = (name: string): string => `rgb(var(--vessel-${name}-rgb) / <alpha-value>)`;

const config: Config = {
  darkMode: ['class'],
  content: ['./src/**/*.{js,ts,jsx,tsx,mdx}'],
  theme: {
    extend: {
      fontFamily: {
        /** Hanken Grotesk: every label, paragraph and control. */
        sans: ['var(--font-sans)', 'system-ui', 'sans-serif'],
        /** Bricolage Grotesque: headlines. Prefer the `.display` class, which
         *  also sets its width and weight. */
        display: ['var(--font-display)', 'system-ui', 'sans-serif'],
        /** Spline Sans Mono: code, paths, numbers that line up. */
        mono: ['var(--font-mono)', 'ui-monospace', 'monospace'],
      },
      borderRadius: {
        lg: 'var(--radius)',
        md: 'calc(var(--radius) - 4px)',
        sm: 'calc(var(--radius) - 8px)',
      },
      boxShadow: {
        /** The one shadow: for layers that float over the workbench. */
        float: 'var(--vessel-shadow-float)',
      },
      transitionTimingFunction: {
        spring: 'var(--vessel-spring)',
        out: 'var(--vessel-ease)',
      },
      colors: {
        /**
         * THE VESSEL SCALE. Every one of these is a CSS variable defined in
         * `src/app/globals.css`; none of them is a colour. `bg-vessel-surface`
         * follows the theme, `bg-[#15211b]` does not.
         *
         * The `<alpha-value>` placeholder is what makes `text-vessel-muted/60`
         * work: Tailwind substitutes the modifier into it, which it cannot do
         * for a bare `var(--x)`. That is why the variables are RGB CHANNELS.
         */
        vessel: {
          bg: channel('bg'),
          'bg-deep': channel('bg-deep'),
          surface: channel('surface'),
          raised: channel('raised'),
          elevated: channel('elevated'),
          text: channel('text'),
          dim: channel('dim'),
          muted: channel('muted'),
          accent: channel('accent'),
          'accent-2': channel('accent-2'),
          'on-accent': channel('on-accent'),
          field: channel('field'),
          'on-field': channel('on-field'),
          /* State colours for text ON the field, which does not change with
           * the theme and so cannot borrow the theme's state colours. */
          'field-ok': channel('field-ok'),
          'field-warn': channel('field-warn'),
          'field-danger': channel('field-danger'),
          ok: channel('ok'),
          warn: channel('warn'),
          danger: channel('danger'),
          'on-danger': channel('on-danger'),
          /* Whole colours: the alpha IS the meaning. A hairline is 10% ink. */
          line: 'var(--vessel-border)',
          'line-strong': 'var(--vessel-border-strong)',
        },
        /* The stock names, as aliases. */
        background: channel('bg'),
        foreground: channel('text'),
        card: { DEFAULT: channel('surface'), foreground: channel('text') },
        popover: { DEFAULT: channel('elevated'), foreground: channel('text') },
        primary: { DEFAULT: channel('accent'), foreground: channel('on-accent') },
        secondary: { DEFAULT: channel('raised'), foreground: channel('text') },
        muted: { DEFAULT: channel('raised'), foreground: channel('muted') },
        /* The stock "accent" is a hover and focus highlight, not the brand
         * colour: ink at 9%, so it shows on every surface in both themes
         * (`elevated` is white in the light one and would vanish on a menu). */
        accent: {
          DEFAULT: 'rgb(var(--vessel-text-rgb) / calc(0.09 * <alpha-value>))',
          foreground: channel('text'),
        },
        destructive: { DEFAULT: channel('danger'), foreground: channel('on-danger') },
        border: 'var(--vessel-border)',
        input: 'var(--vessel-border-strong)',
        ring: channel('accent'),
      },
      animation: {
        'fade-in': 'fade-in 0.2s var(--vessel-ease) both',
        'pop-in': 'pop-in 0.26s var(--vessel-spring) both',
        'expand-in': 'expand-in 0.32s var(--vessel-spring) both',
        spinner: 'spinner 1s linear infinite',
      },
      keyframes: {
        'fade-in': {
          from: { opacity: '0' },
          to: { opacity: '1' },
        },
        /* A layer arriving from where it was asked for. Pair it with an
         * `origin-[…]` utility so it grows out of its trigger. */
        'pop-in': {
          from: { opacity: '0', transform: 'scale(0.92)' },
          to: { opacity: '1', transform: 'scale(1)' },
        },
        /* A block opening downward: put it on a `grid` wrapper whose only
         * child is `min-h-0 overflow-hidden`. Mount-only, so closing is still
         * an immediate removal. */
        'expand-in': {
          from: { gridTemplateRows: '0fr', opacity: '0' },
          to: { gridTemplateRows: '1fr', opacity: '1' },
        },
        spinner: {
          '0%': { opacity: '1' },
          '10%': { opacity: '0.7' },
          '20%': { opacity: '0.3' },
          '35%': { opacity: '0.2' },
          '50%': { opacity: '0.1' },
          '75%': { opacity: '0.05' },
          '100%': { opacity: '0' },
        },
      },
    },
  },
  plugins: [animate, typography],
};
export default config;
