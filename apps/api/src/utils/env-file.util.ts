// Secret-bearing dotenv files must never leave the sandbox.
//
// The platform writes REAL credentials into a generated app's env files at
// preview-boot time, deliberately outside the LLM loop (the engine's subprocess
// env scrubs them, so core-services writes the file itself just before the dev
// server starts):
//
//   /app/.env.local     DATABASE_URL, NEON_URL, AUTH_SECRET   provisionAppDatabase()
//   /app/.env           EXPO_PUBLIC_API_URL                   bootMobileBackendBestEffort()
//   /app/server/.env    DATABASE_URL, NEON_URL, AUTH_SECRET   provisionMobileBackend()
//
// and, once app payments is enabled, MD_PAY_PROJECT_TOKEN / MD_PAY_RELAY_SECRET.
//
// Two artifact paths carry /app out of the container and NEITHER filtered these:
// `extractWorkspace()`'s in-container zip, which feeds both the user's download
// and the retroactive `POST /push-project/:projectId` GitHub push. So a live
// Neon DSN and the app's auth secret have been shipping in both.
//
// (The partial-gen delivery path is unaffected — `collectChangeSet` builds from
// `git ls-files --others --exclude-standard`, which already honours .gitignore.)
//
// The exclusion list is a CLOSED SET of the filenames Next.js, Expo and dotenv
// actually load. Example/template files carry no secret and are genuinely useful
// in a user's repo, so `.env.example` and friends are deliberately kept.

/**
 * Dotenv filenames that a framework loads at runtime, and which therefore may
 * hold a live credential. Ordered longest-suffix-last purely for readability.
 *
 * NOT included, on purpose: `.env.example`, `.env.sample`, `.env.template`,
 * `.env.dist` — these are documentation, never loaded, and users want them.
 */
export const SECRET_ENV_BASENAMES: readonly string[] = [
  '.env',
  '.env.local',
  '.env.development',
  '.env.development.local',
  '.env.production',
  '.env.production.local',
  '.env.test',
  '.env.test.local',
  '.env.staging',
  '.env.staging.local',
];

const SECRET_ENV_SET: ReadonlySet<string> = new Set(SECRET_ENV_BASENAMES);

/**
 * True when `path` names a dotenv file that may carry a live credential.
 *
 * Matches on the BASENAME, so it catches nested copies (`server/.env`) without
 * matching an unrelated file that merely ends in `.env` (`config/staging.env`),
 * which the content secret-scan covers instead.
 *
 * Accepts both `foo/.env` and `./foo/.env` — AdmZip entry names arrive with a
 * `./` prefix from `zip -r … .`.
 */
export function isSecretBearingEnvFile(path: string): boolean {
  const basename = path.split('/').pop() ?? '';
  return SECRET_ENV_SET.has(basename);
}

/**
 * The same closed set rendered as `zip --exclude` arguments, so the in-container
 * zip and the host-side push filter cannot drift apart.
 *
 * `*` in Info-ZIP patterns matches `/` as well, so a single leading `*` covers
 * the file at any depth (`.env`, `server/.env`, `./server/.env`). The one cost
 * of that is slight over-exclusion — `*.env` also drops `config/staging.env` —
 * which is acceptable for an artifact and is why `isSecretBearingEnvFile()`
 * (used where real path structure is available) matches on the basename instead.
 */
export const ZIP_ENV_EXCLUDE_ARGS: string = SECRET_ENV_BASENAMES
  .map((name) => `--exclude "*${name}"`)
  .join(' ');
