// integrations/ — Third-party accounts a user connects to a project.
//
// One slice of the environment schema. Composed into the whole in
// ./index.ts; nothing imports a slice directly.

import { Type } from '@sinclair/typebox';

export const integrationsEnvSchema = {
  // GitHub App integration
  GITHUB_APP_ID: Type.String({ default: '' }),
  GITHUB_CLIENT_ID: Type.String({ default: '' }),
  GITHUB_CLIENT_SECRET: Type.String({ default: '' }),
  GITHUB_PRIVATE_KEY: Type.String({ default: '' }),
  GITHUB_WEBHOOK_SECRET: Type.String({ default: '' }),
  GITHUB_APP_SLUG: Type.String({ default: 'microdolphin-dev' }),
  GITHUB_TOKEN_ENCRYPTION_KEY: Type.String({ default: '' }),
  // Backend base URL — used to build the OAuth callback URL sent to GitHub
  // e.g. https://api.microdolphin.com  (no trailing slash)
  GITHUB_BACKEND_URL: Type.String({ default: 'http://localhost:3000' }),
  // Lab / test mode — expose /lab/* routes and bypass billing for the test user.
  // ALL default to empty/false so production is unaffected when unset.

  // Figma integration — ALL optional so the server boots without any of them.
  // When FIGMA_CLIENT_ID/SECRET are unset, /figma/connect returns 503.
  FIGMA_CLIENT_ID: Type.String({ default: '' }),
  FIGMA_CLIENT_SECRET: Type.String({ default: '' }),
  // Full OAuth redirect URL registered with the Figma app. Empty = derived as
  // {GITHUB_BACKEND_URL}/figma/callback (same backend base the github flow uses).
  FIGMA_OAUTH_REDIRECT: Type.String({ default: '' }),
  // Frontend base the backend redirects to after a successful Figma OAuth
  // (→ {FIGMA_FRONTEND_URL}/figma/connected). Empty = falls back to
  // APP_FRONTEND_URL. Set this to your LOCAL frontend (e.g. http://localhost:3001)
  // so local testing lands on the local UI instead of production.
  FIGMA_FRONTEND_URL: Type.String({ default: '' }),
  // AES-256-GCM key (base64, 32 bytes). Empty = falls back to
  // GITHUB_TOKEN_ENCRYPTION_KEY so one key can cover both integrations.
  FIGMA_TOKEN_ENCRYPTION_KEY: Type.String({ default: '' }),
  FIGMA_API_BASE: Type.String({ default: 'https://api.figma.com' }),
  // When 'true' (default) the container env gets ANTON_FIGMA_VISION/
  // DAX_FIGMA_VISION=true for generations with a Figma frame attached.
  FIGMA_VISION_ENABLED: Type.String({ default: 'true' }),

  // '1' enables the faithful-Figma import path (pixel-accurate rebuild from the
  // frame) instead of the interpretive one.
  FIGMA_FAITHFUL_HOME: Type.String({ default: '' }),
  // Where the faithful importer caches downloaded frame assets.
  FIGMA_FAITHFUL_CACHE_DIR: Type.String({ default: '.figma-faithful-cache' }),
};
