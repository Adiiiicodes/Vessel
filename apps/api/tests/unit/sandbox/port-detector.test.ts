import { describe, it, expect } from 'vitest';
import {
  parsePortFromDevLog,
  parseSsListenPorts,
  parseProcNetTcp,
  buildProbeCommand,
  isProbeUp,
  detectAppPort,
  snapshotListeningPorts,
} from '../../../src/services/sandbox/port-detector.js';
import type { ContainerExecFn } from '../../../src/services/sandbox/install-runner.js';

describe('parsePortFromDevLog', () => {
  it('Vite', () => {
    expect(parsePortFromDevLog('  VITE v5.0.0  ready\n  ➜  Local:   http://localhost:5173/\n')).toBe(5173);
  });
  it('Next.js', () => {
    expect(parsePortFromDevLog('▲ Next.js 14.0\n- Local:        http://localhost:3000\n')).toBe(3000);
  });
  it('Astro / Nuxt style', () => {
    expect(parsePortFromDevLog('astro  Local    http://localhost:4321/')).toBe(4321);
    expect(parsePortFromDevLog('Nuxt 3\n  ➜ Local:    http://localhost:8788/')).toBe(8788);
  });
  it('Django', () => {
    expect(parsePortFromDevLog('Starting development server at http://127.0.0.1:8000/\nQuit with CONTROL-C.')).toBe(8000);
  });
  it('Flask', () => {
    expect(parsePortFromDevLog(' * Running on http://127.0.0.1:5000\nPress CTRL+C to quit')).toBe(5000);
  });
  it('uvicorn (0.0.0.0)', () => {
    expect(parsePortFromDevLog('INFO:     Uvicorn running on http://0.0.0.0:8080 (Press CTRL+C to quit)')).toBe(8080);
  });
  it('Express "listening on port N" (no URL)', () => {
    expect(parsePortFromDevLog('Server listening on port 4000')).toBe(4000);
  });
  it('Go "Listening on :8090"', () => {
    expect(parsePortFromDevLog('2026/06/22 listening on :8090')).toBe(8090);
  });
  it('prefers a URL over a loose phrase, and takes the LAST announced port', () => {
    const log = 'compiling on 9999...\n  Local:   http://localhost:3000/\n  Local:   http://localhost:3001/ (3000 in use)';
    expect(parsePortFromDevLog(log)).toBe(3001);
  });
  it('returns null when no port is present', () => {
    expect(parsePortFromDevLog('just some build noise\nno address here')).toBeNull();
    expect(parsePortFromDevLog('')).toBeNull();
  });
});

describe('parseSsListenPorts', () => {
  it('parses ss -ltn (ipv4 + ipv6), ignores the header and peer column', () => {
    const out = [
      'State  Recv-Q Send-Q Local Address:Port  Peer Address:Port',
      'LISTEN 0      511    0.0.0.0:3000        0.0.0.0:*',
      'LISTEN 0      4096   127.0.0.1:8000      0.0.0.0:*',
      'LISTEN 0      511    [::]:5173           [::]:*',
    ].join('\n');
    expect([...parseSsListenPorts(out)].sort((a, b) => a - b)).toEqual([3000, 5173, 8000]);
  });
  it('parses netstat -ltn layout', () => {
    const out = [
      'Active Internet connections (only servers)',
      'Proto Recv-Q Send-Q Local Address           Foreign Address         State',
      'tcp        0      0 0.0.0.0:8080            0.0.0.0:*               LISTEN',
      'tcp6       0      0 :::9090                 :::*                    LISTEN',
    ].join('\n');
    expect([...parseSsListenPorts(out)].sort((a, b) => a - b)).toEqual([8080, 9090]);
  });
  it('empty / no listeners → empty set', () => {
    expect(parseSsListenPorts('').size).toBe(0);
    expect(parseSsListenPorts('State Recv-Q Send-Q Local Address:Port Peer Address:Port').size).toBe(0);
  });
});

describe('parseProcNetTcp (portable fallback when ss/netstat are absent)', () => {
  it('returns only TCP_LISTEN (st=0A) ports, decoding hex, from tcp + tcp6', () => {
    const tcp = [
      '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid',
      '   0: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0', // 8080 LISTEN
      '   1: 0100007F:1F40 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0', // 8000 LISTEN
      '   2: 0100007F:C350 0100007F:1234 01 00000000:00000000 00:00000000 00000000     0', // 50000 ESTABLISHED → excluded
    ].join('\n');
    const tcp6 = '   0: 00000000000000000000000000000000:1389 00000000000000000000000000000000:0000 0A 0 0'; // 5001 LISTEN
    const ports = parseProcNetTcp(`${tcp}\n${tcp6}`);
    expect([...ports].sort((a, b) => a - b)).toEqual([5001, 8000, 8080]);
  });
  it('empty input → empty set', () => {
    expect(parseProcNetTcp('').size).toBe(0);
  });
});

describe('buildProbeCommand / isProbeUp', () => {
  it('probes loopback with curl + a timeout', () => {
    expect(buildProbeCommand(5173)).toContain('http://127.0.0.1:5173/');
    expect(buildProbeCommand(5173, 3)).toContain('--max-time 3');
  });
  it('any HTTP status = up; 000 / empty = down', () => {
    expect(isProbeUp('200')).toBe(true);
    expect(isProbeUp('404')).toBe(true);
    expect(isProbeUp('500')).toBe(true);
    expect(isProbeUp('000')).toBe(false);
    expect(isProbeUp('')).toBe(false);
    expect(isProbeUp('  \n')).toBe(false);
  });
});

// Build a fake container exec that responds by command shape.
function fakeExec(opts: { log?: string; ss?: string; up?: Set<number> }): ContainerExecFn {
  return async (cmd: string) => {
    if (cmd.startsWith('cat ')) return { stdout: opts.log ?? '', stderr: '', exitCode: 0 };
    if (cmd.startsWith('ss -ltn')) return { stdout: opts.ss ?? '', stderr: '', exitCode: 0 };
    const m = /127\.0\.0\.1:(\d+)\//.exec(cmd); // probe
    if (m) {
      const port = Number(m[1]);
      return { stdout: opts.up?.has(port) ? '200' : '000', stderr: '', exitCode: 0 };
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  };
}

const ss = (...ports: number[]) =>
  ['State Recv-Q Send-Q Local Address:Port Peer Address:Port', ...ports.map((p) => `LISTEN 0 511 0.0.0.0:${p} 0.0.0.0:*`)].join('\n');

describe('detectAppPort', () => {
  it('log-announced port that probes up → method=log', async () => {
    const exec = fakeExec({ log: 'Local: http://localhost:5173/', ss: ss(8000, 5173), up: new Set([5173, 8000]) });
    expect(await detectAppPort(exec, { baseline: new Set([8000]) })).toEqual({ port: 5173, method: 'log' });
  });

  it('no usable log → ss-diff against baseline, the new port that probes up → method=ss', async () => {
    const exec = fakeExec({ log: 'no port here', ss: ss(8000, 33297, 8090), up: new Set([8090]) });
    // 8000 + 33297 are the engine baseline; 8090 is the freshly-booted app.
    const r = await detectAppPort(exec, { baseline: new Set([8000, 33297]) });
    expect(r).toEqual({ port: 8090, method: 'ss' });
  });

  it('baseline excludes infra so an engine port is never returned', async () => {
    const exec = fakeExec({ log: '', ss: ss(8000), up: new Set([8000]) });
    expect(await detectAppPort(exec, { baseline: new Set([8000]) })).toBeNull();
  });

  it('a log port inside the baseline is ignored (stale log from a prior run)', async () => {
    const exec = fakeExec({ log: 'Local: http://localhost:8000/', ss: ss(8000, 4000), up: new Set([8000, 4000]) });
    expect(await detectAppPort(exec, { baseline: new Set([8000]) })).toEqual({ port: 4000, method: 'ss' });
  });

  it('probe inconclusive (curl absent) → fall back to log ∩ listening', async () => {
    const exec = fakeExec({ log: 'Local: http://localhost:5173/', ss: ss(8000, 5173), up: new Set() /* nothing probes up */ });
    expect(await detectAppPort(exec, { baseline: new Set([8000]) })).toEqual({ port: 5173, method: 'log' });
  });

  it('probe inconclusive + no log → a single unambiguous new port', async () => {
    const exec = fakeExec({ log: '', ss: ss(8000, 7777), up: new Set() });
    expect(await detectAppPort(exec, { baseline: new Set([8000]) })).toEqual({ port: 7777, method: 'ss' });
  });

  it('nothing listening beyond the baseline → null', async () => {
    const exec = fakeExec({ log: '', ss: ss(8000), up: new Set() });
    expect(await detectAppPort(exec, { baseline: new Set([8000]) })).toBeNull();
  });

  it('snapshotListeningPorts reads the current LISTEN set', async () => {
    const exec = fakeExec({ ss: ss(8000, 40419, 33297) });
    expect([...(await snapshotListeningPorts(exec))].sort((a, b) => a - b)).toEqual([8000, 33297, 40419]);
  });
});
