// B-M2-03 — dynamic port detection for a CLONED repo's dev server.
//
// detectClonedRepoRunner (B-M2-01) forces port 3000 where it controls the bind
// (Django/uvicorn/flask/rails/http.server) but only GUESSES for runtimes that
// self-select their port (a Node `dev` script, `go run`, a bare python entry).
// For those (portIsGuessOnly=true) we must observe what the app ACTUALLY bound.
//
// Cascade, cheapest/strongest first:
//   1. log-parse  — the framework prints its serving URL ("Local: http://…:5173").
//   2. ss diff    — the listening TCP port that appeared after boot (vs a baseline
//                   captured before, which excludes the engine ports already up).
//   3. health probe — confirm a candidate actually answers HTTP before trusting it.

import type { ContainerExecFn } from './install-runner.js';

const MIN_PORT = 1;
const MAX_PORT = 65535;

function validPort(n: number): boolean {
  return Number.isInteger(n) && n >= MIN_PORT && n <= MAX_PORT;
}

/**
 * Extract the port a dev server announced in its log. Prefers an explicit
 * local-interface URL (the strongest signal, printed last by Vite/Next/CRA/
 * Astro/Nuxt/Rails/uvicorn/Django/Flask); falls back to a "listening on port N"
 * phrase (Express and hand-rolled servers). Returns the LAST match — frameworks
 * print the final serving URL after any intermediate noise. Null if none found.
 */
export function parsePortFromDevLog(log: string): number | null {
  if (!log) return null;

  // 1. URLs bound to a loopback / any interface.
  const urlRe = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::\]|\[::1\]):(\d{2,5})\b/gi;
  const urlPorts: number[] = [];
  for (const m of log.matchAll(urlRe)) {
    const p = Number(m[1]);
    if (validPort(p)) urlPorts.push(p);
  }
  if (urlPorts.length) return urlPorts[urlPorts.length - 1]!;

  // 2. "listening/running/started ... port N" or "... :N".
  const phraseRe = /(?:listening|running|started|server|bound)\b[^\n]*?(?:port\s+|:)(\d{2,5})\b/gi;
  const phrasePorts: number[] = [];
  for (const m of log.matchAll(phraseRe)) {
    const p = Number(m[1]);
    if (validPort(p)) phrasePorts.push(p);
  }
  if (phrasePorts.length) return phrasePorts[phrasePorts.length - 1]!;

  return null;
}

/**
 * Parse `ss -ltn` (or `netstat -ltn`) output into the set of LISTENing TCP ports.
 * Reads the local-address column (second-to-last; the last is the peer), so a
 * `0.0.0.0:3000` / `127.0.0.1:8000` / `[::]:5173` local address yields 3000 /
 * 8000 / 5173. Header lines and non-LISTEN rows are ignored.
 */
export function parseSsListenPorts(out: string): Set<number> {
  const ports = new Set<number>();
  for (const line of out.split('\n')) {
    if (!/\bLISTEN\b/i.test(line)) continue;
    // Layout-agnostic across `ss -ltn` (LISTEN first) and `netstat -ltn` (LISTEN
    // last): the LOCAL address is the first token with a NUMERIC port — the peer
    // address always ends in `:*`, so its port is non-numeric and is skipped.
    for (const col of line.trim().split(/\s+/)) {
      const colon = col.lastIndexOf(':');
      if (colon < 0) continue;
      const p = Number(col.slice(colon + 1));
      if (validPort(p)) {
        ports.add(p);
        break; // first numeric-port token = the local listening address
      }
    }
  }
  return ports;
}

/**
 * Parse /proc/net/tcp + /proc/net/tcp6 → the set of LISTENing TCP ports. This is
 * the portable fallback for when neither `ss` nor `netstat` is installed (the
 * sandbox image ships neither). Each data row is hex: `sl: localIP:PORT remIP:PORT
 * st …`; the state column `0A` is TCP_LISTEN, and the local port is the 4-hex
 * group after the local IP.
 */
export function parseProcNetTcp(out: string): Set<number> {
  const ports = new Set<number>();
  const re = /^\s*\d+:\s+[0-9A-Fa-f]+:([0-9A-Fa-f]{4})\s+[0-9A-Fa-f]+:[0-9A-Fa-f]+\s+([0-9A-Fa-f]{2})\b/;
  for (const line of out.split('\n')) {
    const m = re.exec(line);
    if (!m) continue;
    if (m[2]!.toUpperCase() !== '0A') continue; // TCP_LISTEN
    const p = parseInt(m[1]!, 16);
    if (validPort(p)) ports.add(p);
  }
  return ports;
}

/**
 * List the container's LISTENing TCP ports, tool-agnostically: prefer `ss`/
 * `netstat` (readable, fast), fall back to the kernel's /proc/net/tcp tables when
 * neither is installed.
 */
async function listListeningPorts(exec: ContainerExecFn): Promise<Set<number>> {
  const ssOut = (await exec('ss -ltn 2>/dev/null || netstat -ltn 2>/dev/null || true')).stdout;
  const fromTools = parseSsListenPorts(ssOut);
  if (fromTools.size > 0) return fromTools;
  const procOut = (await exec('cat /proc/net/tcp /proc/net/tcp6 2>/dev/null || true')).stdout;
  return parseProcNetTcp(procOut);
}

/** Build the in-container HTTP probe for a port (curl; any HTTP reply = up). */
export function buildProbeCommand(port: number, timeoutSeconds = 3): string {
  return `curl -s -o /dev/null -w '%{http_code}' --max-time ${Math.max(1, Math.floor(timeoutSeconds))} http://127.0.0.1:${port}/ 2>/dev/null || true`;
}

/** A probe reply is "up" when curl got ANY HTTP status (even 404/500) — i.e. not the 000/empty no-connection sentinel. */
export function isProbeUp(curlStdout: string): boolean {
  const code = curlStdout.trim();
  return code !== '' && code !== '000';
}

export interface DetectedPort {
  port: number;
  method: 'log' | 'ss' | 'probe';
}

/**
 * Detect the port a freshly-booted cloned-repo dev server is listening on.
 * `baseline` (ports listening BEFORE boot — the engines) is excluded so the
 * ss-diff surfaces only the app. Each candidate is HTTP-probed before it is
 * trusted; a log-announced port that also probes up wins. Returns null when
 * nothing answers.
 */
export async function detectAppPort(
  exec: ContainerExecFn,
  args: {
    logPath?: string;
    baseline?: Set<number>;
    excludePorts?: Iterable<number>;
    probeTimeoutSeconds?: number;
  } = {},
): Promise<DetectedPort | null> {
  const logPath = args.logPath ?? '/app/.dev.log';
  const probeTimeout = args.probeTimeoutSeconds ?? 3;
  const exclude = new Set<number>([...(args.baseline ?? []), ...(args.excludePorts ?? [])]);

  const logOut = await exec(`cat ${logPath} 2>/dev/null || true`);
  const logPort = parsePortFromDevLog(logOut.stdout);

  const listening = await listListeningPorts(exec);

  // Candidate order: the log-announced port first, then any newly-listening port.
  const candidates: number[] = [];
  if (logPort !== null && !exclude.has(logPort)) candidates.push(logPort);
  for (const p of listening) {
    if (!exclude.has(p) && !candidates.includes(p)) candidates.push(p);
  }

  const probe = async (port: number): Promise<boolean> =>
    isProbeUp((await exec(buildProbeCommand(port, probeTimeout))).stdout);

  for (const port of candidates) {
    if (await probe(port)) {
      return { port, method: port === logPort ? 'log' : 'ss' };
    }
  }

  // Probe inconclusive (e.g. curl absent / app rejects `/`). Fall back to the
  // strongest structural signal: a log port that is genuinely listening, or a
  // single unambiguous newly-listening port.
  if (logPort !== null && listening.has(logPort) && !exclude.has(logPort)) {
    return { port: logPort, method: 'log' };
  }
  const fresh = [...listening].filter((p) => !exclude.has(p));
  if (fresh.length === 1) return { port: fresh[0]!, method: 'ss' };

  return null;
}

/** Snapshot the currently-LISTENing ports — call BEFORE boot to build a baseline. */
export async function snapshotListeningPorts(exec: ContainerExecFn): Promise<Set<number>> {
  return listListeningPorts(exec);
}
