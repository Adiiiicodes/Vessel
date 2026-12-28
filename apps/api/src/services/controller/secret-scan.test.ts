// The path classes of the pre-push scan. The patterns themselves are covered by
// security.test.ts and scm/__tests__/pre-push-scan.test.ts.
import { describe, it, expect } from 'vitest';
import { isFullySkippedPath } from './secret-scan.js';

describe('isFullySkippedPath', () => {
    // The agent's store moved from `.opencode` to `.astra-engine` (+ `.astra`) at
    // the harness swap. It is never delivered, so a hit inside it (an undo
    // snapshot of a file with a key-shaped string) must not block a push.
    it('skips the agent store under its old and current names, at any depth', () => {
        for (const p of ['.opencode/opencode.db', '.astra-engine/astra.db', 'frontend/.astra-engine/snapshots/3/.env', '.astra/plans/p.md']) {
            expect(isFullySkippedPath(p), p).toBe(true);
        }
    });

    it('still scans user files whose names merely resemble it', () => {
        for (const p of ['src/astra/config.ts', 'src/.astra-engineering/keys.ts', '.astra.env']) {
            expect(isFullySkippedPath(p), p).toBe(false);
        }
    });
});
