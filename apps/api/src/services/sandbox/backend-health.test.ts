// The companion backend either came up, or the user gets told why not.
//
// The behaviour under test is mostly about HONESTY. The old code logged one
// warn line and reported the generation successful, so an app whose every API
// call failed looked exactly like one that worked. Every assertion here is a
// guard against sliding back to silence.

import { describe, it, expect } from 'vitest';
import {
  backendPresenceScript,
  parseBackendPresence,
  backendLogTailScript,
  classifyBackendFailure,
  renderBackendRepairPrompt,
  renderBackendDownWarning,
  lastLaunchSlice,
  backendPortInUse,
  buildBackendPortFreeScript,
  parseFreedPids,
  BACKEND_LOG_FILE,
  BACKEND_INTERNAL_PORT,
} from './backend-health.js';

/**
 * A supervisor log carrying THREE attempts, the shape `dev-server.sh` actually
 * appends: it never truncates, so a 40-line tail routinely spans restarts.
 */
const MULTI_ATTEMPT_LOG = [
  '[dev-server] starting: PORT=5000 CI=1 node_modules/.bin/tsx src/index.ts',
  "[mobile-backend] failed to start: Error: Cannot find module './routes/habits'",
  '[dev-server] exited rc=1 after 2s — restarting in 4s',
  '[dev-server] starting: PORT=5000 CI=1 node_modules/.bin/tsx src/index.ts',
  '[mobile-backend] failed to start: Error: listen EADDRINUSE: address already in use 0.0.0.0:5000',
  '[dev-server] exited rc=1 after 2s — restarting in 8s',
  '[dev-server] starting: PORT=5000 CI=1 node_modules/.bin/tsx src/index.ts',
  '{"level":30,"msg":"Server listening at http://0.0.0.0:5000"}',
].join('\n');

describe('backend presence', () => {
  it('tests for server/package.json under the workspace root', () => {
    const s = backendPresenceScript('/app/website');
    expect(s).toContain('/app/website/server/package.json');
  });

  it('reads its own output', () => {
    expect(parseBackendPresence('BACKEND_PRESENT\n')).toBe(true);
    expect(parseBackendPresence('BACKEND_ABSENT\n')).toBe(false);
  });

  it('treats unrecognised output as absent', () => {
    // A plain website has no backend. Announcing "your backend is down" on a
    // project that never had one is worse than the silence this replaces, so
    // anything we cannot read must fall to "there isn't one".
    expect(parseBackendPresence('')).toBe(false);
    expect(parseBackendPresence('exec failed')).toBe(false);
  });

  it('tails the log the backend actually writes to', () => {
    expect(backendLogTailScript('/app')).toContain(`/app/server/${BACKEND_LOG_FILE}`);
  });
});

describe('classifyBackendFailure', () => {
  it('returns null for an empty log rather than inventing a cause', () => {
    // No recognisable error is NOT proof of health — the port probe decides
    // that. This must never manufacture a failure it did not observe.
    expect(classifyBackendFailure('')).toBeNull();
    expect(classifyBackendFailure('   \n  ')).toBeNull();
  });

  it('returns null when the log has no failure in it', () => {
    expect(classifyBackendFailure('server listening on :5000\nready\n')).toBeNull();
  });

  it('names a port clash', () => {
    const f = classifyBackendFailure('Error: listen EADDRINUSE: address already in use :::5000');
    expect(f?.kind).toBe('port_in_use');
    expect(f?.hint).toMatch(/process\.env\.PORT/);
  });

  it('names a missing module and warns about case sensitivity', () => {
    // The generator writes on case-insensitive macOS; the container is Linux.
    // This is the single most common cause of a dead server.
    const f = classifyBackendFailure("Error: Cannot find module './routes/Orders.js'");
    expect(f?.kind).toBe('missing_module');
    expect(f?.hint).toMatch(/case-sensitive/i);
  });

  it('tells the model not to add packages for a missing module', () => {
    // The sandbox is offline. A model that "fixes" a bad import by installing a
    // package produces a second, slower failure.
    const f = classifyBackendFailure('ERR_MODULE_NOT_FOUND');
    expect(f?.hint).toMatch(/offline|will not install/i);
  });

  it('separates database auth failure from database unreachability', () => {
    expect(classifyBackendFailure('error: password authentication failed for user "neon"')?.kind).toBe(
      'db_auth',
    );
    expect(classifyBackendFailure('connect ECONNREFUSED 127.0.0.1:5432')?.kind).toBe(
      'db_unreachable',
    );
  });

  it('names a missing table', () => {
    const f = classifyBackendFailure('error: relation "orders" does not exist');
    expect(f?.kind).toBe('schema_missing');
    expect(f?.hint).toMatch(/do not invent a table name/i);
  });

  it('prefers the most specific cause when a log matches several', () => {
    // A missing module produces a `Cannot find module` line AND a generic
    // uncaught-exception stack. Pointing the model at the stack instead of the
    // import sends it to the wrong file.
    const log = [
      'node:internal/modules/esm/resolve:265',
      "Error: Cannot find module '/app/server/src/db/schema.js'",
      '    at throwUnhandledRejection',
      'UnhandledPromiseRejection: something threw',
    ].join('\n');
    expect(classifyBackendFailure(log)?.kind).toBe('missing_module');
  });

  it('lifts the failing line out of a long stack', () => {
    const noise = Array.from({ length: 60 }, (_, i) => `    at frame${i}`).join('\n');
    const f = classifyBackendFailure(`boot\n${noise}\nSyntaxError: Unexpected token '}'\n${noise}`);
    expect(f?.kind).toBe('syntax');
    expect(f?.excerpt).toContain('SyntaxError');
    // The point of the excerpt is that it is SHORTER than the log it came from.
    expect(f?.excerpt.split('\n').length).toBeLessThan(20);
  });
});

describe('renderBackendRepairPrompt', () => {
  it('carries the real log, not a summary of it', () => {
    const p = renderBackendRepairPrompt("Error: Cannot find module './db'", 1, 2);
    expect(p).toContain("Cannot find module './db'");
    expect(p).toContain('attempt 1 of 2');
  });

  it('forbids deleting functionality to make the server start', () => {
    // A server that boots because its routes were removed is not a fixed server,
    // and this is the cheapest way for a model to make an error disappear.
    const p = renderBackendRepairPrompt('Error: Cannot find module "./routes"', 1, 2);
    expect(p).toMatch(/Do not delete a route, a table or a feature/i);
  });

  it('keeps the model off a re-survey and off unrelated refactors', () => {
    const p = renderBackendRepairPrompt('SyntaxError: bad', 1, 2);
    expect(p).toMatch(/Do not re-survey/i);
    expect(p).toMatch(/Do not refactor, rename or restyle/i);
  });

  it('states how the server is actually launched', () => {
    // The model cannot fix a boot it does not understand: it runs under `tsx`
    // with no watcher and must bind process.env.PORT.
    const p = renderBackendRepairPrompt('boom', 1, 2);
    expect(p).toContain('tsx src/index.ts');
    expect(p).toContain('process.env.PORT');
  });

  it('FORBIDS the model starting the server, and says why', () => {
    // REGRESSION. This bullet used to read "start the server yourself and
    // confirm it answers, then leave it running". The model did exactly that,
    // with the template's own `tsx src/index.ts` — which cannot see DATABASE_URL
    // (the platform injects it onto its own launch and nothing on disk loads it)
    // and squats :5000 so the platform's supervised launch EADDRINUSE-loops.
    // 9dd12d42 shipped `backend_ready` over an API that 500'd on every route.
    const p = renderBackendRepairPrompt('boom', 1, 2);
    expect(p).toMatch(/do not start the server/i);
    expect(p).toContain('DATABASE_URL');
    expect(p).not.toMatch(/start the server yourself/i);
    expect(p).not.toMatch(/leave it running/i);
  });

  it('still produces a usable prompt when the log matches no known pattern', () => {
    const p = renderBackendRepairPrompt('something weird happened', 1, 2);
    expect(p).toContain('something weird happened');
    expect(p).toContain('did not start');
  });
});

describe('renderBackendDownWarning', () => {
  it('tells the user what is actually broken for them', () => {
    // Not "the backend exited non-zero" — what it MEANS: their data does not work.
    const w = renderBackendDownWarning('Error: listen EADDRINUSE');
    expect(w).toMatch(/loads or saves data will fail/i);
  });

  it('points at where the evidence is', () => {
    const w = renderBackendDownWarning('Error: Cannot find module');
    expect(w).toContain('Logs tab');
    expect(w).toContain('BACKEND');
  });

  it('says something useful even with no log at all', () => {
    const w = renderBackendDownWarning('');
    expect(w.trim().length).toBeGreaterThan(0);
    expect(w).toMatch(/not running/i);
  });
});

describe('lastLaunchSlice', () => {
  it('keeps only the current attempt', () => {
    const slice = lastLaunchSlice(MULTI_ATTEMPT_LOG);
    expect(slice).toContain('Server listening');
    // Both earlier attempts' errors must be gone — quoting them at the model
    // sends it to re-fix something it already fixed.
    expect(slice).not.toContain('Cannot find module');
    expect(slice).not.toContain('EADDRINUSE');
  });

  it('returns the whole tail when there is no supervisor banner', () => {
    expect(lastLaunchSlice('plain crash output')).toBe('plain crash output');
  });

  it('survives an empty log', () => {
    expect(lastLaunchSlice('')).toBe('');
  });
});

describe('backendPortInUse', () => {
  it('is false when the CURRENT attempt bound the port', () => {
    // The whole point: an EADDRINUSE two attempts ago must not veto a server
    // that is now listening. This exact confusion shipped 9dd12d42.
    expect(backendPortInUse(MULTI_ATTEMPT_LOG)).toBe(false);
  });

  it('is true while the current attempt is losing the port', () => {
    const stuck = [
      '[dev-server] starting: PORT=5000 CI=1 node_modules/.bin/tsx src/index.ts',
      '[mobile-backend] failed to start: Error: listen EADDRINUSE: address already in use 0.0.0.0:5000',
      '[dev-server] exited rc=1 after 2s — restarting in 30s',
    ].join('\n');
    expect(backendPortInUse(stuck)).toBe(true);
  });

  it('is false for an unrelated failure', () => {
    expect(backendPortInUse('[dev-server] starting: x\nError: Cannot find module')).toBe(false);
  });
});

describe('buildBackendPortFreeScript', () => {
  const script = buildBackendPortFreeScript(BACKEND_INTERNAL_PORT);

  it('finds the owner by SOCKET, not by argv', () => {
    // REGRESSION. The old `pkill -9 -f 'tsx src/index.ts'` could not match the
    // process holding the port: tsx re-execs the server as a child whose argv is
    // `node --require …/preflight.cjs --import …/loader.mjs src/index.ts`, with
    // no literal `tsx src/index.ts` in it. Verified live — `pgrep -f 'tsx
    // src/index.ts'` matched only the launcher. Killing the launcher orphaned
    // the listener, and the platform's own server then EADDRINUSE-looped forever.
    expect(script).toContain('/proc/net/tcp');
    expect(script).toContain('socket:[$n]');
    expect(script).toContain('/proc/[0-9]*/fd/*');
  });

  it('asks for the port the platform actually launches on, in hex', () => {
    // 5000 → 0x1388. /proc/net/tcp writes the port in uppercase hex, so a
    // decimal or lowercase probe silently matches nothing.
    expect(BACKEND_INTERNAL_PORT).toBe(5000);
    expect(script).toContain('":1388"');
    expect(script).not.toContain(':5000');
  });

  it('reads the LISTEN state and the inode column', () => {
    // /proc/net/tcp: $4 is the state (0A = LISTEN), $10 the socket inode.
    expect(script).toContain('$4=="0A"');
    expect(script).toContain('print $10');
  });

  it('still sweeps by argv, with a pattern that matches the re-exec too', () => {
    // A launcher that has not bound yet owns no socket to find.
    expect(script).toContain("pkill -9 -f 'tsx.*src/index\\.ts'");
  });

  it('checks tcp6 as well — node binding 0.0.0.0 may register on either', () => {
    expect(script).toContain('/proc/net/tcp6');
  });

  it('reports what it killed so a squatter is visible in the logs', () => {
    expect(script).toContain('echo "PORT_FREED $q"');
    expect(parseFreedPids('PORT_FREED 606\nPORT_FREED 950\nPORT_FREE_DONE')).toEqual(['606', '950']);
    expect(parseFreedPids('PORT_FREE_DONE')).toEqual([]);
  });
});
