// three-d-intent.ts — the user typed a 3D request into the ordinary website flow.
//
// THE GAP. The composer has a "3D" build type, and picking it sends
// `style: '3d'`, which unlocks three things: the deterministic 28-scene catalog
// match, the 3D build rules, and the instruction to load the `react-three-fiber`
// skill. Picking the ordinary "Website" build type sends `style: 'animated'`,
// which stages the SAME template with the SAME three.js dependencies — but
// unlocks none of those three.
//
// So a user who picks "Website" and writes "a landing page with a rotating 3D
// model of our headphones" gets a workspace that can do exactly that, and a
// model that is never told which scene to use, never pointed at the skill that
// explains how, and never told it is allowed to build 3D at all. It improvises,
// and improvised three.js against a component library it did not read is where
// the "random shapes" output comes from.
//
// The build type is a menu choice about the KIND of site. It was never meant to
// be the only way to say the word "3D", and a user who says it in the prompt has
// been just as clear.
//
// DETERMINISTIC AND FREE. No model call: this runs on every web generation, and
// paying for a classifier to notice the string "3D" would be absurd. The
// promotion only ever moves 'animated' → '3d', never the reverse and never from
// 'standard' — a mobile build or a Figma import must stay exactly where it is.

/**
 * Structurally identical to pipeline.service.ts's `MotionLevel`, declared here
 * rather than imported: pipeline.service.ts imports THIS module, and importing
 * back would close a cycle for a three-member string union.
 */
type MotionLevel = 'standard' | 'animated' | '3d';

/**
 * Explicit three-dimensional intent.
 *
 * Deliberately requires the user to have SAID something spatial. "Make it pop"
 * and "modern and immersive" are not 3D requests — promoting on those would put
 * a WebGL canvas on sites that wanted a well-set headline, which is both worse
 * and more expensive.
 */
const THREE_D_INTENT = new RegExp(
  [
    '\\b3-?d\\b',
    '\\bthree[\\s-]?dimensional\\b',
    '\\bthree\\.?js\\b',
    '\\bwebgl\\b',
    '\\br3f\\b',
    '\\breact[\\s-]three[\\s-]fiber\\b',
    '\\bspline\\b',
    // Descriptions of the thing itself, for a user who never says "3D".
    '\\brotat(e|ing|able)\\s+(model|product|object|logo|scene)',
    '\\b(3d|interactive)\\s+(model|scene|viewer|showcase)',
    '\\bproduct\\s+(viewer|turntable|configurator)',
    '\\bmodel\\s+viewer\\b',
    '\\bparticle(s)?\\s+(field|system|background)',
    '\\bglobe\\b.*\\b(interactive|spinning|rotating)',
    '\\b(spinning|floating)\\s+(globe|earth|planet|sphere|cube|object)',
  ].join('|'),
  'i',
);

export interface ThreeDIntent {
  /** True when the prompt explicitly asks for something three-dimensional. */
  detected: boolean;
  /** The phrase that matched. Logged, so a bad promotion is diagnosable. */
  match: string | null;
}

/** Does this brief ask for 3D in words? */
export function detectThreeDIntent(prompt: string): ThreeDIntent {
  const m = THREE_D_INTENT.exec(prompt);
  return m ? { detected: true, match: m[0] } : { detected: false, match: null };
}

/**
 * The motion level this build should actually run at.
 *
 * Promotes ONLY 'animated' → '3d', and only on explicit intent:
 *   • 'standard' is mobile or a Figma import, where a 3D layer would be wrong
 *     (no browser page; or a pixel-faithful recreation the 3D would fight).
 *   • '3d' is already there.
 * Both tiers stage the same `web-experience` template, so this changes no
 * scaffold and installs nothing — it only decides how much the model is TOLD.
 *
 * It also does not buy anything: the paid scroll film is gated separately on an
 * explicit request, so a promoted build gets the catalog and the rules without
 * costing the user a clip they did not ask for.
 */
export function effectiveMotionLevel(
  requested: MotionLevel,
  prompt: string,
): { motionLevel: MotionLevel; promoted: boolean; match: string | null } {
  if (requested !== 'animated') return { motionLevel: requested, promoted: false, match: null };
  const intent = detectThreeDIntent(prompt);
  if (!intent.detected) return { motionLevel: requested, promoted: false, match: null };
  return { motionLevel: '3d', promoted: true, match: intent.match };
}
