import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AGENT_HARNESS_DIR, WEB_LANE_KILL_CMD } from './boot.js';

describe('the web lane kill', () => {
  it('never kills node by bare name: the agent harness is a node process now', () => {
    expect(WEB_LANE_KILL_CMD).not.toMatch(/pkill -9 node\b/);
    expect(WEB_LANE_KILL_CMD).toContain(AGENT_HARNESS_DIR);
  });

  it('spares the path the image actually runs the agent from', () => {
    const server = readFileSync(join(__dirname, '../../../../../sandbox/base/agent-server.sh'), 'utf8');
    const dockerfile = readFileSync(join(__dirname, '../../../../../sandbox/base/Dockerfile'), 'utf8');
    expect(server).toContain('exec node "${HARNESS}/dist/main.js" serve');
    expect(dockerfile).toContain(`VESSEL_AGENT_HARNESS_DIR=${AGENT_HARNESS_DIR.replace(/\/$/, '')}`);
  });

  it('the per-process filter keeps a harness-shaped command line and drops another', () => {
    // The loop's test, run for real on two fake command lines (the kill itself is not run here).
    const keep = (cmdline: string): boolean => {
      try {
        execFileSync('sh', ['-c', `tr '\\0' ' ' | grep -q '${AGENT_HARNESS_DIR}'`], { input: cmdline });
        return true;
      } catch {
        return false;
      }
    };
    expect(keep('node\x00/opt/vessel-agent/dist/main.js\x00serve\x00--port\x008000')).toBe(true);
    expect(keep('node\x00/app/node_modules/.bin/next\x00dev')).toBe(false);
  });
});
