// The preview boot's exec-bit repair must run AS THE WORKSPACE OWNER, and both
// of its chmods must sit inside the symlink guard.
//
// WHY THIS IS A SOURCE-LEVEL TEST. Every command in that block ends in
// `2>/dev/null` / `; true`, so a wrong exec identity fails SILENTLY: the block
// returns success, restores nothing, and the only symptom is a preview that dies
// with `sh: 1: next: Permission denied` much later. There is no observable
// behaviour to assert against — which is exactly how it shipped as a no-op and
// stayed one. So the invariant is pinned where it is actually visible.
//
// WHAT WAS WRONG. The block ran through `rootExec` on the stated reasoning that
// "a root exec can always set the bits". In this container root cannot:
//   - the sandbox is CapDrop:ALL, so uid 0 has no CAP_FOWNER and chmod on an
//     astra-owned tree is EPERM;
//   - /app is mode 1777 and fs.protected_symlinks stops root following the
//     astra-owned node_modules symlink at all (see
//     clean-build-gate-exec-identity.test.ts for the same EACCES);
//   - there is no CAP_DAC_OVERRIDE to override either.
// The workspace user owns the tree — materialize's `cp -a` and the `npm install`
// both run as it — so as the owner it needs no capability to chmod.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SOURCE = readFileSync(
  fileURLToPath(new URL('./pipeline.service.ts', import.meta.url)),
  'utf8',
);

/** The exec-bit repair block, from its `cd` through the closing `);`. */
function chmodBlock(): string {
  const marker = 'find -L node_modules/.bin -type f -exec chmod +x';
  const at = SOURCE.indexOf(marker);
  expect(at, 'the exec-bit repair block should still exist').toBeGreaterThan(-1);
  // Walk back to the awaited exec call that issues it.
  const start = SOURCE.lastIndexOf('await ', at);
  const end = SOURCE.indexOf(');', at);
  return SOURCE.slice(start, end);
}

describe('preview boot exec-bit repair', () => {
  it('is issued as the workspace user, not root', () => {
    const block = chmodBlock();
    expect(block).toMatch(/^await exec\(/);
    // `rootExec` is the root-identity helper. It must not carry these chmods.
    expect(block).not.toContain('rootExec');
  });

  it('keeps BOTH chmods inside the symlink guard', () => {
    const block = chmodBlock();
    // Guard present at all.
    expect(block).toContain('if [ ! -L node_modules ]; then');

    const guardAt = block.indexOf('if [ ! -L node_modules ]; then');
    const fiAt = block.indexOf('fi;');
    expect(fiAt, 'the guard must be closed with fi').toBeGreaterThan(guardAt);

    // The expensive recursive chmod is the one that must not escape the guard:
    // unguarded, and now that the workspace user CAN follow its own symlink, it
    // would walk the 478 MB shared read-only baked template collecting EPERM.
    const recursiveAt = block.indexOf('chmod -R a+rX node_modules');
    const findAt = block.indexOf('find -L node_modules/.bin');
    expect(recursiveAt).toBeGreaterThan(guardAt);
    expect(recursiveAt).toBeLessThan(fiAt);
    expect(findAt).toBeGreaterThan(guardAt);
    expect(findAt).toBeLessThan(fiAt);
  });
});
