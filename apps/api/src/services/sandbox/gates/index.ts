// The gate registry.
//
// `selectGates` is the whole pluggability story in one function: given a recipe
// it returns the gates that have something to do on THIS project, cheapest
// first. Adding a gate to the platform is adding a file next to this one and a
// line to `ALL_GATES`; nothing that runs gates needs to know the list.
//
// The order is not arbitrary and is the same order `runCleanBuildGate` has
// always run: typecheck, then build, then route. There is no point building an
// app that does not typecheck, and no point probing the routes of an app that
// does not build — the second failure is usually a consequence of the first,
// and the model repairs a wall of errors worse than it repairs one.

import { buildGate, lintGate, typecheckGate } from './script.gate.js';
import { routeGate } from './route.gate.js';
import type { Gate } from './gate.js';
import type { VerificationRecipe } from '../stack-detector.js';

export * from './gate.js';
export * from './diagnostics.js';
export { makeScriptGate, runScriptCommand, typecheckGate, buildGate, lintGate, NO_SCRIPT, OK } from './script.gate.js';
export { routeGate, probeRoutes, MAX_PROBED_ROUTES, type RouteGateResult } from './route.gate.js';

/**
 * Every gate the platform knows about, cheapest first.
 *
 * `lint` is registered but is NOT part of the clean-build sequence: a lint
 * failure is a style opinion, and failing a user's generation on one — or
 * spending a paid repair turn on one — is not a trade this platform makes. It
 * is here so a caller that wants it can ask for it by id, and so the recipe
 * that names the project's own lint script has somewhere to be used.
 */
export const ALL_GATES: readonly Gate[] = [typecheckGate, buildGate, routeGate, lintGate];

/** The gates the clean-build sequence runs, in order. */
export const CLEAN_BUILD_GATES: readonly Gate[] = [typecheckGate, buildGate, routeGate];

/**
 * The subset of `gates` that has something to do on this project.
 *
 * A gate excluded here is still reported — see `skippedFor` — because "we did
 * not check the types" is information the user is entitled to, and dropping the
 * gate from the report is how it silently reads as a pass.
 */
export function selectGates(
  recipe: VerificationRecipe,
  gates: readonly Gate[] = CLEAN_BUILD_GATES,
): Gate[] {
  return gates.filter((g) => g.applies(recipe));
}
