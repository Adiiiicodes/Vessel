// page-wiring-gate.ts — catch the build that wrote the feature and never put it
// on a page.
//
// WHAT THE OTHER GATES CANNOT SEE. clean-build-gate proves the app compiles and
// serves. All three of its stages PASS on a workspace where the model wrote
// `lib/feedback.ts` and a pile of components and never touched `app/page.tsx`,
// because the template's own `app/page.tsx` is a complete, polished, compiling
// landing page. Worse, the route probe enumerates routes from the page files
// that EXIST (`discoverProbeRoutes`), so the routes the model was supposed to
// create and didn't are not merely unprobed — they are unprobeable.
//
// Generation feb1c2c2 went green on typecheck, build and route probe while
// serving the web-experience demo page: a landing page for "Kestrel — route
// planning for small delivery fleets", a product that does not exist, to a user
// who asked for a feedback board. Generation d2c13c7d did the same thing.
//
// THE SIGNAL. `app/page.tsx` byte-identical to the template it was staged from,
// AND new source files under `lib/`/`components/` that the template does not
// have. Either alone is legitimate — a build can genuinely need no new lib files,
// and a page can be rewritten without adding any — but together they say the
// model built a feature and left the demo page in front of it. There is no
// reading of that which is correct.
//
// Deliberately NOT a model call. It is a byte comparison and a file-list diff, so
// it costs nothing, cannot hallucinate, and runs on every attempt of the repair
// loop — which is what lets it clear itself once the page is rewritten.

import type { CleanBuildFinding } from './clean-build-gate.js';

/** Where the read-only starter templates are baked into the sandbox image. */
export const TEMPLATES_ROOT = '/opt/resources/templates';

/**
 * Is this workspace one where "the page is byte-identical to its template" is
 * provably wrong?
 *
 * Three conditions, and each excludes a case where leaving the home page alone is
 * the CORRECT outcome:
 *
 *   • `freshWorkspace` — this run staged the workspace from a template. A
 *     refinement did not, and a refinement that adds a component without touching
 *     the home page is doing exactly what was asked.
 *   • `!partial` — an extend/import root is the user's own repo, not a template,
 *     so there is no pristine page to diff against and no expectation about it.
 *   • `template` known — the diff needs the specific template the workspace was
 *     copied from. `stagedTemplate` is deliberately absent for an extend root.
 *
 * Kept as a pure function so the scoping is testable on its own: this predicate,
 * not the probe, is what stops the check firing on a refinement.
 */
export function shouldCheckPageWiring(opts: {
  partial: boolean;
  freshWorkspace: boolean;
  template: string | undefined;
}): boolean {
  if (opts.partial) return false;
  if (!opts.freshWorkspace) return false;
  return Boolean(opts.template);
}

/** Parsed result of the in-container probe. */
export interface PageWiringProbe {
  /** The probe could not run (no workspace, no template, no page). */
  inconclusive: boolean;
  /** `app/page.tsx` is byte-identical to the staged template's own page. */
  pageUnchanged: boolean;
  /** Source files under lib/ + components/ that the template does not ship. */
  newFeatureFiles: number;
  /** Route folders under app/ beyond the home page. Diagnostics only. */
  subRoutes: number;
}

/**
 * The probe, as one POSIX-sh command.
 *
 * Runs as a single exec so the whole check is one round trip. Every branch exits
 * 0 and prints a marker: a check that cannot run must report "inconclusive", never
 * fail the generation, and never — the failure mode this whole file exists to
 * remove — report a pass it did not establish.
 *
 * The file-count loop pipes into `while read` rather than word-splitting
 * `$(find …)`, so a generated filename containing a space cannot corrupt the
 * count. `n` is emitted from inside the subshell via stdout for the same reason:
 * POSIX sh loses variables assigned in a pipeline's subshell.
 */
export function buildPageWiringProbe(workDir: string, templateDir: string): string {
  const w = JSON.stringify(workDir);
  const t = JSON.stringify(templateDir);
  return (
    `cd ${w} 2>/dev/null || { echo WIRING_NO_WORKDIR; echo WIRING_DONE; exit 0; }; ` +
    `if [ ! -f ${t}/app/page.tsx ]; then echo WIRING_NO_TEMPLATE; echo WIRING_DONE; exit 0; fi; ` +
    `if [ ! -f app/page.tsx ]; then echo WIRING_NO_PAGE; echo WIRING_DONE; exit 0; fi; ` +
    `if cmp -s app/page.tsx ${t}/app/page.tsx; then echo PAGE_UNCHANGED; else echo PAGE_EDITED; fi; ` +
    `echo "NEW_FEATURE_FILES=$(find lib components -type f \\( -name '*.ts' -o -name '*.tsx' \\) 2>/dev/null ` +
    `| while IFS= read -r f; do [ -e ${t}/"$f" ] || echo x; done | wc -l | tr -d ' ')"; ` +
    `echo "SUBROUTES=$(find app -mindepth 2 -name 'page.tsx' 2>/dev/null | wc -l | tr -d ' ')"; ` +
    `echo WIRING_DONE`
  );
}

/** Read the probe's markers back. Anything unrecognised ⇒ inconclusive. */
export function parsePageWiringProbe(output: string): PageWiringProbe {
  const out = output ?? '';
  const num = (key: string): number => {
    const m = new RegExp(`${key}=(\\d+)`).exec(out);
    return m ? Number(m[1]) : 0;
  };
  // A truncated or errored exec must not read as "the page is fine". Require the
  // terminator AND one of the two page verdicts before trusting anything.
  const complete = out.includes('WIRING_DONE');
  const verdict = out.includes('PAGE_UNCHANGED') || out.includes('PAGE_EDITED');
  if (!complete || !verdict) {
    return { inconclusive: true, pageUnchanged: false, newFeatureFiles: 0, subRoutes: 0 };
  }
  return {
    inconclusive: false,
    pageUnchanged: out.includes('PAGE_UNCHANGED'),
    newFeatureFiles: num('NEW_FEATURE_FILES'),
    subRoutes: num('SUBROUTES'),
  };
}

/**
 * The finding, or null when the workspace is fine.
 *
 * Conservative by construction: it fires only on the combination that has no
 * legitimate reading, and an inconclusive probe returns null. A false positive
 * here costs a repair turn and rewrites a page the user was happy with, which is
 * worse than the miss — so the bar is "provably wrong", not "suspicious".
 */
export function pageWiringFinding(probe: PageWiringProbe): CleanBuildFinding | null {
  if (probe.inconclusive) return null;
  if (!probe.pageUnchanged) return null;
  if (probe.newFeatureFiles <= 0) return null;
  return {
    stage: 'wiring',
    message:
      `app/page.tsx is byte-for-byte the starter template's demo page, but you wrote ` +
      `${probe.newFeatureFiles} new file(s) under lib/ and components/. None of that code ` +
      `is reachable: the home page the user opens is still the template's example product` +
      (probe.subRoutes === 0 ? ', and no other route exists to reach it from.' : '.'),
  };
}
