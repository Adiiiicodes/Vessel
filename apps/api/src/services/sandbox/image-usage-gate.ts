// image-usage-gate.ts — catch the build that was handed real photos and shipped
// CSS gradients instead.
//
// ── THE DEFECT ───────────────────────────────────────────────────────────────
// Generation 2b6bc443 ("Restaurant website and full-stack application") ran the
// whole image pipeline correctly. `image_plan` produced six concrete queries,
// Unsplash returned six matched photos — an elegant dining room, a gourmet
// plated dish, a fine-dining table setting, a sommelier pouring wine, a chef at
// work, a restaurant exterior at night — the pipeline logged `[images] sourced 6
// real photo(s)`, and renderImageAssetsPrompt put all six URLs into the build
// prompt. The event log proves the block arrived: the build prompt for that run
// ends with `--- REAL IMAGES (use these EXACT URLs) ---` and the six links.
//
// The shipped site contains ZERO image elements. Not a broken src, not an
// expired URL — no <img> and no <Image> anywhere in any file the model authored.
// In place of the photos it wrote:
//
//   function GalleryTeaserImage({ index }: { index: number }) {
//     const gradients = ['from-amber-950/60 via-[#1a1512] to-[#0d0b09]', …];
//     const shapes = [
//       // Warm glow in upper left — suggests candlelight on a table
//       <div className="absolute left-1/4 top-1/3 h-1 w-20 rounded-full bg-brand/20 blur-sm" />,
//       // Circular glow — suggests a plate
//       …
//
// …plus a `HeroBackdrop()` of blurred divs where the [hero] photo belonged, and
// menu cards that are a name, a sentence and a price. The user reported it as
// "the showcase and the food menu render without images", which is exactly what
// it is.
//
// ── WHY THE PROMPT ALONE DID NOT HOLD ────────────────────────────────────────
// That build prompt is ~5,000 words and nearly every visual directive in it
// carries an explicit enforcement clause — "a post-build gate scans for exactly
// these and every hit costs a repair turn", "a post-build quality gate measures
// these". The images block was the one purely advisory paragraph in the set
// ("use them wherever the design calls for imagery"), sitting last. A model
// under load drops the unchecked rule first, and this one was legible as
// unchecked. renderImageAssetsPrompt now states the requirement plainly and
// cites this gate; this file is what makes that citation true.
//
// ── THE SIGNAL ───────────────────────────────────────────────────────────────
// N real photos were handed to the build, AND the code the model authored
// contains no image element at all, AND not one of the supplied URLs appears
// anywhere in app/, components/ or content/. Each conjunct removes a legitimate
// reading; together there is none. A functional app that needs no photography
// never reaches here, because resolveImageAssets returns [] for it and the gate
// is scoped off.
//
// Deliberately NOT a model call, exactly like page-wiring-gate: a grep and a
// byte comparison, so it costs nothing, cannot hallucinate, and re-runs on every
// attempt of the repair loop — which is what lets it clear itself once the
// photos land.

import type { CleanBuildFinding } from './clean-build-gate.js';

/**
 * Frozen library directories under components/ that ship with the templates.
 *
 * Excluded from the authored-image count for a specific reason found in the
 * evidence: the ONLY image element in the whole restaurant artifact was the
 * `<img>` inside `components/media/ScrollVideoFrames.tsx`, a web-experience
 * template file the model never touched. Counting it would have let the gate
 * report "this build has an image" about a build with no images in it.
 *
 * The byte-identity check below already excludes an untouched file; this list is
 * the second line of defence, so that a model which edits one line of a vendored
 * motion component does not thereby "author" an image it did not write. The
 * build prompt forbids treating these as content surfaces in the first place.
 */
export const VENDORED_COMPONENT_DIRS = ['motion', 'media', 'three', 'ui', 'seo'] as const;

/**
 * Should this workspace be checked at all?
 *
 * Four conditions, each excluding a case where "no images" is the CORRECT
 * outcome:
 *
 *   • `assetCount > 0` — photos were actually sourced for this build. When
 *     Unsplash is off, unconfigured, or the planner classified the app as purely
 *     functional (a dashboard, an admin tool), there is nothing to demand and
 *     the gate must be silent.
 *   • `freshWorkspace` — this run staged the workspace from a template. A
 *     refinement that adjusts copy without touching imagery is doing what was
 *     asked.
 *   • `!partial` — an extend/import root is the user's own repo; its existing
 *     pages are not ours to judge, and there is no template to diff against.
 *   • `template` known — the authored-file diff needs the specific template the
 *     workspace was copied from.
 *
 * Pure, so the scoping is testable without a container — this predicate, not the
 * probe, is what stops the check firing on a refinement or on a dashboard.
 */
export function shouldCheckImageUsage(opts: {
  partial: boolean;
  freshWorkspace: boolean;
  template: string | undefined;
  assetCount: number;
}): boolean {
  if (opts.assetCount <= 0) return false;
  if (opts.partial) return false;
  if (!opts.freshWorkspace) return false;
  return Boolean(opts.template);
}

/** Parsed result of the in-container probe. */
export interface ImageUsageProbe {
  /** The probe could not run (no workspace, no template, truncated output). */
  inconclusive: boolean;
  /**
   * Files the model authored (not byte-identical to the template, not in a
   * vendored library dir) that contain an `<img>` or an `<Image>`.
   */
  authoredImageFiles: number;
  /** Files anywhere in app/, components/ or content/ referencing a supplied host. */
  remoteRefFiles: number;
}

/**
 * The probe, as one POSIX-sh command.
 *
 * One exec for the whole check, same contract as buildPageWiringProbe: every
 * branch exits 0 and prints a marker, because a check that cannot run must
 * report "inconclusive" — never fail the generation, and never report a pass it
 * did not establish.
 *
 * `find … | while IFS= read -r f` rather than word-splitting `$(find …)` so a
 * generated filename containing a space cannot corrupt the count, and the counts
 * are emitted from inside the subshell via stdout because POSIX sh loses
 * variables assigned in a pipeline's subshell.
 *
 * The regex requires a delimiter after the tag name (`<img ` / `<img/` / `<img>`)
 * so that `<ImageResponse>` — next/og, which renders no photograph — cannot be
 * mistaken for an image element.
 *
 * @param workDir   Container-absolute workspace root (e.g. `/app`).
 * @param templateDir Container-absolute staged template root.
 * @param host      Image host to look for, e.g. `images.unsplash.com`. Matched
 *                  as a fixed string (`grep -F`), never as a pattern.
 */
export function buildImageUsageProbe(workDir: string, templateDir: string, host: string): string {
  const w = JSON.stringify(workDir);
  const t = JSON.stringify(templateDir);
  const h = JSON.stringify(host);
  // Prune the vendored library dirs inside find itself, so their contents are
  // never even opened.
  const prune = VENDORED_COMPONENT_DIRS.map((d) => `-path "components/${d}" -prune -o`).join(' ');
  return (
    `cd ${w} 2>/dev/null || { echo IMG_NO_WORKDIR; echo IMG_DONE; exit 0; }; ` +
    `if [ ! -d ${t} ]; then echo IMG_NO_TEMPLATE; echo IMG_DONE; exit 0; fi; ` +
    `echo "AUTHORED_IMG=$(find app components ${prune} -type f ` +
    `\\( -name '*.tsx' -o -name '*.jsx' \\) -print 2>/dev/null ` +
    `| while IFS= read -r f; do ` +
    `cmp -s "$f" ${t}/"$f" && continue; ` +
    `grep -lE '<img[[:space:]/>]|<Image[[:space:]/>]' "$f" 2>/dev/null; ` +
    `done | wc -l | tr -d ' ')"; ` +
    `echo "REMOTE_REFS=$(grep -rlF ${h} app components content 2>/dev/null | wc -l | tr -d ' ')"; ` +
    `echo IMG_DONE`
  );
}

/** Read the probe's markers back. Anything unrecognised ⇒ inconclusive. */
export function parseImageUsageProbe(output: string): ImageUsageProbe {
  const out = output ?? '';
  const num = (key: string): number => {
    const m = new RegExp(`${key}=(\\d+)`).exec(out);
    return m ? Number(m[1]) : 0;
  };
  // A truncated or errored exec must not read as "this build has images". Require
  // the terminator AND both counters before trusting anything.
  const complete = out.includes('IMG_DONE');
  const counted = /AUTHORED_IMG=\d+/.test(out) && /REMOTE_REFS=\d+/.test(out);
  if (!complete || !counted) {
    return { inconclusive: true, authoredImageFiles: 0, remoteRefFiles: 0 };
  }
  return {
    inconclusive: false,
    authoredImageFiles: num('AUTHORED_IMG'),
    remoteRefFiles: num('REMOTE_REFS'),
  };
}

/**
 * The finding, or null when the workspace is fine.
 *
 * Conservative by construction, on the same bar page-wiring-gate sets: it fires
 * only on the combination with no legitimate reading — photos supplied, no image
 * element authored, and not one supplied URL referenced anywhere. Either
 * non-zero count clears it, so a build that used the photos in ANY reasonable
 * place (a component, a page, or a `content/site.json` field the admin panel
 * reads) is silent. An inconclusive probe returns null. A false positive costs a
 * repair turn against a design the user may be happy with, which is worse than
 * the miss.
 */
export function imageUsageFinding(
  probe: ImageUsageProbe,
  assetCount: number,
): CleanBuildFinding | null {
  if (probe.inconclusive) return null;
  if (assetCount <= 0) return null;
  if (probe.authoredImageFiles > 0) return null;
  if (probe.remoteRefFiles > 0) return null;
  return {
    stage: 'images',
    message:
      `${assetCount} real, licensed photo(s) were sourced for this build and listed in your ` +
      `prompt under "REAL IMAGES", but the code you wrote contains no <img> or <Image> at ` +
      `all and does not reference a single one of those URLs. Every place the design wanted ` +
      `a photograph — the hero/showcase, and the menu, product or gallery cards — is ` +
      `currently a gradient, a coloured box or nothing.`,
  };
}
