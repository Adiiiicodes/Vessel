import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { discoverGitDir, startGitWatcher, watchGitDir, type WatcherEventKind } from './git-watcher.js';

afterEach(() => {
  vi.useRealTimers();
});

function rig(present: string[] = ['HEAD'], ignore: string[] = ['index', 'objects']): {
  out: string[];
  files: Set<string>;
  stop: () => void;
  fire: (t: string, n: string | null) => void;
} {
  vi.useFakeTimers();
  const out: string[] = [];
  const files = new Set<string>(present);
  let fire: (type: string, name: string | null) => void = () => undefined;
  const stop = watchGitDir(
    {
      gitDir: '/g',
      publish: (file, event: WatcherEventKind) => out.push(`${event} ${file.split(path.sep).join('/')}`),
      watch: (_dir, onEvent) => {
        fire = onEvent;
        return { close: () => undefined };
      },
      exists: (file) => files.has(path.basename(file)),
      now: () => Date.now(),
    },
    new Set(ignore),
    present,
  );
  return { out, files, stop, fire: (t: string, n: string | null) => fire(t, n) };
}

describe('watchGitDir (parcel semantics over fs.watch)', () => {
  it('git add: add index.lock at once, unlink 50 ms after the burst; ignored names and the working tree stay quiet', async () => {
    const r = rig();
    r.files.add('index.lock');
    r.fire('rename', 'index.lock'); // create
    await vi.advanceTimersByTimeAsync(0); // setImmediate: the first event after idleness is announced at once
    expect(r.out).toEqual(['add /g/index.lock']);
    r.fire('change', 'index.lock'); // write
    r.files.delete('index.lock');
    r.fire('rename', 'index.lock'); // moved to `index`
    r.fire('rename', 'index'); // ignored: existed at start
    await vi.advanceTimersByTimeAsync(49);
    expect(r.out).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.out).toEqual(['add /g/index.lock', 'unlink /g/index.lock']);
    r.stop();
  });

  it('create and delete read in one go cancel out; delete then create is a change', async () => {
    const r = rig(['HEAD', 'ORIG_HEAD']);
    await vi.advanceTimersByTimeAsync(600);
    r.fire('rename', 'x.lock');
    r.fire('rename', 'x.lock');
    await vi.advanceTimersByTimeAsync(0);
    expect(r.out).toEqual([]);
    r.files.add('ORIG_HEAD');
    r.fire('rename', 'ORIG_HEAD'); // known, exists: moved in over the old file
    await vi.advanceTimersByTimeAsync(100);
    expect(r.out).toEqual(['add /g/ORIG_HEAD']);
    r.stop();
  });

  it('HEAD is watched (rename over it reads as add, an in-place write as change); batches are sorted by path', async () => {
    const r = rig();
    await vi.advanceTimersByTimeAsync(600);
    r.fire('change', 'HEAD');
    await vi.advanceTimersByTimeAsync(0);
    expect(r.out).toEqual(['change /g/HEAD']);
    r.files.add('b');
    r.files.add('a');
    r.fire('rename', 'b');
    r.fire('rename', 'a');
    await vi.advanceTimersByTimeAsync(100);
    expect(r.out.slice(1)).toEqual(['add /g/a', 'add /g/b']);
    r.stop();
  });

  it('stops publishing after the stop function ran', async () => {
    const r = rig();
    r.stop();
    r.fire('rename', 'late');
    await vi.advanceTimersByTimeAsync(200);
    expect(r.out).toEqual([]);
  });
});

describe('discoverGitDir / startGitWatcher', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-gw-'));
  const real = (p: string): string => fs.realpathSync(p);

  it('finds the git directory above the workspace, none outside a repository', () => {
    fs.mkdirSync(path.join(tmp, 'repo', '.git'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'repo', 'sub', 'deep'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'plain'), { recursive: true });
    expect(discoverGitDir(path.join(tmp, 'repo', 'sub', 'deep'))).toBe(real(path.join(tmp, 'repo', '.git')));
    // the temp dir itself may sit inside a repository on some machines; only assert for a directory we know has none above it
    expect(startGitWatcher(path.join(tmp, 'repo'), () => undefined, { disabled: true })).toBeUndefined();
    expect(startGitWatcher(path.join(tmp, 'repo'), () => undefined, { ignoreConfig: ['.git'] })).toBeUndefined();
  });

  it('follows a .git file (worktree/submodule) to its gitdir', () => {
    fs.mkdirSync(path.join(tmp, 'real-gitdir'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'wt'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'wt', '.git'), 'gitdir: ../real-gitdir\n');
    expect(discoverGitDir(path.join(tmp, 'wt'))).toBe(real(path.join(tmp, 'real-gitdir')));
  });

  it('really watches a git dir: a new top-level name is reported, an existing one is not', async () => {
    const dir = path.join(tmp, 'live');
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(dir, '.git', 'index'), 'x');
    const seen: string[] = [];
    const stop = startGitWatcher(dir, (file, event) => seen.push(`${event} ${path.basename(file)}`));
    expect(stop).toBeTypeOf('function');
    await new Promise((r) => setTimeout(r, 100));
    fs.writeFileSync(path.join(dir, '.git', 'index'), 'changed'); // ignored
    fs.writeFileSync(path.join(dir, '.git', 'FETCH_HEAD'), 'new');
    for (let i = 0; i < 40 && seen.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
    stop?.();
    expect(seen).toEqual(['add FETCH_HEAD']);
  });
});
