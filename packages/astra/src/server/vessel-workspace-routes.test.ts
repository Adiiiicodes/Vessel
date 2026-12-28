// Files, search and terminals over a real listening socket (the WebSocket needs one).
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { findRg } from '../session/__fixtures__/rig.js';
import { buildServer } from './index.js';

let root: string;
let work: string;
let app: FastifyInstance;
let base: string;
const q = (extra = ''): string => `directory=${encodeURIComponent(work)}${extra}`;
const get = async (url: string): Promise<{ status: number; json: unknown }> => {
  const res = await fetch(`${base}${url}`);
  const body = await res.text();
  return { status: res.status, json: body ? (JSON.parse(body) as unknown) : undefined };
};

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'astra-ws-')));
  work = join(root, 'app');
  mkdirSync(join(work, 'src'), { recursive: true });
  writeFileSync(join(work, 'package.json'), '{\n  "name": "demo"\n}\n');
  writeFileSync(join(work, 'src', 'index.ts'), '\n\n   indented first line\nconst needle = 42;\n');
  writeFileSync(join(work, 'logo.bin'), new Uint8Array([0, 1, 2, 255, 254, 10]));
  writeFileSync(join(root, 'secret.txt'), 'outside the workspace\n');
  app = buildServer({ env: { dbPath: join(root, 'engine', 'astra.db'), enableExa: false, globalConfigDir: join(root, 'global') }, processEnv: {} });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});

afterEach(async () => {
  await app.close();
  rmSync(root, { recursive: true, force: true });
});

describe('files', () => {
  it('lists one level, directories first, with a trailing separator on directory paths', async () => {
    const top = (await get(`/file?${q('&path=.')}`)).json as { name: string; path: string; absolute: string; type: string; ignored: boolean }[];
    expect(top.map((e) => `${e.type}:${e.path}`)).toEqual(['directory:src/', 'file:logo.bin', 'file:package.json']);
    expect(top[0]).toEqual({ name: 'src', path: 'src/', absolute: join(work, 'src'), type: 'directory', ignored: false });
    const inner = (await get(`/file?${q('&path=src')}`)).json as { path: string }[];
    expect(inner.map((e) => e.path)).toEqual(['src/index.ts']);
    expect((await get(`/file?${q('&path=nope')}`)).status).toBe(404);
  });

  it('returns a text file byte for byte, leading whitespace and final newline included', async () => {
    const res = (await get(`/file/content?${q('&path=src/index.ts')}`)).json as { type: string; content: string };
    expect(res).toEqual({ type: 'text', content: '\n\n   indented first line\nconst needle = 42;\n' });
  });

  it('returns a binary file as base64', async () => {
    const res = (await get(`/file/content?${q('&path=logo.bin')}`)).json as { type: string; content: string; encoding: string };
    expect(res.type).toBe('binary');
    expect(res.encoding).toBe('base64');
    expect([...Buffer.from(res.content, 'base64')]).toEqual([0, 1, 2, 255, 254, 10]);
  });

  it('refuses a path that leaves the directory', async () => {
    expect((await get(`/file/content?${q('&path=../secret.txt')}`)).status).toBe(400);
    expect((await get(`/file?${q('&path=..')}`)).status).toBe(400);
    expect((await get(`/file/content?${q('&path=' + encodeURIComponent(join(root, 'secret.txt')))}`)).status).toBe(400);
    expect((await get(`/file/content?${q('&path=missing.txt')}`)).status).toBe(404);
    expect((await get(`/file/content?${q('&path=src')}`)).status).toBe(404); // a directory is not a file
  });
});

describe.skipIf(!findRg())('search', () => {
  it('answers ripgrep match records, at most ten', async () => {
    writeFileSync(join(work, 'many.txt'), Array.from({ length: 30 }, (_, i) => `needle ${i}`).join('\n') + '\n');
    const hits = (await get(`/find?${q('&pattern=needle')}`)).json as { path: { text: string }; lines: { text: string }; line_number: number; submatches: unknown[] }[];
    expect(hits).toHaveLength(10);
    expect(hits[0]).toHaveProperty('path.text');
    expect(hits[0]).toHaveProperty('lines.text');
    expect(typeof hits[0]?.line_number).toBe('number');
    expect((await get(`/find?${q()}`)).status).toBe(400);
  });
});

describe('terminals', () => {
  /** connect, collect text frames, and expose the first binary (control) frame */
  const connect = (id: string, cursor?: string): Promise<{ ws: WebSocket; text: () => string; control: () => string | undefined }> =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`${base.replace('http', 'ws')}/pty/${id}/connect?${q(cursor === undefined ? '' : `&cursor=${cursor}`)}`);
      let text = '';
      let control: string | undefined;
      ws.on('message', (data: Buffer, isBinary: boolean) => {
        if (isBinary && data[0] === 0) control = data.subarray(1).toString('utf8');
        else text += data.toString('utf8');
      });
      ws.on('open', () => resolve({ ws, text: () => text, control: () => control }));
      ws.on('error', reject);
    });
  const until = async (ok: () => boolean, what: string, ms = 8000): Promise<void> => {
    const start = Date.now();
    while (!ok()) {
      if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const create = async (body: Record<string, unknown> = {}): Promise<{ id: string; status: string; cwd: string; pid: number }> => {
    const res = await fetch(`${base}/pty?${q()}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ command: '/bin/bash', ...body }) });
    expect(res.status).toBe(200);
    return (await res.json()) as { id: string; status: string; cwd: string; pid: number };
  };

  it('runs a real shell: input in, output out, in the workspace directory, at the size it was given', async () => {
    const info = await create();
    expect(info).toMatchObject({ status: 'running', cwd: work });
    expect(info.pid).toBeGreaterThan(0);
    expect((await fetch(`${base}/pty/${info.id}?${q()}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ size: { cols: 132, rows: 43 } }) })).status).toBe(200);

    const term = await connect(info.id, '-1');
    await until(() => term.control() !== undefined, 'the control frame');
    term.ws.send('echo "dir=$PWD size=$(stty size) tty=$(test -t 0 && echo yes)"\n');
    await until(() => /dir=\S+ size=43 132 tty=yes/.test(term.text()), 'the shell to answer');
    expect(term.text()).toContain(`dir=${work}`);
    expect(((await get(`/pty?${q()}`)).json as { id: string }[]).map((p) => p.id)).toEqual([info.id]);
    term.ws.close();
  });

  // The harness process holds the provider key and its own server password; a terminal that inherited them gave both to
  // anyone who typed `env`.
  it('does not hand the harness secrets to the shell, and keeps PATH and HOME', async () => {
    const saved = { key: process.env['OPENROUTER_API_KEY'], pw: process.env['ASTRA_SERVER_PASSWORD'] };
    process.env['OPENROUTER_API_KEY'] = 'sk-or-leak-canary';
    process.env['ASTRA_SERVER_PASSWORD'] = 'pw-leak-canary';
    try {
      const info = await create({ command: undefined }); // also: no command means /bin/bash
      const term = await connect(info.id, '-1');
      term.ws.send('env; echo "path=${PATH:+set} home=${HOME:+set} term=$TERM sh=$0 done-$((40+2))"\n');
      await until(() => term.text().includes('done-42'), 'env to print');
      expect(term.text()).not.toContain('leak-canary');
      expect(term.text()).not.toMatch(/^(OPENROUTER_API_KEY|ASTRA_SERVER_PASSWORD)=/m);
      expect(term.text()).toContain('path=set home=set term=xterm-256color sh=/bin/bash');
      term.ws.close();
    } finally {
      for (const [name, value] of [['OPENROUTER_API_KEY', saved.key], ['ASTRA_SERVER_PASSWORD', saved.pw]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it('publishes pty.exited with the exit code and closes the viewer when the shell ends', async () => {
    const seen: { id: string; exitCode: number }[] = [];
    app.astra.bus.subscribe((e) => {
      if (e.type === 'pty.exited') seen.push(e.properties as { id: string; exitCode: number });
    });
    const info = await create();
    const term = await connect(info.id, '-1');
    let closed = false;
    term.ws.on('close', () => (closed = true));
    term.ws.send('exit 7\n');
    await until(() => seen.length === 1 && closed, 'the exit');
    expect(seen[0]).toEqual({ id: info.id, exitCode: 7 });
    expect((await get(`/pty?${q()}`)).json).toEqual([]);
    expect((await fetch(`${base}/pty/${info.id}?${q()}`, { method: 'DELETE' })).status).toBe(404);
  });

  it('replays retained output to a late viewer, and DELETE ends the shell', async () => {
    const info = await create();
    const first = await connect(info.id, '-1');
    first.ws.send('echo replay-$((20+22))\n');
    await until(() => first.text().includes('replay-42'), 'the first viewer to see output');
    first.ws.close();

    const late = await connect(info.id); // no cursor: everything retained
    await until(() => late.control() !== undefined, 'the late viewer control frame');
    expect(late.text()).toContain('replay-42');
    expect(JSON.parse(late.control() as string)).toHaveProperty('cursor');

    let closed = false;
    late.ws.on('close', () => (closed = true));
    expect((await fetch(`${base}/pty/${info.id}?${q()}`, { method: 'DELETE' })).status).toBe(200);
    await until(() => closed, 'the viewer to be closed by the delete');
  });

  it('answers a socket for an unknown pty by closing it', async () => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/pty/pty_nope/connect?${q()}`);
    const code = await new Promise<number>((resolve) => ws.on('close', (c) => resolve(c)));
    expect(code).toBe(4404);
  });
});
