// dev-server-restart.ts — after a refinement, does the running dev server need
// to be RESTARTED, or is reloading the page enough?
//
// WHY IT MATTERS. A refinement edits `/app` underneath a `next dev` that is
// already serving the user's preview. Most edits are picked up by hot reload
// within a second. A specific, small set is not: Next reads these files ONCE, at
// process start, so the running server keeps serving the old behaviour no matter
// how many times the iframe reloads. The user sees a change that "didn't apply",
// re-asks for it, and pays for a second identical turn.
//
// The old behaviour restarted only when the dev server had actually FALLEN OVER
// (`restorePreviewAfterModelBuild` probes for a dead port). A server that is
// alive but stale answers that probe perfectly and was left running.
//
// This module is the missing signal: given the paths a turn wrote, decide
// whether the process itself has to come back.
//
// BIASED TOWARDS NOT RESTARTING. A restart costs the user several seconds of
// blank preview and re-compilation, so it must be earned by a real config
// change. Editing a page or a component — the overwhelming majority of
// refinements — must never trigger one.

/**
 * Which PROCESS has to come back. A project can be running two of them — the
 * app's own dev server and, when it has one, the companion Node backend in
 * `<workDir>/server` — and they fail independently.
 *
 * Restarting them together would be the easy shortcut and it is the wrong one:
 * bouncing the frontend costs the user a blank preview and a full recompile, so
 * a change that only touched the backend must not pay for it, and vice versa.
 */
export type RestartTarget = 'frontend' | 'backend';

/** Why a restart is needed, in words a log reader can act on. */
export interface RestartDecision {
  /** True when ANY process needs restarting. Kept as the at-a-glance answer. */
  restart: boolean;
  /** Exactly which processes to bounce. Empty when `restart` is false. */
  targets: RestartTarget[];
  /** The path that forced it, and what about it. Null when no restart. */
  reason: string | null;
}

/**
 * Files whose contents are read once at dev-server start.
 *
 * Each entry is matched against the path's BASENAME (plus, for env files, a
 * prefix rule), so it works the same for `/app/next.config.mjs` and
 * `/app/website/next.config.mjs` without needing to know the workspace layout.
 */
const RESTART_TRIGGERS: ReadonlyArray<{ test: (base: string) => boolean; why: string }> = [
  {
    test: (b) => /^next\.config\.(js|mjs|cjs|ts)$/.test(b),
    why: 'Next reads its config once at startup',
  },
  {
    // A dependency change is only visible to a running server after a restart,
    // and this is also the case most likely to look like "nothing happened".
    test: (b) => b === 'package.json',
    why: 'the dependency graph changed',
  },
  {
    test: (b) => /^(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/.test(b),
    why: 'installed packages changed',
  },
  {
    test: (b) => b === '.env' || b.startsWith('.env.'),
    why: 'environment variables are read once at startup',
  },
  {
    test: (b) => /^tailwind\.config\.(js|mjs|cjs|ts)$/.test(b),
    why: 'the Tailwind content globs are loaded at startup',
  },
  {
    test: (b) => /^postcss\.config\.(js|mjs|cjs|ts)$/.test(b),
    why: 'the PostCSS pipeline is built once at startup',
  },
  {
    test: (b) => /^middleware\.(js|ts)$/.test(b),
    why: 'middleware is compiled into the server bootstrap',
  },
  {
    test: (b) => b === 'tsconfig.json' || b === 'jsconfig.json',
    why: 'path aliases and compiler options are cached at startup',
  },
  {
    test: (b) => /^drizzle\.config\.(js|mjs|cjs|ts)$/.test(b),
    why: 'the database config is loaded at startup',
  },
  {
    test: (b) => /^instrumentation\.(js|ts)$/.test(b),
    why: 'instrumentation runs once at server boot',
  },
];

function basename(p: string): string {
  const norm = p.replace(/\\/g, '/');
  const i = norm.lastIndexOf('/');
  return i < 0 ? norm : norm.slice(i + 1);
}

/**
 * A file inside the companion backend workspace, `<workDir>/server`.
 *
 * Anchored at the WORKSPACE ROOT rather than matching `server` anywhere in the
 * path, because `lib/server/…` and `app/(marketing)/server/…` are ordinary
 * Next.js conventions — treating those as backend files would bounce the Node
 * process on every other frontend refinement. The three workspace roots are the
 * single-engine `/app`, and a dual project's `/app/website` and `/app/mobile-app`;
 * a bare relative path is accepted too, since the event stream emits both forms.
 */
const BACKEND_PATH = /^(?:\/app(?:\/website|\/mobile-app)?\/)?server\//;

function isBackendPath(p: string): boolean {
  return BACKEND_PATH.test(p.replace(/\\/g, '/').replace(/^\.\//, ''));
}

/**
 * Decide from the paths a turn wrote, per process.
 *
 * The two halves use deliberately different rules, because the two processes
 * reload differently:
 *
 *  • The FRONTEND dev server hot-reloads almost everything, so it is bounced
 *    only for the short list of files Next reads once at startup. Biased hard
 *    towards not restarting — an ordinary page edit must never cost one.
 *
 *  • The BACKEND is launched as `tsx src/index.ts` — NOT `tsx watch` — so it
 *    reloads nothing at all. Every source file under `server/` is therefore a
 *    trigger. This is the gap that made a refinement of the API look like it
 *    silently did nothing: the model really did rewrite the route, and the
 *    process kept serving the code it had loaded at boot.
 */
export function requiresDevServerRestart(changedPaths: Iterable<string>): RestartDecision {
  const targets = new Set<RestartTarget>();
  let reason: string | null = null;

  const note = (why: string): void => {
    // First match wins for the message: naming one concrete cause is more useful
    // to a log reader than a list, and the targets set already carries the scope.
    if (reason === null) reason = why;
  };

  for (const path of changedPaths) {
    if (!path) continue;
    const base = basename(path);

    if (isBackendPath(path)) {
      targets.add('backend');
      note(`${base} changed under server/ — the API process does not hot-reload`);
      continue;
    }

    for (const trigger of RESTART_TRIGGERS) {
      if (trigger.test(base)) {
        targets.add('frontend');
        note(`${base} changed — ${trigger.why}`);
        break;
      }
    }
  }

  return { restart: targets.size > 0, targets: [...targets], reason };
}

/**
 * Collect written paths off the browser-vocabulary event stream.
 *
 * The pipeline already relays a structured `file_write` for every completed
 * write/edit/patch (controller/event-map.ts); it just never kept them. This is
 * a tiny sink that does, so the restart decision is made from what the turn
 * actually did rather than from guesses about the prompt.
 *
 * Bounded: a turn that writes thousands of files must not grow this without
 * limit, and the decision only ever needs the distinct config paths anyway.
 */
export class ChangedFileTracker {
  private readonly paths = new Set<string>();
  private overflowed = false;

  constructor(private readonly max = 500) {}

  /** Feed it the raw (eventName, data) pair the pipeline already forwards. */
  observe(eventName: string, data: string): void {
    if (eventName !== 'file_write') return;
    if (this.paths.size >= this.max) {
      this.overflowed = true;
      return;
    }
    try {
      const parsed = JSON.parse(data) as { data?: { path?: unknown } };
      const path = parsed?.data?.path;
      if (typeof path === 'string' && path.length > 0) this.paths.add(path);
    } catch {
      /* a malformed event is not worth failing a turn over */
    }
  }

  list(): string[] {
    return [...this.paths];
  }

  /**
   * True when the cap was hit, so the caller knows the path list is INCOMPLETE
   * and a "no restart needed" answer off it is not authoritative.
   */
  get truncated(): boolean {
    return this.overflowed;
  }
}

// ── Restarting the dev server WITHOUT touching anything else in the sandbox ──

/** First word of the restart script's output when it restarted a supervised server. */
export const SUPERVISED_RESTART_MARK = 'SUPERVISED_RESTART';
/** Its whole output when the port is held by a server no supervisor owns. */
export const FOREIGN_LISTENER_MARK = 'FOREIGN_LISTENER';

/**
 * Restart the dev server bound to `port` by killing ONLY that server, and let
 * its supervisor (`dev-server.sh`) relaunch it.
 *
 * WHY NOT THE BOOT PATH'S KILL. `bootPreviewBestEffort` clears the web lane with
 * `pkill -9 -f next; … pkill -9 node`, as the workspace user. That was harmless
 * in an earlier version, where the agent harness was bun. In Vessel the harness is
 * `node …/dist/main.js serve` under that same uid, so the blanket kill takes
 * the agent, every open workbench terminal (the harness owns the PTYs), the
 * user's test watchers and their own servers with it — after every turn whose
 * page did not verify.
 *
 * So the target is found by the SOCKET, not by argv (see
 * `buildBackendPortFreeScript` for why argv lies): `/proc/net/tcp` maps the
 * listening port to an inode, `/proc/<pid>/fd` maps the inode to the listener,
 * and the listener's parent chain is walked up to a `dev-server.sh` ancestor.
 * Every process BETWEEN the two is killed (`sh -c` → npm → next → next-server:
 * killing only the leaf can leave a parent waiting on nothing, and the
 * supervisor's `wait` then never returns). The supervisor itself is left
 * alone; its loop relaunches the command it read from its cmd file.
 *
 * Prints `SUPERVISED_RESTART <pids>` when it did that. Otherwise NOTHING was
 * killed, and it says why: `FOREIGN_LISTENER` when the port is held by a
 * server no supervisor owns (the user's, or one the agent started — not ours
 * to bounce), `NO_LISTENER` when nothing is bound at all.
 *
 * Must run as the workspace user (CapDrop:ALL: root can neither signal the
 * processes nor read their fd tables). Pure POSIX sh + awk, like its sibling.
 */
export function buildSupervisedRestartScript(port: number): string {
  const hex = port.toString(16).toUpperCase().padStart(4, '0');
  return (
    // $4 == 0A is LISTEN; $2 is `<hex addr>:<hex port>`; $10 is the socket inode.
    `F=''; I=$(awk -v p=":${hex}" '$4=="0A" && $2 ~ (p "$") {print $10}' /proc/net/tcp /proc/net/tcp6 2>/dev/null); ` +
    // ONE `ls` for every fd table, not a `readlink` per fd: a sandbox with a
    // bundler and a language server has thousands of fds, and a fork for each
    // took longer than the restart it was deciding.
    `for n in $I; do for p in $(ls -l /proc/[0-9]*/fd 2>/dev/null | ` +
    `awk -v s="socket:[$n]" '/^\\/proc\\//{split($0,a,"/"); q=a[3]} $NF==s {print q}' | sort -u); do ` +
    `F=1; K=''; ` +
    `while [ -n "$p" ] && [ "$p" -gt 1 ]; do ` +
    `if tr '\\0' ' ' < /proc/$p/cmdline 2>/dev/null | grep -q 'dev-server\\.sh '; then ` +
    `kill -9 $K 2>/dev/null; echo "${SUPERVISED_RESTART_MARK} $K"; exit 0; fi; ` +
    // Field 4 of /proc/<pid>/stat is the parent; strip through the comm field first, it can contain spaces.
    `K="$p $K"; s=$(cat /proc/$p/stat 2>/dev/null) || break; s=\${s##*) }; set -- $s; p=$2; ` +
    `done; done; done; [ -n "$F" ] && echo ${FOREIGN_LISTENER_MARK} || echo NO_LISTENER`
  );
}
