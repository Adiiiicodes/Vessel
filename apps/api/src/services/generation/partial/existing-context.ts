// Serialize the analysed existing repo + the frozen spec into the text block
// Anton receives as `existing_code_context` for an extend build (B-M1-25). The
// cloned source already lives in /app for the agent to read; this is the
// structured summary that primes the planner/agents to build ONLY the missing
// half and integrate with what is present.

import type { AnalysisResult, ConfirmedSpec, SlotValue } from '../types/partial-gen.types.js';

function formatSlotValue(v: SlotValue | null): string {
    if (v === null) return 'none';
    if (typeof v === 'boolean') return v ? 'yes' : 'no';
    if (Array.isArray(v)) return v.length > 0 ? v.join(', ') : 'none';
    return v;
}

/** Build the `existing_code_context` string from the analysis + confirmed spec. */
export function buildExistingCodeContext(analysis: AnalysisResult, spec: ConfirmedSpec): string {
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
    lines.push(
        'LANGUAGE: match this stack\'s conventions but NOT its language — every NEW file you ' +
            'create is TypeScript (.ts), and every new SERVER-side file especially, whatever the ' +
            'languages above say. Files that already exist stay in the language they are written in.',
    );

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
