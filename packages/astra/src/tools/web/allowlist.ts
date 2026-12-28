// Hosts `webfetch` accepts without a prior `websearch` result: well-known documentation. This only gives the model an early, readable
// refusal; the host broker (src/services/astra-broker/search/allowlist.ts) enforces the same rule and is the authority. Keep the two
// lists identical (tests/unit/astra-broker pins it). A host matches itself and its subdomains.
export const DOCS_ALLOWLIST: readonly string[] = [
  'developer.mozilla.org',
  'web.dev',
  'w3.org',
  'caniuse.com',
  'nodejs.org',
  'typescriptlang.org',
  'nextjs.org',
  'react.dev',
  'reactnative.dev',
  'expo.dev',
  'tailwindcss.com',
  'threejs.org',
  'pmnd.rs',
  'npmjs.com',
  'github.com',
  'raw.githubusercontent.com',
  'tanstack.com',
  'zod.dev',
  'fastify.dev',
  'orm.drizzle.team',
  'ui.shadcn.com',
  'radix-ui.com',
  'motion.dev',
  'gsap.com',
  'lucide.dev',
  'vitest.dev',
  'vite.dev',
  'postgresql.org',
  'neon.com',
  'docs.stripe.com',
];

export function hostAllowed(host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, '');
  return DOCS_ALLOWLIST.some((entry) => name === entry || name.endsWith(`.${entry}`));
}
