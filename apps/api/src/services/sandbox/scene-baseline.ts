// scene-baseline.ts — the host-side proof that the FROZEN 3D scene library in a
// generated workspace is still the one the image shipped.
//
// WHY THIS EXISTS. `THREE_D_RULE` in pipeline.service.ts, `renderSceneMatchPrompt()`
// in scene-catalog.ts and the `react-three-fiber` skill now all say the same thing:
// the 28-scene catalogue under `components/three/` is FROZEN — pick the closest
// catalogue scene and brand it through `params`, never author a new one. All three
// of those are PROMPT, and a prompt is a request. The one time this was measured
// (2026-08-15) the model wrote `components/three/scenes/VantageWorkshop.tsx` over
// six edits and then edited `scene-params.ts` and `Hero3DLoader.tsx` to register
// it — and nothing in the system noticed, because the result typechecked, built
// and served a 200. Every gate that existed read source for shape or ran a build;
// none of them knew what the library was SUPPOSED to contain.
//
// This module is the check that knows. It compares the workspace's
// `components/three/` tree against the identical tree baked into the sandbox image
// at `/opt/resources/templates/web-experience/components/three` — the exact bytes
// the workspace was staged from — by SHA-256 content hash. No model call, no
// heuristic, no clock, no network: the same workspace always produces the same
// findings, on every machine and every rebuild.
//
// WHY THE WHOLE DIRECTORY IS FROZEN, not just `scenes/`. The prompt does not stop
// at "don't add a scene": it says "do not add a scene to `scene-params.ts` or
// `Hero3DLoader.tsx`" too, because those two files are how a hand-authored scene
// gets REGISTERED — banning the scene file while leaving its registry editable
// bans nothing. The brand parameters a build legitimately varies are JSX props
// (`params={{ primary, look, … }}`) written in PAGE code, which lives outside this
// directory entirely and is never scanned here. So a finding in this tree always
// means the same thing: the frozen library was edited.
//
// PURE, exactly like `motion-gates.ts` and `scene-catalog.ts` beside it. This
// module builds one shell command and interprets what it printed; it never runs
// anything, never touches the filesystem and never calls a model. The caller owns
// the exec, which is what makes every function here testable against a fixture
// string instead of a container.
//
// THE RULE `visual-verify.ts` ESTABLISHED, AND THIS MODULE KEEPS. "The check could
// not run" and "the check ran and found a hand-authored scene" are DIFFERENT
// outcomes, and a caller must never be able to read the first as a pass. `clean`
// is DERIVED from `checked` in `evaluateSceneBaseline`, so an unrunnable check is
// structurally incapable of computing as clean — the same construction, for the
// same reason, as `VisualVerifyResult.clean` being derived from `verified`.

/** The frozen library, relative to the workspace root. */
export const SCENE_LIBRARY_DIR = 'components/three';

/**
 * The same directory as it is baked into the sandbox image — the bytes
 * `stageStarterTemplate` copies a `web-experience` workspace from, so it is the
 * baseline BY CONSTRUCTION rather than by a second copy someone has to remember
 * to keep in sync. Comparing in-container also means the host needs no copy of
 * the template at all: `apps/api` is packaged without `sandbox/templates/`.
 */
export const WEB_EXPERIENCE_SCENE_BASELINE_DIR =
  '/opt/resources/templates/web-experience/components/three';

/** Section markers in the exec output. Chosen so no sha256sum line can collide. */
export const BASELINE_MARKER = '###scene-baseline';
export const ACTUAL_MARKER = '###scene-actual';
/**
 * The trailing marker is the success signal, and it is not decoration:
 * `makeExec` DISCARDS exit codes (see its comment in pipeline.service.ts), so a
 * command killed halfway returns partial output that would otherwise parse as
 * "the workspace has fewer files than the baseline" — a fabricated finding from a
 * truncated read. Every in-container script in this codebase echoes its own
 * success marker for this reason.
 */
export const DONE_MARKER = '###scene-done';

/** Emitted in place of a listing when the directory is not there at all. */
export const ABSENT_MARKER = '###absent';

export interface BuildSceneBaselineCommandInput {
  /** Workspace root inside the container, e.g. `/app`. */
  workDir: string;
  /** Defaults to {@link WEB_EXPERIENCE_SCENE_BASELINE_DIR}. */
  baselineDir?: string | undefined;
}

/**
 * The shell command that lists both trees, hashed, inside the container. Does not
 * include the `docker exec` wrapper — same division of responsibility as
 * `visual-verify.ts`'s `buildProbeCommand`: this builds what runs inside the
 * shell, the caller supplies how a shell command reaches the container.
 *
 * `LC_ALL=C sort` rather than the ambient locale so the ordering is byte order on
 * every host; the parser does not depend on it, but a stable order makes two runs
 * of the same workspace produce byte-identical output, which is what lets this be
 * diffed by hand while debugging.
 *
 * Paths are shell-quoted via `JSON.stringify`, the convention `visual-verify.ts`
 * and `clean-build-gate.ts` already use for the same class of value.
 */
export function buildSceneBaselineCommand(input: BuildSceneBaselineCommandInput): string {
  const baselineDir = input.baselineDir ?? WEB_EXPERIENCE_SCENE_BASELINE_DIR;
  const actualDir = `${input.workDir.replace(/\/+$/, '')}/${SCENE_LIBRARY_DIR}`;
  const listing = (dir: string): string =>
    `if [ -d ${JSON.stringify(dir)} ]; then ` +
    `cd ${JSON.stringify(dir)} && find . -type f | LC_ALL=C sort | xargs -r sha256sum; ` +
    `else echo ${JSON.stringify(ABSENT_MARKER)}; fi`;
  return (
    `echo ${JSON.stringify(BASELINE_MARKER)}; ${listing(baselineDir)}; ` +
    `echo ${JSON.stringify(ACTUAL_MARKER)}; ${listing(actualDir)}; ` +
    `echo ${JSON.stringify(DONE_MARKER)}`
  );
}

/** One side of the comparison: `path -> sha256`, plus whether the tree existed. */
export interface SceneTreeListing {
  /** Workspace-relative paths (`scenes/GlassBlob.tsx`), never `./`-prefixed. */
  files: ReadonlyMap<string, string>;
  /** False when the directory itself was missing — distinct from "present but empty". */
  present: boolean;
}

export interface ParsedSceneBaselineOutput {
  baseline: SceneTreeListing;
  actual: SceneTreeListing;
  /** True only when the command ran to completion — see {@link DONE_MARKER}. */
  complete: boolean;
}

const HASH_LINE = /^([0-9a-f]{64})\s+\.?\/?(.+)$/;

/**
 * Parse the command's stdout into the two listings. TOLERANT of garbage by
 * design, for the same reason `parseProbeReport` is: this reads output from a
 * container exec, and exec plumbing hands back shell noise, interleaved stderr and
 * truncated output. Nothing here throws; a caller learns something went wrong from
 * `complete: false`, which `evaluateSceneBaseline` turns into `checked: false`.
 */
export function parseSceneBaselineOutput(raw: string): ParsedSceneBaselineOutput {
  const empty = (): { files: Map<string, string>; present: boolean } => ({
    files: new Map<string, string>(),
    present: false,
  });
  const baseline = empty();
  const actual = empty();
  let target: { files: Map<string, string>; present: boolean } | null = null;
  let complete = false;

  for (const line of (raw ?? '').split('\n')) {
    const text = line.trim();
    if (text.length === 0) continue;
    if (text === BASELINE_MARKER) {
      target = baseline;
      target.present = true;
      continue;
    }
    if (text === ACTUAL_MARKER) {
      target = actual;
      target.present = true;
      continue;
    }
    if (text === DONE_MARKER) {
      complete = true;
      target = null;
      continue;
    }
    if (target === null) continue;
    if (text === ABSENT_MARKER) {
      target.present = false;
      continue;
    }
    const match = HASH_LINE.exec(text);
    if (!match) continue;
    // First writer wins: a duplicated path can only come from noise, and the
    // first occurrence is the one the sorted listing actually produced.
    if (!target.files.has(match[2] as string)) {
      target.files.set(match[2] as string, match[1] as string);
    }
  }

  return { baseline: { ...baseline }, actual: { ...actual }, complete };
}

/** What happened to one file of the frozen library. */
export type SceneBaselineFindingKind = 'added' | 'modified' | 'removed';

export interface SceneBaselineFinding {
  kind: SceneBaselineFindingKind;
  /** Library-relative path, e.g. `scenes/VantageWorkshop.tsx`. */
  path: string;
  /** True when the file is a curated SCENE, not a library file around them. */
  isScene: boolean;
  /** One line, already written to be read by a human in the stream. */
  message: string;
}

/** Cap handed onward — mirrors `MAX_VISUAL_FINDINGS` in visual-verify.ts. */
export const MAX_SCENE_BASELINE_FINDINGS = 12;

/** A curated scene lives directly under `scenes/`. Everything else is library. */
function isScenePath(path: string): boolean {
  return /^scenes\/[^/]+\.(tsx|ts|jsx|js)$/.test(path);
}

function describe(kind: SceneBaselineFindingKind, path: string): string {
  const scene = isScenePath(path);
  if (kind === 'added') {
    return scene
      ? `${SCENE_LIBRARY_DIR}/${path} is a hand-authored 3D scene — the catalogue is frozen and ships no such file.`
      : `${SCENE_LIBRARY_DIR}/${path} was added to the frozen 3D library.`;
  }
  if (kind === 'modified') {
    return scene
      ? `${SCENE_LIBRARY_DIR}/${path} is a curated catalogue scene and its contents were edited.`
      : `${SCENE_LIBRARY_DIR}/${path} is a frozen library file and its contents were edited (this is how a hand-authored scene gets registered).`;
  }
  return `${SCENE_LIBRARY_DIR}/${path} was deleted from the frozen 3D library.`;
}

/**
 * Compare two listings. Deterministic: added first (the highest-signal case — a
 * scene that was invented outright), then modified, then removed, each group in
 * byte order of its path. Two runs over the same trees produce the same array.
 */
export function compareSceneTrees(
  baseline: ReadonlyMap<string, string>,
  actual: ReadonlyMap<string, string>,
): SceneBaselineFinding[] {
  const added: SceneBaselineFinding[] = [];
  const modified: SceneBaselineFinding[] = [];
  const removed: SceneBaselineFinding[] = [];

  for (const path of [...actual.keys()].sort()) {
    const before = baseline.get(path);
    if (before === undefined) {
      added.push({ kind: 'added', path, isScene: isScenePath(path), message: describe('added', path) });
    } else if (before !== actual.get(path)) {
      modified.push({
        kind: 'modified',
        path,
        isScene: isScenePath(path),
        message: describe('modified', path),
      });
    }
  }
  for (const path of [...baseline.keys()].sort()) {
    if (!actual.has(path)) {
      removed.push({ kind: 'removed', path, isScene: isScenePath(path), message: describe('removed', path) });
    }
  }

  return [...added, ...modified, ...removed];
}

export interface SceneBaselineResult {
  /**
   * True ONLY when the check ran (see `checked`) AND the frozen library is
   * byte-identical to the image's. By construction it can never be true while
   * `checked` is false — see this file's header for why that is derived rather
   * than left to every call site to remember.
   */
  clean: boolean;
  /**
   * False when the comparison never had two real trees to compare: the command
   * was truncated, the image's baseline directory was missing, or the workspace
   * has no `components/three/` at all (a non-3D build reaching this by mistake).
   * That is an infrastructure or routing problem, not a defect in the generated
   * app, so it must never read as a pass and must never be handed to a model.
   */
  checked: boolean;
  /** Why `checked` is false. Null exactly when `checked` is true. */
  uncheckedReason: string | null;
  /** Capped at {@link MAX_SCENE_BASELINE_FINDINGS}; `totalFindings` is not. */
  findings: SceneBaselineFinding[];
  totalFindings: number;
  /** How many findings concern a curated scene file specifically. */
  sceneFindings: number;
}

export function evaluateSceneBaseline(parsed: ParsedSceneBaselineOutput): SceneBaselineResult {
  const unchecked = (reason: string): SceneBaselineResult => ({
    clean: false,
    checked: false,
    uncheckedReason: reason,
    findings: [],
    totalFindings: 0,
    sceneFindings: 0,
  });

  if (!parsed.complete) return unchecked('the baseline listing did not run to completion');
  if (!parsed.baseline.present || parsed.baseline.files.size === 0) {
    return unchecked(`no frozen scene library found at ${WEB_EXPERIENCE_SCENE_BASELINE_DIR} in the image`);
  }
  if (!parsed.actual.present) {
    return unchecked(`the workspace has no ${SCENE_LIBRARY_DIR}/ directory`);
  }

  const findings = compareSceneTrees(parsed.baseline.files, parsed.actual.files);
  return {
    clean: findings.length === 0,
    checked: true,
    uncheckedReason: null,
    findings: findings.slice(0, MAX_SCENE_BASELINE_FINDINGS),
    totalFindings: findings.length,
    sceneFindings: findings.filter((f) => f.isScene).length,
  };
}

/**
 * The lines written to the user's stream. Returns an empty array when there is
 * nothing to say, so a caller can spread it unconditionally.
 *
 * Deliberately worded as a REPORT, not an apology: the page still works, and the
 * user's next refinement is the cheapest place to change the scene. Same posture
 * as the visual gate's "The app is still here and still editable".
 */
export function renderSceneBaselineSummary(result: SceneBaselineResult): string[] {
  if (result.checked && result.clean) return [];
  if (!result.checked) {
    return [`[scene] could not check the 3D scene library (${result.uncheckedReason ?? 'unknown'})\n`];
  }
  const head =
    result.sceneFindings > 0
      ? `[scene] the frozen 3D scene library was modified — ${result.totalFindings} file(s), ${result.sceneFindings} of them a curated scene:\n`
      : `[scene] the frozen 3D scene library was modified — ${result.totalFindings} file(s):\n`;
  const lines = result.findings.map((f) => `[scene]   ${f.kind}: ${f.message}\n`);
  const elided =
    result.totalFindings > result.findings.length
      ? [`[scene]   … and ${result.totalFindings - result.findings.length} more\n`]
      : [];
  return [head, ...lines, ...elided];
}
