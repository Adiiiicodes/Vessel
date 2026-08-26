// backend-health.ts — the companion Node backend either came up, or the user
// needs to be told why not.
//
// THE BUG THIS EXISTS FOR. A generated full-stack app boots its `server/`
// workspace on :5000 (see pipeline.service.ts bootMobileBackendBestEffort). That
// launch was fire-and-forget:
//
//     void this.waitForDevServer(backendPort, …)
//       .then(()  => log.info('mobile_backend_ready'))
//       .catch(() => log.warn('mobile_backend_not_ready_continuing'));
//
// so a backend that failed to start produced ONE warn line in a server log the
// user will never read, and the generation went on to report success. The user
// opened an app whose every API call fails and had no way to find out why. The
// whole surrounding function was wrapped in a catch that logged
// `mobile_backend_boot_failed_continuing` too, so even a hard crash was silent.
//
// This module is the pure half of the fix: decide what a backend log is telling
// us, turn that into a repair instruction for the model, and turn an unrecovered
// failure into a sentence the user can act on. pipeline.service.ts drives the
// I/O — probe, repair turn, relaunch, re-probe.
//
// Pure and dependency-free so the parsing rules are unit-testable without a
// container.

/** The log file the backend's stdout/stderr is redirected to, inside `server/`. */
export const BACKEND_LOG_FILE = '.backend.log';

/**
 * The CONTAINER-INTERNAL port the companion backend binds (the host publishes it
 * on `backend_port`). One constant because three things must agree about it: the
 * `PORT=` the platform injects, the port the launch expects, and the port the
 * pre-launch sweep frees.
 */
export const BACKEND_INTERNAL_PORT = 5000;

/**
 * How many lines of the backend log to carry. Enough for a stack trace plus the
 * lines before it that name what was being loaded; small enough to keep the
 * repair prompt on the failure rather than on the boot banner.
 */
export const BACKEND_LOG_TAIL_LINES = 40;

/** Cap on the log text handed to a model or shown to a user. */
const MAX_LOG_CHARS = 4_000;

/**
 * A shell test for "does this workspace actually have a companion backend?".
 *
 * Checked rather than assumed, because most generated projects are a plain
 * website with no `server/` at all — and announcing "your backend is down" on a
 * project that never had one would be a worse bug than the silence it replaces.
 */
export function backendPresenceScript(workDir: string): string {
  // The WHOLE path is quoted, not just its prefix: `"…/server"/package.json`
  // happens to work because the shell concatenates adjacent words, but it stops
  // working the moment any segment contains a space, and it reads like a bug.
  const pkg = JSON.stringify(`${workDir}/server/package.json`);
  return `test -f ${pkg} && echo BACKEND_PRESENT || echo BACKEND_ABSENT`;
}

/** Reads {@link backendPresenceScript}'s output. Unknown output ⇒ absent. */
export function parseBackendPresence(out: string): boolean {
  return out.includes('BACKEND_PRESENT');
}

/** A shell command that tails the backend log for `workDir`. */
export function backendLogTailScript(workDir: string): string {
  const log = JSON.stringify(`${workDir}/server/${BACKEND_LOG_FILE}`);
  return `tail -${BACKEND_LOG_TAIL_LINES} ${log} 2>/dev/null || true`;
}

/** The banner `dev-server.sh` writes to the log before each launch attempt. */
const SUPERVISOR_LAUNCH_BANNER = '[dev-server] starting:';

/**
 * The slice of the supervisor log produced by the CURRENT launch attempt.
 *
 * `dev-server.sh` APPENDS across restarts, so a 40-line tail routinely mixes
 * several attempts. That matters twice over: the repair prompt was quoting a
 * previous attempt's error at the model (sending it to fix something it had
 * already fixed), and — the reason this was written — "is the supervised server
 * failing to bind?" is only answerable about the LAST attempt. An EADDRINUSE
 * from ten minutes ago says nothing about now.
 *
 * Falls back to the whole tail when no banner is present (an un-supervised
 * legacy launch, or a tail that starts mid-attempt) — losing precision is fine,
 * losing the error is not.
 */
export function lastLaunchSlice(logTail: string): string {
  const log = logTail ?? '';
  const at = log.lastIndexOf(SUPERVISOR_LAUNCH_BANNER);
  return at < 0 ? log : log.slice(at);
}

/**
 * True when the CURRENT supervised launch could not bind its port — i.e. someone
 * else owns it, so whatever is answering the health probe is NOT our server.
 */
export function backendPortInUse(logTail: string): boolean {
  return classifyBackendFailure(lastLaunchSlice(logTail))?.kind === 'port_in_use';
}

/**
 * Free `port` inside the sandbox, so the platform's supervised launch can bind it.
 *
 * WHY NOT `pkill -f`. This replaces `pkill -9 -f 'tsx src/index.ts'`, which could
 * not do the job. `tsx` is a LAUNCHER: it re-execs the real server as a child
 * whose argv is
 *
 *   node --require …/tsx/dist/preflight.cjs --import …/tsx/dist/loader.mjs src/index.ts
 *
 * — no literal `tsx src/index.ts` anywhere in it. Verified live in a warm
 * container: `pgrep -f 'tsx src/index.ts'` matched only the launcher, never the
 * process actually holding :5000. SIGKILL on the launcher therefore ORPHANED the
 * listener, and the platform's own supervised server then EADDRINUSE-looped 106
 * times (generation 9dd12d42) while an env-less server the model had started
 * kept answering `GET /` — so every DB route shipped 500 `DATABASE_URL is not
 * set` under a `backend_ready` verdict.
 *
 * So: identify the owner by the SOCKET, not by its argv. `/proc/net/tcp[6]` maps
 * the listening port to an inode; `/proc/<pid>/fd/*` maps that inode back to a
 * pid. Pure POSIX sh + awk (mawk is in the base image — verified), no `lsof`,
 * `fuser` or `ss`, none of which the sandbox has.
 *
 * MUST run as the workspace user. The container drops CAP_KILL (CapDrop: ALL),
 * so a root exec cannot signal an astra-owned process and cannot read its
 * `/proc/<pid>/fd` either — the kill would silently do nothing.
 *
 * The argv `pkill` is kept as a second pass, now with a pattern that matches
 * BOTH the launcher and its re-exec'd child, for the case where a server is
 * starting up and has not bound the port yet.
 */
export function buildBackendPortFreeScript(port: number): string {
  const hex = port.toString(16).toUpperCase().padStart(4, '0');
  return (
    // $4 == 0A is LISTEN; $2 is `<hex addr>:<hex port>`; $10 is the socket inode.
    `I=$(awk -v p=":${hex}" '$4=="0A" && $2 ~ (p "$") {print $10}' /proc/net/tcp /proc/net/tcp6 2>/dev/null); ` +
    `for n in $I; do ` +
    `for f in /proc/[0-9]*/fd/*; do ` +
    `l=$(readlink "$f" 2>/dev/null) || continue; ` +
    `[ "$l" = "socket:[$n]" ] || continue; ` +
    `q=\${f#/proc/}; q=\${q%%/*}; ` +
    `echo "PORT_FREED $q"; kill -9 "$q" 2>/dev/null; ` +
    `done; done; ` +
    // Second pass: a launcher that has not bound yet owns no socket to find.
    `pkill -9 -f 'tsx.*src/index\\.ts' 2>/dev/null; ` +
    `echo PORT_FREE_DONE`
  );
}

/** Pids reported killed by {@link buildBackendPortFreeScript}. Diagnostics only. */
export function parseFreedPids(raw: string): string[] {
  return [...(raw ?? '').matchAll(/^PORT_FREED (\d+)$/gm)].map((m) => m[1] as string);
}

/**
 * The failure classes worth naming, in priority order.
 *
 * Ordered rather than a plain lookup because a single log usually matches
 * several: a missing module produces a `Cannot find module` line AND an
 * `ERR_MODULE_NOT_FOUND` AND a generic stack. The most specific, most
 * actionable one has to win, or the repair prompt points the model at the
 * symptom instead of the cause.
 */
const FAILURE_PATTERNS: ReadonlyArray<{ test: RegExp; kind: string; hint: string }> = [
  {
    test: /EADDRINUSE|address already in use/i,
    kind: 'port_in_use',
    hint:
      'Something is already bound to the port. The server must listen on `process.env.PORT` ' +
      '(the platform sets it) and must not hardcode a different one, and it must not start ' +
      'more than one listener.',
  },
  {
    test: /Cannot find module|ERR_MODULE_NOT_FOUND|Failed to resolve import/i,
    kind: 'missing_module',
    hint:
      'An import does not resolve. Either the path is wrong (check casing — the container is ' +
      'case-sensitive, unlike macOS) or the package is not installed. Prefer fixing the import ' +
      'over adding a dependency: the sandbox builds offline and a new package will not install.',
  },
  {
    test: /password authentication failed|SASL|no pg_hba\.conf entry|does not exist.*database/i,
    kind: 'db_auth',
    hint:
      'The database rejected the connection. Read `DATABASE_URL` from the environment — do not ' +
      'hardcode a connection string, and do not construct one yourself.',
  },
  {
    test: /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|getaddrinfo/i,
    kind: 'db_unreachable',
    hint:
      'A network connection was refused. If this is the database, the DSN comes from ' +
      '`process.env.DATABASE_URL`. Do not add a retry loop that hides the failure.',
  },
  {
    test: /relation .* does not exist|column .* does not exist|no such table/i,
    kind: 'schema_missing',
    hint:
      'The code queries a table or column the database does not have. Make the schema file and ' +
      'the queries agree; do not invent a table name to make an error disappear.',
  },
  {
    test: /SyntaxError|Unexpected token|Unterminated|Transform failed/i,
    kind: 'syntax',
    hint: 'The file does not parse. Fix the syntax error at the reported location.',
  },
  {
    test: /TS\d{4}:|Type .* is not assignable|error TS/i,
    kind: 'typecheck',
    hint: 'A type error stopped the server from starting. Fix the types; do not reach for `any`.',
  },
  {
    test: /UnhandledPromiseRejection|unhandledRejection|Uncaught|throw er;/i,
    kind: 'crash_on_boot',
    hint:
      'Something threw during startup. Find what runs at import time and make it safe when its ' +
      'dependencies are not ready.',
  },
];

export interface BackendFailure {
  /** A short machine-readable class, for logs and metrics. */
  kind: string;
  /** What the model should be told to do about it. */
  hint: string;
  /** The most relevant lines lifted out of the log. */
  excerpt: string;
}

function truncate(s: string): string {
  const t = s.trim();
  return t.length > MAX_LOG_CHARS ? `…${t.slice(-MAX_LOG_CHARS)}` : t;
}

/**
 * Pull the lines that look like the failure out of a log tail.
 *
 * Kept simple deliberately: the whole tail is already small, and a clever
 * extractor that guesses wrong is worse than showing forty lines of truth. This
 * only promotes the matching lines to the front so the important one is not
 * buried under a stack trace.
 */
function excerptFor(log: string, pattern: RegExp): string {
  const lines = log.split('\n');
  const hit = lines.findIndex((l) => pattern.test(l));
  if (hit < 0) return truncate(log);
  // The matching line plus a little either side: the line above usually names
  // what was being loaded, the lines below carry the stack.
  const from = Math.max(0, hit - 2);
  return truncate(lines.slice(from, from + 12).join('\n'));
}

/**
 * Classify a backend log tail. Returns null when nothing in it looks like a
 * failure — a log with no recognisable error is NOT proof of health, and the
 * caller decides that from the port probe, never from this.
 */
export function classifyBackendFailure(logTail: string): BackendFailure | null {
  const log = (logTail ?? '').trim();
  if (log.length === 0) return null;
  for (const p of FAILURE_PATTERNS) {
    if (p.test.test(log)) {
      return { kind: p.kind, hint: p.hint, excerpt: excerptFor(log, p.test) };
    }
  }
  return null;
}

/**
 * The repair turn's prompt.
 *
 * Written the same way as the clean-build gate's: keep the model ON the error
 * and OFF everything else. The failure mode of a repair loop is a model that
 * decides the real problem is somewhere else, rewrites a working file, and
 * burns the remaining attempts on a second, different breakage.
 */
export function renderBackendRepairPrompt(
  logTail: string,
  attempt: number,
  maxAttempts: number,
): string {
  const failure = classifyBackendFailure(logTail);
  const body = failure ? failure.excerpt : truncate(logTail);
  const lines = [
    `The API server in \`server/\` did not start. This is real output from trying to run it (attempt ${attempt} of ${maxAttempts}).`,
    '',
    '```',
    body,
    '```',
    '',
  ];
  if (failure) lines.push(`Likely cause: ${failure.hint}`, '');
  lines.push(
    'Fix ONLY what stops the server booting.',
    '',
    '- The server is started with `tsx src/index.ts` from the `server/` directory. It must listen on `process.env.PORT`.',
    '- Do not add npm packages — the sandbox is offline and the install will fail. Use what `server/package.json` already declares.',
    '- Do not delete a route, a table or a feature to make the error go away. A server that starts because its functionality was removed is not fixed.',
    '- Do not refactor, rename or restyle anything you were not asked to fix.',
    '- Do not re-survey the project. The error above names the file; go to it.',
    // THE PLATFORM OWNS THE SERVER PROCESS, not the model. This bullet used to
    // read "start the server yourself and confirm it answers, then leave it
    // running" — and the model did exactly that, from `server/` with the
    // template's own `tsx src/index.ts`. That server CANNOT work: DATABASE_URL,
    // NEON_URL and AUTH_SECRET are injected by the platform onto its own launch
    // (bootMobileBackendBestEffort) and nothing on disk loads them, so a
    // model-started server always comes up without a database. Worse, it then
    // squats :5000, the platform's supervised launch EADDRINUSE-loops forever,
    // and the health probe — which only asks for `GET / < 500` — is answered by
    // the squatter. Generation 9dd12d42 shipped exactly that: `backend_ready`
    // in the logs, `500 DATABASE_URL is not set` on every data route.
    '- Do NOT start the server, and do not leave one running. The platform starts it for you, ' +
      'with the database credentials injected into the process environment — credentials your own ' +
      '`npm run dev` cannot pick up. A server you start will be missing DATABASE_URL and will ' +
      'hold the port the real one needs.',
    '- Verify by typechecking (`npx tsc --noEmit` in `server/`), not by running the server. ' +
      'If a process of yours is already listening on port 5000, stop it now.',
  );
  return lines.join('\n');
}

/**
 * The user-facing message for a backend that never came up.
 *
 * Said out loud, with the log, because the alternative is what this module was
 * written to replace: a generation that reports success and hands over an app
 * whose every API call fails, with no indication that anything is wrong.
 */
export function renderBackendDownWarning(logTail: string): string {
  const failure = classifyBackendFailure(logTail);
  const lines = [
    '[api] Your app\'s API server is not running, so anything that loads or saves data will fail.',
  ];
  if (failure) lines.push(`[api] Cause: ${failure.kind.replace(/_/g, ' ')} — ${failure.hint}`);
  lines.push(
    '[api] The full output is in the Logs tab under BACKEND. Tell me what you want fixed and I will take another run at it.',
  );
  return `${lines.join('\n')}\n`;
}
