/**
 * The frozen-scene-library check.
 *
 * Three classes of test, and the first two matter most:
 *
 *  1. THE UNRUNNABLE CASES. A truncated exec, a missing baseline, a workspace with
 *     no `components/three/` — every one of them must come back `checked: false`
 *     and `clean: false`. This is the failure `clean-build-gate.ts`'s
 *     `routeUnreachable` had to be retrofitted for and `visual-verify.ts` was built
 *     to be immune to, and it is the only way this module can do real damage:
 *     silently passing a build it never looked at.
 *
 *  2. THE FIXTURE TREES. A hand-authored scene, an edited catalogue scene, an
 *     edited registry file, a deletion — each asserted by kind and path, on a
 *     listing shaped exactly like the one `sha256sum` prints in the container.
 *
 *  3. THE COMMAND. It has to survive `sh -c`, name both directories, and end with
 *     the DONE marker the parser keys "this ran to completion" off.
 */
import { describe, it, expect } from 'vitest';

import {
  ABSENT_MARKER,
  ACTUAL_MARKER,
  BASELINE_MARKER,
  DONE_MARKER,
  MAX_SCENE_BASELINE_FINDINGS,
  SCENE_LIBRARY_DIR,
  WEB_EXPERIENCE_SCENE_BASELINE_DIR,
  buildSceneBaselineCommand,
  compareSceneTrees,
  evaluateSceneBaseline,
  parseSceneBaselineOutput,
  renderSceneBaselineSummary,
} from './scene-baseline.js';

/** A hash that is syntactically what sha256sum prints, derived from the text. */
function h(seed: string): string {
  let out = '';
  for (let i = 0; i < 64; i++) {
    out += '0123456789abcdef'.charAt((seed.charCodeAt(i % seed.length) + i * 7) % 16);
  }
  return out;
}

/** The shipped tree, trimmed to the files the assertions need. */
const BASELINE_TREE: ReadonlyArray<readonly [string, string]> = [
  ['Hero3DLoader.tsx', h('Hero3DLoader')],
  ['R3FCanvas.tsx', h('R3FCanvas')],
  ['scene-params.ts', h('scene-params')],
  ['scenes/GlassBlob.tsx', h('GlassBlob')],
  ['scenes/FitnessRig.tsx', h('FitnessRig')],
];

/** Render a tree the way `find | sort | xargs sha256sum` prints it. */
function listing(tree: ReadonlyArray<readonly [string, string]>): string {
  return tree.map(([path, hash]) => `${hash}  ./${path}`).join('\n');
}

function execOutput(
  baseline: ReadonlyArray<readonly [string, string]> | 'absent',
  actual: ReadonlyArray<readonly [string, string]> | 'absent',
  opts: { complete?: boolean; noise?: string } = {},
): string {
  const parts = [
    ...(opts.noise ? [opts.noise] : []),
    BASELINE_MARKER,
    baseline === 'absent' ? ABSENT_MARKER : listing(baseline),
    ACTUAL_MARKER,
    actual === 'absent' ? ABSENT_MARKER : listing(actual),
    ...(opts.complete === false ? [] : [DONE_MARKER]),
  ];
  return `${parts.join('\n')}\n`;
}

describe('buildSceneBaselineCommand', () => {
  it('names the image baseline and the workspace library, and ends with the done marker', () => {
    const cmd = buildSceneBaselineCommand({ workDir: '/app' });
    expect(cmd).toContain(WEB_EXPERIENCE_SCENE_BASELINE_DIR);
    expect(cmd).toContain(`/app/${SCENE_LIBRARY_DIR}`);
    expect(cmd).toContain('sha256sum');
    expect(cmd.trimEnd().endsWith(`echo "${DONE_MARKER}"`)).toBe(true);
  });

  it('tolerates a trailing slash on the workspace path', () => {
    expect(buildSceneBaselineCommand({ workDir: '/app/' })).toContain(`/app/${SCENE_LIBRARY_DIR}`);
    expect(buildSceneBaselineCommand({ workDir: '/app/' })).not.toContain('/app//');
  });

  it('accepts an explicit baseline directory', () => {
    const cmd = buildSceneBaselineCommand({ workDir: '/app', baselineDir: '/opt/other/three' });
    expect(cmd).toContain('/opt/other/three');
    expect(cmd).not.toContain(WEB_EXPERIENCE_SCENE_BASELINE_DIR);
  });
});

describe('parseSceneBaselineOutput', () => {
  it('reads both trees and strips the ./ prefix', () => {
    const parsed = parseSceneBaselineOutput(execOutput(BASELINE_TREE, BASELINE_TREE));
    expect(parsed.complete).toBe(true);
    expect(parsed.baseline.present).toBe(true);
    expect(parsed.actual.present).toBe(true);
    expect([...parsed.baseline.files.keys()]).toContain('scenes/GlassBlob.tsx');
    expect(parsed.actual.files.get('scenes/GlassBlob.tsx')).toBe(h('GlassBlob'));
  });

  it('ignores shell noise around the listing', () => {
    const parsed = parseSceneBaselineOutput(
      execOutput(BASELINE_TREE, BASELINE_TREE, { noise: 'bash: cannot set terminal process group' }),
    );
    expect(parsed.complete).toBe(true);
    expect(parsed.actual.files.size).toBe(BASELINE_TREE.length);
  });

  it('marks a tree absent when the directory was not there', () => {
    const parsed = parseSceneBaselineOutput(execOutput(BASELINE_TREE, 'absent'));
    expect(parsed.baseline.present).toBe(true);
    expect(parsed.actual.present).toBe(false);
    expect(parsed.actual.files.size).toBe(0);
  });

  it('reports incomplete output when the done marker never arrived', () => {
    expect(parseSceneBaselineOutput(execOutput(BASELINE_TREE, BASELINE_TREE, { complete: false })).complete).toBe(
      false,
    );
  });

  it('returns empty listings for garbage rather than throwing', () => {
    const parsed = parseSceneBaselineOutput('OCI runtime exec failed: no such container');
    expect(parsed.complete).toBe(false);
    expect(parsed.baseline.files.size).toBe(0);
    expect(parsed.actual.files.size).toBe(0);
  });
});

describe('compareSceneTrees — the fixture trees', () => {
  const baseline = new Map(BASELINE_TREE);

  it('an untouched tree produces no findings', () => {
    expect(compareSceneTrees(baseline, new Map(BASELINE_TREE))).toEqual([]);
  });

  it('a hand-authored scene is reported as an added scene file', () => {
    const actual = new Map(BASELINE_TREE);
    actual.set('scenes/VantageWorkshop.tsx', h('VantageWorkshop'));
    const findings = compareSceneTrees(baseline, actual);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.kind).toBe('added');
    expect(findings[0]?.path).toBe('scenes/VantageWorkshop.tsx');
    expect(findings[0]?.isScene).toBe(true);
    expect(findings[0]?.message).toContain('hand-authored');
  });

  it('an edited catalogue scene is reported as modified', () => {
    const actual = new Map(BASELINE_TREE);
    actual.set('scenes/GlassBlob.tsx', h('GlassBlob-edited'));
    const findings = compareSceneTrees(baseline, actual);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ kind: 'modified', path: 'scenes/GlassBlob.tsx', isScene: true });
  });

  it('an edited registry file is reported, and is not counted as a scene', () => {
    const actual = new Map(BASELINE_TREE);
    actual.set('scene-params.ts', h('scene-params-edited'));
    const findings = compareSceneTrees(baseline, actual);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ kind: 'modified', path: 'scene-params.ts', isScene: false });
    expect(findings[0]?.message).toContain('registered');
  });

  it('a deleted scene is reported as removed', () => {
    const actual = new Map(BASELINE_TREE);
    actual.delete('scenes/FitnessRig.tsx');
    const findings = compareSceneTrees(baseline, actual);
    expect(findings).toEqual([
      expect.objectContaining({ kind: 'removed', path: 'scenes/FitnessRig.tsx', isScene: true }),
    ]);
  });

  it('orders added before modified before removed, and is stable across calls', () => {
    const actual = new Map(BASELINE_TREE);
    actual.set('scenes/ZebraScene.tsx', h('Zebra'));
    actual.set('scenes/AlphaScene.tsx', h('Alpha'));
    actual.set('scenes/GlassBlob.tsx', h('edited'));
    actual.delete('scenes/FitnessRig.tsx');
    const first = compareSceneTrees(baseline, actual);
    expect(first.map((f) => `${f.kind}:${f.path}`)).toEqual([
      'added:scenes/AlphaScene.tsx',
      'added:scenes/ZebraScene.tsx',
      'modified:scenes/GlassBlob.tsx',
      'removed:scenes/FitnessRig.tsx',
    ]);
    expect(compareSceneTrees(baseline, actual)).toEqual(first);
  });
});

describe('evaluateSceneBaseline — an unrunnable check can never read as clean', () => {
  it('an untouched workspace is clean and checked', () => {
    const result = evaluateSceneBaseline(parseSceneBaselineOutput(execOutput(BASELINE_TREE, BASELINE_TREE)));
    expect(result).toMatchObject({ clean: true, checked: true, uncheckedReason: null, totalFindings: 0 });
  });

  it('truncated output is unchecked, never clean', () => {
    const result = evaluateSceneBaseline(
      parseSceneBaselineOutput(execOutput(BASELINE_TREE, BASELINE_TREE, { complete: false })),
    );
    expect(result.checked).toBe(false);
    expect(result.clean).toBe(false);
    expect(result.uncheckedReason).toMatch(/completion/);
    expect(result.findings).toEqual([]);
  });

  it('a missing image baseline is unchecked, never clean', () => {
    const result = evaluateSceneBaseline(parseSceneBaselineOutput(execOutput('absent', BASELINE_TREE)));
    expect(result.checked).toBe(false);
    expect(result.clean).toBe(false);
    expect(result.uncheckedReason).toContain(WEB_EXPERIENCE_SCENE_BASELINE_DIR);
  });

  it('a workspace with no scene library is unchecked, never clean', () => {
    const result = evaluateSceneBaseline(parseSceneBaselineOutput(execOutput(BASELINE_TREE, 'absent')));
    expect(result.checked).toBe(false);
    expect(result.clean).toBe(false);
    expect(result.uncheckedReason).toContain(SCENE_LIBRARY_DIR);
  });

  it('a hand-authored scene is checked, not clean, and counted as a scene finding', () => {
    const actual = [...BASELINE_TREE, ['scenes/VantageWorkshop.tsx', h('VantageWorkshop')] as const];
    const result = evaluateSceneBaseline(parseSceneBaselineOutput(execOutput(BASELINE_TREE, actual)));
    expect(result).toMatchObject({ checked: true, clean: false, totalFindings: 1, sceneFindings: 1 });
  });

  it('caps the findings it hands on but reports the true total', () => {
    const actual = [...BASELINE_TREE];
    for (let i = 0; i < MAX_SCENE_BASELINE_FINDINGS + 5; i++) {
      actual.push([`scenes/Invented${String(i).padStart(2, '0')}.tsx`, h(`Invented${i}`)] as const);
    }
    const result = evaluateSceneBaseline(parseSceneBaselineOutput(execOutput(BASELINE_TREE, actual)));
    expect(result.totalFindings).toBe(MAX_SCENE_BASELINE_FINDINGS + 5);
    expect(result.findings).toHaveLength(MAX_SCENE_BASELINE_FINDINGS);
  });
});

describe('renderSceneBaselineSummary', () => {
  it('says nothing when the library is untouched', () => {
    const result = evaluateSceneBaseline(parseSceneBaselineOutput(execOutput(BASELINE_TREE, BASELINE_TREE)));
    expect(renderSceneBaselineSummary(result)).toEqual([]);
  });

  it('names the file and the reason when a scene was invented', () => {
    const actual = [...BASELINE_TREE, ['scenes/VantageWorkshop.tsx', h('VantageWorkshop')] as const];
    const lines = renderSceneBaselineSummary(
      evaluateSceneBaseline(parseSceneBaselineOutput(execOutput(BASELINE_TREE, actual))),
    ).join('');
    expect(lines).toContain('VantageWorkshop.tsx');
    expect(lines).toContain('added');
    expect(lines.endsWith('\n')).toBe(true);
  });

  it('reports an unrunnable check as unrunnable, never as a pass', () => {
    const lines = renderSceneBaselineSummary(
      evaluateSceneBaseline(parseSceneBaselineOutput(execOutput(BASELINE_TREE, 'absent'))),
    ).join('');
    expect(lines).toContain('could not check');
  });

  it('elides the tail when there are more findings than the cap', () => {
    const actual = [...BASELINE_TREE];
    for (let i = 0; i < MAX_SCENE_BASELINE_FINDINGS + 3; i++) {
      actual.push([`scenes/Invented${String(i).padStart(2, '0')}.tsx`, h(`Invented${i}`)] as const);
    }
    const lines = renderSceneBaselineSummary(
      evaluateSceneBaseline(parseSceneBaselineOutput(execOutput(BASELINE_TREE, actual))),
    ).join('');
    expect(lines).toContain('and 3 more');
  });
});
