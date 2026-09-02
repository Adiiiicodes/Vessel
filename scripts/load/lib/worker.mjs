// One worker process: a slice of the virtual users, and every latency they see.
//
// WHY THIS IS A CHILD PROCESS AND NOT A LOOP IN THE COORDINATOR.
// The dominant cost of this test on the client side is `JSON.parse` on the
// fan-out. A room of R connections each sending a cursor every ~350 ms delivers
// R × (R-1) × 2.9 frames a second, and at 200 sockets over two rooms that is
// tens of thousands of small parses a second — more than one Node event loop
// can do while also keeping its own timers on schedule. A saturated driver does
// not report "the driver is slow"; it reports the platform as slow, because
// every frame it fails to read on time is counted as latency. Splitting the
// connections across processes puts the parse work on several cores, and each
// worker additionally MEASURES ITS OWN EVENT-LOOP LAG so the report can say
// whether the client was keeping up. A step whose p99 is high while loop lag is
// also high is a measurement, not a finding.
//
// Clocks: `Date.now()` is the same wall clock in every process on this host, so
// a send timestamp carried inside a frame is comparable in whichever process
// receives it. That is what makes the cursor round trip measurable across the
// worker boundary — see `position.line`, below.

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// `ws` is resolved out of `apps/api/node_modules` rather than installed again:
// `createRequire` anchored at a file inside that package walks its node_modules
// exactly as a require from there would. ESM `import` would not — it ignores
// NODE_PATH and knows nothing about a sibling package's dependencies.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const require = createRequire(path.join(REPO, 'apps', 'api', 'package.json'));
const WebSocket = require('ws');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (lo, hi) => lo + Math.random() * (hi - lo);

/**
 * Reservoir sampling, so a 60-second window with 40,000 observations and one
 * with 400 are both summarised from an UNBIASED sample of the same size. Simple
 * truncation would report the first N milliseconds of every step, which is
 * exactly the part of a step where nothing has warmed up yet.
 */
class Reservoir {
  constructor(cap = 6000) {
    this.cap = cap;
    this.seen = 0;
    this.items = [];
  }
  add(v) {
    this.seen += 1;
    if (this.items.length < this.cap) {
      this.items.push(v);
      return;
    }
    const k = Math.floor(Math.random() * this.seen);
    if (k < this.cap) this.items[k] = v;
  }
  reset() {
    this.seen = 0;
    this.items = [];
  }
}

const OPS = ['connect', 'cursorRtt', 'fileRead', 'terminalEcho', 'notepadBcast'];

class Metrics {
  constructor() {
    this.res = Object.fromEntries(OPS.map((o) => [o, new Reservoir()]));
    this.counts = {
      framesIn: 0,
      framesOut: 0,
      bytesIn: 0,
      opened: 0,
      openFailed: 0,
      closed: 0,
      closeCodes: {},
      evicted4429: 0,
      errorFrames: 0,
      errorCodes: {},
      notepadConflicts: 0,
      fileReadErrors: 0,
      fileReadTimeouts: 0,
      joinTimeouts: 0,
      terminalsCreated: 0,
      loopLagMaxMs: 0,
    };
  }
  add(op, v) {
    this.res[op].add(v);
  }
  snapshot() {
    const samples = {};
    for (const o of OPS) samples[o] = this.res[o].items.slice();
    const seen = Object.fromEntries(OPS.map((o) => [o, this.res[o].seen]));
    return { samples, seen, counts: JSON.parse(JSON.stringify(this.counts)) };
  }
  resetWindow() {
    for (const o of OPS) this.res[o].reset();
    this.counts.framesIn = 0;
    this.counts.framesOut = 0;
    this.counts.bytesIn = 0;
    this.counts.evicted4429 = 0;
    this.counts.errorFrames = 0;
    this.counts.errorCodes = {};
    this.counts.notepadConflicts = 0;
    this.counts.fileReadErrors = 0;
    this.counts.fileReadTimeouts = 0;
    this.counts.closeCodes = {};
    this.counts.closed = 0;
    this.counts.loopLagMaxMs = 0;
  }
}

const metrics = new Metrics();
/** @type {VirtualUser[]} */
const vus = [];
let cfg = null;

/**
 * One connection: a user, a workspace, and the periodic activity the brief asks
 * for. Everything is a timer rather than a loop, so a socket that stops draining
 * shows up as event-loop lag on this process instead of as a blocked await.
 */
class VirtualUser {
  constructor(spec) {
    Object.assign(this, spec); // {id, token, workspaceId, filePath, withTerminal}
    this.ws = null;
    this.joined = false;
    this.connectionId = null;
    this.notepadVersion = 0;
    this.timers = [];
    this.pendingRead = null;
    this.terminalId = null;
    this.terminalProbe = null;
    this.probeSeq = 0;
    this.openedAt = 0;
  }

  send(event, payload) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ v: 1, event, payload }));
    metrics.counts.framesOut += 1;
  }

  open() {
    return new Promise((resolve) => {
      this.openedAt = Date.now();
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };
      let ws;
      try {
        ws = new WebSocket(`${cfg.wsUrl}?token=${encodeURIComponent(this.token)}`, {
          handshakeTimeout: 30_000,
          perMessageDeflate: false,
        });
      } catch {
        metrics.counts.openFailed += 1;
        return done(false);
      }
      this.ws = ws;

      const joinTimer = setTimeout(() => {
        if (!this.joined) {
          metrics.counts.joinTimeouts += 1;
          done(false);
        }
      }, cfg.joinTimeoutMs);
      this.timers.push(joinTimer);

      ws.on('open', () => {
        this.send('workspace:join', { workspaceId: this.workspaceId });
      });

      ws.on('message', (data) => {
        metrics.counts.framesIn += 1;
        metrics.counts.bytesIn += data.length ?? 0;
        let frame;
        try {
          frame = JSON.parse(data);
        } catch {
          return;
        }
        this.onFrame(frame, done);
      });

      ws.on('error', () => {});

      ws.on('close', (code) => {
        metrics.counts.closed += 1;
        metrics.counts.closeCodes[code] = (metrics.counts.closeCodes[code] ?? 0) + 1;
        // 4429 is `hub.CloseSlowConsumer`: the hub's 256-frame outbound queue
        // for this connection filled and it was evicted (T066). It is the single
        // most important failure this test can produce, so it is counted
        // separately from every other close.
        if (code === 4429) metrics.counts.evicted4429 += 1;
        this.stopActivity();
        if (!this.joined) done(false);
      });
    });
  }

  onFrame(frame, done) {
    const { event, payload } = frame;
    switch (event) {
      case 'workspace:joined': {
        this.joined = true;
        this.connectionId = payload.connectionId;
        this.notepadVersion = payload.notepad?.version ?? 0;
        metrics.counts.opened += 1;
        metrics.add('connect', Date.now() - this.openedAt);
        this.startActivity();
        if (done) done(true);
        break;
      }
      case 'cursor:update': {
        // THE ROUND TRIP. Every connection stamps `position.line` with its own
        // `Date.now()` at send; a peer receiving the relayed frame subtracts.
        // This measures send → hub → 50 ms coalescer → fan-out → this socket,
        // which is the number a second person in the room actually waits.
        //
        // Sampled rather than recorded whole: at 200 sockets in two rooms this
        // event arrives tens of thousands of times a second, and keeping all of
        // them would make the measurement the load.
        if (Math.random() < cfg.cursorSampleRate) {
          const t0 = payload?.position?.line;
          if (typeof t0 === 'number' && t0 > 1_600_000_000_000) {
            const dt = Date.now() - t0;
            if (dt >= 0 && dt < 120_000) metrics.add('cursorRtt', dt);
          }
        }
        break;
      }
      case 'file:content': {
        if (this.pendingRead && this.pendingRead.path === payload.path) {
          metrics.add('fileRead', Date.now() - this.pendingRead.t0);
          this.pendingRead = null;
        }
        break;
      }
      case 'notepad:update': {
        this.notepadVersion = Math.max(this.notepadVersion, payload.version ?? 0);
        // ONE-WAY, NOT A ROUND TRIP, and it has to be: the hub broadcasts a
        // notepad update to the room EXCLUDING its sender, so the writer never
        // gets its own frame back and there is nothing for it to time. The
        // sender stamps `Date.now()` into the content instead and every peer
        // that receives it subtracts — which measures exactly the thing a
        // second person in the room waits for.
        const m = /@ (\d{13})$/.exec(payload.content ?? '');
        if (m) {
          const dt = Date.now() - Number(m[1]);
          if (dt >= 0 && dt < 120_000) metrics.add('notepadBcast', dt);
        }
        break;
      }
      case 'terminal:created': {
        if (payload.terminalId === this.terminalId) {
          metrics.counts.terminalsCreated += 1;
          // The slow producer the brief asks for: one line every five seconds,
          // fanned to the whole room because terminal output is a room event.
          this.send('terminal:input', { terminalId: this.terminalId, data: 'while sleep 5; do date; done\r' });
        }
        break;
      }
      case 'terminal:output': {
        if (this.terminalProbe && typeof payload.data === 'string' && payload.data.includes(this.terminalProbe.marker)) {
          metrics.add('terminalEcho', Date.now() - this.terminalProbe.t0);
          this.terminalProbe = null;
        }
        break;
      }
      case 'file:error': {
        metrics.counts.errorFrames += 1;
        const code = payload?.code ?? 'unknown';
        metrics.counts.errorCodes[code] = (metrics.counts.errorCodes[code] ?? 0) + 1;
        if (code === 'version_conflict') metrics.counts.notepadConflicts += 1;
        if (payload?.operation === 'read') {
          metrics.counts.fileReadErrors += 1;
          this.pendingRead = null;
        }
        break;
      }
      case 'error': {
        metrics.counts.errorFrames += 1;
        const code = payload?.code ?? 'unknown';
        metrics.counts.errorCodes[code] = (metrics.counts.errorCodes[code] ?? 0) + 1;
        break;
      }
      default:
        break;
    }
  }

  every(ms, fn) {
    const t = setInterval(fn, ms);
    this.timers.push(t);
    return t;
  }

  startActivity() {
    // `--file-open`: send `file:open` once before reading anything.
    //
    // THIS IS THE DIFFERENCE BETWEEN THE COLD PATH AND THE ONE AN EDITOR TAKES.
    // `file:read` is served by `docker exec` — one process spawn per read, and
    // since T115 through haproxy — EXCEPT for a file somebody has open, which
    // the hub answers out of its own document buffer (`internal/doc`,
    // docs/specs/socket-contract.md §2). A workbench opens a file before it
    // reads one; a load test that only reads is measuring the path no user is
    // on. Both are run, and the two numbers are reported side by side.
    if (cfg.fileOpen) this.send('file:open', { path: this.filePath });

    // Cursor: the brief's 200–500 ms. Each connection picks its own period once
    // so the whole population does not beat in phase, which would turn a steady
    // 570 frames/second into 200 frames arriving in the same millisecond.
    const period = jitter(cfg.cursorMinMs, cfg.cursorMaxMs);
    this.every(period, () => {
      this.send('cursor:update', { path: this.filePath, position: { line: Date.now(), column: 1 } });
    });

    // A typing burst: the indicator, then keystroke-rate cursor movement for a
    // second — which is the traffic the hub's 50 ms coalescer exists for — then
    // the indicator off.
    this.every(cfg.typingEveryMs, () => {
      this.send('typing:update', { path: this.filePath, isTyping: true });
      let n = 0;
      const burst = setInterval(() => {
        this.send('cursor:update', { path: this.filePath, position: { line: Date.now(), column: 1 + n } });
        if (++n >= 16) {
          clearInterval(burst);
          this.send('typing:update', { path: this.filePath, isTyping: false });
        }
      }, 60);
      this.timers.push(burst);
    });

    this.every(cfg.fileReadEveryMs, () => {
      // One in flight per connection: `file:read` carries no request id, so the
      // only thing that makes `file:content` attributable is that this
      // connection has exactly one outstanding read. A read that never comes
      // back is counted and cleared rather than left to block the connection
      // for the rest of the step — a silenced client would otherwise look like
      // a fast one, because it stops contributing slow samples.
      if (this.pendingRead) {
        if (Date.now() - this.pendingRead.t0 > 30_000) {
          metrics.counts.fileReadTimeouts += 1;
          this.pendingRead = null;
        }
        return;
      }
      this.pendingRead = { path: this.filePath, t0: Date.now() };
      this.send('file:read', { path: this.filePath });
    });

    this.every(cfg.notepadEveryMs, () => {
      const version = this.notepadVersion + 1;
      this.notepadVersion = version;
      this.send('notepad:update', {
        workspaceId: this.workspaceId,
        content: `load ${this.id} @ ${Date.now()}`,
        version,
        updatedBy: this.id,
      });
    });

    if (this.withTerminal) {
      this.terminalId = `load-${this.id}`;
      this.send('terminal:create', { terminalId: this.terminalId, cols: 80, rows: 24, name: 'load' });
      this.every(cfg.terminalProbeEveryMs, () => {
        if (!this.terminalId || this.terminalProbe) return;
        const marker = `VSLP${this.id}x${++this.probeSeq}`;
        this.terminalProbe = { marker, t0: Date.now() };
        // The tty echoes what is typed even while `sleep` holds the foreground,
        // so the first frame carrying the marker IS the keystroke echo — the
        // same round trip T072 measured at 15 ms median on one connection.
        this.send('terminal:input', { terminalId: this.terminalId, data: `echo ${marker}\r` });
      });
    }
  }

  stopActivity() {
    for (const t of this.timers) {
      clearInterval(t);
      clearTimeout(t);
    }
    this.timers = [];
  }

  close() {
    this.stopActivity();
    try {
      if (this.terminalId) this.send('terminal:kill', { terminalId: this.terminalId, signal: 'SIGKILL' });
      this.ws?.close(1000, 'load test done');
    } catch {
      /* the socket is already gone; nothing to do */
    }
  }
}

// ── Event-loop lag, the honesty check on every number above ─────────────────
let lagTimer = null;
function startLagWatch() {
  let last = Date.now();
  lagTimer = setInterval(() => {
    const now = Date.now();
    const lag = now - last - 20;
    if (lag > metrics.counts.loopLagMaxMs) metrics.counts.loopLagMaxMs = lag;
    last = now;
  }, 20);
  lagTimer.unref?.();
}

process.on('message', async (msg) => {
  if (msg.type === 'open') {
    cfg = msg.cfg;
    startLagWatch();
    // Opened in small batches: 200 TLS handshakes fired in one tick measures the
    // driver's own socket setup, and the connect percentile is meant to be the
    // platform's.
    for (let i = 0; i < msg.specs.length; i += cfg.openBatch) {
      const batch = msg.specs.slice(i, i + cfg.openBatch);
      await Promise.all(
        batch.map((spec) => {
          const vu = new VirtualUser(spec);
          vus.push(vu);
          return vu.open();
        }),
      );
      await sleep(cfg.openBatchDelayMs);
    }
    process.send({ type: 'opened', opened: metrics.counts.opened, failed: metrics.counts.openFailed });
  } else if (msg.type === 'mark') {
    metrics.resetWindow();
    process.send({ type: 'marked' });
  } else if (msg.type === 'report') {
    process.send({ type: 'report', data: metrics.snapshot(), live: vus.filter((v) => v.ws?.readyState === 1).length });
  } else if (msg.type === 'close') {
    for (const vu of vus) vu.close();
    await sleep(500);
    process.send({ type: 'closed' });
    clearInterval(lagTimer);
    process.exit(0);
  }
});
