// FIX-P3b — the partial/convert repo clone must land ASTRA-owned, not root-owned.
//
// /app is mode 1777 with the STICKY bit and the sandbox runs CapDrop:ALL (no
// CAP_CHOWN, no CAP_FOWNER), so ownership cannot be repaired after the fact from
// inside the container. A `git clone` run as root therefore leaves a workspace
// the uid-1100 engine cannot edit and the single→dual restructure cannot move:
// production hit `mv: cannot move '/app/.git' to '/app/website/.git': Operation
// not permitted` with leftovers [.git, compose.yaml, frontend, backend].
//
// The mechanism that fixes it is `execCaptureAsUser` — the one exec that puts a
// `User` on the docker exec — so that is what these pin.

import { describe, it, expect, vi } from 'vitest';

import { shellCmd } from './exec-env.js';
import { ContainerService } from './container.service.js';
import { WORKSPACE_USER } from './pipeline.service.js';
import {
  cloneUserRepository,
  type ContainerExec,
  type ContainerExecResult,
} from '../ingestion/repo-clone.util.js';

interface ExecSpy {
  spec: Record<string, unknown> | null;
}

/** Minimal dockerode double: records the exec spec and returns an empty stream. */
function makeDocker(spy: ExecSpy): unknown {
  // `once` + `destroy`: the exec is bounded now (bounded-exec.ts), which
  // listens once and destroys the stream when it is done with it.
  const stream = {
    once: (event: string, cb: () => void) => {
      if (event === 'end') setImmediate(cb);
      return stream;
    },
    destroy: () => undefined,
  };
  const container = {
    id: 'cid',
    inspect: () => Promise.resolve({ Name: '/md-sandbox-cid', State: { Running: true } }),
    modem: { demuxStream: () => undefined },
    exec: (spec: Record<string, unknown>) => {
      spy.spec = spec;
      return Promise.resolve({
        start: () => Promise.resolve(stream),
        inspect: () => Promise.resolve({ ExitCode: 0 }),
      });
    },
  };
  return { getContainer: () => container };
}

function makeService(spy: ExecSpy): ContainerService {
  return new ContainerService(
    makeDocker(spy) as never,
    {} as never,
    { docker: { containerTtlMinutes: 30 } } as never,
    {} as never,
    undefined,
  );
}

describe('ContainerService.execCaptureAsUser (FIX-P3b clone identity)', () => {
  it('runs the command as the requested in-container user', async () => {
    const spy: ExecSpy = { spec: null };
    const svc = makeService(spy);

    await svc.execCaptureAsUser('cid', WORKSPACE_USER, 'git clone https://x /app');

    expect(spy.spec?.User).toBe(WORKSPACE_USER);
    // Scrubbed (exec-env.ts): a clone runs the repo's own git config and hooks.
    expect(spy.spec?.Cmd).toEqual(shellCmd('git clone https://x /app'));
  });

  // The default exec is what made the clone root-owned in the first place; it
  // must stay unchanged for every other caller.
  it('execCapture still runs as the container default (no User ⇒ root)', async () => {
    const spy: ExecSpy = { spec: null };
    const svc = makeService(spy);

    await svc.execCapture('cid', 'ls /app');

    expect(spy.spec).not.toHaveProperty('User');
  });

  it('returns the captured exit code so the clone can still fail loudly', async () => {
    const spy: ExecSpy = { spec: null };
    const svc = makeService(spy);

    const res = await svc.execCaptureAsUser('cid', WORKSPACE_USER, 'true');
    expect(res.exitCode).toBe(0);
  });
});

// FIX-P3b left one half of the problem standing. Cloning AS astra fixes who owns
// the files, but /app itself stays ROOT-owned (the image bakes it 1777 and nothing
// in the sandbox can chown), so the worktree and the gitdir end up with different
// owners — and git's ownership check runs on BOTH. The clone survives (it creates
// its destination and never discovers a repo); the very next command does not:
//   partial_gen_analyze_failed — repo-clone: scrub remote failed (exit 128):
//   fatal: detected dubious ownership in repository at '/app'
// So identity alone is not enough: every post-clone git command must carry the
// safe.directory exception for whatever uid runs it.
describe('repo-clone git commands (dubious-ownership guard)', () => {
  const SHA = 'c'.repeat(40);

  async function recordCommands(): Promise<string[]> {
    const commands: string[] = [];
    const exec: ContainerExec = vi.fn(
      async (_id: string, cmd: string): Promise<ContainerExecResult> => {
        commands.push(cmd);
        if (cmd.includes('rev-parse HEAD')) return { stdout: `${SHA}\n`, stderr: '', exitCode: 0 };
        if (cmd.includes('config --get remote.origin.url'))
          return { stdout: 'https://github.com/octocat/hello-world.git\n', stderr: '', exitCode: 0 };
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    );
    await cloneUserRepository(
      { exec, getInstallationToken: vi.fn() },
      {
        containerId: 'c1',
        userId: 'u1',
        repoFullName: 'octocat/hello-world',
        branch: 'main',
        isPublic: true,
      },
    );
    return commands;
  }

  it('guards EVERY git command it issues, not just the clone', async () => {
    const commands = await recordCommands();
    expect(commands.length).toBe(4); // clone, scrub, read remote, rev-parse
    for (const cmd of commands) {
      expect(cmd).toContain('GIT_CONFIG_GLOBAL=');
      expect(cmd).toContain('directory = *');
    }
  });

  it('guards the SCRUB — the exact step production died on', async () => {
    const commands = await recordCommands();
    const scrub = commands.find((c) => c.includes('remote set-url origin'));
    expect(scrub).toBeDefined();
    expect(scrub).toContain('GIT_CONFIG_GLOBAL=');
    // HOME-independent: a $HOME/.gitconfig exception is what failed, because a
    // `docker exec --user astra` keeps the container's HOME=/root (0700).
    expect(scrub).not.toContain('--global ');
    expect(scrub).not.toContain('$HOME');
  });

  it('guards the base-SHA read the delivered PR is diffed against', async () => {
    const commands = await recordCommands();
    const revParse = commands.find((c) => c.includes('rev-parse HEAD'));
    expect(revParse).toContain('GIT_CONFIG_GLOBAL=');
  });

  // All four still travel through the SINGLE injected exec, which pipeline.service
  // pins to the workspace owner — the guard is additive, not a replacement for
  // FIX-P3b's identity fix (a root clone would still leave an unmovable tree).
  it('still issues every command through one exec, so one identity owns the tree', async () => {
    const commands = await recordCommands();
    expect(commands.every((c) => c.includes('git '))).toBe(true);
  });
});

describe('WORKSPACE_USER', () => {
  // One uid owns /app across every provenance: the staged starter template, the
  // hydrated volume (busybox helper chowns to 1100) and now the repo clone.
  it('is the uid-1100 sandbox user the rest of the workspace already uses', () => {
    expect(WORKSPACE_USER).toBe('vessel');
  });
});
