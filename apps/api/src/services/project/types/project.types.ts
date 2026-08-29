// Internal types for the project domain. DB row shapes only.

export type ProjectStatus = 'generating' | 'ready' | 'ready_with_warnings' | 'failed';
export type TerminationReason =
    | 'completed'
    // Generated successfully but the live web preview never became healthy (an
    // unhealable build/runtime error). Usable + refinable code; surfaced as
    // ready_with_warnings and NOT billed.
    | 'completed_no_preview'
    | 'aborted_by_user'
    | 'client_disconnect'
    | 'failed_engine'
    | 'failed_pipeline'
    // An internal engine/proxy time-limit fired (NOT a user abort): the warm
    // path's total-duration timeout (engine-http.client's timeoutCtl), the
    // legacy proxy's own stall watchdog, or Anton's `pipeline_timeout` event.
    // The project goes 'failed' (unless it's a refinement) and the run is
    // NOT billed — a stuck-then-killed generation must not charge the user.
    | 'timed_out'
    // A RESUME restored the project volume but the workspace has nothing that
    // can be booted (no dev-server strategy matched) or the dev server never
    // became ready. The classic producer is a partial/import run killed
    // mid-generation, which leaves a half-restructured tree behind: resume boots
    // nothing, yet every row still said 'ready', so the client sat on "Starting
    // your preview…" forever with no terminal state to stop on. This reason IS
    // that terminal state — the generation did not produce a runnable app.
    | 'workspace_not_bootable_generation_failed';
export type ContainerStatus =
    | 'provisioning'
    | 'running'
    | 'stopped'
    | 'resuming'
    | 'failed'
    | 'destroyed';
export type MessageRole = 'user' | 'assistant' | 'system';
/** Which generation engine owns the project (drives refine routing). */
export type ProjectEngine = 'web' | 'mobile' | 'both';
/** A project targets exactly one platform (D3). Supersedes `engine` post-cutover. */
export type ProjectPlatform = 'web' | 'mobile';

export interface ProjectRow {
    id: string;
    user_id: string;
    title: string;
    summary: string | null;
    engine: ProjectEngine;
    /** web (Next.js) or mobile (Expo). Null on legacy rows until backfilled (migration 034). */
    platform: ProjectPlatform | null;
    /**
     * Durable pointer into the per-project opencode session DB (in the vsl-ws-<id>
     * volume). Reused on refinement so the conversation + file context carry over
     * (D7). Null until the first Astra generation persists it.
     */
    astra_session_id: string | null;
    status: ProjectStatus;
    termination_reason: TerminationReason | null;
    is_starred: boolean;
    refinement_count: number;
    artifact_url: string | null;
    last_activity_at: Date;
    created_at: Date;
    updated_at: Date;
}

// listForUser's shape — a ProjectRow plus the LEFT JOINed container status
// (null when the project has no container row). See project.repository.ts.
export interface ProjectRowWithContainerStatus extends ProjectRow {
    container_status: ContainerStatus | null;
}

/**
 * An image the user sent with a message. REFERENCE ONLY — no URL is stored,
 * because object-storage URLs are presigned and expire; the id is exchanged for
 * a fresh one through an ownership-checked endpoint when the chat renders. See
 * migration 049.
 */
export interface MessageAttachment {
    id: string;
    content_type: string;
    bytes: number;
}

export interface ProjectMessageRow {
    id: string;
    /**
     * The conversation this message belongs to (0007). NOT NULL in the table —
     * a message with no thread has nowhere to be rendered — and resolved by the
     * INSERT itself rather than passed in, so no caller can forget it.
     */
    thread_id: string;
    workspace_id: string;
    role: MessageRole;
    content: string;
    stream_events: StreamEvent[];
    /** Null on every row written before migration 049, and on messages with no images. */
    attachments: MessageAttachment[] | null;
    run_id: string | null;
    created_at: Date;
}

export interface ProjectContainerRow {
    project_id: string;
    user_id: string | null;
    container_id: string;
    image_id: string | null;
    preview_port: number | null;
    host: string;
    username: string;
    status: ContainerStatus;
    last_started_at: Date | null;
    last_stopped_at: Date | null;
    created_at: Date;
    last_active_at: Date;
}

export type StreamEvent =
    | { type: 'file_write';  path: string;     ts: string }
    | { type: 'status';      value: string;    ts: string }
    | { type: 'error';       message: string;  ts: string }
    | { type: 'cost_update'; costUsd: number;  ts: string }
    // Astra clarifying questions (astra-questions/CONTRACT.md), persisted onto
    // project_messages.stream_events so a completed turn's chat history can
    // reconstruct the question card + resolution the same as the live feed.
    // `questions` reuses the canonical Question type so a field added to the
    // contract (e.g. the image-option fields) can never be silently narrowed
    // here and re-strip payloads one layer above project.dto.ts — see the
    // fast-json-stringify warning in project.dto.ts.
    | {
          type: 'question_asked';
          questionSetId: string;
          phase: 'pre_build' | 'mid_build';
          deadlineAt: string;
          questions: Array<import('../../generation/questions/questions.types.js').Question>;
          ts: string;
      }
    | {
          type: 'question_resolved';
          questionSetId: string;
          source: 'user' | 'recommended_button' | 'timeout';
          answers: Array<{ questionId: string; optionIds: string[] }>;
          ts: string;
      };
