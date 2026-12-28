// The two things undo needs and did not have. (T099 → T108.)
//
// `POST /runs/:id/undo` shipped correct and inert. The route reads the run's
// user message id, asks the agent to revert to it, and reports what moved — and
// on a stock workspace it reported `{"files":[],"patches":[]}` and moved
// nothing, twice over:
//
//   1. The agent refuses to snapshot a project that is not a git repository
//      (`if (state.vcs !== "git") return false`), and `/app` in a freshly staged
//      container had no `.git`.
//   2. Its snapshot store lived under `$XDG_DATA_HOME/opencode/snapshot/…`,
//      which defaults into the container's own writable layer — so even a
//      workspace that HAD a repository lost its history the moment it was
//      stopped, because a resume claims a fresh container and hydrates `/app`
//      into it.
//
// Both fixes are one-liners in shape and neither is testable end to end without
// a container, a warm pool and a model. What IS testable is the two pure
// answers they depend on, and both of them fail SILENTLY when wrong: a
// mis-derived data home is an undo that returns 200 and restores nothing, and a
// missing ignore rule is a revert that offers to roll back the dev server's own
// log file. Neither would ever be red.

import { describe, it, expect } from 'vitest';

import { agentDataHome } from './container-launcher.js';
import { WORKSPACE_GITIGNORE, buildWorkspaceGitInitCmd } from '../run/stage.js';

describe('the agent data home rides the workspace volume', () => {
  // The whole point: a sibling of the session DB, under the one directory that
  // is a mount rather than a layer.
  it('sits beside the session database, under /app', () => {
    expect(agentDataHome('/app/.opencode/opencode.db')).toBe('/app/.opencode/xdg-data');
  });

  it('follows the DB wherever a deployment moves it', () => {
    // Because the two are one decision. A deployment that relocated the session
    // and left the history behind would resume a conversation whose undo is
    // empty — which is precisely the bug being fixed.
    expect(agentDataHome('/app/agent/state.db')).toBe('/app/agent/xdg-data');
  });

  it('never answers with a bare relative path, whatever it is handed', () => {
    // A relative XDG_DATA_HOME resolves against the agent's cwd, which is /app
    // today and is not promised to be. Both degenerate inputs land on the
    // documented default rather than on something that happens to work.
    expect(agentDataHome('opencode.db')).toBe('/app/.astra-engine/xdg-data');
    expect(agentDataHome('/opencode.db')).toBe('/app/.astra-engine/xdg-data');
  });
});

describe('a staged workspace is a git repository', () => {
  const cmd = buildWorkspaceGitInitCmd('/app', 'web-blank');

  it('does nothing at all to a directory that already has a .git', () => {
    // An IMPORTED workspace arrives with the clone's own history, and that
    // history is the user's. Re-initialising over it would throw away the one
    // thing in the workspace that cannot be regenerated.
    expect(cmd).toContain('if [ ! -e "/app/.git" ]');
    expect(cmd).toContain('GIT_ALREADY_A_REPO');
  });

  it('commits as vessel, because a commit with no author fails outright', () => {
    // git refuses to commit with no user.email configured, and the sandbox has
    // no global git config. This is the identity, carried per command.
    expect(cmd).toContain('-c user.name=vessel -c user.email=agent@vessel.local');
    expect(cmd).toMatch(/commit -q -m 'Vessel: staged the web-blank template'/);
  });

  it('carries the safe.directory exception every sandbox git command needs', () => {
    // /app and .git can end up owned by different uids, and git rejects the
    // repository in both directions when they do. See sandbox-git.util.ts.
    expect(cmd).toContain('GIT_CONFIG_GLOBAL');
  });

  it('reports which of the three things happened, and never fails the stage', () => {
    // A workspace with a dev server and no undo is worth more than no
    // workspace, so the failure is a marker rather than a throw — but it is a
    // marker, because the symptom is otherwise completely silent.
    expect(cmd).toContain('echo GIT_INITIALISED');
    expect(cmd).toContain('echo GIT_INIT_FAILED');
  });

  // Found live: the first version of this used `>` and the workspace came up
  // with a `next-env.d.ts` untracked, because every template ships a
  // `.gitignore` of its own and it had been overwritten.
  it('APPENDS to the template\'s own .gitignore rather than replacing it', () => {
    expect(cmd).toContain('>> "/app/.gitignore"');
    expect(cmd).not.toContain('> "/app/.gitignore"\'');
    // A blank line first, so the appended block cannot join the template's last
    // line — a `.gitignore` has no comment continuation and two patterns on one
    // line is one pattern that matches nothing.
    expect(WORKSPACE_GITIGNORE[0]).toBe('');
  });

  it('ignores the platform markers it reads back off disk', () => {
    // `.vessel-motion` is what a resume reads to find out which tier this
    // workspace is; `.vessel-template` is what two gates read to find out which
    // template it came from. A revert that rolled one of them back would change
    // what the platform believes about the workspace.
    expect(WORKSPACE_GITIGNORE).toEqual(
      expect.arrayContaining(['.vessel-motion', '.vessel-template', '.vessel-defarmed']),
    );
  });

  it('ignores node_modules WITHOUT a trailing slash, because it is a symlink', () => {
    // A staged workspace's node_modules is a symlink into the read-only baked
    // template. `node_modules/` matches directories only and would miss it, and
    // git would record the link — which then resolves to nothing in any other
    // container.
    expect(WORKSPACE_GITIGNORE).toContain('node_modules');
    expect(WORKSPACE_GITIGNORE).not.toContain('node_modules/');
  });

  it('ignores the dev server log, which is what used to fill every revert', () => {
    // Four of the five "additions" in T099's live undo were `.dev.log`.
    expect(WORKSPACE_GITIGNORE).toContain('.dev.log');
    expect(WORKSPACE_GITIGNORE).toContain('.dev-server.*');
  });

  it('ignores the agent\'s own state, which now lives inside the worktree', () => {
    // The session DB and the snapshot store are both under /app/.opencode so
    // they survive a resume. A workspace that committed its own undo history
    // into the history it can undo is a loop with no bottom.
    expect(WORKSPACE_GITIGNORE).toContain('.opencode');
  });

  it('ignores the staged context directories, which are never the user\'s code', () => {
    expect(WORKSPACE_GITIGNORE).toEqual(
      expect.arrayContaining(['.figma', '.attachments', '.source']),
    );
  });

  it('keeps every line shell-safe, because they are interpolated into printf', () => {
    for (const line of WORKSPACE_GITIGNORE) expect(line).not.toContain("'");
  });
});
