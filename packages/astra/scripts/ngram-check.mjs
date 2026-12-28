#!/usr/bin/env node
// Clean-room check for the astra-v1 prompt set (docs/astra-rebuild/15-prompt-rewrite.md, 09-phase2-design.md section 9).
// Fails (exit 1) when any word-level 8-gram of an astra-v1 text also occurs in the legacy model-visible text.
//
//   node scripts/ngram-check.mjs [--n 8] [--v1 <file-or-dir>]... [--legacy <file-or-dir>]... [--allowlist <file>]
//
// Words are lowercased runs of [a-z0-9]; case, punctuation and whitespace do not matter. Phrases listed in the allowlist
// (identifiers, argument names, exact error strings, parser anchors) are cut out of both sides before the 8-grams are
// formed, so no 8-gram spans one. Zero dependencies. Without --v1/--legacy the defaults below apply.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const prompts = path.join(src, 'prompts');

// astra-v1 side: the text files and the argument-description table (the spec/ folder is input, not output)
const V1_DEFAULT = [path.join(prompts, 'sets/astra-v1/text'), path.join(prompts, 'sets/astra-v1/params.ts')];
// legacy side: the carried-over text files plus every code file that embeds model-visible legacy text
const LEGACY_DEFAULT = [
  path.join(prompts, 'text'),
  ...[
    'tools/bash-description.ts', 'tools/registry.ts', 'tools/bash.ts', 'tools/read.ts', 'tools/glob.ts', 'tools/grep.ts', 'tools/edit.ts',
    'tools/write.ts', 'tools/task.ts', 'tools/todowrite.ts', 'tools/skill.ts', 'tools/apply-patch.ts', 'tools/question.ts', 'tools/websearch.ts',
    'tools/invalid.ts', 'llm/messages.ts', 'llm/system-prompt.ts', 'llm/title.ts', 'context/text.ts', 'agents/table.ts',
  ].map((f) => path.join(src, f)),
];
const ALLOWLIST_DEFAULT = path.join(prompts, 'sets/astra-v1/allowlist.txt');

function parseArgs(argv) {
  const out = { n: 8, v1: [], legacy: [], allowlist: ALLOWLIST_DEFAULT };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[++i];
    if (value === undefined) throw new Error(`missing value for ${flag}`);
    if (flag === '--n') out.n = Number(value);
    else if (flag === '--v1') out.v1.push(path.resolve(value));
    else if (flag === '--legacy') out.legacy.push(path.resolve(value));
    else if (flag === '--allowlist') out.allowlist = path.resolve(value);
    else throw new Error(`unknown flag ${flag}`);
  }
  if (out.v1.length === 0) out.v1 = V1_DEFAULT;
  if (out.legacy.length === 0) out.legacy = LEGACY_DEFAULT;
  return out;
}

function files(target) {
  const stat = fs.statSync(target);
  if (!stat.isDirectory()) return [target];
  return fs.readdirSync(target, { withFileTypes: true }).flatMap((e) => files(path.join(target, e.name)));
}

const words = (text) => text.toLowerCase().match(/[a-z0-9]+/g) ?? [];

function loadAllowlist(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => words(line).join(' '))
    .filter(Boolean);
}

/** Word runs of `text` with every allowlisted phrase cut out (a phrase ends a run). */
function segments(text, allow) {
  let joined = ` ${words(text).join(' ')} `;
  for (const phrase of allow) joined = joined.split(` ${phrase} `).join(' | ');
  return joined
    .split('|')
    .map((part) => part.trim().split(' ').filter(Boolean))
    .filter((run) => run.length > 0);
}

function grams(runs, n) {
  const out = new Set();
  for (const run of runs) for (let i = 0; i + n <= run.length; i++) out.add(run.slice(i, i + n).join(' '));
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const allow = loadAllowlist(args.allowlist);
  const legacy = new Map(); // gram -> first legacy file
  for (const file of args.legacy.flatMap(files)) {
    for (const gram of grams(segments(fs.readFileSync(file, 'utf8'), allow), args.n)) if (!legacy.has(gram)) legacy.set(gram, file);
  }
  const hits = [];
  for (const file of args.v1.flatMap(files)) {
    for (const gram of grams(segments(fs.readFileSync(file, 'utf8'), allow), args.n)) {
      const source = legacy.get(gram);
      if (source) hits.push({ gram, file, source });
    }
  }
  if (hits.length > 0) {
    console.error(`ngram-check: ${hits.length} shared ${args.n}-gram(s) between astra-v1 and the legacy text`);
    for (const hit of hits.slice(0, 40)) {
      console.error(`  "${hit.gram}"\n    v1: ${path.relative(src, hit.file)}\n    legacy: ${path.relative(src, hit.source)}`);
    }
    process.exit(1);
  }
  console.log(`ngram-check: ok (no shared ${args.n}-gram; ${legacy.size} legacy grams, ${allow.length} allowlisted phrases)`);
}

main();
