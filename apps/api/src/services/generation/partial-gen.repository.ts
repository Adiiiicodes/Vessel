// Partial-generation repository — all database access for partial_gen_sessions.
//
// Uses pg Pool with parameterized queries. Row shapes live in
// types/partial-gen.types.ts; this layer only deals with the internal
// `PartialGenSessionRow` type — DTO translation happens in partial-gen.service.ts.

import type { Pool } from 'pg';
import type {
    PartialGenSessionRow,
    PartialGenStatus,
    AnalysisResult,
    UnderstandingOverrides,
    GapTarget,
    Question,
    Answer,
    ConfirmedSpec,
    Delivery,
    SessionError,
    SpecSummary,
    SessionMode,
} from './types/partial-gen.types.js';
import type { ConversionSpec } from '../conversion/index.js';

/**
 * Allowed status transitions (from → permitted next states). The from-state
 * guard in {@link PartialGenRepository.updateStatus} enforces this optimistically
 * in SQL. Terminal states (`delivered`, `cancelled`) have no outgoing edges.
 * `cancelled` is reachable from every non-terminal state; the failure states are
 * retryable back into their owning phase.
 */
export const PARTIAL_GEN_STATUS_TRANSITIONS: Record<
    PartialGenStatus,
    PartialGenStatus[]
> = {
    created: ['analyzing', 'cancelled'],
    analyzing: ['analyzed', 'analysis_failed', 'cancelled'],
    // 'scope_confirmed' edge is convert-only (convert-confirm jumps straight from
    // analyzed, skipping the extend Q&A). Extend never uses it (it goes via
    // understanding_confirmed -> interviewing -> scope_confirmed).
    analyzed: ['understanding_confirmed', 'analyzing', 'scope_confirmed', 'cancelled'],
    understanding_confirmed: ['interviewing', 'cancelled'],
    interviewing: ['interviewing', 'scope_confirmed', 'understanding_confirmed', 'cancelled'],
    scope_confirmed: ['generating', 'interviewing', 'cancelled'],
    generating: ['generated', 'generation_failed', 'cancelled'],
    generated: ['delivering', 'generating', 'cancelled'],
    delivering: ['delivered', 'delivery_failed', 'cancelled'],
    delivered: [],
    analysis_failed: ['analyzing', 'cancelled'],
    generation_failed: ['generating', 'cancelled'],
    delivery_failed: ['delivering', 'cancelled'],
    cancelled: [],
};

/** The set of from-states that may legally transition INTO `target`. */
export function allowedFromStates(target: PartialGenStatus): PartialGenStatus[] {
    return (Object.keys(PARTIAL_GEN_STATUS_TRANSITIONS) as PartialGenStatus[]).filter(
        (from) => PARTIAL_GEN_STATUS_TRANSITIONS[from].includes(target),
    );
}

/** JSONB columns set progressively as a session advances (see context.md §10). */
type JsonbColumn =
    | 'analysis_result'
    | 'understanding_overrides'
    | 'gap_target'
    | 'questions'
    | 'answers'
    | 'confirmed_spec'
    | 'conversion_spec'
    | 'delivery'
    | 'error';

export class PartialGenRepository {
    constructor(private readonly db: Pool) {}

    // ─── Write ────────────────────────────────────────────────────────────────

    async createSession(args: {
        userId: string;
        projectId: string;
        sourceRepoFullName: string;
        sourceBranch: string;
        /** Session mode; defaults to 'extend' (the DB column default) when omitted. */
        mode?: SessionMode;
        /** Convert mode: optional extra user intent. */
        userPrompt?: string | null;
    }): Promise<PartialGenSessionRow> {
        const { rows } = await this.db.query<PartialGenSessionRow>(
            `INSERT INTO partial_gen_sessions
               (user_id, project_id, source_repo_full_name, source_branch, mode, user_prompt)
             VALUES ($1, $2, $3, $4, $5, $6)
             RETURNING *`,
            [
                args.userId,
                args.projectId,
                args.sourceRepoFullName,
                args.sourceBranch,
                args.mode ?? 'extend',
                args.userPrompt ?? null,
            ],
        );
        const row = rows[0];
        if (!row) {
            throw new Error('createSession: INSERT ... RETURNING returned no row');
        }
        return row;
    }

    /**
     * Optimistic, state-machine-guarded status transition. Updates only when the
     * row's current status legitimately precedes `toStatus` (see
     * {@link PARTIAL_GEN_STATUS_TRANSITIONS}). Returns the updated row, or `null`
     * when the row is missing / not owned by `userId` / the transition is illegal.
     * Callers needing to distinguish those cases re-read via {@link getByIdForUser}.
     */
    async updateStatus(
        id: string,
        userId: string,
        toStatus: PartialGenStatus,
    ): Promise<PartialGenSessionRow | null> {
        const froms = allowedFromStates(toStatus);
        if (froms.length === 0) {
            // Nothing may transition into a terminal target.
            return null;
        }
        const { rows } = await this.db.query<PartialGenSessionRow>(
            `UPDATE partial_gen_sessions
                SET status = $1
              WHERE id = $2 AND user_id = $3 AND status = ANY($4::text[])
              RETURNING *`,
            [toStatus, id, userId, froms],
        );
        return rows[0] ?? null;
    }

    async setBaseCommitSha(id: string, userId: string, sha: string): Promise<void> {
        await this.db.query(
            `UPDATE partial_gen_sessions SET base_commit_sha = $1
              WHERE id = $2 AND user_id = $3`,
            [sha, id, userId],
        );
    }

    async setGenerationId(id: string, userId: string, generationId: string): Promise<void> {
        await this.db.query(
            `UPDATE partial_gen_sessions SET generation_id = $1
              WHERE id = $2 AND user_id = $3`,
            [generationId, id, userId],
        );
    }

    async setAnalysisResult(id: string, userId: string, value: AnalysisResult): Promise<void> {
        await this.setJsonb('analysis_result', id, userId, value);
    }

    async setUnderstandingOverrides(
        id: string,
        userId: string,
        value: UnderstandingOverrides,
    ): Promise<void> {
        await this.setJsonb('understanding_overrides', id, userId, value);
    }

    async setGapTarget(id: string, userId: string, value: GapTarget): Promise<void> {
        await this.setJsonb('gap_target', id, userId, value);
    }

    async setQuestions(id: string, userId: string, value: Question[]): Promise<void> {
        await this.setJsonb('questions', id, userId, value);
    }

    /**
     * Persist (or clear) the converged spec summary. Written alongside
     * setQuestions(sessionId, userId, []) at the moment the interview
     * converges; cleared (null) when the interview reopens for another round
     * so a stale summary can't outlive its convergence (BACKEND.md entry 17).
     * Passes a real SQL NULL through (not a JSON 'null' literal) when clearing.
     */
    async setConvergedSummary(id: string, userId: string, value: SpecSummary | null): Promise<void> {
        const params: unknown[] = [value === null ? null : JSON.stringify(value), id, userId];
        await this.db.query(
            `UPDATE partial_gen_sessions SET converged_spec_summary = $1::jsonb
              WHERE id = $2 AND user_id = $3`,
            params,
        );
    }

    async setAnswers(id: string, userId: string, value: Answer[]): Promise<void> {
        await this.setJsonb('answers', id, userId, value);
    }

    async setConfirmedSpec(id: string, userId: string, value: ConfirmedSpec): Promise<void> {
        await this.setJsonb('confirmed_spec', id, userId, value);
    }

    /** Convert mode: persist the derived ConversionSpec (set at analyze). */
    async setConversionSpec(id: string, userId: string, value: ConversionSpec): Promise<void> {
        await this.setJsonb('conversion_spec', id, userId, value);
    }

    /**
     * Atomically freeze the spec: set confirmed_spec AND advance status to
     * scope_confirmed in ONE guarded UPDATE, so a spec is never persisted without
     * the matching transition (and vice versa). `fromStates` are the statuses
     * legally allowed to confirm (interviewing for a fresh confirm; also
     * scope_confirmed for an idempotent re-confirm). Returns the updated row, or
     * null when the row is missing / not owned / no longer in an allowed state
     * (a concurrent change between the caller's read and this write).
     */
    async freezeConfirmedSpec(
        id: string,
        userId: string,
        value: ConfirmedSpec,
        fromStates: PartialGenStatus[],
    ): Promise<PartialGenSessionRow | null> {
        const { rows } = await this.db.query<PartialGenSessionRow>(
            `UPDATE partial_gen_sessions
                SET status = 'scope_confirmed', confirmed_spec = $1::jsonb
              WHERE id = $2 AND user_id = $3 AND status = ANY($4::text[])
              RETURNING *`,
            [JSON.stringify(value), id, userId, fromStates],
        );
        return rows[0] ?? null;
    }

    async setDelivery(id: string, userId: string, value: Delivery): Promise<void> {
        await this.setJsonb('delivery', id, userId, value);
    }

    async setError(id: string, userId: string, value: SessionError): Promise<void> {
        await this.setJsonb('error', id, userId, value);
    }

    // ─── Read ─────────────────────────────────────────────────────────────────

    async getByIdForUser(
        id: string,
        userId: string,
    ): Promise<PartialGenSessionRow | null> {
        const { rows } = await this.db.query<PartialGenSessionRow>(
            `SELECT * FROM partial_gen_sessions WHERE id = $1 AND user_id = $2`,
            [id, userId],
        );
        return rows[0] ?? null;
    }

    // ─── Internal ─────────────────────────────────────────────────────────────

    /**
     * Owner-scoped JSONB column write. `column` is a compile-time literal union
     * (never user input), so the interpolation is injection-safe — same dynamic-
     * column pattern as project.repository.ts::updateOnTermination.
     */
    private async setJsonb(
        column: JsonbColumn,
        id: string,
        userId: string,
        value: unknown,
    ): Promise<void> {
        await this.db.query(
            `UPDATE partial_gen_sessions SET ${column} = $1::jsonb
              WHERE id = $2 AND user_id = $3`,
            [JSON.stringify(value), id, userId],
        );
    }
}
