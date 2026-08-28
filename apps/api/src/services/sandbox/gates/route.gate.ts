// The only gate that looks at what the app SERVES, not at what it compiles to.
//
// Compiling is not serving. A page can typecheck, build clean and still throw on
// render — a server/client boundary mistake, a browser API touched during
// render, a property read off something that is undefined on the server. This
// gate asks the live dev server for the routes the app claims to have and reads
// what comes back.
//
// IT HAS TWO WAYS OF LEARNING NOTHING, AND THEY ARE NOT THE SAME.
//
//   • A probe that ANSWERS with an error page is a code defect. That is a
//     finding, and the model can repair it.
//   • A probe that cannot CONNECT tells us nothing about the code and
//     everything about the server. Handing that to a model sends it rewriting
//     working files chasing an error that is not in the source.
//
// The second used to be silently folded into "no findings", so `clean` computed
// as true and a build whose dev server was dead reported itself as a clean
// build — indistinguishable from a genuine pass, so the run shipped and the user
// opened a blank preview. `probesAttempted`/`probesFailed` are carried out of
// this gate for exactly that reason: the caller restarts the server and
// re-probes rather than spending a repair turn.

import { detectRenderError } from './diagnostics.js';
import {
  MAX_GATE_FINDINGS,
  failed,
  passed,
  skipped,
  truncate,
  type Finding,
  type Gate,
  type GateContext,
  type GateResult,
} from './gate.js';
import type { VerificationRecipe } from '../stack-detector.js';

/** Cap on probed routes — a 60-page site must not take a minute to gate. */
export const MAX_PROBED_ROUTES = 8;

export interface RouteGateResult extends GateResult {
  /** How many routes we asked for. */
  probesAttempted: number;
  /** How many of those could not be reached at all. */
  probesFailed: number;
}

/**
 * Probe the running app, reporting the connection counts alongside the verdict.
 *
 * `runCleanBuildGate` calls THIS rather than `routeGate.probe` because it has to
 * distinguish "every probe failed" (revive the dev server, re-gate, and if that
 * fails tell the user the pages were never checked) from "some pages threw"
 * (repair). A `Gate` cannot express that in three statuses, and inventing a
 * fourth status for one gate's infrastructure problem would push that concept
 * into every other gate that will never have it.
 */
export async function probeRoutes(ctx: GateContext): Promise<RouteGateResult> {
  const started = Date.now();
  const took = (): number => Date.now() - started;
  if (!ctx.probe) {
    return {
      ...skipped('nothing is running to probe', 'not-applicable', took()),
      probesAttempted: 0,
      probesFailed: 0,
    };
  }

  const routes = (ctx.routes && ctx.routes.length > 0 ? ctx.routes : ['/']).slice(0, MAX_PROBED_ROUTES);
  const findings: Finding[] = [];
  let probesAttempted = 0;
  let probesFailed = 0;

  for (const route of routes) {
    if (ctx.abortSignal?.aborted) break;
    probesAttempted++;
    try {
      const res = await ctx.probe(route);
      const err = detectRenderError(res.status, res.body);
      if (err) {
        const message = truncate(`${route} → ${err}`);
        findings.push({ gate: 'route', file: route, message, raw: message });
      }
    } catch {
      probesFailed++;
    }
    if (findings.length >= MAX_GATE_FINDINGS) break;
  }

  // Every probe failed ⇒ this gate verified nothing. `skipped`, never `passed`:
  // an empty finding list here is the absence of information, not the absence
  // of defects.
  if (probesAttempted > 0 && probesFailed === probesAttempted) {
    return {
      ...skipped('the dev server never answered — the pages were never checked', 'error', took()),
      probesAttempted,
      probesFailed,
    };
  }
  if (findings.length > 0) {
    return { ...failed(findings, took()), probesAttempted, probesFailed };
  }
  return { ...passed(took()), probesAttempted, probesFailed };
}

/** The probe-driven gate, in the shape everything else has. */
export const routeGate: Gate = {
  id: 'route',
  applies(recipe: VerificationRecipe): boolean {
    return recipe.gates.route.applicable;
  },
  async probe(ctx: GateContext): Promise<GateResult> {
    const { probesAttempted: _a, probesFailed: _f, ...result } = await probeRoutes(ctx);
    return result;
  },
};
