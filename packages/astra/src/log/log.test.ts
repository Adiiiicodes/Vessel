// The activity log: formatter snapshots, redaction with planted secrets, size rotation, correlation across a parent and a
// subagent turn, correlation headers (bind + malformed values ignored), and the proof that the observer never changes what
// is sent to the provider.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { chatSse, makeRig, miniConfig, sseResponse, type ChatSpec, type Rig } from '../session/__fixtures__/rig.js';
import { attachLogging, dur, Logger, parseCorrelation, Redactor, shortId, tok, toolArgs, usd } from './index.js';

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

const SES = 'ses_0000000000aaAAAAAAAAAAAAab12';

describe('formatter', () => {
  const lines: string[] = [];
  const logger = new Logger({ level: 'DEBUG', stderr: (l) => lines.push(l), now: () => Date.UTC(2026, 9, 17, 12, 3, 45, 120), env: {} });

  it('one line per event: time, level, scope, text', () => {
    logger.info('llm.step', `step 7 ▸ model deepseek-v4-pro · in ${tok(34200)} (hit 98%) · out 812 (reason 540) · ${usd(0.0011)} · ${dur(9400)}`, { sessionID: SES, agent: 'web-build', step: 7 });
    logger.info('tool.call', 'tool write app/page.tsx (+142 lines) 18ms ✓', { sessionID: SES, agent: 'web-build', step: 7 });
    logger.warn('tool.call', 'tool bash "npm run build" exit 1 12.3s ✗ (error TS2304)', { sessionID: SES, agent: 'web-build', step: 7, parent: 'ses_0000000000aaAAAAAAAAAAAAcd34', generationId: '1a2b3c4d-5e6f' });
    logger.error('server.fatal', 'boom');
    expect(lines).toEqual([
      '12:03:45.120 INFO  [ses_ab12 web-build#7] step 7 ▸ model deepseek-v4-pro · in 34.2k (hit 98%) · out 812 (reason 540) · $0.0011 · 9.4s\n',
      '12:03:45.120 INFO  [ses_ab12 web-build#7] tool write app/page.tsx (+142 lines) 18ms ✓\n',
      '12:03:45.120 WARN  [ses_ab12 web-build#7 ^ses_cd34 g:1a2b3c4d] tool bash "npm run build" exit 1 12.3s ✗ (error TS2304)\n',
      '12:03:45.120 ERROR boom\n',
    ]);
  });

  it('level filter and helpers', () => {
    const quiet: string[] = [];
    const warnOnly = new Logger({ level: 'WARN', stderr: (l) => quiet.push(l), env: {} });
    warnOnly.info('x', 'hidden');
    warnOnly.warn('x', 'shown');
    expect(quiet).toHaveLength(1);
    expect(warnOnly.enabled('DEBUG')).toBe(false);
    expect(new Logger().enabled('ERROR')).toBe(false); // no sink, nothing to do
    expect([shortId(SES), tok(999), tok(1_234_567), dur(18), dur(252_000), usd(2.5)]).toEqual(['ses_ab12', '999', '1.23M', '18ms', '4m12s', '$2.50']);
    expect(toolArgs('bash', { command: `npm run\nbuild ${'x'.repeat(200)}` }, 1)).toMatch(/^"npm run build x+…" exit 1$/);
    expect(toolArgs('edit', { filePath: '/app/a.ts', oldString: 'a\nb', newString: 'c' })).toBe('app/a.ts (-2 +1 lines)');
  });
});

describe('redaction', () => {
  const env = { DEEPSEEK_API_KEY: 'plain-vendor-key-0123456789', ASTRA_BROKER_TOKEN: 'cid.brokersecretsig', PATH: '/usr/bin', ASTRA_LOG_LEVEL: 'debug' };
  const secrets = [
    'sk-or-v1-abcdef0123456789abcdef',
    'sk-ant-api03-ZZZZZZZZZZZZZZZZZZZZ',
    'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    'AKIAABCDEFGHIJKLMNOP',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop',
    'hunter2hunter2',
    'plain-vendor-key-0123456789',
    'cid.brokersecretsig',
    'p4ssw0rd-in-url',
    'Zm9vOmJhcg-basic-creds',
    'AIzaSyA-abcdefghijklmnopqrstuvwxyz012345',
    'fieldsecretvalue',
  ];

  it('masks planted secrets in text, fields (nested), a bash command and a stack, in BOTH sinks', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'astra-log-'));
    const file = path.join(dir, 'a.jsonl');
    const human: string[] = [];
    const logger = new Logger({ level: 'DEBUG', stderr: (l) => human.push(l), file: { path: file }, env });
    const stack = new Error('upstream said Authorization: Bearer abcdefghijklmnop and key sk-or-v1-abcdef0123456789abcdef').stack;
    logger.info('tool.call', `tool bash "curl -H 'Authorization: Bearer ${secrets[4]}' https://u:p4ssw0rd-in-url@host/x && export OPENAI_API_KEY=hunter2hunter2"`, {
      args: `curl -u admin:${secrets[9]} --token ${secrets[2]} ${secrets[0]} ${secrets[1]} ${secrets[3]} ${secrets[10]} Basic ${secrets[9]}`,
      nested: { deep: [{ note: `vendor ${secrets[6]} and ${secrets[7]}`, apiKey: 'fieldsecretvalue', authorization: 'Bearer fieldsecretvalue' }], count: 3, tokens: 12 },
      stack,
      error: 'DATABASE failure postgres://user:p4ssw0rd-in-url@db.internal:5432/app',
    });
    logger.close();
    const written = readFileSync(file, 'utf8');
    for (const secret of secrets) {
      expect(written, secret).not.toContain(secret);
      expect(human.join(''), secret).not.toContain(secret);
    }
    const record = JSON.parse(written.trim()) as { nested: { count: number; tokens: number }; level: string };
    expect(record.nested).toMatchObject({ count: 3, tokens: 12 }); // numbers named *tokens are not secrets
    expect(record.level).toBe('info');
    expect(human.join('')).toContain('[REDACTED]');
  });

  it('standalone patterns', () => {
    const r = new Redactor({});
    expect(r.text('export FAL_API_KEY=abc and --api-key=xyz123 next')).toBe('export FAL_API_KEY=[REDACTED] and --api-key=[REDACTED] next');
    expect(r.text('plain text with no secret, tokens: 12')).toBe('plain text with no secret, tokens: 12');
  });
});

describe('rotation', () => {
  it('rotates by size, keeps N files, never exceeds the cap', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'astra-rot-'));
    const logger = new Logger({ level: 'INFO', file: { path: path.join(dir, 'astra-{date}.jsonl'), maxBytes: 600, keep: 2 }, env: {}, now: () => Date.UTC(2026, 9, 17) });
    for (let i = 0; i < 40; i++) logger.info('e', `line ${i} ${'x'.repeat(40)}`, { i });
    logger.close();
    const files = readdirSync(dir).sort();
    expect(files).toEqual(['astra-2026-10-17.jsonl', 'astra-2026-10-17.jsonl.1', 'astra-2026-10-17.jsonl.2']);
    for (const f of files) expect(readFileSync(path.join(dir, f)).length).toBeLessThanOrEqual(600);
    const newest = readFileSync(path.join(dir, files[0]!), 'utf8').trim().split('\n');
    expect((JSON.parse(newest.at(-1)!) as { i: number }).i).toBe(39);
  });

  it('a new UTC day opens a new file; an unwritable path disables the sink once and never throws', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'astra-day-'));
    let at = Date.UTC(2026, 9, 17, 23, 59);
    const logger = new Logger({ file: { path: path.join(dir, 'astra-{date}.jsonl') }, env: {}, now: () => at });
    logger.info('e', 'one');
    at = Date.UTC(2026, 9, 18, 0, 1);
    logger.info('e', 'two');
    logger.close();
    expect(readdirSync(dir).sort()).toEqual(['astra-2026-10-17.jsonl', 'astra-2026-10-18.jsonl']);
    const broken = new Logger({ file: { path: path.join(dir, 'astra-2026-10-17.jsonl', 'nope', 'x.jsonl') }, env: {} });
    expect(() => broken.info('e', 'x')).not.toThrow();
  });
});

describe('correlation headers', () => {
  it('accepts the doc-26 headers, splits x-request-id, drops malformed values one by one', () => {
    expect(parseCorrelation({ 'x-md-generation-id': 'gen-1', 'x-md-turn-id': 'turn-2', 'x-md-project-id': 'proj_3', 'x-request-id': 'gen-1.turn-2' })).toEqual({
      generationId: 'gen-1', turnId: 'turn-2', projectId: 'proj_3', requestId: 'gen-1.turn-2',
    });
    expect(parseCorrelation({ 'x-request-id': 'g9.t9' })).toEqual({ requestId: 'g9.t9', generationId: 'g9', turnId: 't9' });
    expect(
      parseCorrelation({ 'x-md-generation-id': 'has space', 'x-md-turn-id': 'x'.repeat(81), 'x-md-project-id': '<script>', 'x-request-id': ['a', 'b'] }),
    ).toEqual({});
    expect(parseCorrelation({ 'x-md-generation-id': 'ok-id', 'x-md-turn-id': 'bad\nid' })).toEqual({ generationId: 'ok-id' });
    expect(parseCorrelation({ 'x-md-project-id': 'x'.repeat(80) })).toEqual({ projectId: 'x'.repeat(80) });
  });
});

// ---- through the real loop ----

interface Capture {
  human: string[];
  records: Record<string, unknown>[];
  logger: Logger;
  file: string;
}
function capture(): Capture {
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'astra-obs-')), 'log.jsonl');
  const human: string[] = [];
  const logger = new Logger({ level: 'DEBUG', stderr: (l) => human.push(l), file: { path: file }, env: {} });
  return {
    human,
    logger,
    file,
    get records() {
      logger.close();
      return readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    },
  };
}

const text = (value: string): { type: 'text'; text: string }[] => [{ type: 'text', text: value }];
const isTitle = (body: Record<string, unknown>): boolean => !body['tools'] && JSON.stringify(body['messages']).includes('title generator');

/** parent: write + bash, then a task (subagent), then an answer; the child answers once */
async function scenario(options: { log?: Capture; headers?: Record<string, string> }): Promise<{ rig: Rig; parentID: string; childID: string; bodies: string[] }> {
  let parentID = '';
  const queues: Record<string, ChatSpec[]> = {};
  const r = await makeRig({
    config: miniConfig(),
    provider: async (body, init) => {
      if (isTitle(body)) return sseResponse(chatSse({ text: 'A title' }));
      const sid = new Headers(init.headers as HeadersInit).get('x-session-id') ?? '';
      const queue = (queues[sid] ??= sid === parentID
        ? [
            { tools: [{ id: 'call_w', name: 'write', args: { filePath: 'notes.txt', content: 'a\nb\nc\n' } }, { id: 'call_b', name: 'bash', args: { command: 'echo hi && exit 3', description: 'fail' } }], usage: { prompt: 1000, completion: 40, hit: 900 } },
            { tools: [{ id: 'call_t', name: 'task', args: { description: 'look around', prompt: 'say hi', subagent_type: 'general' } }] },
            { text: 'parent done' },
          ]
        : [{ text: 'child says hi', usage: { prompt: 200, completion: 7 } }]);
      const next = queue.shift();
      if (!next) throw new Error('provider script exhausted');
      return sseResponse(chatSse(next));
    },
  });
  rig = r;
  if (options.log) attachLogging(r.app, options.log.logger);
  const session = await r.createSession();
  parentID = session.id;
  const res = await r.app.inject({
    method: 'POST',
    url: `/session/${session.id}/message?directory=${encodeURIComponent(r.dir)}`,
    payload: JSON.stringify({ parts: text('delegate'), agent: 'build' }),
    headers: { 'content-type': 'application/json', ...options.headers },
  });
  expect(res.statusCode).toBe(200);
  const child = r.ctx.store().listChildren(session.id)[0]!;
  const norm = (s: string): string => s.split(JSON.stringify(r.root).slice(1, -1)).join('$ROOT').split(r.root).join('$ROOT').replace(/\b(ses|msg|prt|per|tool)_[A-Za-z0-9]+/g, '$1_ID');
  return { rig: r, parentID: session.id, childID: child.id, bodies: r.requests.map((q) => norm(JSON.stringify(q.body))).sort() };
}

describe('through the loop', () => {
  it('logs steps, tools, turn summary and the subagent with correlation ids', async () => {
    const cap = capture();
    const ids = { 'x-md-generation-id': 'gen-777', 'x-md-turn-id': 'turn-9', 'x-md-project-id': 'proj-5', 'x-request-id': 'gen-777.turn-9' };
    const { parentID, childID } = await scenario({ log: cap, headers: ids });
    const records = cap.records;
    const human = cap.human.join('');
    const parentShort = shortId(parentID);
    const childShort = shortId(childID);

    // human stream: every kind of line, with scope tags
    expect(human).toMatch(new RegExp(`\\[${parentShort} build#1[^\\]]*g:gen-777\\] tool write notes.txt \\(\\+4 lines\\) \\d+ms ✓`));
    expect(human).toMatch(/tool bash "echo hi && exit 3" exit 3 \d+(ms|\.\ds) ✗/);
    expect(human).toMatch(/step 1 ▸ model deepseek-v4-pro · in 1\.0k \(hit 90%\) · out 40 \(reason 0\) · \$0\.00\d+/);
    expect(human).toMatch(new RegExp(`\\[${childShort} general[^\\]]*\\^${parentShort}[^\\]]*\\] subagent ▸ spawn general`));
    expect(human).toMatch(/subagent ▸ finish ok · general · 1 steps/);
    expect(human).toMatch(/turn 1 ▸ end ok · build · 3 steps · 3 tools \(1 failed\) · in .* \(hit .*\) · out .* · \$/);
    expect(human).toMatch(/http POST \/session\/ses_\w+\/message → 200 .* \(whole turn\)/);

    // JSONL: structured, correlation everywhere the session is known
    const byEvent = (event: string): Record<string, unknown>[] => records.filter((r) => r['event'] === event);
    const steps = byEvent('llm.step');
    expect(steps.filter((s) => s['sessionID'] === parentID).map((s) => s['step'])).toEqual([1, 2, 3]);
    expect(steps.find((s) => s['sessionID'] === childID)).toMatchObject({ parent: parentID, generationId: 'gen-777', projectId: 'proj-5', turnId: 'turn-9' });
    expect(steps[0]).toMatchObject({ level: 'info', cacheHit: 900, cacheMiss: 100, tokensIn: 1000, tokensOut: 40, finish: 'tool-calls', generationId: 'gen-777', turnId: 'turn-9' });
    const tools = byEvent('tool.call').filter((r) => r['sessionID'] === parentID);
    expect(tools.map((t) => [t['tool'], t['ok']])).toEqual([['write', true], ['bash', false], ['task', true]]);
    expect(tools[1]).toMatchObject({ exit: 3, level: 'warn' });
    expect(byEvent('subagent.spawn')[0]).toMatchObject({ sessionID: childID, parent: parentID, agent: 'general' });
    expect(byEvent('turn.end')[0]).toMatchObject({ sessionID: parentID, outcome: 'ok', steps: 3, tools: 3, toolsFailed: 1, subagents: 1, generationId: 'gen-777' });

    // binding: ONE astra.session.bound line for the session, none for a child
    const bound = byEvent('astra.session.bound');
    expect(bound).toHaveLength(1);
    expect(bound[0]).toMatchObject({ sessionID: parentID, generationId: 'gen-777', projectId: 'proj-5', requestId: 'gen-777.turn-9' });
    // every line the parent session wrote carries the ids once bound
    for (const r of records.filter((x) => x['sessionID'] === parentID && x['event'] !== 'session.created')) expect(r['generationId'], String(r['event'])).toBe('gen-777');
  });

  it('malformed correlation headers are ignored and never change the response', async () => {
    const cap = capture();
    const { parentID } = await scenario({ log: cap, headers: { 'x-md-generation-id': 'bad id with spaces', 'x-md-turn-id': 'x'.repeat(200), 'x-md-project-id': '<b>', 'x-request-id': 'nope nope' } });
    const records = cap.records;
    expect(records.some((r) => r['event'] === 'astra.session.bound')).toBe(false);
    expect(records.filter((r) => r['sessionID'] === parentID).every((r) => r['generationId'] === undefined && r['turnId'] === undefined)).toBe(true);
    expect(JSON.stringify(records)).not.toContain('bad id');
  });

  it('request bodies sent to the provider are identical with and without the observer attached', async () => {
    const off = await scenario({});
    const offBodies = off.bodies;
    await rig?.close();
    rig = undefined;
    const cap = capture();
    const on = await scenario({ log: cap, headers: { 'x-md-generation-id': 'gen-1', 'x-md-turn-id': 'turn-1' } });
    expect(on.bodies).toEqual(offBodies);
    expect(cap.records.length).toBeGreaterThan(5);
  });
});

describe('astra-log CLI', () => {
  it('filters by session, level and event and tolerates a torn last line', () => {
    const cap = capture();
    cap.logger.info('llm.step', 'step 1', { sessionID: SES, agent: 'build', step: 1 });
    cap.logger.warn('tool.call', 'tool bash x', { sessionID: 'ses_0000000000aaAAAAAAAAAAAAcd34', parent: SES });
    cap.logger.info('turn.end', 'turn 1 end', { sessionID: SES });
    void cap.records;
    const file = cap.file;
    const run = (...args: string[]): string => spawnSync(process.execPath, [path.join(__dirname, '..', '..', 'scripts', 'astra-log.mjs'), file, ...args], { encoding: 'utf8' }).stdout;
    expect(run('--level', 'warn')).toMatch(/^\d\d:\d\d:\d\d\.\d{3} WARN {2}\[ses_cd34 \^ses_ab12\] tool bash x\n$/);
    expect(run('--session', 'ab12', '--event', 'llm')).toContain('[ses_ab12 build#1] step 1');
    expect(run('--summary')).toContain('turn 1 end');
    expect(run('--json', '--tail', '1')).toContain('"event":"turn.end"');
  });
});
