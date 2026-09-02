#!/usr/bin/env node
// T116 — the load test.
//
// WHAT THIS MEASURES, AND WHAT IT REFUSES TO.
//
// The task it was written for says "twenty concurrent workspaces". Twenty will
// not fit and the honest thing is to say so before running anything: T043
// measured ONE idle sandbox container at 527.7 MiB resident against a 4 GiB
// cgroup ceiling, and this host has ~7.9 GB available with the platform already
// up. Twenty of them is 10.5 GB of workspace before a single `next dev` compiles
// anything. So this driver does not assert a number. It STEPS UP until a rail
// trips and reports the last step that was healthy, which is the only kind of
// ceiling a measurement can produce.
//
// THE RAILS ARE THE LAPTOP'S, NOT THE TEST'S. Before every step: memory
// available ≥ 2500 MB, load1 ≤ 20, disk free ≥ 4 GB. After every step: p99
// connect ≤ 2 s, no 5xx, no slow-consumer eviction. The first of those six to go
// is what "broke first" means in the report, and the step before it is the
// ceiling. Nothing here is allowed to take the machine down to find out.
//
// TWO PHASES.
//   (a) SOCKETS — 50 → 100 → 150 → 200 concurrent WSS connections through the
//       edge onto a FIXED set of workspaces, so the only variable is connection
//       count. Room size varies with it, and room size is what drives fan-out.
//   (b) WORKSPACES — the socket count held at its maximum while the number of
//       RUNNING workspaces steps 2 → 4 → 6 → …, so the only variable is how
//       much of the machine the containers have taken.
//
// EVERY LATENCY IS AN END-TO-END WIRE NUMBER measured in the client that waited
// for it. There is no server-side instrumentation in this test and none was
// added: what a second person in a room waits for a colleague's caret is the
// claim, so the clock starts in one client and stops in another.
//
// Run it on the laptop, from the repo root:
//
//   NODE_EXTRA_CA_CERTS=$HOME/vessel-caddy-root.crt \
//     node scripts/load/loadtest.mjs --sockets 200 --hold 60
//
// `ws` is resolved out of `apps/api/node_modules`; nothing is installed.

import { fork } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import { PacedHttp, sleep } from './lib/http.mjs';
import {
  ensureUsers,
  ensureTeam,
  createWorkspace,
  waitReady,
  deleteWorkspace,
  listWorkspaces,
  refreshTokens,
} from './lib/bootstrap.mjs';
import { host, dockerStats, scanLogs, railBreaches } from './lib/sampler.mjs';
import { summarize, fmt, mdTable, mergeSamples, mergeCounts } from './lib/stats.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const require = createRequire(path.join(REPO, 'apps', 'api', 'package.json'));
const WebSocket = require('ws');

// ── Arguments ───────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const flag = (name) => argv.includes(`--${name}`);

const OPT = {
  apiBase: arg('api', 'https://api.vessel.localhost'),
  wsUrl: arg('ws', 'wss://api.vessel.localhost/ws'),
  users: +arg('users', 10),
  sockets: +arg('sockets', 200),
  socketSteps: arg('socket-steps', '50,100,150,200').split(',').map(Number),
  // Phase B holds the workspace count and sweeps THESE socket counts at each
  // one. Two entries (say 50 and 200) is what turns phase B from a line into a
  // grid: room size falls as workspaces are added, so the same 200 sockets get
  // cheaper per step on the socket side while getting more expensive on the
  // memory side, and the ceiling is where those two curves cross.
  bSocketSteps: arg('b-socket-steps', '').trim()
    ? arg('b-socket-steps', '').split(',').map(Number)
    : null,
  seedWorkspaces: +arg('seed-workspaces', 2),
  workspaceStep: +arg('workspace-step', 2),
  maxWorkspaces: +arg('max-workspaces', 12),
  holdMs: +arg('hold', 60) * 1000,
  workers: +arg('workers', 4),
  outDir: arg('out', path.join(os.tmpdir(), 'vessel-load')),
  phase: arg('phase', 'all'), // all | sockets | workspaces
  skipCleanup: flag('skip-cleanup'),
  // `--reuse-owned`: take the workspaces named in owned-workspaces.json instead
  // of creating any. A create is 250–400 s of `next dev`, so a BEFORE/AFTER pair
  // that has to restart the hub in between would otherwise be measuring two
  // different workspaces on two different first compiles. With this the same
  // container serves both halves, which is the only way the two numbers are
  // comparable. Pair it with `--skip-cleanup` on the first run.
  reuseOwned: flag('reuse-owned'),
  finalOpenStep: flag('final-open-step'),
  rails: {
    minMemAvailMB: +arg('min-mem', 2500),
    maxLoad1: +arg('max-load', 20),
    minDiskAvailMB: +arg('min-disk', 4096),
  },
  degrade: {
    maxConnectP99Ms: +arg('max-connect-p99', 2000),
    maxFileReadP99Ms: +arg('max-read-p99', 5000),
  },
};

// Headroom a single `next dev` first compile needs ON TOP of the memory rail.
// Measured, not guessed: 7797 MB available → 6261 MB with one workspace
// provisioning, so ~1.5 GB, rounded up.
const PROVISION_HEADROOM_MB = +arg('provision-headroom', 1800);

const SOCKET_CFG = {
  wsUrl: OPT.wsUrl,
  cursorMinMs: 200,
  cursorMaxMs: 500,
  typingEveryMs: 15_000,
  fileReadEveryMs: 10_000,
  notepadEveryMs: 30_000,
  terminalProbeEveryMs: 8_000,
  joinTimeoutMs: 30_000,
  openBatch: 8,
  openBatchDelayMs: 120,
  // Tuned so a 60 s window yields a few thousand round trips rather than a few
  // hundred thousand: see the note on `cursor:update` in worker.mjs.
  cursorSampleRate: +arg('cursor-sample', 0.05),
  fileOpen: flag('file-open'),
};

fs.mkdirSync(OPT.outDir, { recursive: true });
const RUN_ID = new Date().toISOString().replace(/[:.]/g, '-');
const LOG_PATH = path.join(OPT.outDir, `run-${RUN_ID}.log`);
const JSON_PATH = path.join(OPT.outDir, `run-${RUN_ID}.json`);
// Written after every create so a driver that dies still leaves a list of what
// to delete. A load test that can lose track of its own containers is a load
// test that fills the disk.
const OWNED_PATH = path.join(OPT.outDir, 'owned-workspaces.json');

function log(msg) {
  const line = `[${new Date().toISOString().slice(11, 19)}] ${msg}`;
  console.log(line);
  fs.appendFileSync(LOG_PATH, `${line}\n`);
}

// ── State ───────────────────────────────────────────────────────────────────
const report = { runId: RUN_ID, startedAt: new Date().toISOString(), opt: OPT, steps: [], notes: [] };
/** @type {{id:string, ownerIdx:number}[]} */
let owned = [];
if (OPT.reuseOwned && fs.existsSync(OWNED_PATH)) {
  owned = JSON.parse(fs.readFileSync(OWNED_PATH, 'utf8'));
}
let workers = [];

function rememberOwned() {
  fs.writeFileSync(OWNED_PATH, JSON.stringify(owned, null, 2));
}

// ── Worker plumbing ─────────────────────────────────────────────────────────
function once(child, type, timeoutMs = 180_000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`worker timeout waiting for ${type}`)), timeoutMs);
    const on = (msg) => {
      if (msg?.type !== type) return;
      clearTimeout(t);
      child.off('message', on);
      resolve(msg);
    };
    child.on('message', on);
  });
}

async function openSockets(specs) {
  workers = [];
  const slices = Array.from({ length: OPT.workers }, () => []);
  specs.forEach((s, i) => slices[i % OPT.workers].push(s));
  const waits = [];
  for (const slice of slices) {
    const child = fork(path.join(HERE, 'lib', 'worker.mjs'), [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    workers.push(child);
    const w = once(child, 'opened', 900_000);
    child.send({ type: 'open', cfg: SOCKET_CFG, specs: slice });
    waits.push(w);
  }
  const results = await Promise.all(waits);
  return {
    opened: results.reduce((a, r) => a + r.opened, 0),
    failed: results.reduce((a, r) => a + r.failed, 0),
  };
}

async function tellWorkers(type) {
  const waits = workers.map((c) => once(c, type === 'mark' ? 'marked' : type === 'report' ? 'report' : 'closed'));
  for (const c of workers) c.send({ type });
  return Promise.all(waits);
}

async function closeSockets() {
  if (workers.length === 0) return;
  try {
    await tellWorkers('close');
  } catch {
    /* a worker that will not answer is killed below */
  }
  for (const c of workers) {
    try {
      c.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }
  workers = [];
}

// ── One step ────────────────────────────────────────────────────────────────
/**
 * Open `socketCount` connections across `workspaces`, hold for `holdMs`,
 * and return everything observed while they were held.
 */
async function runStep({ label, phase, socketCount, workspaces, users }) {
  const before = await host();
  const breaches = railBreaches(before, OPT.rails);
  if (breaches.length) {
    log(`RAIL: refusing step ${label} — ${breaches.join('; ')}`);
    return { label, phase, socketCount, workspaces: workspaces.length, refused: true, breaches, before };
  }

  const roomSize = Math.ceil(socketCount / workspaces.length);
  log(`── step ${label}: ${socketCount} sockets × ${workspaces.length} workspaces (~${roomSize}/room)`);

  const specs = [];
  for (let i = 0; i < socketCount; i += 1) {
    const u = users[i % users.length];
    const w = workspaces[i % workspaces.length];
    specs.push({
      id: `${i}`,
      token: u.accessToken,
      workspaceId: w.id,
      filePath: w.filePath,
      withTerminal: i % 10 === 0,
    });
  }

  const t0 = Date.now();
  const { opened, failed } = await openSockets(specs);
  const openMs = Date.now() - t0;
  log(`   opened ${opened}/${socketCount} (${failed} failed) in ${(openMs / 1000).toFixed(1)}s`);

  // The measurement window starts AFTER every socket is up, so the connect
  // percentile and the steady-state percentiles do not contaminate each other.
  // (Connect samples are re-collected below from the pre-mark snapshot.)
  const connectReports = await tellWorkers('report');
  await tellWorkers('mark');

  const samplesDuring = [];
  const sampleAt = [Math.round(OPT.holdMs * 0.35), Math.round(OPT.holdMs * 0.8)];
  let waited = 0;
  for (const at of sampleAt) {
    await sleep(at - waited);
    waited = at;
    samplesDuring.push({ t: at, host: await host(), docker: await dockerStats() });
  }
  await sleep(Math.max(0, OPT.holdMs - waited));

  const reports = await tellWorkers('report');
  const after = await host();
  const logs = await scanLogs(OPT.holdMs / 1000 + 20);
  await closeSockets();

  const samples = mergeSamples(reports.map((r) => r.data.samples));
  const connectSamples = mergeSamples(connectReports.map((r) => r.data.samples)).connect ?? [];
  const counts = mergeCounts(reports.map((r) => r.data.counts));
  const preCounts = mergeCounts(connectReports.map((r) => r.data.counts));
  const live = reports.reduce((a, r) => a + r.live, 0);

  const peak = samplesDuring.reduce((a, s) => (s.host.memAvailMB < (a?.host.memAvailMB ?? Infinity) ? s : a), null);
  const step = {
    label,
    phase,
    socketCount,
    workspaces: workspaces.length,
    roomSize,
    opened,
    openFailed: failed,
    liveAtEnd: live,
    openMs,
    latency: {
      connect: summarize(connectSamples),
      cursorRtt: summarize(samples.cursorRtt),
      fileRead: summarize(samples.fileRead),
      terminalEcho: summarize(samples.terminalEcho),
      notepadBcast: summarize(samples.notepadBcast),
    },
    counts,
    preCounts,
    host: { before, after, peak: peak?.host ?? after },
    docker: peak?.docker ?? (await dockerStats()),
    logs,
    framesPerSec: counts.framesIn / (OPT.holdMs / 1000),
  };

  // TWO KINDS OF BAD, AND ONLY ONE OF THEM STOPS THE RAMP.
  //
  // `stoppers` are the brief's rails — a connect p99 over two seconds, an
  // eviction, a 5xx, a panic, a socket that never joined, or a host rail broken
  // by the step itself. Any of them means this step is past the ceiling and
  // there is nothing to learn from a bigger one.
  //
  // `degradations` also carries the softer verdicts — `file:read` in seconds, a
  // terminal that never echoed — which are findings ABOUT a step rather than
  // reasons to stop climbing. A `file:read` that takes nine seconds at fifty
  // sockets will still take nine seconds at a hundred, and stopping there would
  // hide every number above it behind the first one.
  step.degradations = [];
  step.stoppers = [];
  if (step.latency.connect.p99 !== null && step.latency.connect.p99 > OPT.degrade.maxConnectP99Ms) {
    step.stoppers.push(`connect p99 ${Math.round(step.latency.connect.p99)} ms > ${OPT.degrade.maxConnectP99Ms} ms`);
  }
  if (counts.evicted4429 > 0) step.stoppers.push(`${counts.evicted4429} slow-consumer evictions (close 4429)`);
  // A read is a keystroke-adjacent operation — opening a file in the editor. A
  // p99 in seconds is a degradation even when nothing errored, and the first
  // smoke run showed exactly that shape: every socket connected, no frame was
  // lost, and `file:read` answered in 16.8 s at the median.
  if (step.latency.fileRead.p99 !== null && step.latency.fileRead.p99 > OPT.degrade.maxFileReadP99Ms) {
    step.degradations.push(`file:read p99 ${Math.round(step.latency.fileRead.p99)} ms > ${OPT.degrade.maxFileReadP99Ms} ms`);
  }
  // Terminals that were created but never echoed a keystroke are terminals that
  // are gone. An absent sample is not a missing measurement here; it is the
  // measurement.
  if (counts.terminalsCreated > 0 && step.latency.terminalEcho.n === 0) {
    step.degradations.push(`${counts.terminalsCreated} terminals created, none echoed a keystroke`);
  }
  if (counts.fileReadTimeouts > 0) step.degradations.push(`${counts.fileReadTimeouts} file:read never answered`);
  if (logs.api5xx > 0) step.stoppers.push(`${logs.api5xx} API 5xx`);
  if (logs.edge5xx > 0) step.stoppers.push(`${logs.edge5xx} edge 5xx`);
  if (logs.panics > 0) step.stoppers.push(`${logs.panics} panic/fatal log lines`);
  if (opened < socketCount) step.stoppers.push(`${socketCount - opened} sockets never joined`);
  const afterBreaches = railBreaches(after, OPT.rails);
  if (afterBreaches.length) step.stoppers.push(...afterBreaches.map((b) => `rail after step: ${b}`));
  step.degradations.unshift(...step.stoppers);
  step.healthy = step.degradations.length === 0;

  log(
    `   connect p50/p95/p99 ${fmt(step.latency.connect.p50)}/${fmt(step.latency.connect.p95)}/${fmt(step.latency.connect.p99)} ms · ` +
      `cursor ${fmt(step.latency.cursorRtt.p50)}/${fmt(step.latency.cursorRtt.p95)}/${fmt(step.latency.cursorRtt.p99)} ms · ` +
      `read ${fmt(step.latency.fileRead.p50)}/${fmt(step.latency.fileRead.p95)}/${fmt(step.latency.fileRead.p99)} ms`,
  );
  log(
    `   frames in ${counts.framesIn} (${Math.round(step.framesPerSec)}/s) · loop lag max ${counts.loopLagMaxMs} ms · ` +
      `mem avail ${after.memAvailMB} MB · load1 ${after.load1} · ${step.healthy ? 'HEALTHY' : 'DEGRADED: ' + step.degradations.join('; ')}`,
  );

  report.steps.push(step);
  fs.writeFileSync(JSON_PATH, JSON.stringify(report, null, 2));
  return step;
}

// ── Workspace lifecycle around the ramp ─────────────────────────────────────
/** One socket, one `file:read`, to confirm the path the whole step will use. */
async function probeFile(workspaceId, token) {
  const candidates = ['package.json', 'app/page.tsx', 'README.md'];
  for (const p of candidates) {
    const ok = await new Promise((resolve) => {
      const ws = new WebSocket(`${OPT.wsUrl}?token=${encodeURIComponent(token)}`, { perMessageDeflate: false });
      const done = (v) => {
        try {
          ws.close();
        } catch {
          /* already closing */
        }
        resolve(v);
      };
      const timer = setTimeout(() => done(false), 25_000);
      ws.on('open', () => ws.send(JSON.stringify({ v: 1, event: 'workspace:join', payload: { workspaceId } })));
      ws.on('error', () => {
        clearTimeout(timer);
        done(false);
      });
      ws.on('message', (d) => {
        let f;
        try {
          f = JSON.parse(d);
        } catch {
          return;
        }
        if (f.event === 'workspace:joined') ws.send(JSON.stringify({ v: 1, event: 'file:read', payload: { path: p } }));
        if (f.event === 'file:content' && f.payload.path === p) {
          clearTimeout(timer);
          done(true);
        }
        if (f.event === 'file:error') {
          clearTimeout(timer);
          done(false);
        }
      });
    });
    if (ok) return p;
  }
  return 'package.json';
}

/**
 * Bring the running-workspace count up to `target`.
 *
 * Creates are assigned round-robin over the user pool so no account spends more
 * than its five-an-hour budget, and they are issued together because the
 * provision is two to four minutes of `next dev` per workspace and serialising
 * them would make a five-step ramp take an hour.
 */
async function growTo(http, users, teamId, current, target) {
  if (OPT.reuseOwned && current.length === 0 && owned.length > 0) {
    const out = [];
    for (const w of owned.slice(0, target)) {
      const filePath = await probeFile(w.id, users[w.ownerIdx].accessToken);
      out.push({ id: w.id, ownerIdx: w.ownerIdx, filePath });
      log(`workspaces: reusing ${w.id}, reading \`${filePath}\``);
    }
    if (out.length >= target) return out;
    current = out;
  }
  const need = target - current.length;
  if (need <= 0) return current;
  log(`workspaces: creating ${need} to reach ${target}`);
  const out = [...current];

  for (let i = 0; i < need; i += 1) {
    // PROVISIONING COSTS MUCH MORE THAN RUNNING. A `web-blank` workspace settles
    // at ~530 MiB, but `next dev`'s first compile peaks it near 1.5 GB — one
    // create was measured taking the host from 7797 MB available to 6261 MB.
    // The rail is about what the machine has when the step runs; this guard is
    // about what the machine needs to GET there, and without it a ramp that is
    // three workspaces from its ceiling can still swap the laptop by starting
    // two compiles at once.
    const h = await host();
    const breaches = railBreaches(h, OPT.rails);
    if (breaches.length) {
      log(`RAIL: stopping creates — ${breaches.join('; ')}`);
      report.notes.push(`creates stopped at ${out.length} workspaces: ${breaches.join('; ')}`);
      break;
    }
    if (h.memAvailMB < OPT.rails.minMemAvailMB + PROVISION_HEADROOM_MB) {
      log(
        `RAIL: not starting another provision — ${h.memAvailMB} MB available, need ` +
          `${OPT.rails.minMemAvailMB + PROVISION_HEADROOM_MB} MB (rail + ${PROVISION_HEADROOM_MB} MB of compile)`,
      );
      report.notes.push(
        `creates stopped at ${out.length} workspaces: ${h.memAvailMB} MB available is under the provisioning headroom`,
      );
      break;
    }

    await refreshTokens(http, users, log);
    const ownerIdx = owned.length % users.length;
    const r = await createWorkspace(http, users[ownerIdx], teamId, `load-${RUN_ID}-${out.length}`);
    if (!r.ok) {
      log(`workspaces: create refused (${r.reason}) — ${JSON.stringify(r.body).slice(0, 200)}`);
      report.notes.push(`create refused at target ${target}: ${r.reason}`);
      continue;
    }
    owned.push({ id: r.workspaceId, ownerIdx });
    rememberOwned();
    log(`workspaces: 202 in ${r.acceptedMs} ms → ${r.workspaceId} (${h.memAvailMB} MB available before it)`);

    // ONE AT A TIME. Two concurrent first compiles is 3 GB of transient memory
    // on a host that has ~7.8 GB to give, and a ramp that stops because it
    // provisioned carelessly has measured its own carelessness.
    const t0 = Date.now();
    const states = await waitReady(http, users[0], [r.workspaceId], { log });
    const st = states.get(r.workspaceId);
    if (st?.status === 'ready' || st?.status === 'ready_with_warnings') {
      const filePath = await probeFile(r.workspaceId, users[ownerIdx].accessToken);
      out.push({ id: r.workspaceId, ownerIdx, filePath });
      log(`workspaces: ${r.workspaceId} ready in ${Math.round((Date.now() - t0) / 1000)}s, reading \`${filePath}\``);
    } else {
      log(`workspaces: ${r.workspaceId} did not come up (${st?.status}); it stays out of the ramp but will be deleted`);
      report.notes.push(`workspace ${r.workspaceId} ${st?.status} after ${Math.round((st?.ms ?? 0) / 1000)}s`);
    }
  }
  log(`workspaces: ${out.length} running`);
  return out;
}

// ── Cleanup ─────────────────────────────────────────────────────────────────
async function cleanup(http, users) {
  await closeSockets();
  if (OPT.skipCleanup) {
    log('cleanup: --skip-cleanup, leaving workspaces in place');
    return;
  }
  log(`cleanup: deleting ${owned.length} workspaces`);
  const results = [];
  for (const w of owned) {
    const r = await deleteWorkspace(http, users[w.ownerIdx], w.id);
    results.push({ id: w.id, ...r });
    log(`cleanup: DELETE /projects/${w.id} → ${r.status}`);
  }
  report.cleanup = results;
  owned = [];
  rememberOwned();
  const remaining = await listWorkspaces(http, users[0]);
  report.remainingAfterCleanup = remaining?.length ?? null;
  log(`cleanup: ${remaining?.length ?? '?'} workspaces still accessible to the pool`);
}

// ── Report ──────────────────────────────────────────────────────────────────
function renderMarkdown() {
  const lat = (s) => `${fmt(s.p50)} / ${fmt(s.p95)} / ${fmt(s.p99)}`;
  const rows = report.steps
    .filter((s) => !s.refused)
    .map((s) => [
      s.label,
      String(s.socketCount),
      String(s.workspaces),
      String(s.roomSize),
      `${s.opened}`,
      lat(s.latency.connect),
      lat(s.latency.cursorRtt),
      lat(s.latency.fileRead),
      lat(s.latency.terminalEcho),
      String(Math.round(s.framesPerSec)),
      String(s.host.peak.memAvailMB),
      String(s.host.after.load1),
      s.healthy ? 'healthy' : s.degradations.join('; '),
    ]);
  const table = mdTable(
    ['step', 'sockets', 'ws', '~room', 'joined', 'connect p50/p95/p99', 'cursor RTT', 'file:read', 'term echo', 'frames/s in', 'mem avail MB', 'load1', 'verdict'],
    rows,
  );

  const last = report.steps.filter((s) => !s.refused && s.healthy).at(-1);
  const svcRows = last
    ? Object.entries(last.docker.services).map(([n, v]) => [n, `${v.cpuPct?.toFixed(1)}%`, `${Math.round(v.memMB)} MiB`])
    : [];
  if (last) {
    svcRows.push([
      `workspace containers (${last.docker.workspaces.count})`,
      `${last.docker.workspaces.cpuPct.toFixed(1)}%`,
      `${Math.round(last.docker.workspaces.memMB)} MiB`,
    ]);
  }
  const svc = mdTable(['service', 'CPU%', 'mem'], svcRows);

  return [
    `## T116 load test — run ${RUN_ID}`,
    '',
    table,
    '',
    `### per-service at the last healthy step (${last?.label ?? 'none'})`,
    '',
    svc,
    '',
    `ceiling: ${last ? `${last.workspaces} running workspaces + ${last.socketCount} sockets` : 'no healthy step'}`,
  ].join('\n');
}

// ── Main ────────────────────────────────────────────────────────────────────
async function main() {
  log(`T116 load test — api ${OPT.apiBase}, ws ${OPT.wsUrl}`);
  log(`rails: mem ≥ ${OPT.rails.minMemAvailMB} MB · load1 ≤ ${OPT.rails.maxLoad1} · disk ≥ ${OPT.rails.minDiskAvailMB} MB`);
  const h0 = await host();
  log(`host at start: mem avail ${h0.memAvailMB} MB · load1 ${h0.load1} · disk ${Math.round(h0.diskAvailMB / 1024)} GB`);
  report.hostAtStart = h0;

  const http = new PacedHttp({ base: OPT.apiBase, log });
  const users = await ensureUsers(http, OPT.users, log);
  const teamId = await ensureTeam(http, users, log);

  let workspaces = [];
  try {
    workspaces = await growTo(http, users, teamId, workspaces, OPT.seedWorkspaces);
    if (workspaces.length === 0) throw new Error('no workspace came up; nothing to load');

    // ── Phase A: sockets ────────────────────────────────────────────────────
    if (OPT.phase === 'all' || OPT.phase === 'sockets') {
      for (const n of OPT.socketSteps) {
        await refreshTokens(http, users, log);
        const step = await runStep({ label: `A/${n}`, phase: 'sockets', socketCount: n, workspaces, users });
        if (step.refused) break;
        await sleep(8_000); // let the hub's rooms empty and the host settle
      }
    }

    // ── Phase B: workspaces ─────────────────────────────────────────────────
    if (OPT.phase === 'all' || OPT.phase === 'workspaces') {
      for (let target = workspaces.length; target <= OPT.maxWorkspaces; target += OPT.workspaceStep) {
        if (target > workspaces.length) {
          const h = await host();
          const breaches = railBreaches(h, OPT.rails);
          if (breaches.length) {
            log(`RAIL: not growing to ${target} — ${breaches.join('; ')}`);
            report.notes.push(`ramp stopped before ${target} workspaces: ${breaches.join('; ')}`);
            break;
          }
          workspaces = await growTo(http, users, teamId, workspaces, target);
          if (workspaces.length < target) {
            log(`workspaces: only ${workspaces.length} running; stopping the ramp here`);
            report.notes.push(`ramp stopped: ${workspaces.length} of ${target} workspaces came up`);
          }
        }
        await refreshTokens(http, users, log);
        const counts = OPT.bSocketSteps ?? [OPT.sockets];
        let anyRefused = false;
        let allHealthy = true;
        for (const n of counts) {
          const step = await runStep({
            label: `B/${workspaces.length}ws/${n}s`,
            phase: 'workspaces',
            socketCount: n,
            workspaces,
            users,
          });
          if (step.refused) {
            anyRefused = true;
            break;
          }
          if (step.stoppers.length > 0) allHealthy = false;
          await sleep(8_000);
        }
        if (anyRefused) break;
        if (!allHealthy) {
          const last = report.steps.at(-1);
          log(`ramp stops: step ${last.label} broke a rail — ${last.stoppers.join('; ')}`);
          report.notes.push(`ceiling found at ${last.label}: ${last.stoppers.join('; ')}`);
          break;
        }
        if (workspaces.length >= OPT.maxWorkspaces) break;
      }

      // THE SAME STEP AGAIN, WITH `file:open` FIRST.
      //
      // Everything above measures the COLD read path — `file:read` with nobody
      // holding the file open, which the hub serves with a `docker exec` per
      // call. A workbench does not do that: it opens the file, and the hub then
      // answers reads out of its own document buffer. Running the identical step
      // twice, changing only that one frame, is the difference between "reads
      // are slow" and "reads are slow when nothing is open", and only the second
      // is a claim about the product.
      if (OPT.finalOpenStep && workspaces.length > 0) {
        SOCKET_CFG.fileOpen = true;
        await refreshTokens(http, users, log);
        await runStep({
          label: `B/${workspaces.length}ws/${OPT.sockets}s+open`,
          phase: 'workspaces-open',
          socketCount: OPT.sockets,
          workspaces,
          users,
        });
        SOCKET_CFG.fileOpen = false;
      }
    }
  } catch (err) {
    log(`FAILED: ${err?.stack ?? err}`);
    report.error = String(err?.message ?? err);
  } finally {
    await cleanup(http, users);
    report.httpCounts = http.counts;
    report.hostAtEnd = await host();
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(JSON_PATH, JSON.stringify(report, null, 2));
    const md = renderMarkdown();
    fs.writeFileSync(path.join(OPT.outDir, `run-${RUN_ID}.md`), md);
    console.log(`\n${md}\n`);
    log(`written: ${JSON_PATH}`);
  }
}

process.on('SIGINT', async () => {
  log('SIGINT — closing sockets; run `--cleanup-only` to delete what is left');
  await closeSockets();
  process.exit(130);
});

// `--cleanup-only` deletes whatever the owned-workspaces file names and exits.
if (flag('cleanup-only')) {
  const http = new PacedHttp({ base: OPT.apiBase, log });
  owned = JSON.parse(fs.readFileSync(OWNED_PATH, 'utf8'));
  const users = await ensureUsers(http, OPT.users, log);
  await cleanup(http, users);
} else {
  await main();
}
