// Pre-deploy PRODUCTION ENV GATE.
//
// THE OUTAGE THIS EXISTS FOR. A deploy shipped the `TEST_MODE=true is not
// permitted when NODE_ENV=production` interlock (src/config/env.ts) to a VPS
// whose `.env.production` still carried `TEST_MODE=true` — inherited from a
// `.env.example` that shipped it for the local lab UI. CI was fully green: the
// interlock reads the DEPLOYED environment, and no CI job has one.
//
// The deploy then did everything expensive before finding out: pnpm install, the
// esbuild bundle, DB migrations, a sandbox-base rebuild and an apk-builder
// rebuild — and only THEN reloaded PM2. All 5 workers threw in `main()`, never
// listened, and the health check took connection-refused 15x over 75 seconds
// before auto-rolling-back (a second full install + rebuild). Production was
// down for that whole window, for a one-line config value that was knowable
// before a single byte was built.
//
// So: run the server's OWN validation against the deploy's OWN env file, at the
// top of the deploy, before anything is built and long before PM2 is touched. A
// bad environment then costs a fast red X with the reason in the log, and the
// running production process is never disturbed.
//
// Usage (see .github/workflows/deploy.yml step 3), from the app directory:
//   NODE_ENV=production pnpm run check:env
//
// THE GATE MUST LOAD ENV EXACTLY AS THE WORKERS DO — and for months it did not.
// This script ran `import 'dotenv/config'` with DOTENV_CONFIG_PATH exported by
// the deploy, which works in a plain fork: it validated `.env.production`,
// correctly, and went green. The PM2 CLUSTER workers meanwhile silently read
// `.env` (see src/config/load-env.ts). So the gate certified a file the running
// server never opened, which is precisely why nothing caught the mismatch.
//
// It now goes through the same loader the server uses, pinned to production, so
// "the gate passed" and "the workers will read this" cannot drift apart again.

import { loadEnvFiles } from '../apps/api/src/config/load-env.js';
import { parseEnv, validateProductionSecrets, type Env } from '../apps/api/src/config/env/index.js';

// Before any parseEnv() call below. env.ts reads process.env only when its
// functions are invoked (inside main()), so a top-level load here is in time.
const loaded = loadEnvFiles({ mode: 'production' });

function fail(reason: string): never {
  const present = loaded.files.filter((f) => f.exists).map((f) => f.file);
  const configPath =
    present.length > 0
      ? `${present.join(', ')} (in ${loaded.cwd})`
      : '(no env file found — read process env only)';
  console.error(
    `\n✖ Production env check FAILED\n` +
      `  env file: ${configPath}\n\n` +
      `${reason}\n\n` +
      `Fix the environment and re-run the deploy. Nothing was built, migrated or ` +
      `reloaded — the running production process is untouched.\n`,
  );
  process.exit(1);
}

function main(): void {
  let env: Env;

  // 1. Schema validation — the same parse the server does at module init.
  try {
    env = parseEnv();
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }

  // 2. Refuse to pass silently off production. validateProductionSecrets()
  //    returns early when NODE_ENV !== 'production', so without this a
  //    mis-set NODE_ENV would turn the whole gate into a green no-op — the
  //    precise failure mode a gate exists to prevent.
  if (env.NODE_ENV !== 'production') {
    fail(
      `NODE_ENV resolved to "${env.NODE_ENV}", not "production".\n` +
        `validateProductionSecrets() only runs under production, so this gate ` +
        `would report a pass having checked nothing.`,
    );
  }

  // 3. The production-only interlocks: TEST_MODE, required secrets, PEM shape.
  try {
    validateProductionSecrets(env);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }

  console.log('✔ Production env check passed — schema, interlocks and required secrets OK.');
}

main();
