// Conversion routing — resolve, from the static AnalysisResult alone, whether
// the source is a WEB product (→ generate a React Native/Expo app) or a MOBILE
// app (→ generate a website), which target platform + scaffold to use, and a
// confidence. Pure + deterministic + degraded-safe. This is the "detect source
// stack (web vs mobile)" half of the conversion; the LLM summarization adds the
// purpose/design brief on top.

import type { AnalysisResult } from '../ingestion/types.js';
import { looksDataDriven } from '../ingestion/stack-summary.js';
import type {
    ConversionDirection,
    ConversionPlatform,
    ConversionScaffold,
} from './types.js';

const MOBILE_FRAMEWORKS = new Set(['expo', 'react-native']);

export interface ConversionRouting {
    direction: ConversionDirection;
    sourcePlatform: ConversionPlatform;
    targetPlatform: ConversionPlatform;
    targetScaffold: ConversionScaffold;
    /** The target should be backed by a real database (app→web of a data app). */
    needsData: boolean;
    /** Source is backend-only — there is no UI/design to preserve. */
    sourceHasNoUi: boolean;
    /** 0..1 confidence in the source-platform classification. */
    confidence: number;
}

/**
 * Classify the source as 'mobile' (Expo / React Native) or 'web' (everything
 * else with a UI, and the default for ambiguous/fullstack/monorepo sources —
 * there is a web UI to convert). Robust: checks project_type, root frameworks,
 * AND any workspace kind (covers monorepos whose mobile app is a sub-package).
 */
export function detectSourcePlatform(analysis: AnalysisResult): ConversionPlatform {
    const isMobile =
        analysis.project_type === 'mobile' ||
        analysis.stack.frameworks.some((f) => MOBILE_FRAMEWORKS.has(f)) ||
        analysis.workspaces.some((w) => w.kind === 'mobile');
    return isMobile ? 'mobile' : 'web';
}

function hasUi(analysis: AnalysisResult): boolean {
    const FRONTEND = new Set(['nextjs', 'react', 'vue', 'svelte', 'sveltekit', 'astro', 'nuxt']);
    return (
        analysis.project_type === 'frontend' ||
        analysis.project_type === 'fullstack' ||
        analysis.project_type === 'mobile' ||
        analysis.project_type === 'monorepo' ||
        analysis.stack.frameworks.some((f) => FRONTEND.has(f) || MOBILE_FRAMEWORKS.has(f)) ||
        analysis.workspaces.some((w) => w.kind === 'frontend' || w.kind === 'mobile') ||
        analysis.present.client_calls.length > 0
    );
}

function scoreConfidence(analysis: AnalysisResult, sourcePlatform: ConversionPlatform): number {
    // Anchor on the stack detector's own confidence, then reward corroborating
    // signals (an explicit project_type match, a matching workspace kind).
    let c = analysis.stack.confidence > 0 ? analysis.stack.confidence : 0.3;
    if (sourcePlatform === 'mobile') {
        if (analysis.project_type === 'mobile') c += 0.05;
    } else if (analysis.project_type === 'frontend' || analysis.project_type === 'fullstack') {
        c += 0.05;
    }
    if (analysis.project_type === 'unknown') c -= 0.15;
    return Number(Math.max(0.1, Math.min(c, 0.97)).toFixed(2));
}

/**
 * Resolve the full conversion routing from a static analysis. Never throws.
 *
 * - web source  → target mobile (Expo), scaffold 'mobile', direction web-to-app
 * - mobile source → target web, scaffold 'web-db' when data-driven else 'web',
 *                   direction app-to-web
 *
 * Ambiguous sources (fullstack / monorepo / unknown-with-UI) default to a web
 * source → mobile target (there is a web UI to convert); the caller may override.
 */
export function detectConversionRouting(analysis: AnalysisResult): ConversionRouting {
    const sourcePlatform = detectSourcePlatform(analysis);
    const targetPlatform: ConversionPlatform = sourcePlatform === 'mobile' ? 'web' : 'mobile';
    const direction: ConversionDirection = sourcePlatform === 'mobile' ? 'app-to-web' : 'web-to-app';

    const needsData = targetPlatform === 'web' && looksDataDriven(analysis);
    const targetScaffold: ConversionScaffold =
        targetPlatform === 'mobile' ? 'mobile' : needsData ? 'web-db' : 'web';

    const sourceHasNoUi = sourcePlatform === 'web' && !hasUi(analysis);

    return {
        direction,
        sourcePlatform,
        targetPlatform,
        targetScaffold,
        needsData,
        sourceHasNoUi,
        confidence: scoreConfidence(analysis, sourcePlatform),
    };
}
