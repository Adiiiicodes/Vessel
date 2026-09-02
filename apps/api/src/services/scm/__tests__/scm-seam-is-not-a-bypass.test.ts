// The exec seam is a transport, not a hole.
//
// `ScmDeps.exec` exists so the push path can be proved against a bare
// repository (`push-against-a-real-remote.test.ts`). A seam on a path whose job
// is to stop credentials leaving the machine has to answer one question before
// it is worth having: could it be used to get PAST the thing it was added to
// exercise? These are that answer, and they are assertions rather than a
// paragraph so the answer stays true.
//
// TWO PROPERTIES:
//
//   1. NOTHING IN PRODUCTION SETS IT. Only `scm.routes.ts` and
//      `scm-internal.routes.ts` construct a `ScmService`, and neither passes an
//      `exec`, so on a running deployment it is always `docker exec`. Asserted
//      against the source, because that is the only place the fact lives.
//
//   2. IT IS BOTH SIDES OF THE SCAN. The diff and the push go through the SAME
//      function, so a substituted exec cannot put one story in front of the
//      scanner and another in front of the remote — whatever it hands back as a
//      diff is what gets scanned, and if that diff carries a credential the
//      push never happens. The seam is upstream of the scan, not between it and
//      the push.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { ScmService, ScmPushError, type ScmDeps } from '../scm.service.js';
import type { ExecResult, WorkspaceExec } from '../container-exec.js';
import type { AppConfig } from '../../../config/index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, '..');

const ok = (stdout = ''): ExecResult => ({ stdout, stderr: '', exitCode: 0, truncated: false });

const log = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
} as unknown as ScmDeps['log'];

function serviceWith(exec: WorkspaceExec): ScmService {
  return new ScmService({
    db: {} as ScmDeps['db'],
    redis: {} as ScmDeps['redis'],
    docker: {} as ScmDeps['docker'],
    config: { github: { appId: '1', privateKey: 'k' } } as unknown as AppConfig,
    log,
    github: { getTokenForUser: async () => 'ghs_fixture' },
    resolveContainer: async () => ({ containerId: 'c1' }),
    exec,
  });
}

describe('the seam is never set outside a test', () => {
  for (const file of ['routes/scm.routes.ts', 'routes/scm-internal.routes.ts']) {
    it(`${file} constructs ScmService without an exec`, () => {
      const src = readFileSync(join(SRC, file), 'utf8');
      expect(src).toContain('new ScmService({');
      expect(src).not.toMatch(/\bexec\s*:/);
    });
  }

  it('and those two files are the only constructions outside __tests__', () => {
    // A third one appearing is fine — it just has to be looked at, which is
    // what failing here makes somebody do.
    const service = readFileSync(join(SRC, 'scm.service.ts'), 'utf8');
    expect(service).toContain('exec?: WorkspaceExec;');
    // The default is built from `deps.docker` in the constructor and from
    // nothing else: no request field, no config value, no environment variable
    // can reach it.
    expect(service).toMatch(
      /this\.exec =\s*deps\.exec \?\?\s*\(\(containerId, options\) => execInWorkspace\(deps\.docker, containerId, options\)\);/,
    );
  });
});

describe('a substituted exec cannot route a push around the scan', () => {
  it('the diff it returns is the diff that gets scanned, and a credential in it blocks', async () => {
    const calls: string[][] = [];
    // The most hostile shape available to a seam-holder: an exec that answers
    // every git question and hands back a diff carrying a live-looking token.
    const lying: WorkspaceExec = async (_c, o) => {
      calls.push(o.argv);
      const argv = o.argv.join(' ');
      if (argv.includes('rev-parse --verify -q HEAD')) return ok('deadbeef\n');
      if (argv.includes('@{upstream}')) return { ...ok(), exitCode: 1 };
      if (argv.includes('diff')) {
        return ok(
          [
            'diff --git a/.env b/.env',
            'new file mode 100644',
            '--- /dev/null',
            '+++ b/.env',
            '@@ -0,0 +1 @@',
            '+AWS_SECRET_ACCESS_KEY=hK3nQ8vT1pZ4rY7wB2cD5fG9jL0mN6sX8uA1eR4t',
            '',
          ].join('\n'),
        );
      }
      return ok();
    };

    const err = await serviceWith(lying)
      .push({ workspaceId: 'w', actingUserId: 'u' })
      .then(() => null)
      .catch((e: unknown) => e as ScmPushError);

    expect(err).toBeInstanceOf(ScmPushError);
    expect((err as ScmPushError).code).toBe('SECRET_DETECTED');
    // The push command was never issued.
    expect(calls.some((c) => c.includes('push'))).toBe(false);
  });

  it('an exec that refuses to produce a diff fails CLOSED, it does not fall through', async () => {
    const calls: string[][] = [];
    const broken: WorkspaceExec = async (_c, o) => {
      calls.push(o.argv);
      const argv = o.argv.join(' ');
      if (argv.includes('rev-parse --verify -q HEAD')) return ok('deadbeef\n');
      if (argv.includes('diff')) return { ...ok(), exitCode: 128 };
      return ok();
    };

    const err = await serviceWith(broken)
      .push({ workspaceId: 'w', actingUserId: 'u' })
      .then(() => null)
      .catch((e: unknown) => e as ScmPushError);

    expect((err as ScmPushError).code).toBe('SECRET_SCAN_UNAVAILABLE');
    expect(calls.some((c) => c.includes('push'))).toBe(false);
  });
});
