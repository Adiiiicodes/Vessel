/**
 * Tailwind's view of the Vessel design system.
 *
 * Two colour vocabularies live here on purpose. The shadcn set (`background`,
 * `card`, `primary`, `border`, …) is what the `components/ui/*` primitives are
 * written against and reads HSL channels; the `vessel` set is the product
 * palette and reads RGB channels. Both resolve to variables in `globals.css`,
 * and the shadcn HSL block there is derived from the same colours — so the two
 * agree by construction rather than by anybody remembering to update both.
 */

import typography from '@tailwindcss/typography';
import type { Config } from 'tailwindcss';
import animate from 'tailwindcss-animate';

const config: Config = {
  darkMode: ['class'],
  content: ['./src/**/*.{js,ts,jsx,tsx,mdx}'],
  theme: {
    extend: {
      fontFamily: {
        sans: ['var(--font-dm-sans)', 'system-ui', 'sans-serif'],
        mono: ['var(--font-dm-mono)', 'monospace'],
        syne: ['var(--font-syne)', 'system-ui', 'sans-serif'],
        'dm-sans': ['var(--font-dm-sans)', 'system-ui', 'sans-serif'],
        'dm-mono': ['var(--font-dm-mono)', 'monospace'],
      },
      borderRadius: {
        lg: 'var(--radius)',
        md: 'calc(var(--radius) - 2px)',
        sm: 'calc(var(--radius) - 4px)',
      },
      colors: {
        /**
         * THE VESSEL SCALE. Every one of these is a CSS variable defined in
         * `src/app/globals.css`; none of them is a colour. That indirection is
         * the whole point — `bg-vessel-surface` follows the theme, `bg-[#0d1117]`
         * does not, and before T093 there were 423 of the latter.
         *
         * The `<alpha-value>` placeholder is what makes `text-vessel-muted/60`
         * work: Tailwind substitutes the modifier into it, which it cannot do
         * for a bare `var(--x)`. That is why the variables are RGB CHANNELS.
         */
        vessel: {
          bg: 'rgb(var(--vessel-bg-rgb) / <alpha-value>)',
          'bg-deep': 'rgb(var(--vessel-bg-deep-rgb) / <alpha-value>)',
          surface: 'rgb(var(--vessel-surface-rgb) / <alpha-value>)',
          raised: 'rgb(var(--vessel-raised-rgb) / <alpha-value>)',
          elevated: 'rgb(var(--vessel-elevated-rgb) / <alpha-value>)',
          text: 'rgb(var(--vessel-text-rgb) / <alpha-value>)',
          dim: 'rgb(var(--vessel-dim-rgb) / <alpha-value>)',
          muted: 'rgb(var(--vessel-muted-rgb) / <alpha-value>)',
          accent: 'rgb(var(--vessel-accent-rgb) / <alpha-value>)',
          'accent-2': 'rgb(var(--vessel-accent-2-rgb) / <alpha-value>)',
          'on-accent': 'rgb(var(--vessel-on-accent-rgb) / <alpha-value>)',
          ok: 'rgb(var(--vessel-ok-rgb) / <alpha-value>)',
          warn: 'rgb(var(--vessel-warn-rgb) / <alpha-value>)',
          danger: 'rgb(var(--vessel-danger-rgb) / <alpha-value>)',
          /* Whole colours: the alpha IS the meaning. A hairline is 7% white. */
          line: 'var(--vessel-border)',
          'line-strong': 'var(--vessel-border-strong)',
        },
        primary: {
          DEFAULT: 'hsl(var(--primary))',
          foreground: 'hsl(var(--primary-foreground))',
        },
        background: 'hsl(var(--background))',
        foreground: 'hsl(var(--foreground))',
        card: {
          DEFAULT: 'hsl(var(--card))',
          foreground: 'hsl(var(--card-foreground))',
        },
        popover: {
          DEFAULT: 'hsl(var(--popover))',
          foreground: 'hsl(var(--popover-foreground))',
        },
        secondary: {
          DEFAULT: 'hsl(var(--secondary))',
          foreground: 'hsl(var(--secondary-foreground))',
        },
        muted: {
          DEFAULT: 'hsl(var(--muted))',
          foreground: 'hsl(var(--muted-foreground))',
        },
        accent: {
          DEFAULT: 'hsl(var(--accent))',
          foreground: 'hsl(var(--accent-foreground))',
        },
        destructive: {
          DEFAULT: 'hsl(var(--destructive))',
          foreground: 'hsl(var(--destructive-foreground))',
        },
        border: 'hsl(var(--border))',
        input: 'hsl(var(--input))',
        ring: 'hsl(var(--ring))',
        chart: {
          '1': 'hsl(var(--chart-1))',
          '2': 'hsl(var(--chart-2))',
          '3': 'hsl(var(--chart-3))',
          '4': 'hsl(var(--chart-4))',
          '5': 'hsl(var(--chart-5))',
        },
      },
      animation: {
        'scale-up-center':
          'scale-up-center 0.4s cubic-bezier(0.175, 0.885, 0.320, 1.275) both',
        'fade-in': 'fade-in 0.3s cubic-bezier(0.190, 1.000, 0.220, 1.000) both',
        'fade-out':
          'fade-out 0.3s cubic-bezier(0.190, 1.000, 0.220, 1.000) both',
        'fade-in-top': 'fade-in-top 0.35s cubic-bezier(0.4, 0, 0.2, 1) both',
        'fade-in-bottom':
          'fade-in-bottom 0.35s cubic-bezier(0.4, 0, 0.2, 1) both',
        'fade-in-left': 'fade-in-left 0.35s cubic-bezier(0.4, 0, 0.2, 1) both',
        'fade-in-right': 'fade-in-right 0.35s cubic-bezier(0.4, 0, 0.2, 1) both',
        spinner: 'spinner 1s linear infinite',
        'glow-pulse': 'glow-pulse 2s ease-in-out infinite',
      },
      keyframes: {
        'scale-up-center': {
          '0%': { transform: 'scale(.5)' },
          to: { transform: 'scale(1)' },
        },
        'fade-in': {
          '0%': { opacity: '0' },
          to: { opacity: '1' },
        },
        'fade-out': {
          '0%': { opacity: '1' },
          '100%': { opacity: '0' },
        },
        'fade-in-top': {
          '0%': {
            transform: 'translateY(-25px)',
            opacity: '0',
          },
          to: {
            transform: 'translateY(0)',
            opacity: '1',
          },
        },
        'fade-in-bottom': {
          '0%': {
            transform: 'translateY(25px)',
            opacity: '0',
          },
          to: {
            transform: 'translateY(0)',
            opacity: '1',
          },
        },
        'fade-in-left': {
          '0%': {
            transform: 'translateX(-25px)',
            opacity: '0',
          },
          to: {
            transform: 'translateX(0)',
            opacity: '1',
          },
        },
        'fade-in-right': {
          '0%': {
            transform: 'translateX(25px)',
            opacity: '0',
          },
          to: {
            transform: 'translateX(0)',
            opacity: '1',
          },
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
        'glow-pulse': {
          '0%, 100%': { boxShadow: '0 0 12px var(--vessel-glow-soft)' },
          '50%': { boxShadow: '0 0 24px var(--vessel-glow)' },
        },
      },
    },
  },
  plugins: [animate, typography],
};
export default config;
