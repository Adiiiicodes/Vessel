'use client';

// Which full-page painter, if any, is ALREADY painting behind the current subtree.
//
// ── Why this exists ─────────────────────────────────────────────────────────
// `<ScrollVideoBackground>` and `<Scene3DBackdrop>` are both "the page's
// surface": a fixed layer behind everything, scrubbed by the document scroll.
// The rule used to be one painter per page, and it was the right rule while
// each of them assumed it was the only thing back there — nest them and you got
// the 3D layer's opaque poster gradient sitting on top of the film, and two
// scrims stacked into mud.
//
// The composite is worth having, though: a filmed environment as the SUBSTRATE
// with rendered geometry moving over it is the one thing neither can do alone,
// and it is exactly the "film plus a real 3D layer" look. So instead of a rule,
// this channel: the outer painter announces itself, and the inner one drops the
// parts of itself that assume an empty background — its poster and its scrim.
// A page composes them by NESTING, and passes nothing.
//
// ── Why it lives in components/media ────────────────────────────────────────
// It has to be importable by BOTH libraries, and `components/media/*` may never
// import `components/three/*` (that would pull three.js into the initial bundle
// of every page with a film — see the note at the top of ScrollVideoFrames).
// The dependency can therefore only point three -> media. This file is plain
// React with no imports of its own, so `Scene3DBackdrop` importing it by exact
// path costs nothing.

import * as React from 'react';

/** What is painting behind us. Only one kind today; the shape leaves room for more. */
export interface BackdropSubstrate {
  /** A scroll-scrubbed film — `<ScrollVideoBackground>`. */
  kind: 'film';
}

const BackdropSubstrateContext = React.createContext<BackdropSubstrate | null>(null);

export const BackdropSubstrateProvider = BackdropSubstrateContext.Provider;

/**
 * The painter already behind this subtree, or `null` when this component IS the
 * bottom layer.
 *
 * Non-null means: something else owns the background, so do not paint a poster,
 * do not lay down a scrim, and under reduced motion render nothing at all —
 * whatever is underneath is already the honest still picture.
 */
export function useBackdropSubstrate(): BackdropSubstrate | null {
  return React.useContext(BackdropSubstrateContext);
}
