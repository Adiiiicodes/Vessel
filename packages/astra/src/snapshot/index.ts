// Workspace snapshots: what makes diff review, undo and redo possible. The generation-only harness dropped these ("snapshots
// dropped", events/types.ts) because unattended generation never undid anything; an IDE does.
//
// HOW. A private git directory beside the engine store, with the instance directory as its work tree. A snapshot is a
// TREE (`git add -A` + `git write-tree`): no commits, no branches, nothing in the user's own repository is touched and
// the directory does not have to be a git repository at all. The work tree's own `.gitignore` bounds what is captured,
// plus the excludes below for a directory that has none.
//
// WHAT IS KEPT, per session, in one small JSON file:
//   turns   the tree as it was when each user message arrived  -> "undo this turn" = restore that tree
//   revert  set while the session is reverted: the message undone to, and the tree as it was just before the undo,
//           which is what redo restores
//
// ponytail: one tree per turn, never pruned; `git gc` keeps the object store small. Prune turns older than N if a
// long-lived workspace's snapshot directory ever shows up in a disk report.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface FileDiff {
  file: string;
  patch: string;
  additions: number;
  deletions: number;
  status: 'added' | 'deleted' | 'modified';
}

interface SessionState {
  turns: { messageID: string; tree: string }[];
  revert?: { messageID: string; before: string };
}

/** Regenerable output and engine state: never part of a snapshot even when the work tree has no `.gitignore`. */
const EXCLUDES = ['node_modules', '.next', '.next-verify', '.expo', '.metro-cache', 'dist', 'build', '.turbo', '.cache', '.astra-engine', '.astra', '.dev.log', '.dev-server.*', '.env', '.env.local', '.env.*.local'];

/** A patch larger than this is omitted (the entry still lists the file and its counts). */
const MAX_PATCH_BYTES = 512 * 1024;

export class SnapshotError extends Error {
  constructor(
    message: string,
    public readonly status: 404 | 409,
  ) {
    super(message);
    this.name = 'SnapshotError';
  }
}

export class Snapshots {
  private readonly gitDir: string;
  /** serialises every operation: they all go through one git index */
  private chain: Promise<unknown> = Promise.resolve();
  private ready = false;

  /** `root` is where snapshot directories live (beside the engine store); `directory` is the work tree. */
  constructor(
    root: string,
    private readonly directory: string,
    private readonly git = 'git',
  ) {
    this.gitDir = path.join(root, createHash('sha1').update(directory).digest('hex').slice(0, 16));
  }

  private queue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private run(args: string[], input?: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = execFile(
        this.git,
        ['--git-dir', this.gitDir, '--work-tree', this.directory, '-c', 'core.autocrlf=false', '-c', 'core.quotepath=false', ...args],
        { cwd: this.directory, maxBuffer: 256 * 1024 * 1024, encoding: 'utf8' },
        (error, stdout, stderr) => (error ? reject(new Error(`git ${args[0]}: ${stderr.trim() || error.message}`)) : resolve(stdout)),
      );
      if (input !== undefined) child.stdin?.end(input);
    });
  }

  private async init(): Promise<void> {
    if (this.ready) return;
    if (!existsSync(path.join(this.gitDir, 'HEAD'))) {
      mkdirSync(this.gitDir, { recursive: true });
      await this.run(['init', '--quiet']);
      mkdirSync(path.join(this.gitDir, 'info'), { recursive: true });
      writeFileSync(path.join(this.gitDir, 'info', 'exclude'), EXCLUDES.join('\n') + '\n');
    }
    this.ready = true;
  }

  /** The work tree as it is now, as a tree id. */
  private async track(): Promise<string> {
    await this.init();
    await this.run(['add', '-A', '.']);
    return (await this.run(['write-tree'])).trim();
  }

  private async restore(tree: string): Promise<void> {
    const current = await this.track();
    // files that exist now and not in the target are removed; everything else is written from the target
    const gone = (await this.run(['diff', '--no-renames', '--name-only', '--diff-filter=D', '-z', current, tree])).split('\0').filter(Boolean);
    for (const file of gone) rmSync(path.join(this.directory, file), { force: true });
    await this.run(['read-tree', tree]);
    await this.run(['checkout-index', '-a', '-f']);
  }

  private async diffTrees(from: string, to: string): Promise<FileDiff[]> {
    if (from === to) return [];
    const status = new Map<string, FileDiff['status']>();
    const names = (await this.run(['diff', '--no-renames', '--name-status', '-z', from, to])).split('\0');
    for (let i = 0; i + 1 < names.length; i += 2) status.set(names[i + 1] as string, names[i] === 'A' ? 'added' : names[i] === 'D' ? 'deleted' : 'modified');
    const counts = new Map<string, [number, number]>();
    for (const line of (await this.run(['diff', '--no-renames', '--numstat', '-z', from, to])).split('\0').filter(Boolean)) {
      const [add, del, file] = line.split('\t');
      if (file) counts.set(file, [Number(add) || 0, Number(del) || 0]); // binary files report `-`
    }
    const out: FileDiff[] = [];
    for (const [file, kind] of status) {
      const patch = await this.run(['diff', '--no-ext-diff', '--no-renames', from, to, '--', file]);
      const [additions, deletions] = counts.get(file) ?? [0, 0];
      out.push({ file, patch: Buffer.byteLength(patch) > MAX_PATCH_BYTES ? '' : patch, additions, deletions, status: kind });
    }
    return out;
  }

  // ---- per-session state ----

  private statePath(sessionID: string): string {
    return path.join(this.gitDir, 'vessel', `${sessionID}.json`);
  }

  private load(sessionID: string): SessionState {
    try {
      return JSON.parse(readFileSync(this.statePath(sessionID), 'utf8')) as SessionState;
    } catch {
      return { turns: [] };
    }
  }

  private save(sessionID: string, state: SessionState): void {
    const file = this.statePath(sessionID);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify(state));
    renameSync(`${file}.tmp`, file); // atomic: a crash leaves the old state, never half of the new one
  }

  // ---- what the runtime and the routes call ----

  /**
   * A user message is about to start a turn: remember the tree it found. If the session is reverted, the undone turns
   * are now history that did not happen; returns their message ids from `messageID` on so the caller can drop them.
   */
  beginTurn(sessionID: string, messageID: string): Promise<{ dropFrom?: string }> {
    return this.queue(async () => {
      const state = this.load(sessionID);
      if (state.turns.some((t) => t.messageID === messageID)) return {}; // a repeated host message id
      const dropFrom = state.revert?.messageID;
      if (dropFrom !== undefined) {
        state.turns = state.turns.filter((t) => t.messageID < dropFrom);
        delete state.revert;
      }
      state.turns.push({ messageID, tree: await this.track() });
      this.save(sessionID, state);
      return dropFrom === undefined ? {} : { dropFrom };
    });
  }

  /** Undo the files to how they were when `messageID` arrived. */
  revert(sessionID: string, messageID: string): Promise<void> {
    return this.queue(async () => {
      const state = this.load(sessionID);
      const turn = state.turns.find((t) => t.messageID === messageID);
      if (!turn) throw new SnapshotError(`No snapshot for message ${messageID}`, 404);
      // a second undo further back keeps the ORIGINAL "before": redo always returns to where the user started undoing
      const before = state.revert?.before ?? (await this.track());
      await this.restore(turn.tree);
      state.revert = { messageID, before };
      this.save(sessionID, state);
    });
  }

  /** Redo: put back what `revert` undid. */
  unrevert(sessionID: string): Promise<void> {
    return this.queue(async () => {
      const state = this.load(sessionID);
      if (!state.revert) throw new SnapshotError('Session is not reverted', 409);
      await this.restore(state.revert.before);
      delete state.revert;
      this.save(sessionID, state);
    });
  }

  /**
   * What the session changed since `messageID` arrived (default: since its first turn). While the session is reverted
   * this is what the undo took away, so the caller can show the same list either side of an undo.
   */
  diff(sessionID: string, messageID?: string): Promise<FileDiff[]> {
    return this.queue(async () => {
      const state = this.load(sessionID);
      const from = messageID === undefined ? state.turns[0] : state.turns.find((t) => t.messageID === messageID);
      if (!from) return [];
      return this.diffTrees(from.tree, state.revert?.before ?? (await this.track()));
    });
  }

  reverted(sessionID: string): string | undefined {
    return this.load(sessionID).revert?.messageID;
  }
}

/** Snapshot directories live beside the engine store, so they ride the same volume and survive the container. */
export function snapshotRoot(dbPath: string): string {
  return path.join(path.dirname(dbPath), 'snapshot');
}

/** The instance's snapshot store, created on first use and dropped with the instance. */
export function snapshotsFor(instance: { directory: string; state<T>(key: string, init: () => T): T }, dbPath: string): Snapshots {
  return instance.state('vessel.snapshots', () => new Snapshots(snapshotRoot(dbPath), instance.directory));
}
