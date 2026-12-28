#!/usr/bin/env node
// Pretty-print and filter Astra's JSONL log (default `/app/.astra-engine/logs/astra-<date>.jsonl`). Zero dependencies.
//   node astra-log.mjs [file ...] [--session ses_ab12] [--gen <generationId>] [--turn <turnId>] [--level warn]
//        [--event tool,llm.step] [--grep text] [--tail N] [--json] [--summary]
// No file: reads stdin, so `docker exec <c> cat /app/.astra-engine/logs/astra-*.jsonl | node astra-log.mjs --level warn` works.
// --event matches the dotted event name by prefix (`tool` = tool.call + tool.start), comma separated.
// --summary prints only turn and subagent end lines (one per turn: steps, tokens, cache hit, cost, duration).
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    session: { type: 'string' },
    gen: { type: 'string' },
    turn: { type: 'string' },
    level: { type: 'string' },
    event: { type: 'string' },
    grep: { type: 'string' },
    tail: { type: 'string' },
    json: { type: 'boolean', default: false },
    summary: { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  },
});

if (values.help) {
  process.stdout.write('usage: astra-log.mjs [file ...] [--session id] [--gen id] [--turn id] [--level debug|info|warn|error] [--event a,b] [--grep text] [--tail N] [--json] [--summary]\n');
  process.exit(0);
}

const RANK = { debug: 10, info: 20, warn: 30, error: 40 };
const minLevel = RANK[(values.level ?? 'debug').toLowerCase()] ?? 10;
const events = (values.event ?? '').split(',').filter(Boolean);
const short = (id) => (id.includes('_') ? `${id.slice(0, id.indexOf('_'))}_${id.slice(-4)}` : id.slice(-8));

function scope(r) {
  const parts = [];
  if (typeof r.sessionID === 'string') parts.push(`${short(r.sessionID)}${r.agent ? ` ${r.agent}${typeof r.step === 'number' ? `#${r.step}` : ''}` : ''}`);
  if (typeof r.parent === 'string') parts.push(`^${short(r.parent)}`);
  if (typeof r.generationId === 'string') parts.push(`g:${r.generationId.slice(0, 8)}`);
  return parts.length ? `[${parts.join(' ')}] ` : '';
}

const text = positionals.length ? positionals.map((f) => readFileSync(f, 'utf8')).join('\n') : readFileSync(0, 'utf8');
let rows = [];
for (const line of text.split('\n')) {
  if (!line.trim()) continue;
  let r;
  try {
    r = JSON.parse(line);
  } catch {
    continue; // a torn last line of a live file
  }
  if ((RANK[r.level] ?? 20) < minLevel) continue;
  if (values.session && !String(r.sessionID ?? '').includes(values.session) && !String(r.parent ?? '').includes(values.session)) continue;
  if (values.gen && r.generationId !== values.gen) continue;
  if (values.turn && r.turnId !== values.turn) continue;
  if (events.length && !events.some((e) => String(r.event).startsWith(e))) continue;
  if (values.summary && r.event !== 'turn.end' && r.event !== 'subagent.finish') continue;
  if (values.grep && !line.includes(values.grep)) continue;
  rows.push(r);
}
if (values.tail) rows = rows.slice(-Number(values.tail));
for (const r of rows) {
  process.stdout.write(values.json ? `${JSON.stringify(r)}\n` : `${String(r.ts).slice(11, 23)} ${String(r.level).toUpperCase().padEnd(5)} ${scope(r)}${r.msg}\n`);
}
