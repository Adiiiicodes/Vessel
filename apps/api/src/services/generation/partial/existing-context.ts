// Serialize the analysed existing repo + the frozen spec into the text block
// Anton receives as `existing_code_context` for an extend build (B-M1-25). The
// cloned source already lives in /app for the agent to read; this is the
// structured summary that primes the planner/agents to build ONLY the missing
// half and integrate with what is present.
//
// SPLIT IN TWO BY T108, and the seam is "does this need a frozen spec".
// `buildExistingCodeSummary` is everything that can be said about a repository
// from its ANALYSIS alone — what it is, what it already exposes, and the
// instruction not to rebuild it. `buildExistingCodeContext` is that plus the
// half a partial generation adds: the gap it agreed to fill, the confirmed
// slots, the will-build and will-modify lists.
//
// The reason for the split is that an IMPORTED workspace has the first half and
// not the second. Importing a repository is not a generation — nobody answered a
// questionnaire and no gap was chosen — but the agent's first turn in it still
// has to be told, in as many words, that these files are somebody's working
// code. Left to itself, an instruction given in a workspace it has not read
// reads as "scaffold this", and the model will happily write a new app on top of
// one that already runs.
//
// `buildExistingCodeContext`'s output is unchanged, byte for byte.

import type { AnalysisResult, ConfirmedSpec, SlotValue } from '../types/partial-gen.types.js';

function formatSlotValue(v: SlotValue | null): string {
    if (v === null) return 'none';
    if (typeof v === 'boolean') return v ? 'yes' : 'no';
    if (Array.isArray(v)) return v.length > 0 ? v.join(', ') : 'none';
    return v;
}

export interface ExistingCodeSummaryOptions {
    /**
     * Whether to carry the TypeScript-only rule.
     *
     * TRUE for a generation, where every new file is written by this platform's
     * pipeline and the TS-only gate will reject the run otherwise. FALSE for an
     * IMPORT, where the repository is the user's and the language is theirs: an
     * agent told "every new file you create is TypeScript" inside somebody's
     * Django project would answer a request for a Python view with a `.ts` file.
     * The gate that enforces the rule does not run on an imported workspace
     * either, so stating it there would be an instruction with nothing behind
     * it.
     */
    readonly typescriptOnly?: boolean;
}

/**
 * What the repository IS, and the instruction not to replace it.
 *
 * Everything here is read off the analysis; nothing needs a spec. The opening
 * line is the load-bearing one and it is deliberately blunt — an agent that
 * scaffolds over an existing app has destroyed work, and no amount of context
 * further down undoes a first sentence that sounded like permission.
 */
export function buildExistingCodeSummary(
    analysis: AnalysisResult,
    opts: ExistingCodeSummaryOptions = {},
): string {
    const typescriptOnly = opts.typescriptOnly ?? true;
    const lines: string[] = [];

    lines.push('# Existing Codebase (analysed — extend it, do NOT rebuild it)');
    lines.push(`Project type: ${analysis.project_type}`);
    lines.push(
        `Stack: languages=${analysis.stack.languages.join(', ') || 'unknown'}; ` +
            `frameworks=${analysis.stack.frameworks.join(', ') || 'none'}; ` +
            `package_manager=${analysis.stack.package_manager ?? 'unknown'}; ` +
            `database=${analysis.stack.database ?? 'none'}; ` +
            `styling=${analysis.stack.styling ?? 'none'}`,
    );
    // The `languages=` fact above used to stand unqualified, and "extend it, do
    // NOT rebuild it" + "integrate with the existing code" reads as licence to
    // write in whatever language it names. An import of a JavaScript MERN repo
    // therefore came back with a JavaScript backend. State the carve-out where
    // the fact is stated: conventions yes, language no. The full rule reaches
    // the agent as TS_ONLY_SERVER_RULE (see sandbox/ts-only-gate.ts) — this is
    // the one line that stops the sentence above being read the other way.
    if (typescriptOnly) {
        lines.push(
            'LANGUAGE: match this stack\'s conventions but NOT its language — every NEW file you ' +
                'create is TypeScript (.ts), and every new SERVER-side file especially, whatever the ' +
                'languages above say. Files that already exist stay in the language they are written in.',
        );
    } else {
        lines.push(
            'LANGUAGE: this repository is the user\'s own. Write in the languages and follow the ' +
                'conventions it already uses — its formatting, its import style, its directory layout. ' +
                'Do not introduce a new language, framework, build tool or package manager.',
        );
    }

    if (analysis.present.routes.length > 0) {
        lines.push('\n## Existing API routes (integrate with these — do not duplicate)');
        for (const r of analysis.present.routes) {
            lines.push(`- ${r.method} ${r.path}${r.handler_ref ? ` → ${r.handler_ref}` : ''}`);
        }
    }
    if (analysis.present.client_calls.length > 0) {
        lines.push('\n## Existing client API calls (the frontend already calls these — implement them)');
        for (const c of analysis.present.client_calls) {
            lines.push(`- ${c.method} ${c.path}${c.source_ref ? ` ← ${c.source_ref}` : ''}`);
        }
    }
    if (analysis.present.db_schema.length > 0) {
        lines.push('\n## Existing DB tables');
        for (const t of analysis.present.db_schema) {
            lines.push(`- ${t.table}(${t.columns.join(', ')})`);
        }
    }
    if (analysis.present.auth) {
        lines.push(
            `\n## Auth: ${analysis.present.auth.scheme}` +
                `${analysis.present.auth.ref ? ` (${analysis.present.auth.ref})` : ''}`,
        );
    }
    if (analysis.present.modules.length > 0) {
        lines.push(`\n## Feature modules: ${analysis.present.modules.join(', ')}`);
    }

    // B-M2-07 — runtime augmentation: when the existing app was actually RUN
    // during analysis (not just read), tell the agent so it integrates against a
    // CONFIRMED-live backend rather than static guesses.
    if (analysis.runtime.ran && analysis.runtime.health.length > 0) {
        lines.push('\n## Runtime-verified (the existing app was RUN during analysis, not just read)');
        for (const h of analysis.runtime.health) {
            const code = h.http_status !== null ? ` (HTTP ${h.http_status})` : '';
            const at = h.url ? ` at ${h.url}` : '';
            lines.push(`- ${h.service}: ${h.status}${code}${at}`);
        }
        lines.push(
            'The stack and routes above are confirmed against a RUNNING instance — ' +
                'wire the new frontend to these REAL endpoints with confidence.',
        );
    }

    return lines.join('\n');
}

/** Build the `existing_code_context` string from the analysis + confirmed spec. */
export function buildExistingCodeContext(analysis: AnalysisResult, spec: ConfirmedSpec): string {
    const lines: string[] = [buildExistingCodeSummary(analysis)];

    lines.push('\n# What to build (the MISSING half only)');
    lines.push(`Gap: ${spec.gap_target.kind} — ${spec.gap_target.summary}`);
    if (spec.module_spec) lines.push(`Module: ${spec.module_spec}`);

    // Train #27 — admin_panel used to be scaffolded (web-crud-db, greenfield
    // Next.js+Drizzle+Neon) OVER the cloned repo's root by the pipeline before
    // the agent ever saw this prompt, which contradicted "extend it, do NOT
    // rebuild it" above by construction. The pipeline no longer stages anything
    // at an extend workspace's root, so this is now the ONLY instruction the
    // model gets for how to build the panel — state it explicitly rather than
    // relying on the general framing above.
    if (spec.gap_target.kind === 'admin_panel') {
        lines.push('\n## Admin panel constraints');
        lines.push(
            'Mount the panel INSIDE this existing app (e.g. at /admin) using its OWN framework, ' +
                'routing, and existing auth. Do NOT scaffold a new app, a new framework, or a new ' +
                'ORM/database at the workspace root — edit and add files within the existing project ' +
                'layout only.',
        );
        const db = analysis.stack.database;
        if (db && db !== 'postgresql') {
            lines.push(
                `This app's existing database is ${db}. Read and write the SAME ${db} connection ` +
                    'the app already uses for the panel\'s data — do not add a parallel Postgres/Drizzle ' +
                    'database for it.',
            );
        } else if (!db) {
            lines.push(
                'No existing database was detected. Confirm how the app already persists data before ' +
                    'assuming a new database is needed.',
            );
        }
    }

    const slots = Object.entries(spec.resolved_slots);
    if (slots.length > 0) {
        lines.push('\n## Confirmed requirements');
        for (const [slot, val] of slots) {
            lines.push(`- ${slot.replace(/_/g, ' ')}: ${formatSlotValue(val)}`);
        }
    }
    if (spec.summary.will_build.length > 0) {
        lines.push('\n## Will build');
        for (const w of spec.summary.will_build) lines.push(`- ${w}`);
    }
    if (spec.summary.will_modify.length > 0) {
        lines.push('\n## Integrate with the existing code (edit at seams, do not rewrite)');
        for (const w of spec.summary.will_modify) lines.push(`- ${w}`);
    }

    return lines.join('\n');
}
