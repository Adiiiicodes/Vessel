// The patch a file change is reported as. (T099.)
//
// This is the one piece of T099 that is arithmetic rather than plumbing, so it
// is tested as arithmetic: a diff that is wrong in the middle of a hunk is not
// something a live run would show you — it renders, it just describes a change
// that did not happen.

import { describe, it, expect } from 'vitest';
import {
  buildUnifiedDiff,
  buildFilePatch,
  filePatchFromSnapshot,
  MAX_PATCH_CHARS,
  MAX_DIFF_LINES,
} from './file-patch.js';

describe('buildUnifiedDiff', () => {
  it('is empty when nothing changed — there is no patch, not an empty patch', () => {
    expect(buildUnifiedDiff('a.ts', 'same\n', 'same\n')).toBe('');
  });

  it('produces a hunk with the header a patch tool expects', () => {
    const diff = buildUnifiedDiff('app/page.tsx', 'one\ntwo\nthree\n', 'one\nTWO\nthree\n');
    expect(diff.split('\n')[0]).toBe('--- a/app/page.tsx');
    expect(diff.split('\n')[1]).toBe('+++ b/app/page.tsx');
    expect(diff).toContain('@@ -1,3 +1,3 @@');
    expect(diff).toContain('-two');
    expect(diff).toContain('+TWO');
    expect(diff).toContain(' one');
    expect(diff).toContain(' three');
  });

  it('keeps three lines of context and drops the rest', () => {
    const before = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n');
    const after = before.replace('line 20', 'CHANGED');
    const diff = buildUnifiedDiff('big.ts', before, after);
    expect(diff).toContain(' line 17');
    expect(diff).toContain('-line 20');
    expect(diff).toContain('+CHANGED');
    expect(diff).toContain(' line 23');
    // Four lines away on either side is outside the context window.
    expect(diff).not.toContain('line 16');
    expect(diff).not.toContain('line 24');
  });

  it('emits one hunk per changed region, not one hunk for the file', () => {
    const before = Array.from({ length: 60 }, (_, i) => `line ${i}`).join('\n');
    const after = before.replace('line 5', 'FIRST').replace('line 50', 'SECOND');
    const diff = buildUnifiedDiff('two.ts', before, after);
    expect(diff.match(/^@@ /gm)).toHaveLength(2);
  });

  it('numbers the second hunk against the ORIGINAL file, not against the first hunk', () => {
    // The bug this catches is an off-by-N that only appears once a file has two
    // changes in it: a hunk header whose line numbers restart, so an editor
    // applying the patch puts the second change in the wrong place.
    const before = Array.from({ length: 60 }, (_, i) => `line ${i}`).join('\n');
    const after = before.replace('line 5', 'FIRST').replace('line 50', 'SECOND');
    const headers = buildUnifiedDiff('two.ts', before, after).match(/^@@ -(\d+),/gm);
    expect(headers?.[0]).toBe('@@ -3,');
    expect(headers?.[1]).toBe('@@ -48,');
  });

  it('handles a pure addition and a pure deletion', () => {
    expect(buildUnifiedDiff('a.ts', '', 'new\n')).toContain('+new');
    expect(buildUnifiedDiff('a.ts', 'gone\n', '')).toContain('-gone');
  });

  it('falls back to a whole-file hunk past the line ceiling, rather than stalling', () => {
    // The LCS table is O(old x new) cells. Above the ceiling that is millions of
    // cells on the event loop the whole turn is streaming through, so the answer
    // gets coarser instead of later.
    const huge = Array.from({ length: MAX_DIFF_LINES + 10 }, (_, i) => `l${i}`).join('\n');
    const diff = buildUnifiedDiff('huge.ts', huge, `${huge}\nextra`);
    expect(diff).toContain(`@@ -1,${MAX_DIFF_LINES + 10} +1,${MAX_DIFF_LINES + 11} @@`);
  });
});

describe('buildFilePatch — from the tool call, with no I/O', () => {
  it('reads an `edit` as a real before and after', () => {
    const patch = buildFilePatch(
      'edit',
      {
        filePath: '/app/app/layout.tsx',
        oldString: '&copy; {new Date().getFullYear()} Fieldnote',
        newString: 'Built with Vessel',
      },
      '/app/app/layout.tsx',
    );
    expect(patch).toMatchObject({
      path: '/app/app/layout.tsx',
      change: 'modified',
      additions: 1,
      deletions: 1,
      oldContent: '&copy; {new Date().getFullYear()} Fieldnote',
      newContent: 'Built with Vessel',
    });
    expect(patch?.unifiedDiff).toContain('+Built with Vessel');
  });

  it('reads a `write` as a creation — the after only, which is all it has', () => {
    const patch = buildFilePatch('write', { filePath: 'a.ts', content: 'hello\n' }, 'a.ts');
    expect(patch).toMatchObject({ change: 'created', deletions: 0, newContent: 'hello\n' });
    expect(patch?.oldContent).toBeUndefined();
  });

  it('is null for a tool whose arguments do not describe a change we can rebuild', () => {
    // A `patch` call applies edits against content we never saw. A wrong patch is
    // worse than none — the file still gets its `file_write`.
    expect(buildFilePatch('patch', { filePath: 'a.ts' }, 'a.ts')).toBeNull();
    expect(buildFilePatch('edit', { filePath: 'a.ts', oldString: 'x' }, 'a.ts')).toBeNull();
  });

  it('is null when an edit changed nothing at all', () => {
    expect(
      buildFilePatch('edit', { oldString: 'same', newString: 'same' }, 'a.ts'),
    ).toBeNull();
  });

  it('bounds the diff and SAYS it did', () => {
    // The size ceiling is the reason this is its own event. `stream-map.ts`
    // truncates tool input at 300 chars per key because the `write` tool's input
    // is the whole file and a `generation_events` row truncates at 64KB — so an
    // unbounded patch would arrive corrupted rather than large.
    const big = Array.from({ length: 3_000 }, (_, i) => `a fairly long line number ${i}`).join('\n');
    const patch = buildFilePatch('write', { content: big }, 'big.ts');
    expect(patch?.unifiedDiff.length).toBeLessThanOrEqual(MAX_PATCH_CHARS + 32);
    expect(patch?.truncated).toBe(true);
  });
});

describe('filePatchFromSnapshot — from the agent, after a revert', () => {
  it('carries the agent s own unified diff and counts', () => {
    const patch = filePatchFromSnapshot({
      file: 'app/layout.tsx',
      patch: '--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new',
      additions: 1,
      deletions: 1,
      status: 'modified',
    });
    expect(patch).toMatchObject({
      path: 'app/layout.tsx',
      additions: 1,
      deletions: 1,
      change: 'modified',
    });
  });

  it('maps opencode s status vocabulary onto the contract s', () => {
    expect(filePatchFromSnapshot({ file: 'a', patch: '', status: 'added' })?.change).toBe(
      'created',
    );
    expect(filePatchFromSnapshot({ file: 'a', patch: '', status: 'deleted' })?.change).toBe(
      'deleted',
    );
  });

  it('is null without a path — both fields are optional in opencode s schema', () => {
    expect(filePatchFromSnapshot({ patch: 'x' })).toBeNull();
  });

  it('counts the lines itself when the agent did not', () => {
    const patch = filePatchFromSnapshot({
      file: 'a.ts',
      patch: '--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n-one\n-two\n+ONE\n+TWO\n+THREE',
    });
    // The `---`/`+++` header lines are not additions or deletions, which is the
    // thing a naive count gets wrong.
    expect(patch).toMatchObject({ additions: 3, deletions: 2 });
  });
});
