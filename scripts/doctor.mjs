// Preflight: what this deployment can serve, and what each missing secret disables.
//
//   node scripts/doctor.mjs            # full report; probes the stack if it is up
//   node scripts/doctor.mjs --no-stack # environment only, never touches Docker
//   node scripts/doctor.mjs --quiet    # the tables, without the prose
//
// Exit code: 0 when every REQUIRED key is present, 1 when one is missing. A
// missing FEATURE key is never an error — that is the whole point of the
// classification: an operator has to be able to tell "this deployment will not
// boot" apart from "this deployment boots without Figma".
//
// > [!important] THIS SCRIPT NEVER READS A CREDENTIAL VALUE INTO ITS OUTPUT.
// > It parses env files to answer ONE question per key — is it present and
// > non-empty — and keeps a boolean. Nothing downstream of `presence()` has a
// > value to print, so no future edit can accidentally leak one. The same rule
// > the auth service's /auth/capabilities endpoint follows, for the same reason:
// > "is Google configured" is not a secret, the client id is.
//
// WHY THIS EXISTS. `.env.example` lists 194 keys in schema order and marks them
// [required]/[generated]/[account]. That is the right reference and the wrong
// question: nobody arrives asking "what is key 137", they arrive asking "I want
// GitHub push to work — what do I fill in, and what breaks until I do". The
// example cannot answer that, because the schema has no concept of a feature.
// This does, and it checks the running stack against the same list.

import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SLICE_DIR = join(ROOT, 'apps/api/src/config/env');
const COMPOSE = join(ROOT, 'infra/compose/docker-compose.yml');
const ARGS = process.argv.slice(2);
const NO_STACK = ARGS.includes('--no-stack');
const QUIET = ARGS.includes('--quiet');

// ─────────────────────────────────────────────────────────────────────────────
// 1. Presence, never values.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Every place the stack takes environment from, in the order compose lists them.
 *
 * The root `.env` is `required: false` in every service's `env_file`, so a
 * machine with no `.env` at all is a supported state and this script must not
 * throw on one — it is exactly the machine somebody runs the doctor on first.
 */
const SOURCES = [
  { label: '.env', path: join(ROOT, '.env') },
  { label: 'compose/env/api.env', path: join(ROOT, 'infra/compose/env/api.env') },
  { label: 'compose/env/datastore-clients.env', path: join(ROOT, 'infra/compose/env/datastore-clients.env') },
];

/** key → array of source labels that supply it non-empty. Values are discarded here. */
const present = new Map();

function note(key, label) {
  if (!present.has(key)) present.set(key, []);
  const at = present.get(key);
  if (!at.includes(label)) at.push(label);
}

/**
 * Read one env file for PRESENCE ONLY.
 *
 * The value is bound to a local, tested for emptiness, and never leaves this
 * function. Quotes are stripped before the test so `FOO=''` reads as absent,
 * which is what `gen-dev-secrets.sh` writes for a key it could not produce and
 * what an operator means when they leave a line in place but blank it out.
 */
function scanFile({ label, path }) {
  if (!existsSync(path)) return { label, path, exists: false, count: 0 };
  let n = 0;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=(.*)$/);
    if (!m) continue;
    const nonEmpty = m[2].trim().replace(/^['"]|['"]$/g, '').trim() !== '';
    if (nonEmpty) { note(m[1], label); n++; }
  }
  return { label, path, exists: true, count: n };
}

const scanned = SOURCES.map(scanFile);
for (const [k, v] of Object.entries(process.env)) {
  if (/^[A-Z][A-Z0-9_]*$/.test(k) && String(v).trim() !== '') note(k, 'process env');
}

// Compose `environment:` entries outrank every env_file, so a key pinned there
// is supplied whatever the operator does or does not write in `.env`. Reading
// them is safe: they are literals in a tracked file, not credentials.
const composeSrc = existsSync(COMPOSE) ? readFileSync(COMPOSE, 'utf8') : '';
{
  let inEnv = false;
  for (const line of composeSrc.split('\n')) {
    if (/^\s{4}environment:\s*$/.test(line)) { inEnv = true; continue; }
    if (inEnv && /^\s{0,4}\S/.test(line)) inEnv = false;
    if (!inEnv) continue;
    const m = line.match(/^\s{6}([A-Z][A-Z0-9_]*):\s*(.*)$/);
    if (m && m[2].trim().replace(/^['"]|['"]$/g, '').trim() !== '') note(m[1], 'compose');
  }
}

const has = (key) => present.has(key);
const where = (key) => (present.get(key) ?? []).join(', ');

// ─────────────────────────────────────────────────────────────────────────────
// 2. The key universe, read from the code rather than restated.
// ─────────────────────────────────────────────────────────────────────────────

/** TS API: `KEY: Type.X({ default: '…' })` across apps/api/src/config/env/*.ts. */
function tsKeys() {
  const out = new Map();
  for (const f of readdirSync(SLICE_DIR)) {
    if (!f.endsWith('.ts') || f.endsWith('.test.ts') || f === 'index.ts') continue;
    const src = readFileSync(join(SLICE_DIR, f), 'utf8');
    const re = /^  ([A-Z][A-Z0-9_]*): Type\.(\w+)\(([\s\S]*?)\n?\s*\}?\),?$/gm;
    for (const line of src.split('\n')) {
      const m = line.match(/^  ([A-Z][A-Z0-9_]*): Type\.(\w+)\(/);
      if (!m) continue;
      const def = line.match(/default: '([^']*)'/);
      out.set(m[1], { service: 'api', default: def ? def[1] : null });
    }
    void re;
  }
  return out;
}

/** Go services: `env:"KEY" default:"v"` / `required:"true"` struct tags. */
function goKeys(rel, service) {
  const out = new Map();
  const path = join(ROOT, rel);
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/env:"([A-Z][A-Z0-9_]*)"/);
    if (!m) continue;
    const def = line.match(/default:"([^"]*)"/);
    const req = /required:"true"/.test(line);
    out.set(m[1], { service, default: def ? def[1] : null, required: req });
  }
  return out;
}

const KEYS_TS = tsKeys();
const KEYS_AUTH = goKeys('apps/auth/internal/config/config.go', 'auth');
const KEYS_HUB = goKeys('apps/hub/internal/config/config.go', 'hub');

/**
 * Keys read by more than one service whose COMPILED-IN defaults disagree.
 *
 * This is the `JWT_ISSUER` bug as a standing check. That one shipped as
 * `microdolphin` in the TypeScript schema and `vessel` in both Go services;
 * nothing failed at boot, sign-in succeeded, and every request afterwards
 * answered 401. The failure mode is structural — three processes, one env file,
 * one key name, three independent defaults — so the check belongs here rather
 * than in a comment.
 */
function defaultDisagreements() {
  const rows = [];
  const all = new Set([...KEYS_TS.keys(), ...KEYS_AUTH.keys(), ...KEYS_HUB.keys()]);
  for (const key of [...all].sort()) {
    const seen = [];
    for (const [map, svc] of [[KEYS_TS, 'api'], [KEYS_AUTH, 'auth'], [KEYS_HUB, 'hub']]) {
      const e = map.get(key);
      if (e && e.default !== null && e.default !== '') seen.push([svc, e.default]);
    }
    if (seen.length < 2) continue;
    const distinct = new Set(seen.map(([, d]) => d));
    if (distinct.size > 1) rows.push({ key, seen });
  }
  return rows;
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Classification.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * REQUIRED — no default anywhere, and the process exits rather than degrades.
 *
 * Derived, not asserted: a TS key with no `default:` fails `parseEnv()` at
 * module init, and a Go field tagged `required:"true"` makes `MustLoad` print
 * and `os.Exit(1)`. `NODE_ENV` and `ARTIFACT_BACKEND` are unions with defaults
 * and so are NOT here, even though `.env.example` tags them `[required]` —
 * the generator treats every union as required, which is one class too many.
 */
function requiredKeys() {
  const out = new Map();
  for (const [k, v] of KEYS_TS) {
    if (v.default === null && !/^NODE_ENV$|^ARTIFACT_BACKEND$/.test(k)) {
      out.set(k, ['api']);
    }
  }
  for (const [map, svc] of [[KEYS_AUTH, 'auth'], [KEYS_HUB, 'hub']]) {
    for (const [k, v] of map) {
      if (!v.required) continue;
      out.set(k, [...new Set([...(out.get(k) ?? []), svc])]);
    }
  }
  return out;
}

/**
 * FEATURES. One row per thing a person would name.
 *
 * `keys` are ALL required for the feature; `optional` sharpen it but do not
 * gate it. `without` is the observable consequence of leaving it unset, in the
 * words the user or the operator will actually see — an error code, a 503, a
 * button that is not drawn — because "the feature is off" is not information
 * anybody can act on.
 */
const FEATURES = [
  {
    id: 'database', title: 'Database (Postgres)', keys: ['DATABASE_URL'],
    without: 'Nothing starts: the API, authd and hubd all refuse to boot. Generated by scripts/gen-dev-secrets.sh for the compose stack.',
  },
  {
    id: 'redis', title: 'Redis', keys: ['REDIS_URL'],
    without: 'Nothing starts: sessions, revocation records, the warm pool and every hub lock live here. Pinned to redis://redis:6379 by compose.',
  },
  {
    id: 'tokens', title: 'Sign-in tokens (RS256)', keys: ['JWT_PRIVATE_KEY', 'JWT_PUBLIC_KEY'],
    optional: ['JWT_ISSUER'],
    without: 'authd refuses to start (no signing key) and the API refuses to start (no verify key). Both are generated by scripts/gen-dev-secrets.sh — no account needed.',
  },
  {
    id: 'storage', title: 'Object storage (artifacts)',
    keys: ['SUPABASE_S3_ENDPOINT', 'SUPABASE_S3_ACCESS_KEY_ID', 'SUPABASE_S3_SECRET_ACCESS_KEY'],
    optional: ['ARTIFACT_BACKEND', 'SUPABASE_BUCKET', 'MINIO_ENDPOINT', 'MINIO_ACCESS_KEY', 'MINIO_SECRET_KEY', 'MINIO_BUCKET'],
    without: 'The API refuses to boot — these three have no default. Compose points them at the local MinIO, so on the compose stack they are already filled.',
  },
  {
    id: 'agent', title: 'The coding agent (OpenRouter)', keys: ['OPENROUTER_API_KEY'],
    optional: ['VESSEL_AGENT_MODEL', 'OPENROUTER_MODEL', 'VESSEL_AGENT_MAX_SPEND_USD'],
    alt: { title: 'DeepInfra route', when: 'DEEPINFRA_ENABLED', keys: ['DEEPINFRA_API_KEY'] },
    without: 'Every agent turn starts and then fails at the model call: the run is created, the frames stop, the error is logged. Nothing else in the product is affected. THIS IS THE ONE KEY THE PRODUCT IS POINTLESS WITHOUT.',
  },
  {
    id: 'oauth.google', title: 'Google sign-in', keys: ['GOOGLE_CLIENT_ID'],
    without: 'POST /auth/oauth/google answers 503 OAUTH_PROVIDER_NOT_CONFIGURED and /auth/capabilities reports oauth.google=false, so the sign-in page can hide the button. Email + password sign-in is unaffected.',
  },
  {
    id: 'oauth.github', title: 'GitHub sign-in', keys: ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'],
    without: 'POST /auth/oauth/github answers 503 OAUTH_PROVIDER_NOT_CONFIGURED and /auth/capabilities reports oauth.github=false. Email + password sign-in is unaffected.',
  },
  {
    id: 'email', title: 'Transactional email (Resend)', keys: ['RESEND_API_KEY'],
    optional: ['RESEND_FROM_EMAIL', 'APP_FRONTEND_URL'],
    without: 'authd selects the log-only mailer: verification codes and password-reset links are WRITTEN TO THE AUTH CONTAINER LOG instead of sent. Sign-up still completes — `docker compose logs auth` is where the code is.',
  },
  {
    id: 'github.app', title: 'GitHub App push',
    keys: ['GITHUB_APP_ID', 'GITHUB_PRIVATE_KEY', 'GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET', 'GITHUB_TOKEN_ENCRYPTION_KEY'],
    optional: ['GITHUB_WEBHOOK_SECRET', 'GITHUB_APP_SLUG', 'GITHUB_BACKEND_URL'],
    without: 'Push returns 503 GITHUB_NOT_CONFIGURED and the workbench disables the Push button; everything else is unaffected.',
  },
  {
    id: 'figma', title: 'Figma import', keys: ['FIGMA_CLIENT_ID', 'FIGMA_CLIENT_SECRET'],
    optional: ['FIGMA_TOKEN_ENCRYPTION_KEY', 'FIGMA_OAUTH_REDIRECT', 'FIGMA_FRONTEND_URL'],
    without: '/figma/connect returns 503 FIGMA_NOT_CONFIGURED; a brief with a Figma frame attached generates from the text alone.',
  },
  {
    id: 'media.images', title: 'Stock photography (Unsplash)', keys: ['UNSPLASH_ACCESS_KEY'],
    optional: ['UNSPLASH_ENABLED'],
    without: 'Generated pages get no real photography — layouts render with whatever placeholder the template ships. No error is surfaced.',
  },
  {
    id: 'media.gen', title: 'Image and video generation (fal.ai)', keys: ['FAL_API_KEY'],
    optional: ['FAL_ENABLED', 'FAL_IMAGE_MODEL', 'FAL_VIDEO_MODEL', 'SCROLL_VIDEO_ENABLED'],
    without: 'Scroll videos and generated imagery are skipped silently; the build completes without them.',
  },
  {
    id: 'websearch', title: 'Agent web search (Exa)', keys: ['EXA_API_KEY'],
    without: "opencode's `websearch` tool stays registered but dead — the agent can never look anything up. No error; it simply never searches.",
  },
  {
    id: 'anthropic', title: 'In-container Anthropic route', keys: ['ANTHROPIC_API_KEY'],
    without: 'The in-container agent has no Anthropic route and uses the OpenRouter one. Not needed unless you want it.',
  },
  {
    id: 'voice', title: 'Voice behind NAT (TURN)', keys: ['TURN_URL', 'TURN_USERNAME', 'TURN_CREDENTIAL'],
    without: 'WebRTC voice works on the same LAN and fails silently behind symmetric NAT — the hub signals, the media never connects, and the UI shows no error.',
  },
  {
    id: 'internal', title: 'Service-to-service auth', keys: ['INTERNAL_SHARED_SECRET'],
    without: 'Every callback that does not carry a user JWT is refused — sandbox→API callbacks, preview registration, API→in-container agent. Generated by scripts/gen-dev-secrets.sh; MANDATORY under NODE_ENV=production.',
  },
  {
    id: 'preview', title: 'Preview lanes', keys: ['PREVIEW_TOKEN_SECRET'],
    optional: ['PREVIEW_HOST_SUFFIX', 'PREVIEW_PUBLIC_SCHEME', 'PREVIEW_PROXY_ENABLED'],
    without: 'Preview URLs cannot be minted or verified. Generated by scripts/gen-dev-secrets.sh. A 502 (not 503) on a preview lane means PREVIEW_HOST_SUFFIX is unset.',
  },
  {
    id: 'neon', title: 'Neon control plane (per-project databases)', keys: ['NEON_API_KEY', 'NEON_PROJECT_ID'],
    optional: ['NEON_ORG_ID'],
    without: 'Generated apps get no provisioned database of their own; everything else is unaffected.',
  },
  {
    id: 'expo', title: 'Expo tunnel / APK build', keys: ['EXPO_TOKEN'],
    optional: ['NGROK_AUTHTOKEN', 'EXPO_TUNNEL_ENABLED', 'APK_BUILD_ENABLED'],
    without: 'A mobile project previews on the LAN only; no public tunnel is opened.',
  },
];

const REQUIRED = requiredKeys();
const ready = (f) => f.keys.every(has) ||
  (f.alt && String(process.env[f.alt.when] ?? '').toLowerCase() === 'true' && f.alt.keys.every(has));

// ─────────────────────────────────────────────────────────────────────────────
// 4. The running stack (best effort; never fatal).
// ─────────────────────────────────────────────────────────────────────────────

function sh(cmd, args, timeout = 15000) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { return null; }
}

function stackReport() {
  const dc = ['compose', '-f', COMPOSE];
  const ps = sh('docker', [...dc, 'ps', '--format', '{{.Service}}\t{{.State}}\t{{.Health}}'], 30000);
  if (!ps) return { up: false };
  const services = ps.split('\n').filter(Boolean).map((l) => {
    const [name, state, health] = l.split('\t');
    return { name, state, health: (health || '').trim() };
  });

  // Migrations: files on disk vs rows in schema_migrations. `psql` runs INSIDE
  // the postgres container, so this needs no host client and no credential —
  // the container already has its own in the environment compose gave it.
  let migrations = null;
  const files = existsSync(join(ROOT, 'migrations'))
    ? readdirSync(join(ROOT, 'migrations')).filter((f) => /^\d{4}_.*\.sql$/.test(f)).length
    : 0;
  const applied = sh('docker', [...dc, 'exec', '-T', 'postgres', 'sh', '-c',
    'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "select count(*) from schema_migrations"'], 30000);
  if (applied !== null && /^\d+$/.test(applied)) migrations = { files, applied: Number(applied) };
  else migrations = { files, applied: null };

  // The capability endpoint, if this build of authd has one. A 404 is a normal
  // answer from an image built before it landed, not a failure to report.
  let caps = null;
  const raw = sh('docker', [...dc, 'exec', '-T', 'auth', 'wget', '-qO-',
    'http://localhost:4000/auth/capabilities'], 20000);
  if (raw) { try { caps = JSON.parse(raw); } catch { caps = null; } }

  return { up: true, services, migrations, caps, capsProbed: raw === null ? 'absent' : 'present' };
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. Output.
// ─────────────────────────────────────────────────────────────────────────────

const OK = '  ready', NO = 'MISSING';
function table(rows, heads) {
  const w = heads.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  const line = (cells) => '  ' + cells.map((c, i) => String(c).padEnd(w[i])).join('  ');
  return [line(heads), '  ' + w.map((n) => '─'.repeat(n)).join('  '), ...rows.map(line)].join('\n');
}

console.log('\nVessel preflight — what this deployment can serve\n');

const foundIn = scanned.filter((s) => s.exists);
console.log(foundIn.length === 0
  ? '  env sources: none on disk — reading process environment only.\n' +
    '  Start with:  cp .env.example .env  &&  bash scripts/gen-dev-secrets.sh\n'
  : '  env sources: ' + foundIn.map((s) => `${s.label} (${s.count} set)`).join(', ') + '\n');

// ── Required ────────────────────────────────────────────────────────────────
const missingRequired = [...REQUIRED.keys()].filter((k) => !has(k)).sort();
console.log('REQUIRED — the stack does not start without these\n');
console.log(table(
  [...REQUIRED.keys()].sort().map((k) => [k, REQUIRED.get(k).join(','), has(k) ? OK : NO, has(k) ? where(k) : 'not set anywhere']),
  ['key', 'read by', 'state', 'source'],
));

// ── Features ────────────────────────────────────────────────────────────────
console.log('\n\nFEATURES — each unlocks one thing; missing is never fatal\n');
console.log(table(
  FEATURES.map((f) => {
    const miss = f.keys.filter((k) => !has(k));
    return [f.title, ready(f) ? OK : NO, ready(f) ? '' : miss.join(' ')];
  }),
  ['feature', 'state', 'still needed'],
));

const notReady = FEATURES.filter((f) => !ready(f));
if (notReady.length && !QUIET) {
  console.log('\n\nWHAT YOU WILL OBSERVE until each is filled in\n');
  for (const f of notReady) {
    console.log(`  ${f.title}`);
    console.log(`    fill in: ${f.keys.filter((k) => !has(k)).join(', ')}`);
    console.log(`    until then: ${f.without}\n`);
  }
}

// ── Cross-service default disagreements ─────────────────────────────────────
const dis = defaultDisagreements();
console.log('\nCROSS-SERVICE DEFAULTS — one key name, several processes\n');
if (dis.length === 0) console.log('  Every key read by more than one service compiles in the same default.');
else {
  console.log(table(
    dis.map((d) => [d.key, d.seen.map(([s, v]) => `${s}=${v}`).join('  ')]),
    ['key', 'compiled-in defaults'],
  ));
  console.log('\n  A disagreement here does not fail at boot — it fails at the first request.\n' +
              '  Set the key EXPLICITLY in .env so every service reads one value.');
}

// ── The stack ───────────────────────────────────────────────────────────────
if (!NO_STACK) {
  const st = stackReport();
  console.log('\n\nRUNNING STACK\n');
  if (!st.up) {
    console.log('  Not running (or docker is unreachable) — environment checked, stack not probed.\n' +
                '  Bring it up with:  docker compose -f infra/compose/docker-compose.yml up -d');
  } else {
    console.log(table(st.services.map((s) => [s.name, s.state, s.health || '—']), ['service', 'state', 'health']));
    const m = st.migrations;
    console.log('\n  migrations: ' + (m.applied === null
      ? `${m.files} on disk; could not read schema_migrations (is postgres up?)`
      : m.applied === m.files
        ? `${m.applied}/${m.files} applied`
        : `${m.applied}/${m.files} applied — run: docker compose -f infra/compose/docker-compose.yml exec api node dist/migrate.js`));
    console.log('  authd capabilities: ' + (st.caps
      ? `oauth.google=${st.caps.oauth?.google} oauth.github=${st.caps.oauth?.github} email=${st.caps.email}` +
        (st.caps.degraded?.length ? ` degraded=[${st.caps.degraded.join(', ')}]` : ' degraded=[]')
      : 'endpoint not served by the running image — falling back to the env report above'));
  }
}

// ── Verdict ─────────────────────────────────────────────────────────────────
console.log('');
if (missingRequired.length) {
  console.log(`✖ NOT READY — ${missingRequired.length} required key(s) missing: ${missingRequired.join(', ')}`);
  console.log('  Run: bash scripts/gen-dev-secrets.sh   (generates every one of these that needs no account)');
  process.exit(1);
}
console.log(`✔ READY TO START — every required key is set. ` +
            `${FEATURES.length - notReady.length}/${FEATURES.length} features configured.`);
process.exit(0);
