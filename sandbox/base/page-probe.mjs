#!/usr/bin/env node
// page-probe.mjs — the in-container piece that actually LOOKS at a generated page.
//
// Everything else in this platform's quality gates is static: typecheck, a
// production build, an HTTP status code from a route probe (see
// src/services/sandbox/clean-build-gate.ts). None of that executes a single
// line of the page's client JavaScript, so a 3D scene that renders a black
// void, text that is invisible, an API call the app itself makes that 404s —
// all of that passes every gate that existed before this file. This script
// drives a real headless Chromium over the DevTools Protocol (CDP), visits the
// URL, and reports what actually happened.
//
// CONTRACT — read this before changing anything below:
//   1. It prints EXACTLY ONE line of JSON to stdout, always, no matter what.
//   2. It NEVER throws out to the top level and NEVER exits non-zero. A
//      failure is a JSON object with `ok: false` and an `error` string, not a
//      thrown exception or a non-zero exit code — the caller
//      (src/services/sandbox/visual-verify.ts) treats "the probe could not
//      run" as a DIFFERENT outcome from "the probe ran and found the page
//      broken", and the only way it can tell those apart is if this script
//      never just dies silently or hangs the caller's `exec`.
//   3. It NEVER hangs. There is a hard overall deadline (HARD_TIMEOUT_MS)
//      enforced independently of every individual step, so a wedged
//      Chromium, a page stuck on an infinite spinner, or a CDP call that
//      never answers all still produce a JSON line on schedule.
//   4. All diagnostic output goes to stderr, never stdout — stdout is
//      reserved for the single JSON line. (In practice we emit nothing to
//      stderr either; Chromium's own stderr is piped and consumed
//      programmatically, never forwarded.)
//
// NO DEPENDENCY WAS ADDED for this. There is no `puppeteer`/`playwright` in
// this image (checked: neither the Dockerfile nor any baked node_modules
// installs one — see sandbox/base/Dockerfile), and the runtime sandbox has no
// egress to install one on demand. So this drives Chromium the same way
// Puppeteer itself does under the hood: spawn the browser with
// `--remote-debugging-port=0`, read the `ws://…` URL it prints on startup,
// and speak CDP as raw JSON messages over a hand-rolled WebSocket client
// (RFC 6455 framing over a plain `node:http` Upgrade — see `RawWebSocket`
// below). Node 20's global `WebSocket` only exists behind an experimental
// flag, and depending on that flag being threaded through every future
// caller of this script felt like the wrong kind of fragile for a quality
// gate; a ~100-line hand-rolled client has no such dependency on Node's
// experimental-feature surface.
//
// Usage: node page-probe.mjs <url> [--scroll 0,0.5,1] [--out /tmp/shots] [--smoke] [--gate]
//
//   --smoke  one fast look, for gates that run while a person waits: no canvas
//            wait, scroll 0 only, no screenshots, a 60 s deadline. Records the
//            page's own HTTP status and how much of it is visible.
//   --gate   implies --smoke, and prints a verdict a build gate (and the model)
//            can read instead of the JSON line: exit 1 with `error:` lines when
//            the page threw, answered an error status or rendered blank; exit 0
//            otherwise. When the page could not be looked at (no browser, no dev
//            server), it prints the verify gate's skip marker and exits 0, so a
//            platform problem is never handed to the model as its bug.
//   --gate-verdict '<probe JSON>'  prints the gate verdict for a probe result
//            without launching a browser (for tests).

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

// ── Bounds. Every one of these exists because something upstream must be
// able to promise a caller "this will not take longer / more memory than X",
// regardless of what the page being probed does. ─────────────────────────────
// MEASURED, 2026-08-27 (T106, the first time this script was ever run against a
// real generated page). Every number below was too small, and each was too small
// for the same reason: the target is a `next dev` server compiling on demand, and
// the WebGL it serves renders through SwiftShader on the CPU because a sandbox
// has no GPU. Both are the normal case here, not a slow outlier.
//
//   45 s whole-run  -> the probe died mid-screenshot, three runs out of three,
//                      reporting a page it had navigated but never photographed.
//   15 s navigation -> the load event on a cold `next dev` route arrived at ~16 s.
//    8 s per CDP call -> every `Page.captureScreenshot` of the live canvas timed
//                      out, so `screenshots` came back EMPTY on a working page —
//                      and an empty screenshot list is not a cosmetic loss: the
//                      canvas-uniformity check and the vision critique are both
//                      computed FROM those images, so the two checks that exist
//                      for 3D silently did not happen.
//
// ONE SCREENSHOT OF THAT PAGE COST 100-140 SECONDS, repeatedly, on an otherwise
// idle 8-core host. That is the price of compositing a full-viewport WebGL layer
// through SwiftShader, and there is no flag that makes it cheap — the budgets
// below are sized to let the probe FINISH rather than to make it fast, because a
// probe that does not finish is a probe that reports nothing. A three-step sweep
// of a 3D page therefore takes minutes; `visual-verify.ts` sizes its own outer
// `timeout` above HARD_TIMEOUT_MS to match.
const HARD_TIMEOUT_MS = 600_000; // absolute wall-clock budget for the whole run
const DEVTOOLS_READY_TIMEOUT_MS = 10_000; // chromium spawn -> "DevTools listening on" line
const WS_HANDSHAKE_TIMEOUT_MS = 5_000;
const CDP_CALL_TIMEOUT_MS = 8_000; // any single CDP round-trip
// Screenshots get their own, much larger budget. Encoding a 1280x800 PNG of a
// software-rasterised WebGL canvas is the single most expensive thing this script
// asks Chromium to do, and it is nothing like the millisecond `Runtime.evaluate`
// calls CDP_CALL_TIMEOUT_MS was sized for.
const SCREENSHOT_TIMEOUT_MS = 150_000;
// The DOM walk (LAYOUT_SCRIPT) gets its own budget for the same reason, one step
// down. MEASURED (T106): with 150 s of screenshot budget the probe photographed
// the page at scroll 0 and STILL reported an empty `canvases` array — the
// `Runtime.evaluate` that reads the canvas rects had timed out at 8 s, because
// the main thread was busy compiling SwiftShader shaders for the scene that had
// just mounted. Scroll 0 is the only step where a hero canvas is in the viewport,
// so losing that one evaluation loses the canvas check entirely.
const LAYOUT_TIMEOUT_MS = 40_000;
const NAV_TIMEOUT_MS = 45_000; // Page.navigate -> Page.loadEventFired
const SETTLE_MS = 700; // after load, let hydration / first animation frame(s) catch up
// EXTRA settle, and only for a page that is going to have a canvas.
//
// MEASURED (T106): on the first real generated 3D page, `document.querySelector
// ('canvas')` was still null 8 seconds after the load event. Every entry point in
// the web-experience template mounts its scene through `next/dynamic(..., { ssr:
// false })`, so the canvas cannot exist until the client bundle has hydrated and
// then fetched a separate scene chunk — which on a `next dev` server, in a
// container, is tens of seconds. The probe sampled at 700 ms, found no canvas,
// and every canvas field came back empty on a page whose 3D was working
// perfectly.
//
// That is not a cosmetic gap: the ONLY check that can catch a blank hero is
// per-canvas luminance variance, and it needs the canvas to be in the DOM, in the
// viewport, and photographed. On a hero scene it is in the viewport at scroll 0
// and nowhere else, so "sample scroll 0 too early" and "never check the canvas at
// all" are the same outcome.
//
// So: poll for one, cheaply (a one-expression `Runtime.evaluate`, once a second),
// and give up quietly. A page that genuinely has no canvas pays this budget once,
// in full — which is the honest price of not being able to tell "no canvas yet"
// from "no canvas ever" without waiting.
//
// THREE MINUTES, and that is not padding. Mounting the scene BLOCKS the renderer's
// main thread while SwiftShader compiles its shaders, and while it is blocked
// nothing can be evaluated in the page at all — the poll below simply does not
// answer. MEASURED (T106): at a 60 s budget the wait expired, and the layout
// evaluation that follows it then burned its own 40 s and returned nothing, on a
// page whose scene mounted perfectly a minute later. The wait is what makes the
// difference between measuring the canvas and reporting that there wasn't one.
const CANVAS_MOUNT_TIMEOUT_MS = 180_000;
const CANVAS_POLL_INTERVAL_MS = 1_000;
const SCROLL_SETTLE_MS = 350; // after each scroll, let scroll-triggered animation catch up
const MAX_CONSOLE_ENTRIES = 50;
const MAX_NETWORK_ENTRIES = 200;
const MAX_NETWORK_TRACKED = MAX_NETWORK_ENTRIES * 2; // slack for status updates arriving after the cap
const MAX_SCREENSHOT_BYTES = 3 * 1024 * 1024; // 3MB — see writeScreenshot()
const MAX_SCROLL_STEPS = 6;
const MAX_CANVASES = 64;
const MAX_LAYOUT_ELEMENTS_SCANNED = 5000;
const MAX_VARIANCE_SAMPLES = 10_000; // pixel samples per canvas region, regardless of its size
const MAX_WS_MESSAGE_BYTES = 25 * 1024 * 1024; // a captureScreenshot payload can be a few MB of base64
const VIEWPORT_WIDTH = 1280;
const VIEWPORT_HEIGHT = 800;
// Luminance variance (0-255 scale) below which a sampled region reads as a
// flat single colour. Chosen conservatively LOW: PNG re-encoding and
// anti-aliasing can leave a few units of noise on a genuinely flat fill, and
// the failure mode we most need to avoid is a FALSE "not blank" on an actual
// black void — a real rendered scene (photo, gradient, 3D content) sits
// easily in the hundreds to low thousands on this scale, so there is a lot of
// headroom above this threshold with no risk of misreading a live scene as
// uniform. The flip side — a very dark/moody but genuinely designed scene
// reading as "uniform" — is a real, accepted limitation; see
// `regionVariance()`.
const UNIFORM_VARIANCE_THRESHOLD = 4;
const MIN_SAMPLED_CANVAS_PX = 40; // skip decorative/hidden canvases (trackers, 1x1 pixels)

const DEFAULT_SCROLL = [0, 0.5, 1];
const DEFAULT_OUT_DIR = '/tmp/page-probe-shots';

// ── Top-level safety net. Registered before anything else runs, so a bug in
// THIS script — not just in the page it's probing — still degrades to a JSON
// line instead of a hang or a crash the caller has to special-case. ─────────
let emitted = false;
let latestResult = fatalResult('probe did not start');
const startedAt = Date.now();
const GATE = process.argv.includes('--gate') || process.argv.includes('--gate-verdict');
const SMOKE = GATE || process.argv.includes('--smoke');
const SMOKE_TIMEOUT_MS = 60_000;
/** After the load event, how long a smoke look waits for client code that throws during hydration. */
const SMOKE_HYDRATE_MS = 1_500;
/** The verify gate's "could not run" marker (packages/astra/src/guard/verify.ts NO_SCRIPT). */
const GATE_SKIP_MARKER = '__ASTRA_NO_SCRIPT__';
/** Below both of these, a loaded page is blank: no text anyone can read, next to nothing drawn. */
const BLANK_MAX_TEXT_CHARS = 10;
const BLANK_MAX_ELEMENTS = 3;

// THE BROWSER THIS SCRIPT SPAWNED, AND WHY IT IS A MODULE-LEVEL VARIABLE.
//
// `main()`'s `finally` killed the child, and `finally` is exactly the thing that
// does NOT run on the paths that matter: the hard-timeout timer, the
// uncaughtException handler and a SIGTERM from the caller's `timeout` wrapper all
// reach `process.exit()` without unwinding it. So every probe that hit its own
// deadline left a headless Chromium — a WebGL page in a software rasteriser, at
// 100% of a core — running in the user's workspace forever. MEASURED (T106): 22
// live chromium processes in one container after five timed-out probes, on a host
// with 8 cores; the sixth probe then failed with "devtools endpoint did not come
// up in time" because the ones before it were still using the machine.
//
// Registering the child here and reaping it inside `emitAndExit` makes the kill
// share a code path with the ONE thing every exit already goes through.
let activeChromium = null;
let activeUserDataDir = null;

function reapChromium() {
  if (activeChromium) {
    try {
      activeChromium.kill('SIGKILL');
    } catch {
      /* already gone */
    }
    activeChromium = null;
  }
  if (activeUserDataDir) {
    try {
      fs.rmSync(activeUserDataDir, { recursive: true, force: true });
    } catch {
      /* best effort — a leaked temp dir is far cheaper than a leaked browser */
    }
    activeUserDataDir = null;
  }
}

function emitAndExit(resultObj) {
  if (emitted) return;
  emitted = true;
  try {
    clearTimeout(hardTimeoutHandle);
  } catch {
    /* timer already gone — fine */
  }
  // Before anything else: the caller may be about to kill this process, and the
  // browser must not outlive it.
  reapChromium();
  const obj = resultObj || latestResult;
  obj.durationMs = Date.now() - startedAt;
  let line;
  let exitCode = 0;
  if (GATE) {
    const verdict = gateVerdict(obj);
    line = verdict.lines.join('\n');
    exitCode = verdict.code;
  } else {
    try {
      line = JSON.stringify(obj);
    } catch {
      line = JSON.stringify(fatalResult('result was not JSON-serialisable'));
    }
  }
  // `process.exit()` does not wait for a pipe to drain; calling it right after
  // `.write()` can truncate the very line the caller depends on. The
  // callback form is the documented way to exit only once the write has
  // actually gone out. The extra bare setTimeout below is the fallback for
  // the case that callback never fires at all (a broken/closed pipe) — this
  // script must exit either way, never hang waiting on its own stdout.
  try {
    process.stdout.write(line + '\n', () => process.exit(exitCode));
  } catch {
    process.exit(exitCode);
  }
  setTimeout(() => process.exit(exitCode), 2000);
}

/**
 * The --gate verdict for one probe result: what a build gate must refuse, in
 * words the model can act on. Only three things fail it, all of them defects of
 * the page and not of the platform: an uncaught exception, an error status for
 * the page itself, and a page that loaded but shows (almost) nothing. Console
 * errors are listed but never fail it on their own: dev servers and libraries
 * log them for things that are not broken.
 */
function gateVerdict(r) {
  const where = (() => {
    try {
      return new URL(r.url).pathname || '/';
    } catch {
      return r.url || '/';
    }
  })();
  // The probe never reached the page: not the page's fault, so not the model's.
  if (!r.ok) {
    return { code: 0, lines: [`${GATE_SKIP_MARKER} render check skipped: ${r.error || 'the page could not be loaded'}`] };
  }
  const entries = (r.console && Array.isArray(r.console.entries)) ? r.console.entries : [];
  const status = r.navigation ? r.navigation.status : null;
  const layout = r.layout || {};
  const chars = typeof layout.visibleTextChars === 'number' ? layout.visibleTextChars : null;
  const elements = typeof layout.visibleElements === 'number' ? layout.visibleElements : null;
  const hasCanvas = Array.isArray(r.canvases) && r.canvases.length > 0;

  const failures = [];
  if (typeof status === 'number' && status >= 400) {
    failures.push(`error: GET ${where} answered HTTP ${status}.`);
  }
  for (const e of entries.filter((x) => x.type === 'exception').slice(0, 5)) {
    failures.push(`error: uncaught exception in the browser on ${where}: ${e.text}`);
  }
  // A 3D scene can be a whole page with no text; only call it blank without one.
  if (!hasCanvas && chars !== null && elements !== null && chars < BLANK_MAX_TEXT_CHARS && elements < BLANK_MAX_ELEMENTS) {
    failures.push(
      `error: ${where} rendered a blank page in the browser (${chars} visible characters, ${elements} visible elements), ` +
        'although it typechecks. Something throws or returns nothing during render or hydration.',
    );
  }
  const consoleErrors = entries.filter((x) => x.type === 'error').slice(0, 5).map((e) => `  console: ${e.text}`);

  if (failures.length > 0) {
    return {
      code: 1,
      lines: [
        `Render check failed: ${r.url} was loaded in a real browser (headless Chromium).`,
        ...failures,
        ...(consoleErrors.length > 0 ? ['Browser console at the time:', ...consoleErrors] : []),
        'Open the page and the components it renders, fix the cause, then finish.',
      ],
    };
  }
  // Nothing failed, but the page was never measured either: that is not a pass.
  if (chars === null) {
    return { code: 0, lines: [`${GATE_SKIP_MARKER} render check skipped: ${r.error || `${where} did not finish loading in time`}`] };
  }
  return {
    code: 0,
    lines: [`render: ${where} ok (HTTP ${status ?? '?'}, ${chars ?? '?'} visible characters, ${elements ?? '?'} visible elements)`],
  };
}

function fatalResult(message) {
  return {
    ok: false,
    error: truncateText(message, 500),
    url: null,
    durationMs: 0,
    navigation: { finalUrl: null, status: null, timedOut: false },
    console: { entries: [], truncated: false, count: 0 },
    network: { requests: [], truncated: false, count: 0, sameOriginFailures: 0, thirdPartyFailures: 0 },
    webgl: { contextCreated: false, contextTypes: [], contextLost: false, contextRestored: false },
    canvases: [],
    layout: {
      scrollHeight: null,
      viewportWidth: null,
      viewportHeight: null,
      hasVisibleText: null,
      visibleTextChars: null,
      visibleElements: null,
      horizontalOverflowElements: null,
    },
    screenshots: [],
  };
}

const hardTimeoutHandle = setTimeout(() => {
  latestResult.error = latestResult.error || 'hard timeout exceeded before the probe finished';
  emitAndExit(latestResult);
}, HARD_TIMEOUT_MS);

// A SIGTERM from the caller's `timeout` wrapper is the one deadline this script
// does not own, and it used to be the worst leak of all: no handler at all meant
// node died instantly with the browser still running. Emit what we have (the
// caller's parser reads the last JSON line either way) and reap.
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => {
    latestResult.error = latestResult.error || `probe killed by ${sig}`;
    emitAndExit(latestResult);
  });
}

process.on('uncaughtException', (err) => {
  latestResult.ok = false;
  latestResult.error = truncateText(`uncaught: ${errText(err)}`, 500);
  emitAndExit(latestResult);
});
process.on('unhandledRejection', (err) => {
  latestResult.ok = false;
  latestResult.error = truncateText(`unhandled rejection: ${errText(err)}`, 500);
  emitAndExit(latestResult);
});
process.on('SIGTERM', () => emitAndExit(latestResult));
process.on('SIGINT', () => emitAndExit(latestResult));

// ── small utilities ──────────────────────────────────────────────────────
function truncateText(s, max) {
  const t = String(s ?? '').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}
function errText(err) {
  return err && typeof err === 'object' && 'message' in err ? String(err.message) : String(err);
}
function numOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function safeOrigin(url) {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function parseArgs(argv) {
  const positional = [];
  let scroll = DEFAULT_SCROLL;
  let out = DEFAULT_OUT_DIR;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--scroll' && argv[i + 1] !== undefined) {
      const parsed = argv[i + 1]
        .split(',')
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n));
      if (parsed.length > 0) scroll = parsed.slice(0, MAX_SCROLL_STEPS);
      i++;
    } else if (a === '--out' && argv[i + 1] !== undefined) {
      out = argv[i + 1];
      i++;
    } else if (a === '--gate-verdict' && argv[i + 1] !== undefined) {
      i++; // its JSON argument is read by the --gate-verdict branch at the bottom
    } else if (!a.startsWith('--')) {
      positional.push(a);
    }
  }
  return { url: positional[0], scroll, out };
}

// ── Chromium process management ──────────────────────────────────────────
function findChromium() {
  const candidates = [process.env.CHROMIUM_PATH, '/usr/bin/chromium', '/usr/bin/chromium-browser'].filter(
    (c) => typeof c === 'string' && c.length > 0,
  );
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {
      /* keep looking */
    }
  }
  // Fall back to a bare name and let spawn's ENOENT report the failure —
  // covers a PATH-installed chromium under a name we did not guess.
  return 'chromium';
}

function spawnChromium(execPath, userDataDir) {
  const args = [
    '--headless=new',
    // gVisor already IS the isolation boundary (syscall interception,
    // cap-drop, its own kernel). Chrome's own sandbox needs namespace/seccomp
    // privileges this uid does not have and gVisor does not offer to
    // chrome-sandbox (which is setuid-root and unusable here anyway) — so
    // `--no-sandbox` is not a real loss of containment, it is disabling a
    // second sandbox layered on top of a sandbox that cannot start.
    '--no-sandbox',
    // gVisor's /dev/shm is small-to-absent; Chrome's default shared-memory
    // renderer transport writes past it and crashes without this flag.
    '--disable-dev-shm-usage',
    '--disable-gpu-sandbox',
    // There is no real GPU in this container. WebGL is the platform's
    // weakest generated output and must not silently read as "unsupported"
    // — these three flags together are the documented recipe for getting a
    // real (software) WebGL context in headless Chromium via ANGLE's
    // SwiftShader backend rather than `getContext('webgl')` just returning
    // null. Do NOT add a bare `--disable-gpu`: that flag is often reached
    // for in headless recipes but it disables WebGL entirely rather than
    // routing it to software, which would make every 3D finding a false
    // negative.
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    '--ignore-gpu-blocklist',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-translate',
    '--disable-default-apps',
    '--no-first-run',
    '--no-default-browser-check',
    '--mute-audio',
    '--hide-scrollbars',
    `--window-size=${VIEWPORT_WIDTH},${VIEWPORT_HEIGHT}`,
    `--user-data-dir=${userDataDir}`,
    // Let the OS assign a free port and tell us on stderr — avoids the small
    // TOCTOU race of picking a port ourselves and hoping Chromium wins it.
    '--remote-debugging-port=0',
    'about:blank',
  ];
  return spawn(execPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
}

function waitForDevtoolsUrl(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buf = '';
    let done = false;
    const to = setTimeout(() => {
      if (done) return;
      done = true;
      reject(new Error('chromium devtools endpoint did not come up in time'));
    }, timeoutMs);
    const onData = (chunk) => {
      buf += chunk.toString('utf8');
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
      if (m && !done) {
        done = true;
        clearTimeout(to);
        child.stderr?.off('data', onData);
        resolve(m[1]);
      }
    };
    child.stderr?.on('data', onData);
    child.once('exit', (code) => {
      if (done) return;
      done = true;
      clearTimeout(to);
      reject(new Error(`chromium exited (code ${String(code)}) before devtools was ready`));
    });
    child.once('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(to);
      reject(err);
    });
  });
}

function httpGetJson(url, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (d) => {
        body += d;
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('http request timed out')));
    req.on('error', reject);
  });
}

async function openPageTarget(browserWsUrl) {
  const u = new URL(browserWsUrl);
  const httpBase = `http://${u.host}`;
  try {
    const created = await httpGetJson(`${httpBase}/json/new?about:blank`);
    if (created && typeof created === 'object' && 'webSocketDebuggerUrl' in created) {
      return String(created.webSocketDebuggerUrl);
    }
  } catch {
    // `/json/new` is not guaranteed available on every Chromium build/flag
    // combination; fall through and use the tab headless already opened.
  }
  const list = await httpGetJson(`${httpBase}/json/list`);
  if (Array.isArray(list)) {
    const page = list.find(
      (t) => t && typeof t === 'object' && t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string',
    );
    if (page) return String(page.webSocketDebuggerUrl);
  }
  throw new Error('no page target available via /json/new or /json/list');
}

// ── Hand-rolled WebSocket client (RFC 6455) ──────────────────────────────
// Why hand-rolled: see the file header. This implements exactly what CDP
// needs — text frames, fragmentation (large screenshot payloads can arrive
// as more than one frame), ping/pong, close — and nothing else.
class RawWebSocket extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this._recvBuf = Buffer.alloc(0);
    this._fragChunks = null;
    socket.on('data', (d) => this._onData(d));
    socket.on('close', () => this.emit('close'));
    socket.on('error', (e) => this.emit('error', e));
  }

  _onData(chunk) {
    this._recvBuf = this._recvBuf.length ? Buffer.concat([this._recvBuf, chunk]) : chunk;
    for (;;) {
      let frame;
      try {
        frame = this._tryParseFrame(this._recvBuf);
      } catch (err) {
        this.emit('error', err);
        return;
      }
      if (!frame) return;
      this._recvBuf = this._recvBuf.subarray(frame.consumed);
      this._handleFrame(frame);
    }
  }

  _tryParseFrame(buf) {
    if (buf.length < 2) return null;
    const b0 = buf[0];
    const b1 = buf[1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (buf.length < offset + 2) return null;
      len = buf.readUInt16BE(offset);
      offset += 2;
    } else if (len === 127) {
      if (buf.length < offset + 8) return null;
      const big = buf.readBigUInt64BE(offset);
      offset += 8;
      if (big > BigInt(MAX_WS_MESSAGE_BYTES)) throw new Error('CDP message exceeded the size cap');
      len = Number(big);
    }
    let maskKey = null;
    if (masked) {
      if (buf.length < offset + 4) return null;
      maskKey = buf.subarray(offset, offset + 4);
      offset += 4;
    }
    if (buf.length < offset + len) return null;
    let payload = buf.subarray(offset, offset + len);
    if (masked && maskKey) {
      const unmasked = Buffer.alloc(len);
      for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ maskKey[i % 4];
      payload = unmasked;
    }
    return { fin, opcode, payload, consumed: offset + len };
  }

  _handleFrame(frame) {
    if (frame.opcode === 0x8) {
      this.emit('close');
      try {
        this.socket.end();
      } catch {
        /* already gone */
      }
      return;
    }
    if (frame.opcode === 0x9) {
      this._send(0xa, frame.payload); // ping -> pong, echo payload
      return;
    }
    if (frame.opcode === 0xa) return; // pong: nothing to do
    if (frame.opcode === 0x1 || frame.opcode === 0x2) {
      if (frame.fin) {
        this.emit('message', frame.payload);
      } else {
        this._fragChunks = [frame.payload];
      }
      return;
    }
    if (frame.opcode === 0x0 && this._fragChunks) {
      this._fragChunks.push(frame.payload);
      if (frame.fin) {
        const full = Buffer.concat(this._fragChunks);
        this._fragChunks = null;
        this.emit('message', full);
      }
      return;
    }
    // Unknown/unsupported opcode: ignore rather than throw. A CDP peer we do
    // not fully understand is not a reason to take the whole probe down.
  }

  sendText(str) {
    this._send(0x1, Buffer.from(str, 'utf8'));
  }

  _send(opcode, payloadBuf) {
    const len = payloadBuf.length;
    const maskKey = crypto.randomBytes(4);
    let header;
    if (len < 126) {
      header = Buffer.alloc(2 + 4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | len;
      maskKey.copy(header, 2);
    } else if (len < 65536) {
      header = Buffer.alloc(4 + 4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
      maskKey.copy(header, 4);
    } else {
      header = Buffer.alloc(10 + 4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
      maskKey.copy(header, 10);
    }
    const masked = Buffer.alloc(len);
    for (let i = 0; i < len; i++) masked[i] = payloadBuf[i] ^ maskKey[i % 4];
    try {
      this.socket.write(Buffer.concat([header, masked]));
    } catch {
      // socket already closed — the caller's pending CDP promise will time
      // out on its own bound rather than this throwing synchronously.
    }
  }

  close() {
    try {
      this.socket.destroy();
    } catch {
      /* already gone */
    }
  }
}

// A WebSocket handshake IS an HTTP GET with an `Upgrade` header. `node:http`
// already speaks HTTP; the only thing it can't do is the RFC 6455 framing
// after the 101 response, which is what RawWebSocket is for. Using
// `http.request`'s `'upgrade'` event for the handshake means we never have
// to parse status lines/headers by hand — only the part node's http module
// does not cover.
function wsConnect(wsUrl, timeoutMs) {
  return new Promise((resolve, reject) => {
    let done = false;
    const u = new URL(wsUrl);
    const key = crypto.randomBytes(16).toString('base64');
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
      },
    });
    const to = setTimeout(() => {
      if (done) return;
      done = true;
      req.destroy();
      reject(new Error('CDP websocket handshake timed out'));
    }, timeoutMs);
    req.on('upgrade', (_res, socket) => {
      if (done) return;
      done = true;
      clearTimeout(to);
      socket.setNoDelay(true);
      resolve(new RawWebSocket(socket));
    });
    req.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(to);
      reject(err);
    });
    req.end();
  });
}

// ── CDP JSON-RPC on top of the raw socket ────────────────────────────────
class CDPClient {
  constructor(ws) {
    this.ws = ws;
    this._id = 0;
    this._pending = new Map();
    this._eventHandlers = new Map();
    ws.on('message', (buf) => this._onMessage(buf));
  }

  _onMessage(buf) {
    let msg;
    try {
      msg = JSON.parse(buf.toString('utf8'));
    } catch {
      return; // a corrupt frame is dropped, never crashes the probe
    }
    if (!msg || typeof msg !== 'object') return;
    if (typeof msg.id === 'number' && this._pending.has(msg.id)) {
      const p = this._pending.get(msg.id);
      this._pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message ? String(msg.error.message) : 'CDP error'));
      else p.resolve(msg.result);
    } else if (typeof msg.method === 'string') {
      const hs = this._eventHandlers.get(msg.method);
      if (hs) {
        for (const h of hs) {
          try {
            h(msg.params || {});
          } catch {
            // one bad event handler must not take the whole probe down
          }
        }
      }
    }
  }

  on(method, handler) {
    if (!this._eventHandlers.has(method)) this._eventHandlers.set(method, []);
    this._eventHandlers.get(method).push(handler);
  }

  send(method, params = {}, timeoutMs = CDP_CALL_TIMEOUT_MS) {
    const id = ++this._id;
    return new Promise((resolve, reject) => {
      const to = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this._pending.set(id, {
        resolve: (v) => {
          clearTimeout(to);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(to);
          reject(e);
        },
      });
      try {
        this.ws.sendText(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(to);
        this._pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }
}

function waitForLoadEvent(cdp, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const to = setTimeout(() => {
      if (done) return;
      done = true;
      resolve(false);
    }, timeoutMs);
    cdp.on('Page.loadEventFired', () => {
      if (done) return;
      done = true;
      clearTimeout(to);
      resolve(true);
    });
  });
}

// ── PNG decode (chunks + zlib inflate + per-scanline unfilter) ──────────
// WHY WE DECODE PIXELS OURSELVES INSTEAD OF READING THE CANVAS DIRECTLY.
// The obvious approach — call `canvas.toDataURL()` / read `getImageData()` in
// the page — is unreliable for exactly the case that matters most here: a
// WebGL canvas created WITHOUT `preserveDrawingBuffer: true` (the default,
// and what almost all generated Three.js/R3F scenes use) has its drawing
// buffer implicitly cleared by the browser once a frame is presented, so
// reading it back moments later can return blank even while the scene is
// actively and correctly rendering. That would make this signal actively
// LIE about a working 3D scene.
// The fix is to never touch the canvas API at all: `Page.captureScreenshot`
// reads the COMPOSITED output the browser actually painted to the screen —
// the same pixels a user would see — which exists independently of whatever
// the canvas's own buffer-retention setting is. We capture one full-viewport
// screenshot per scroll step (which we need anyway, for item 6), decode the
// PNG ourselves (no `pngjs`/`sharp` dependency available or added), and crop
// each canvas's own on-screen rectangle out of the decoded pixels for the
// variance measurement in `regionVariance()`.
function decodePng(buf) {
  try {
    if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) return null;
    let offset = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    let interlace = 0;
    const idatChunks = [];
    while (offset + 8 <= buf.length) {
      const len = buf.readUInt32BE(offset);
      const type = buf.toString('ascii', offset + 4, offset + 8);
      const dataStart = offset + 8;
      if (dataStart + len + 4 > buf.length) break;
      const data = buf.subarray(dataStart, dataStart + len);
      if (type === 'IHDR') {
        width = data.readUInt32BE(0);
        height = data.readUInt32BE(4);
        bitDepth = data[8];
        colorType = data[9];
        interlace = data[12];
      } else if (type === 'IDAT') {
        idatChunks.push(data);
      } else if (type === 'IEND') {
        break;
      }
      offset = dataStart + len + 4; // + 4 skips the CRC we do not verify —
      // this is trusted output from our own Chromium child, not adversarial
      // input off the network.
    }
    if (!width || !height) return null;
    // Chrome's screenshot encoder emits 8-bit non-interlaced PNGs (color type
    // 2 = RGB or 6 = RGBA). Anything else is a format we were not built to
    // read — degrade to "could not analyse" rather than guess.
    if (bitDepth !== 8 || interlace !== 0) return null;
    const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : null;
    if (!channels) return null;
    const raw = zlib.inflateSync(Buffer.concat(idatChunks));
    const stride = width * channels;
    const pixels = Buffer.alloc(width * height * channels);
    let prevStart = -1;
    for (let y = 0; y < height; y++) {
      const rowStart = y * (1 + stride);
      if (rowStart + 1 + stride > raw.length) break;
      const filterType = raw[rowStart];
      const inStart = rowStart + 1;
      const outStart = y * stride;
      for (let x = 0; x < stride; x++) {
        const rawByte = raw[inStart + x];
        const a = x >= channels ? pixels[outStart + x - channels] : 0;
        const b = prevStart >= 0 ? pixels[prevStart + x] : 0;
        const c = x >= channels && prevStart >= 0 ? pixels[prevStart + x - channels] : 0;
        let value;
        switch (filterType) {
          case 0:
            value = rawByte;
            break;
          case 1:
            value = rawByte + a;
            break;
          case 2:
            value = rawByte + b;
            break;
          case 3:
            value = rawByte + ((a + b) >> 1);
            break;
          case 4:
            value = rawByte + paeth(a, b, c);
            break;
          default:
            value = rawByte;
        }
        pixels[outStart + x] = value & 0xff;
      }
      prevStart = outStart;
    }
    return { width, height, channels, pixels };
  } catch {
    return null; // a truncated/corrupt/unsupported PNG never throws — unknown
  }
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Luminance variance over a rectangular region of a decoded image, sampled on
 * a bounded grid (never more than MAX_VARIANCE_SAMPLES points) so cost is
 * O(1) with respect to the canvas's own size. A near-zero result means the
 * region is (close to) a single flat colour — a black void, a stuck loading
 * screen, an unrendered scene. A real photo, gradient, or 3D scene reads
 * easily in the hundreds on this 0-255 scale.
 *
 * ACCEPTED LIMITATION: a deliberately dark, low-contrast scene will also read
 * as low-variance. There is no way to distinguish "intentionally moody" from
 * "broken and black" from pixels alone — that judgement is exactly what the
 * vision-model verdict in visual-verify.ts is for. This measure is a cheap,
 * fast, always-available FIRST signal, not the final word.
 */
function regionVariance(img, rect) {
  if (!img) return null;
  const x0 = Math.max(0, Math.floor(rect.x));
  const y0 = Math.max(0, Math.floor(rect.y));
  const x1 = Math.min(img.width, Math.ceil(rect.x + rect.width));
  const y1 = Math.min(img.height, Math.ceil(rect.y + rect.height));
  const w = x1 - x0;
  const h = y1 - y0;
  if (w <= 0 || h <= 0) return null;
  const totalPixels = w * h;
  const stride = Math.max(1, Math.floor(Math.sqrt(totalPixels / MAX_VARIANCE_SAMPLES)));
  let n = 0;
  let sum = 0;
  let sumSq = 0;
  for (let y = y0; y < y1; y += stride) {
    for (let x = x0; x < x1; x += stride) {
      const idx = (y * img.width + x) * img.channels;
      const r = img.pixels[idx] ?? 0;
      const g = img.channels > 1 ? (img.pixels[idx + 1] ?? r) : r;
      const b = img.channels > 2 ? (img.pixels[idx + 2] ?? r) : r;
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      sum += lum;
      sumSq += lum * lum;
      n++;
    }
  }
  if (n === 0) return null;
  const mean = sum / n;
  const variance = Math.max(0, sumSq / n - mean * mean);
  return { variance, samples: n };
}

// ── scripts evaluated inside the page ────────────────────────────────────
// Registered via Page.addScriptToEvaluateOnNewDocument, so it runs before any
// of the page's OWN scripts on every document this target loads (including
// the real navigation, not just about:blank).
const BOOTSTRAP_SOURCE = `(() => {
  try {
    const state = { contextCreated: false, contextTypes: [], contextLost: false, contextRestored: false };
    window.__pageProbe = state;
    const orig = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
      const ctx = orig.call(this, type, ...rest);
      if (ctx && /webgl/i.test(String(type))) {
        state.contextCreated = true;
        if (!state.contextTypes.includes(type)) state.contextTypes.push(String(type));
      }
      return ctx;
    };
    // 'webglcontextlost'/'webglcontextrestored' do NOT bubble, so a listener
    // on document in the BUBBLE phase would never see them fire on a canvas
    // buried in the component tree. Capture-phase listeners still see every
    // event on its way DOWN to the target regardless of whether it bubbles
    // back up afterward, so attaching here in capture mode (the trailing
    // 'true') is the only way to observe this from outside the component
    // that owns the canvas.
    document.addEventListener('webglcontextlost', () => { state.contextLost = true; }, true);
    document.addEventListener('webglcontextrestored', () => { state.contextRestored = true; }, true);
  } catch (e) {
    window.__pageProbe = { contextCreated: false, contextTypes: [], contextLost: false, contextRestored: false, bootstrapError: String(e) };
  }
})();`;

function scrollScript(fraction) {
  return `(() => {
    const el = document.documentElement;
    const max = Math.max(0, (el.scrollHeight || 0) - window.innerHeight);
    window.scrollTo(0, Math.round(${JSON.stringify(fraction)} * max));
    return true;
  })()`;
}

// THE CANVAS MEASUREMENT, ON ITS OWN.
//
// LAYOUT_SCRIPT walks up to MAX_LAYOUT_ELEMENTS_SCANNED elements calling
// getBoundingClientRect() on each — a forced layout per node — and on a page with
// a live WebGL canvas it is expensive enough to blow any budget put on it.
// MEASURED (T106): it timed out at 8 s, then at 40 s, on a page whose canvas was
// already in the DOM; every canvas field came back empty because the one call
// that would have filled them also carried the text scan.
//
// So the canvas rects and the WebGL flags — the only inputs the blank-canvas
// check has — are collected by THIS script instead: a `querySelectorAll('canvas')`
// and a handful of rects, no tree walk. LAYOUT_SCRIPT still runs, still fills in
// text and overflow, and is now allowed to fail without taking the 3D signal with
// it. Two cheap calls beat one that measures everything or nothing.
const CANVAS_SCRIPT = `(() => {
  try {
    const doc = document;
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const canvases = [];
    const els = doc.querySelectorAll('canvas');
    for (let i = 0; i < els.length && i < ${MAX_CANVASES}; i++) {
      const c = els[i];
      const rect = c.getBoundingClientRect();
      canvases.push({
        index: i,
        width: c.width || 0,
        height: c.height || 0,
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        inViewport: rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 && rect.left < viewportWidth && rect.top < viewportHeight,
      });
    }
    const webgl = window.__pageProbe || { contextCreated: false, contextTypes: [], contextLost: false, contextRestored: false };
    return { canvases, webgl };
  } catch (e) {
    return { error: String(e) };
  }
})()`;

const LAYOUT_SCRIPT = `(() => {
  try {
    const doc = document;
    const html = doc.documentElement;
    const scrollHeight = html ? html.scrollHeight : null;
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const clientWidth = html ? html.clientWidth : viewportWidth;

    let visibleTextChars = 0;
    let visibleElements = 0;
    let overflowCount = 0;
    let scanned = 0;
    const MAX_SCAN = ${MAX_LAYOUT_ELEMENTS_SCANNED};
    const walker = doc.createTreeWalker(doc.body || doc, NodeFilter.SHOW_ELEMENT, null);
    let node = walker.currentNode;
    while (node && scanned < MAX_SCAN) {
      scanned++;
      let style = null;
      try { style = getComputedStyle(node); } catch (e) { style = null; }
      if (style && style.display !== 'none' && style.visibility !== 'hidden' && parseFloat(style.opacity || '1') > 0.05) {
        // Direct text content only — walking descendants would otherwise
        // count the same characters once per ancestor.
        let ownText = '';
        for (const child of node.childNodes) {
          if (child.nodeType === 3) ownText += child.nodeValue || '';
        }
        const trimmed = ownText.trim();
        const rect = node.getBoundingClientRect();
        if (trimmed.length > 0 && rect.width > 0 && rect.height > 0) visibleTextChars += trimmed.length;
        if (rect.width > 0 && rect.height > 0 && node !== doc.body && node !== doc.documentElement) visibleElements++;
        if (rect.right > clientWidth + 1 && rect.width > 0) overflowCount++;
      }
      node = walker.nextNode();
    }

    const canvases = [];
    const els = doc.querySelectorAll('canvas');
    for (let i = 0; i < els.length && i < ${MAX_CANVASES}; i++) {
      const c = els[i];
      const rect = c.getBoundingClientRect();
      canvases.push({
        index: i,
        width: c.width || 0,
        height: c.height || 0,
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        inViewport: rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 && rect.left < viewportWidth && rect.top < viewportHeight,
      });
    }

    const webgl = window.__pageProbe || { contextCreated: false, contextTypes: [], contextLost: false, contextRestored: false };

    return {
      scrollHeight, viewportWidth, viewportHeight,
      hasVisibleText: visibleTextChars > 10,
      visibleTextChars,
      visibleElements,
      horizontalOverflowElements: overflowCount,
      canvases,
      webgl,
    };
  } catch (e) {
    return { error: String(e) };
  }
})()`;

// ── result assembly helpers ───────────────────────────────────────────────
function mergeCanvasRects(target, canvasesAtStep, fraction) {
  for (const c of canvasesAtStep) {
    let entry = target.find((t) => t.index === c.index);
    if (!entry) {
      entry = { index: c.index, width: c.width, height: c.height, rectsByFraction: {}, variance: null, uniform: null, sampled: false };
      target.push(entry);
    }
    entry.rectsByFraction[fraction] = { rect: c.rect, inViewport: c.inViewport };
  }
}

function argToText(arg) {
  if (!arg || typeof arg !== 'object') return '';
  if ('value' in arg && arg.value !== undefined) return String(arg.value);
  if (typeof arg.description === 'string') return arg.description;
  if (typeof arg.unserializableValue === 'string') return arg.unserializableValue;
  return typeof arg.type === 'string' ? arg.type : '';
}

function writeScreenshot(outDir, index, fraction, buf) {
  try {
    fs.mkdirSync(outDir, { recursive: true });
    const name = `shot-${index}-${String(fraction).replace(/\./g, '_')}.png`;
    const file = path.join(outDir, name);
    fs.writeFileSync(file, buf);
    return file;
  } catch {
    return null;
  }
}

/**
 * Resolve as soon as the page has a canvas element, or when the budget runs out.
 * True = one appeared; false = it did not, which is a perfectly ordinary answer
 * for a page with no 3D on it.
 *
 * Deliberately asks the cheapest question that answers "has the 3D mounted" —
 * `document.getElementsByTagName('canvas').length > 0` — rather than reusing
 * LAYOUT_SCRIPT, which walks up to 5,000 elements and is not something to run
 * once a second.
 */
async function waitForCanvas(cdp, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await cdp
      .send(
        'Runtime.evaluate',
        { expression: "document.getElementsByTagName('canvas').length", returnByValue: true },
        CDP_CALL_TIMEOUT_MS,
      )
      .catch(() => null);
    const n = res && res.result ? res.result.value : 0;
    if (typeof n === 'number' && n > 0) return true;
    await sleep(CANVAS_POLL_INTERVAL_MS);
  }
  return false;
}

// ── main ──────────────────────────────────────────────────────────────────
async function main() {
  const verdictArg = process.argv.indexOf('--gate-verdict');
  if (verdictArg !== -1) {
    let given;
    try {
      given = JSON.parse(process.argv[verdictArg + 1] || '');
    } catch {
      given = fatalResult('--gate-verdict needs a probe result as JSON');
    }
    emitAndExit(given);
    return;
  }
  if (SMOKE) {
    setTimeout(() => {
      latestResult.error = latestResult.error || 'smoke deadline exceeded before the probe finished';
      emitAndExit(latestResult);
    }, SMOKE_TIMEOUT_MS).unref();
  }
  const { url, scroll, out } = parseArgs(process.argv.slice(2));
  if (!url) {
    emitAndExit(fatalResult('usage: node page-probe.mjs <url> [--scroll 0,0.5,1] [--out /tmp/shots]'));
    return;
  }

  const result = fatalResult('probe did not complete');
  result.url = url;
  latestResult = result;

  let chromiumChild = null;
  let ws = null;
  let userDataDir = null;

  try {
    const execPath = findChromium();
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'page-probe-'));
    activeUserDataDir = userDataDir;
    chromiumChild = spawnChromium(execPath, userDataDir);
    activeChromium = chromiumChild;

    const browserWsUrl = await waitForDevtoolsUrl(chromiumChild, DEVTOOLS_READY_TIMEOUT_MS);
    const pageWsUrl = await openPageTarget(browserWsUrl);
    ws = await wsConnect(pageWsUrl, WS_HANDSHAKE_TIMEOUT_MS);
    const cdp = new CDPClient(ws);

    // Fixed viewport, DPR=1: a getBoundingClientRect() CSS-pixel rect then
    // maps 1:1 onto the decoded screenshot's pixel grid — no devicePixelRatio
    // conversion needed anywhere else in this script.
    await cdp
      .send('Emulation.setDeviceMetricsOverride', {
        width: VIEWPORT_WIDTH,
        height: VIEWPORT_HEIGHT,
        deviceScaleFactor: 1,
        mobile: false,
      })
      .catch(() => {});
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: BOOTSTRAP_SOURCE }).catch(() => {});
    await cdp.send('Page.enable').catch(() => {});
    await cdp.send('Runtime.enable').catch(() => {});
    // Buffer sizes 0: we only ever read request/response METADATA (method,
    // url, status, failure reason) — never a response body — so there is no
    // reason to have Chromium hold onto bodies in memory on our behalf.
    await cdp.send('Network.enable', { maxResourceBufferSize: 0, maxTotalBufferSize: 0 }).catch(() => {});

    const pageOrigin = safeOrigin(url);
    const requestsById = new Map();

    cdp.on('Runtime.consoleAPICalled', (p) => {
      if (result.console.entries.length >= MAX_CONSOLE_ENTRIES) {
        result.console.truncated = true;
        return;
      }
      if (p.type === 'error' || p.type === 'warning') {
        const text = Array.isArray(p.args) ? p.args.map(argToText).join(' ') : '';
        result.console.entries.push({ type: p.type, text: truncateText(text, 400) });
      }
    });
    cdp.on('Runtime.exceptionThrown', (p) => {
      if (result.console.entries.length >= MAX_CONSOLE_ENTRIES) {
        result.console.truncated = true;
        return;
      }
      const d = p.exceptionDetails || {};
      const exc = d.exception || {};
      const text = exc.description || exc.value || d.text || 'uncaught exception';
      result.console.entries.push({ type: 'exception', text: truncateText(String(text), 400) });
    });
    cdp.on('Network.requestWillBeSent', (p) => {
      if (requestsById.size >= MAX_NETWORK_TRACKED) return; // bound memory on a chatty/looping page
      const req = p.request || {};
      requestsById.set(p.requestId, {
        method: typeof req.method === 'string' ? req.method : 'GET',
        url: typeof req.url === 'string' ? req.url : '',
        status: null,
        failed: false,
        failureReason: null,
      });
    });
    cdp.on('Network.responseReceived', (p) => {
      // The first document response is the page itself (iframes come later).
      if (p.type === 'Document' && result.navigation.status === null && p.response && typeof p.response.status === 'number') {
        result.navigation.status = p.response.status;
      }
      const r = requestsById.get(p.requestId);
      if (!r) return;
      const status = p.response && typeof p.response.status === 'number' ? p.response.status : null;
      r.status = status;
      if (status !== null && status >= 400) {
        r.failed = true;
        r.failureReason = `HTTP ${status}`;
      }
    });
    cdp.on('Network.loadingFailed', (p) => {
      const r = requestsById.get(p.requestId);
      if (!r) return;
      r.failed = true;
      r.failureReason = p.blockedReason ? `blocked: ${String(p.blockedReason)}` : String(p.errorText || 'load failed');
    });

    const navResult = await cdp.send('Page.navigate', { url }, NAV_TIMEOUT_MS);
    if (navResult && typeof navResult === 'object' && navResult.errorText) {
      throw new Error(`navigation failed: ${String(navResult.errorText)}`);
    }

    const loaded = await waitForLoadEvent(cdp, NAV_TIMEOUT_MS);
    result.navigation.timedOut = !loaded;
    result.navigation.finalUrl = url;
    // From here on the page WAS visited — anything that goes wrong below is
    // signal about the PAGE, not about whether the probe ran.
    result.ok = true;

    await sleep(SETTLE_MS);
    // See CANVAS_MOUNT_TIMEOUT_MS: a lazily-mounted scene is not on the page yet
    // at this point, and scroll 0 is the only step where a hero canvas is in the
    // viewport, so sampling now would permanently miss it. A smoke look is not
    // judging canvases, so it does not pay for that wait; it gives a client that
    // throws during hydration a moment to do so instead.
    if (SMOKE) await sleep(SMOKE_HYDRATE_MS);
    else await waitForCanvas(cdp, CANVAS_MOUNT_TIMEOUT_MS);

    const decodedByFraction = [];
    for (const fraction of SMOKE ? [0] : scroll) {
      try {
        await cdp.send('Runtime.evaluate', { expression: scrollScript(fraction) }).catch(() => {});
        await sleep(SCROLL_SETTLE_MS);

        // Cheap first, and independent: whatever the DOM walk below does, the
        // canvas rects and the WebGL flags are already recorded.
        const canvasRes = await cdp
          .send('Runtime.evaluate', { expression: CANVAS_SCRIPT, returnByValue: true }, LAYOUT_TIMEOUT_MS)
          .catch(() => null);
        const canvasVal = canvasRes && canvasRes.result ? canvasRes.result.value : null;
        if (canvasVal && typeof canvasVal === 'object' && !canvasVal.error) {
          if (canvasVal.webgl && typeof canvasVal.webgl === 'object') {
            result.webgl.contextCreated = result.webgl.contextCreated || Boolean(canvasVal.webgl.contextCreated);
            result.webgl.contextLost = result.webgl.contextLost || Boolean(canvasVal.webgl.contextLost);
            result.webgl.contextRestored = result.webgl.contextRestored || Boolean(canvasVal.webgl.contextRestored);
            if (Array.isArray(canvasVal.webgl.contextTypes)) {
              for (const t of canvasVal.webgl.contextTypes) {
                const ts = String(t);
                if (!result.webgl.contextTypes.includes(ts)) result.webgl.contextTypes.push(ts);
              }
            }
          }
          if (Array.isArray(canvasVal.canvases)) mergeCanvasRects(result.canvases, canvasVal.canvases, fraction);
        }

        const layoutRes = await cdp
          .send('Runtime.evaluate', { expression: LAYOUT_SCRIPT, returnByValue: true }, LAYOUT_TIMEOUT_MS)
          .catch(() => null);
        const val = layoutRes && layoutRes.result ? layoutRes.result.value : null;
        if (val && typeof val === 'object' && !val.error) {
          result.layout = {
            scrollHeight: numOrNull(val.scrollHeight),
            viewportWidth: numOrNull(val.viewportWidth),
            viewportHeight: numOrNull(val.viewportHeight),
            // OR/MAX across scroll steps: content that only mounts once
            // scrolled into view (lazy 3D, intersection-observer reveals)
            // must not read as "no visible text" just because it was not
            // there yet at scroll=0.
            hasVisibleText: Boolean(result.layout.hasVisibleText) || Boolean(val.hasVisibleText),
            visibleTextChars: Math.max(result.layout.visibleTextChars || 0, numOrNull(val.visibleTextChars) || 0),
            visibleElements: Math.max(result.layout.visibleElements || 0, numOrNull(val.visibleElements) || 0),
            horizontalOverflowElements: Math.max(
              result.layout.horizontalOverflowElements || 0,
              numOrNull(val.horizontalOverflowElements) || 0,
            ),
          };
          if (val.webgl && typeof val.webgl === 'object') {
            result.webgl.contextCreated = result.webgl.contextCreated || Boolean(val.webgl.contextCreated);
            result.webgl.contextLost = result.webgl.contextLost || Boolean(val.webgl.contextLost);
            result.webgl.contextRestored = result.webgl.contextRestored || Boolean(val.webgl.contextRestored);
            if (Array.isArray(val.webgl.contextTypes)) {
              for (const t of val.webgl.contextTypes) {
                const ts = String(t);
                if (!result.webgl.contextTypes.includes(ts)) result.webgl.contextTypes.push(ts);
              }
            }
          }
          if (Array.isArray(val.canvases)) mergeCanvasRects(result.canvases, val.canvases, fraction);
        }

        const shot = SMOKE
          ? null
          : await cdp.send('Page.captureScreenshot', { format: 'png' }, SCREENSHOT_TIMEOUT_MS).catch(() => null);
        if (shot && typeof shot.data === 'string') {
          const buf = Buffer.from(shot.data, 'base64');
          if (buf.length <= MAX_SCREENSHOT_BYTES) {
            const img = decodePng(buf);
            if (img) decodedByFraction.push({ fraction, img });
            const file = writeScreenshot(out, result.screenshots.length, fraction, buf);
            result.screenshots.push({ fraction, path: file, width: img?.width ?? null, height: img?.height ?? null });
          } else {
            result.screenshots.push({ fraction, path: null, width: null, height: null });
          }
        }
      } catch {
        // one scroll step failing must not take the ones before/after it down
      }
    }

    // Canvas liveness: for each canvas, keep the HIGHEST variance seen across
    // every scroll step where it was actually in view. "Alive at any point it
    // was visible" is the right bar — a canvas that renders once and then
    // holds a static frame is still a real scene, not a blank one.
    for (const c of result.canvases) {
      let best = null;
      const areaOk = c.width >= MIN_SAMPLED_CANVAS_PX && c.height >= MIN_SAMPLED_CANVAS_PX;
      if (areaOk) {
        for (const { fraction, img } of decodedByFraction) {
          const at = c.rectsByFraction?.[fraction];
          if (!at || !at.inViewport) continue;
          const v = regionVariance(img, at.rect);
          if (v && (!best || v.variance > best.variance)) best = v;
        }
      }
      c.variance = best ? Math.round(best.variance * 100) / 100 : null;
      c.uniform = best ? best.variance < UNIFORM_VARIANCE_THRESHOLD : null;
      c.sampled = Boolean(best);
      delete c.rectsByFraction;
    }

    result.console.count = result.console.entries.length;

    const allReqs = Array.from(requestsById.values());
    result.network.count = allReqs.length;
    result.network.truncated = allReqs.length > MAX_NETWORK_ENTRIES;
    for (const r of allReqs.slice(0, MAX_NETWORK_ENTRIES)) {
      const sameOrigin = pageOrigin !== null && safeOrigin(r.url) === pageOrigin;
      if (r.failed) {
        if (sameOrigin) result.network.sameOriginFailures++;
        else result.network.thirdPartyFailures++;
      }
      result.network.requests.push({
        method: r.method,
        url: truncateText(r.url, 300),
        status: r.status,
        sameOrigin,
        failed: r.failed,
        failureReason: r.failureReason,
      });
    }
  } catch (err) {
    result.error = truncateText(errText(err), 500);
  } finally {
    if (ws) {
      try {
        ws.close();
      } catch {
        /* already gone */
      }
    }
    // One reaper, shared with every abnormal exit path — see reapChromium().
    reapChromium();
  }

  emitAndExit(result);
}

main().catch((err) => {
  latestResult.error = truncateText(`main() rejected: ${errText(err)}`, 500);
  emitAndExit(latestResult);
});
