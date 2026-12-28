// `file.watcher.updated` for a git repository's own directory, the only thing the old harness watches on its own.
//
// Old harness (the former vendored harness's packages/core/src/filesystem/watcher.ts, @parcel/watcher with the inotify backend):
//  - the working tree is NOT watched (the former harness only did that behind an experimental flag, off); a file a bash command creates or
//    changes produces no frame. Only the write/edit/apply_patch tools publish `file.watcher.updated` for working-tree files.
//  - when the directory sits in a git repository, the repository's git directory is watched with every entry that exists at
//    that moment ignored except `HEAD`. So the frames are: `HEAD` changes, and any top-level name that appears later
//    (`index.lock` of every `git add`/`git status` that rewrites the index, `ORIG_HEAD`, `FETCH_HEAD`, ...).
//  - parcel batches: a burst is announced after 50 ms of quiet, but the first event after 500 ms of idleness is announced at
//    once; inside a batch events are keyed by path (sorted), create+delete cancels out, delete+create is an update. This is
//    why `git add` shows `add index.lock` immediately and `unlink index.lock` about 50 ms later.
// Node's `fs.watch` has no event kinds and Linux recursion is unreliable, so this watches the git directory non-recursively
// (enough: everything below an existing entry is ignored) and reconstructs the kinds from a set of known names.
import fs from 'node:fs';
import path from 'node:path';

export type WatcherEventKind = 'add' | 'change' | 'unlink';

const MIN_WAIT_MS = 50;
const MAX_WAIT_MS = 500;

export interface GitWatcherOptions {
  gitDir: string;
  publish: (file: string, event: WatcherEventKind) => void;
  /** test seams */
  watch?: (dir: string, onEvent: (type: string, name: string | null) => void) => { close(): void };
  exists?: (file: string) => boolean;
  now?: () => number;
}

interface Pending {
  created: boolean;
  deleted: boolean;
}

/** Starts watching; returns the stop function. `ignore` is the set of top-level names present now, minus `HEAD`. */
export function watchGitDir(options: GitWatcherOptions, ignore: ReadonlySet<string>, present: Iterable<string>): () => void {
  const { gitDir, publish } = options;
  const now = options.now ?? Date.now;
  const exists = options.exists ?? fs.existsSync;
  const known = new Set(present);
  const pending = new Map<string, Pending>();
  let lastNotify = Number.NEGATIVE_INFINITY;
  let timer: NodeJS.Timeout | undefined;
  let triggerQueued = false;
  let closed = false;

  const entry = (name: string): Pending => {
    let p = pending.get(name);
    if (!p) pending.set(name, (p = { created: false, deleted: false }));
    return p;
  };

  const notify = (): void => {
    lastNotify = now();
    const batch = [...pending].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    pending.clear();
    for (const [name, p] of batch) {
      if (p.created && p.deleted) continue;
      publish(path.join(gitDir, name), p.created ? 'add' : p.deleted ? 'unlink' : 'change');
    }
  };

  // parcel's Debounce: immediate after >500 ms of idleness, else a trailing 50 ms quiet window that restarts on every read.
  const trigger = (): void => {
    if (timer) {
      clearTimeout(timer);
      timer = setTimeout(fire, MIN_WAIT_MS);
    } else if (now() - lastNotify > MAX_WAIT_MS) {
      notify();
    } else {
      timer = setTimeout(fire, MIN_WAIT_MS);
    }
  };
  const fire = (): void => {
    timer = undefined;
    if (!closed) notify();
  };

  const onEvent = (type: string, name: string | null): void => {
    if (closed || !name || ignore.has(name)) return;
    if (type === 'rename') {
      // created or moved in (also rename-over, e.g. HEAD.lock -> HEAD), or deleted or moved out
      if (!known.has(name) || exists(path.join(gitDir, name))) {
        known.add(name);
        const p = entry(name);
        if (p.deleted) p.deleted = false; // delete then create inside a batch reads as an update
        else p.created = true;
      } else {
        known.delete(name);
        entry(name).deleted = true;
      }
    } else {
      entry(name);
    }
    // one trigger per burst of raw events (parcel triggers once per read of the inotify queue)
    if (!triggerQueued) {
      triggerQueued = true;
      setImmediate(() => {
        triggerQueued = false;
        if (!closed) trigger();
      });
    }
  };

  const watcher = (options.watch ?? defaultWatch)(gitDir, onEvent);
  return () => {
    closed = true;
    if (timer) clearTimeout(timer);
    timer = undefined;
    pending.clear();
    watcher.close();
  };
}

function defaultWatch(dir: string, onEvent: (type: string, name: string | null) => void): { close(): void } {
  const w = fs.watch(dir, { persistent: false }, (type, name) => onEvent(type, name === null ? null : String(name)));
  w.on('error', () => w.close()); // the directory vanished: stop quietly, like a parcel subscription that ends
  return w;
}

/** The git directory of the repository containing `directory` (`.git` directory, or the `gitdir:` of a `.git` file), if any. */
export function discoverGitDir(directory: string): string | undefined {
  for (let dir = path.resolve(directory); ; ) {
    const dotGit = path.join(dir, '.git');
    try {
      const st = fs.statSync(dotGit);
      if (st.isDirectory()) return fs.realpathSync(dotGit);
      if (st.isFile()) {
        const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
        if (m?.[1]) return fs.realpathSync(path.resolve(dir, m[1].trim()));
      }
    } catch {
      // no .git here (or unreadable): keep walking up
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Per-directory entry point: finds the git directory, snapshots its top-level names, starts the watcher.
 * Returns the stop function, or undefined when there is nothing to watch.
 */
export function startGitWatcher(
  directory: string,
  publish: (file: string, event: WatcherEventKind) => void,
  opts: { ignoreConfig?: readonly string[]; disabled?: boolean } = {},
): (() => void) | undefined {
  if (opts.disabled) return undefined;
  const gitDir = discoverGitDir(directory);
  if (!gitDir) return undefined;
  if (opts.ignoreConfig?.some((p) => p === '.git' || p === gitDir)) return undefined; // `watcher.ignore` names the git dir
  try {
    const names = fs.readdirSync(gitDir);
    return watchGitDir({ gitDir, publish }, new Set(names.filter((n) => n !== 'HEAD')), names.filter((n) => n === 'HEAD'));
  } catch {
    return undefined; // unreadable git dir or no inotify: the old harness logs and carries on without a watcher too
  }
}
