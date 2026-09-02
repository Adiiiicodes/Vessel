// Write a working .env for local development.
//
// Takes the generated .env.example (every key, from the schema), fills in
// everything that can be known locally — the compose service URLs and the
// secrets scripts/gen-dev-secrets.sh produced — and leaves exactly the keys that
// need a third-party account blank, each marked so they are easy to find.
//
//   node scripts/gen-dev-env.mjs           # write .env if absent
//   node scripts/gen-dev-env.mjs --force   # overwrite (loses anything you typed)
//
// Refuses to overwrite by default: this file is meant to be hand-edited.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TARGET = join(ROOT, '.env');
const FORCE = process.argv.includes('--force');

if (existsSync(TARGET) && !FORCE) {
  console.log('.env already exists — leaving it alone (pass --force to regenerate).');
  process.exit(0);
}

// Secrets generated locally by scripts/gen-dev-secrets.sh. No account involved.
const SECRETS_FILE = join(ROOT, 'infra/compose/env/api.env');
const secrets = {};
if (existsSync(SECRETS_FILE)) {
  for (const line of readFileSync(SECRETS_FILE, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z][A-Z0-9_]*)='?(.*?)'?$/);
    if (m) secrets[m[1]] = m[2];
  }
}
if (!secrets.JWT_PRIVATE_KEY) {
  console.error('Run scripts/gen-dev-secrets.sh first — no generated secrets found.');
  process.exit(1);
}

// The datastore credentials, from the same generator and the same gitignored
// directory. READ, NEVER RESTATED (T115): the LOCAL block below used to carry
// `postgresql://vessel:vessel@localhost:5432/vessel` and `vessel-dev-secret` as
// literals, which is a default credential in a tracked file whichever file it
// is in — and worse, a SECOND copy of one, free to drift from the compose file
// that had the first.
//
// The hostnames are rewritten from compose service names to localhost, because
// everything that reads the .env this script writes runs on the HOST and
// reaches the stack through its published ports (127.0.0.1:5432, :9000). That
// rewrite is the entire difference between this file and the container's copy,
// which is why it is done here rather than by generating two files.
const DATASTORE_FILE = join(ROOT, 'infra/compose/env/datastore-clients.env');
const datastore = {};
if (existsSync(DATASTORE_FILE)) {
  for (const line of readFileSync(DATASTORE_FILE, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z][A-Z0-9_]*)='?(.*?)'?$/);
    if (m) datastore[m[1]] = m[2].replace('@postgres:5432', '@localhost:5432');
  }
}
if (!datastore.DATABASE_URL) {
  console.error('Run scripts/gen-dev-secrets.sh first — no generated datastore credentials found.');
  process.exit(1);
}

// Everything a local stack needs that is NOT a third-party credential. Host
// ports match infra/compose/docker-compose.yml.
const LOCAL = {
  NODE_ENV: 'development',
  PORT: '3000',
  HOST: '0.0.0.0',
  LOG_LEVEL: 'info',
  LOG_PRETTY: 'true',

  DATABASE_URL: datastore.DATABASE_URL,
  REDIS_URL: 'redis://localhost:6379',

  ...secrets,

  // MinIO stands in for S3 locally. SUPABASE_S3_* are schema-required, so they
  // are pointed at the same MinIO rather than left blank — blank fails boot.
  MINIO_ENDPOINT: 'http://localhost:9000',
  MINIO_ACCESS_KEY: datastore.MINIO_ACCESS_KEY,
  MINIO_SECRET_KEY: datastore.MINIO_SECRET_KEY,
  MINIO_BUCKET: 'vessel-artifacts',
  ARTIFACT_BACKEND: 'minio',
  SUPABASE_S3_ENDPOINT: 'http://localhost:9000',
  SUPABASE_S3_REGION: 'us-east-1',
  SUPABASE_S3_ACCESS_KEY_ID: datastore.SUPABASE_S3_ACCESS_KEY_ID,
  SUPABASE_S3_SECRET_ACCESS_KEY: datastore.SUPABASE_S3_SECRET_ACCESS_KEY,
  SUPABASE_BUCKET: 'vessel-artifacts',

  SANDBOX_NETWORK_NAME: 'vessel_sandbox',
  DOCKER_SOCKET_PATH: '/var/run/docker.sock',
  // The laptop has ~7 GB usable RAM; the previous default of 5 warm containers
  // would exhaust it. See memory.md.
  WARM_POOL_TARGET_SIZE: '1',
  SANDBOX_PUBLISH_HOST_PORTS: 'false',
  EGRESS_PROXY_ENFORCED: 'false',
  GVISOR_RUNTIME_NAME: '',
  SECCOMP_PROFILE_PATH: '',
  APPARMOR_PROFILE_NAME: '',

  PREVIEW_PROXY_ENABLED: 'true',
  PREVIEW_PROXY_PORT: '3100',
  PREVIEW_PUBLIC_SCHEME: 'http',
  PREVIEW_HOST_SUFFIX: '.live.vessel.localhost',

  CORS_ORIGINS: 'http://localhost:3000,http://localhost:3001,http://app.vessel.localhost',
  APP_BASE_URL: 'http://localhost:3000',
  APP_FRONTEND_URL: 'http://localhost:3001',
  CORE_SERVICES_URL: 'http://host.docker.internal:3000',

  // Local URLs, not credentials — filling them in avoids a false "missing key".
  FIGMA_OAUTH_REDIRECT: 'http://localhost:3000/figma/callback',
  FIGMA_FRONTEND_URL: 'http://localhost:3001',
  PREVIEW_BASE_URL: 'http://localhost:3100',
};

// Keys that genuinely need a third-party account. Deliberately NOT a prefix
// sweep: several keys in these namespaces are local paths or optional overrides
// that are correct left empty (FAL_BASE_URL, FFMPEG_PATH, FIGMA_FAITHFUL_HOME),
// and marking those NEEDS-YOUR-KEY would send you hunting for credentials that
// do not exist.
const NEEDS_ACCOUNT = [
  /^GITHUB_(APP_ID|CLIENT_ID|CLIENT_SECRET|PRIVATE_KEY|WEBHOOK_SECRET|TOKEN_ENCRYPTION_KEY|APP_SLUG)$/,
  /^FIGMA_(CLIENT_ID|CLIENT_SECRET|TOKEN_ENCRYPTION_KEY)$/,
  /^GOOGLE_CLIENT_ID$/, /^APPLE_/, /^RESEND_/, /^NEON_/,
  /^OPENROUTER_API_KEY$/, /^DEEPINFRA_API_KEY$/, /^ANTHROPIC_API_KEY$/,
  /^EXA_API_KEY$/, /^UNSPLASH_ACCESS_KEY$/, /^FAL_API_KEY$/,
  /^RAZORPAY_(KEY_ID|KEY_SECRET|WEBHOOK_SECRET)(_TEST)?$/,
  /^DODO_(PAYMENTS_API_KEY|PAYMENTS_WEBHOOK_KEY|BRAND_ID)$/,
  /^EXPO_TOKEN$/, /^NGROK_AUTHTOKEN$/,
];

const example = readFileSync(join(ROOT, '.env.example'), 'utf8').split('\n');
const out = [];
const todo = [];
let filled = 0;

out.push('# Vessel — local development environment.');
out.push('#');
out.push('# Generated by scripts/gen-dev-env.mjs. Safe to edit by hand; the generator');
out.push('# will not overwrite it without --force.');
out.push('#');
out.push('# Everything that can be known locally is already filled in: the compose');
out.push('# service URLs, and the secrets generated on this machine by');
out.push('# scripts/gen-dev-secrets.sh. Nothing here was fetched from anywhere.');
out.push('#');
out.push('# The blanks below are the keys that need a third-party account. Search for');
out.push('# NEEDS-YOUR-KEY to find them. The API boots without any of them — each one');
out.push('# turns a feature on, it does not gate startup.');
out.push('#');
out.push('# THE ONE THAT MATTERS: OPENROUTER_API_KEY. Without it no generation can run,');
out.push('# because there is no model to drive. Everything else is optional.');
out.push('');

for (const line of example) {
  const m = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (!m) {
    if (!line.startsWith('# GENERATED by') && !line.startsWith('# Do not edit by hand')) {
      out.push(line);
    }
    continue;
  }
  const [, key, def] = m;
  if (key in LOCAL) { out.push(`${key}=${LOCAL[key]}`); filled++; continue; }
  if (NEEDS_ACCOUNT.some((re) => re.test(key)) && def === '') {
    out.push(`# NEEDS-YOUR-KEY`);
    out.push(`${key}=`);
    todo.push(key);
    continue;
  }
  out.push(`${key}=${def}`);
}

writeFileSync(TARGET, out.join('\n'));
console.log(`Wrote .env`);
console.log(`  ${filled} keys filled from local knowledge (URLs, generated secrets)`);
console.log(`  ${todo.length} left blank for you — grep NEEDS-YOUR-KEY`);
console.log(`  the one that gates generation: OPENROUTER_API_KEY`);
