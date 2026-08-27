// B-M2-04 — runtime introspection of a CLONED repo.
//
// Static analysis (M1) reads files; this RUNS the app to confirm reality. It
// ties together the M2 primitives: install deps securely (B-M2-02), boot the
// detected dev-server command (B-M2-01), discover the port it bound (B-M2-03),
// then probe live health + the statically-found routes, and best-effort read a
// DB schema. Every step is degraded-safe — any failure yields a RuntimeInfo with
// ran=false + a reason, never throws, so the analyze pipeline always has a value.

import type { ClonedRepoRunner } from './dev-server.strategy.js';
import { runDependencyInstall, buildCleanEnvCommand, type ContainerExecFn } from './install-runner.js';
import { snapshotListeningPorts, detectAppPort, type DetectedPort } from './port-detector.js';

export interface RuntimeHealth {
  service: string;
  url: string | null;
  status: 'up' | 'down' | 'unknown';
  http_status: number | null;
}

export interface RuntimeInfo {
  ran: boolean;
  reason?: string;
  services_started: string[];
  health: RuntimeHealth[];
}

/** A statically-found route, probed against the running server. */
export interface LiveRoute {
  method: string;
  path: string;
  http_status: number | null;
  /** True when the running server answered (any HTTP status, incl. 401/404). */
  reachable: boolean;
}

export interface IntrospectionResult {
  runtime: RuntimeInfo;
  live_routes: LiveRoute[];
  /** Tables read at runtime (best-effort; empty unless a readable DB was found). */
  db_schema: Array<{ table: string; columns: string[] }>;
}

export type IntrospectPhase = 'installing' | 'booting' | 'probing';

export interface IntrospectDeps {
  /** Capturing exec inside the container (wire ContainerService.execCapture(containerId, …)). */
  exec: ContainerExecFn;
  /** Start the dev-server DETACHED so it survives the call (wire to a docker-exec-detached start). */
  startDevServer: (command: string) => Promise<void>;
  /** Optional progress callback for the analyze SSE (installing → booting → probing). */
  onPhase?: (phase: IntrospectPhase) => void;
}

export interface IntrospectArgs {
  runner: ClonedRepoRunner;
  /** Repo file set (drives the install command). */
  files: Set<string>;
  /** Statically-detected routes to confirm live (from AnalysisResult.present.routes). */
  candidateRoutes?: Array<{ method: string; path: string }>;
  installTimeoutSeconds?: number;
  /** Max seconds to wait for the dev server to bind a port after boot. */
  bootTimeoutSeconds?: number;
  probeTimeoutSeconds?: number;
  /** Where the dev-server command writes its log (must match the runner). */
  logPath?: string;
}

const STATIC_FALLBACK = (reason: string): IntrospectionResult => ({
  runtime: { ran: false, reason, services_started: [], health: [] },
  live_routes: [],
  db_schema: [],
});

// Route paths come from STATIC ANALYSIS of the cloned (untrusted) repo, then flow
// into a single-quoted curl command. Reject anything outside a conservative
// path charset so a crafted route literal can't break out of the quotes and run
// a command — which, unlike the repo's own code, would execute with the probe's
// full (secret-bearing) env. Anything unsafe is simply not probed (degraded-safe).
const SAFE_ROUTE_PATH = /^[A-Za-z0-9/_.:%{}[\]~@-]*$/;
/** Filenames feeding `sqlite3 '<path>'` — same single-quote-breakout concern. */
const SAFE_DB_FILE = /^[A-Za-z0-9/_.-]+$/;

/** curl a method+path on the in-container loopback; returns the HTTP status or null. */
async function probeRoute(
  exec: ContainerExecFn,
  port: number,
  method: string,
  path: string,
  timeoutSeconds: number,
): Promise<number | null> {
  const rawPath = path.startsWith('/') ? path : `/${path}`;
  if (!SAFE_ROUTE_PATH.test(rawPath)) return null; // unsafe → skip (no shell injection)
  const safePath = rawPath;
  const m = /^[A-Z]+$/.test(method.toUpperCase()) ? method.toUpperCase() : 'GET';
  // -X METHOD, -o /dev/null, write only the numeric status; loopback only.
  const cmd =
    `curl -s -o /dev/null -X ${m} -w '%{http_code}' --max-time ${Math.max(1, Math.floor(timeoutSeconds))} ` +
    `'http://127.0.0.1:${port}${safePath}' 2>/dev/null || true`;
  const out = (await exec(cmd)).stdout.trim();
  const code = Number(out);
  return Number.isInteger(code) && code > 0 ? code : null;
}

/** Best-effort: read a sqlite schema if a .sqlite/.db file is in the repo and sqlite3 exists. */
async function readSqliteSchema(
  exec: ContainerExecFn,
  files: Set<string>,
): Promise<Array<{ table: string; columns: string[] }>> {
  const dbFile = [...files].find((f) => /\.(sqlite3?|db)$/i.test(f) && !f.includes('node_modules'));
  if (!dbFile || !SAFE_DB_FILE.test(dbFile)) return []; // unsafe filename → skip
  const has = (await exec('command -v sqlite3 >/dev/null 2>&1 && echo yes || true')).stdout.trim();
  if (has !== 'yes') return [];
  const out = (await exec(`sqlite3 '/app/${dbFile}' '.schema' 2>/dev/null || true`)).stdout;
  const tables: Array<{ table: string; columns: string[] }> = [];
  const re = /CREATE TABLE\s+["'`]?(\w+)["'`]?\s*\(([^;]*)\)/gis;
  for (const m of out.matchAll(re)) {
    const cols = m[2]!
      .split(',')
      .map((c) => c.trim().split(/\s+/)[0]?.replace(/["'`]/g, '') ?? '')
      .filter((c) => c && !/^(PRIMARY|FOREIGN|UNIQUE|CONSTRAINT|CHECK)$/i.test(c));
    tables.push({ table: m[1]!, columns: cols });
  }
  return tables;
}

/**
 * Run the cloned app and capture what's true at runtime. Degraded-safe: returns
 * ran=false + a reason on any failure rather than throwing.
 */
export async function introspectRuntime(
  deps: IntrospectDeps,
  args: IntrospectArgs,
): Promise<IntrospectionResult> {
  const { exec, startDevServer } = deps;
  const onPhase = deps.onPhase ?? ((): void => {});
  const { runner } = args;
  const logPath = args.logPath ?? '/app/.dev.log';
  const bootTimeoutSeconds = args.bootTimeoutSeconds ?? 60;
  const probeTimeoutSeconds = args.probeTimeoutSeconds ?? 3;

  if (!runner.command || runner.runtime === 'unknown') {
    return STATIC_FALLBACK('no runnable dev-server detected for this repo');
  }

  try {
    // 1. Install deps (best-effort — record but don't abort; some runtimes boot
    //    without an explicit install, and a partial install may still run).
    onPhase('installing');
    const install = await runDependencyInstall(exec, {
      runner,
      files: args.files,
      ...(args.installTimeoutSeconds !== undefined ? { timeoutSeconds: args.installTimeoutSeconds } : {}),
    });

    // 2. Baseline the listening ports, then boot the dev server (detached).
    onPhase('booting');
    const baseline = await snapshotListeningPorts(exec);
    await startDevServer(runner.command);

    // 3. Poll for the app's port (log-parse → socket diff → probe). Try once
    //    immediately, then poll until the boot window elapses.
    let detected: DetectedPort | null = await detectAppPort(exec, { baseline, logPath, probeTimeoutSeconds });
    const deadline = Date.now() + bootTimeoutSeconds * 1000;
    while (!detected && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2000));
      detected = await detectAppPort(exec, { baseline, logPath, probeTimeoutSeconds });
    }

    if (!detected) {
      const why = install.ran && !install.ok ? 'dependency install failed; dev server never bound a port' : 'dev server did not bind a port within the boot window';
      return STATIC_FALLBACK(why);
    }

    const port = detected.port;
    // A LABEL for the health report, not something this process dials: every
    // probe below goes through `exec`, i.e. curl INSIDE the container, where
    // localhost is exactly right. Left as-is deliberately (ADR-0001 audit).
    const baseUrl = `http://localhost:${port}`;
    onPhase('probing');

    // 4. Health: probe `/`.
    const rootCode = await probeRoute(exec, port, 'GET', '/', probeTimeoutSeconds);
    const health: RuntimeHealth[] = [
      {
        service: 'web',
        url: `${baseUrl}/`,
        status: rootCode !== null ? 'up' : 'down',
        http_status: rootCode,
      },
    ];

    // 5. Confirm the statically-found routes against the live server.
    const live_routes: LiveRoute[] = [];
    for (const r of args.candidateRoutes ?? []) {
      const code = await probeRoute(exec, port, r.method, r.path, probeTimeoutSeconds);
      live_routes.push({ method: r.method.toUpperCase(), path: r.path, http_status: code, reachable: code !== null });
    }

    // 6. Best-effort DB schema (sqlite only for now).
    const db_schema = await readSqliteSchema(exec, args.files);

    return {
      runtime: {
        ran: true,
        services_started: [runner.runtime],
        health,
      },
      live_routes,
      db_schema,
    };
  } catch (err) {
    const reason = err instanceof Error ? `runtime introspection error: ${err.message}` : 'runtime introspection error';
    return STATIC_FALLBACK(reason);
  }
}

// Re-export for callers wiring a detached start that wants the clean-env wrapper.
export { buildCleanEnvCommand };
