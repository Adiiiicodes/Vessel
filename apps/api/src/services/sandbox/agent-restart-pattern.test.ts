import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AGENT_SERVE_ARGV_MARKER } from './container.service.js';

// restartOpencode kills the agent by grepping `ps` for this marker. When the
// harness swap changed the argv (`bun … index.ts serve` → `node …/dist/main.js
// serve`) the old pattern matched nothing, nothing was killed, and the health
// poll passed against the stale process. This holds the two together.
describe('AGENT_SERVE_ARGV_MARKER', () => {
  it('matches the argv agent-server.sh execs', () => {
    const script = readFileSync(new URL('../../../../../sandbox/base/agent-server.sh', import.meta.url), 'utf8');
    const exec = script.split('\n').find((line) => line.startsWith('exec '));
    expect(exec).toBeDefined();
    // What `ps -eo args` shows: the shell's quotes are gone and the harness dir is expanded.
    const argv = exec!.replace(/"/g, '').replace('${HARNESS}', '/opt/vessel-agent');
    expect(argv).toContain(AGENT_SERVE_ARGV_MARKER);
  });
});
