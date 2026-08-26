// The check that catches "wrote the feature, never put it on a page".
//
// Balanced against the opposite failure throughout: firing on a build the user
// was happy with costs a repair turn AND rewrites a page that was correct, which
// is worse than missing one. So the bar is the combination that has no
// legitimate reading — the demo page still in place AND new feature code behind
// it — and everything else returns null.

import { describe, it, expect } from 'vitest';
import {
  buildPageWiringProbe,
  parsePageWiringProbe,
  pageWiringFinding,
  shouldCheckPageWiring,
} from './page-wiring-gate.js';

const probeOutput = (opts: {
  page?: 'PAGE_UNCHANGED' | 'PAGE_EDITED';
  files?: number;
  routes?: number;
  done?: boolean;
}): string =>
  [
    opts.page ?? 'PAGE_UNCHANGED',
    `NEW_FEATURE_FILES=${opts.files ?? 0}`,
    `SUBROUTES=${opts.routes ?? 0}`,
    ...(opts.done === false ? [] : ['WIRING_DONE']),
  ].join('\n');

describe('buildPageWiringProbe', () => {
  const cmd = buildPageWiringProbe('/app', '/opt/resources/templates/web-experience');

  it('compares the page against the template it was staged from', () => {
    expect(cmd).toContain('cmp -s app/page.tsx');
    expect(cmd).toContain('/opt/resources/templates/web-experience');
  });

  it('always terminates with a marker so a half-run exec is detectable', () => {
    // Every early-exit branch prints WIRING_DONE, otherwise a container that
    // died mid-probe would parse as a clean workspace.
    expect(cmd.match(/echo WIRING_DONE/g)?.length).toBeGreaterThanOrEqual(4);
  });

  it('never exits non-zero — a check that cannot run must not fail the build', () => {
    expect(cmd).not.toMatch(/exit [1-9]/);
  });

  it('counts files without word-splitting, so a space in a filename cannot corrupt it', () => {
    expect(cmd).toContain('while IFS= read -r f');
    expect(cmd).not.toMatch(/for f in \$\(find/);
  });

  it('quotes both paths', () => {
    const odd = buildPageWiringProbe('/app/my site', '/opt/resources/templates/web-blank');
    expect(odd).toContain('"/app/my site"');
  });
});

describe('parsePageWiringProbe', () => {
  it('reads a complete probe', () => {
    const p = parsePageWiringProbe(probeOutput({ files: 9, routes: 2 }));
    expect(p.inconclusive).toBe(false);
    expect(p.pageUnchanged).toBe(true);
    expect(p.newFeatureFiles).toBe(9);
    expect(p.subRoutes).toBe(2);
  });

  it('treats a truncated exec as inconclusive, NOT as a clean page', () => {
    const p = parsePageWiringProbe(probeOutput({ files: 9, done: false }));
    expect(p.inconclusive).toBe(true);
  });

  it('treats a missing page verdict as inconclusive', () => {
    expect(parsePageWiringProbe('WIRING_NO_TEMPLATE\nWIRING_DONE').inconclusive).toBe(true);
    expect(parsePageWiringProbe('WIRING_NO_PAGE\nWIRING_DONE').inconclusive).toBe(true);
    expect(parsePageWiringProbe('WIRING_NO_WORKDIR\nWIRING_DONE').inconclusive).toBe(true);
  });

  it('treats empty output as inconclusive', () => {
    expect(parsePageWiringProbe('').inconclusive).toBe(true);
  });
});

describe('pageWiringFinding', () => {
  it('fires on the feb1c2c2 shape: demo page intact, feature code written', () => {
    const f = pageWiringFinding(parsePageWiringProbe(probeOutput({ files: 3, routes: 0 })));
    expect(f).not.toBeNull();
    expect(f!.stage).toBe('wiring');
    expect(f!.message).toMatch(/byte-for-byte/);
    expect(f!.message).toMatch(/3 new file/);
    // With no routes at all, say so — it is the difference between "the page is
    // stale" and "there is no way into any of this code".
    expect(f!.message).toMatch(/no other route exists/);
  });

  it('stays silent when the page WAS edited, however little else happened', () => {
    const f = pageWiringFinding(
      parsePageWiringProbe(probeOutput({ page: 'PAGE_EDITED', files: 12 })),
    );
    expect(f).toBeNull();
  });

  it('stays silent when nothing new was written — nothing is stranded', () => {
    // A build that only edited metadata/layout and legitimately kept the demo
    // page is not what this is looking for.
    const f = pageWiringFinding(parsePageWiringProbe(probeOutput({ files: 0 })));
    expect(f).toBeNull();
  });

  it('stays silent on an inconclusive probe', () => {
    const f = pageWiringFinding(parsePageWiringProbe(''));
    expect(f).toBeNull();
  });

  it('drops the no-route clause when routes exist', () => {
    const f = pageWiringFinding(parsePageWiringProbe(probeOutput({ files: 4, routes: 3 })));
    expect(f!.message).not.toMatch(/no other route exists/);
  });
});

// The scoping predicate is what stops this firing on a build where leaving the
// home page alone is CORRECT. It is separated from the probe precisely so that
// guarantee is assertable without standing up a pipeline.
describe('shouldCheckPageWiring', () => {
  const fresh = { partial: false, freshWorkspace: true, template: 'web-experience' };

  it('runs on a fresh web build staged from a known template', () => {
    expect(shouldCheckPageWiring(fresh)).toBe(true);
  });

  it('is SILENT on a refinement', () => {
    // A refinement did not stage a workspace, and one that adds a component
    // without touching the home page is doing exactly what was asked.
    expect(shouldCheckPageWiring({ ...fresh, freshWorkspace: false })).toBe(false);
  });

  it('is SILENT on an extend/import root', () => {
    // The user's own repo, not a template: there is no pristine page to diff
    // against and no expectation about it.
    expect(shouldCheckPageWiring({ ...fresh, partial: true })).toBe(false);
  });

  it('is SILENT when the staged template is unknown', () => {
    expect(shouldCheckPageWiring({ ...fresh, template: undefined })).toBe(false);
    expect(shouldCheckPageWiring({ ...fresh, template: '' })).toBe(false);
  });

  it('requires ALL of them — partial wins over a fresh stage', () => {
    expect(shouldCheckPageWiring({ partial: true, freshWorkspace: true, template: 'web-blank' })).toBe(
      false,
    );
  });
});
