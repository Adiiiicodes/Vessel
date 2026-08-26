import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Load `server/.env` into `process.env` at boot.
 *
 * WHY THIS EXISTS (do not delete it):
 * The platform normally starts this server with the values already in the
 * environment, as a shell prefix:
 *
 *   PORT=5000 DATABASE_URL='…' AUTH_SECRET='…' tsx src/index.ts
 *
 * and it ALSO writes the same values to `server/.env`. Nothing read that file.
 * So any start that did not go through the platform's prefix — you running
 * `npm run dev` by hand, a restart from a different shell, or the supervisor
 * relaunching after the prefix was lost — booted with no DATABASE_URL, and every
 * database route answered 500 `DATABASE_URL is not set` against a database that
 * was perfectly healthy. This closes that gap: the file is the fallback, so the
 * server is correct however it was started.
 *
 * PRECEDENCE: the real environment ALWAYS WINS. A key already present in
 * process.env is never overwritten, so the platform's prefix still decides — the
 * file only fills in what the environment did not supply. (Same rule dotenv uses
 * by default.)
 *
 * No dependency on `dotenv`: this template's lockfile is baked into the sandbox
 * image, which has no network at generation time, so adding a package here is
 * not free. The format below is the small subset the platform writes.
 */

/** Parse one `KEY=value` line. Returns null for blanks, comments and junk. */
function parseLine(line: string): [string, string] | null {
  const trimmed = line.trim();
  if (trimmed === '' || trimmed.startsWith('#')) return null;

  const eq = trimmed.indexOf('=');
  if (eq <= 0) return null;

  let key = trimmed.slice(0, eq).trim();
  if (key.startsWith('export ')) key = key.slice('export '.length).trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return null;

  let value = trimmed.slice(eq + 1).trim();

  // The platform writes single-quoted values so a Neon DSN's ? & = survive being
  // sourced by a shell. Strip one matching pair of surrounding quotes.
  const quote = value[0];
  if ((quote === "'" || quote === '"') && value.length > 1 && value.endsWith(quote)) {
    value = value.slice(1, -1);
    // Only double quotes carry escapes, matching shell semantics.
    if (quote === '"') value = value.replace(/\\n/g, '\n');
  }

  // NOTE: an unquoted value is taken verbatim to the end of the line — trailing
  // `# comment` is NOT stripped. A database password may legitimately contain
  // `#`, and silently truncating a DSN there would be far worse than keeping a
  // stray comment nobody writes in a generated file.

  return [key, value];
}

/**
 * Read `file` (relative to cwd) and set any key that is not already in
 * process.env. Missing or unreadable file ⇒ silent no-op: the environment may
 * legitimately be the only source, and a server that refuses to boot without a
 * `.env` would be strictly worse than one that starts and reports a missing
 * variable when a route needs it.
 */
export function loadEnvFile(file = '.env'): void {
  let raw: string;
  try {
    raw = readFileSync(resolve(process.cwd(), file), 'utf8');
  } catch {
    return;
  }

  for (const line of raw.split(/\r?\n/)) {
    const entry = parseLine(line);
    if (!entry) continue;
    const [key, value] = entry;
    if (process.env[key] !== undefined) continue; // the environment wins
    process.env[key] = value;
  }
}

// Runs on import. `src/index.ts` imports this module FIRST so the values are in
// place before anything reads them — ESM evaluates every static import before
// the importing module's first statement, so an import here is earlier than any
// call could be.
loadEnvFile();
