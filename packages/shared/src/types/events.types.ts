// Kafka event type contracts shared between producers and consumers
// e.g., CodeGeneratedEvent, TokensUsedEvent

import type { UserId, ProjectId, GenerationId, Cents } from './branded.types.js';

/** One LLM API call's full detail, captured at Anton's FailoverRouter chokepoint. */
export interface LlmCall {
  ts?: string | null;
  agent?: string | null;
  provider?: string | null;
  model: string;
  input_tokens?: number;
  cached_input_tokens?: number;
  cache_creation_tokens?: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  /** Decimal string (sub-cent precision), e.g. "0.0123". */
  cost_usd: string;
  latency_ms?: number | null;
  finish_reason?: string | null;
  is_fallback?: boolean;
  project_id?: string | null;
  generation_id?: string | null;
}

export interface CodeGeneratedEvent {
  projectId: ProjectId;
  userId: UserId;
  generationId: GenerationId;
  timestamp: number;
  isRefinement: boolean;
  stats: {
    totalTokens: number;
    totalCost: Cents;
    durationMs: number;
    agentCount: number;
    /** Number of LLM API calls in this generation (present when llmUsage is). */
    numLlmCalls?: number;
  };

  // ── Per-call LLM usage ledger ────────────────────────────────────────────────
  // Full token + cost detail for every OpenRouter/direct LLM call made by every
  // agent in this generation. Produced by Anton's usage accumulator; persisted by
  // core-services into llm_call_events for a queryable per-call dashboard. The
  // inline `calls` array is capped (the full, untruncated ledger lives in the
  // durable .usage.json object at `ledgerKey`). Absent on legacy events / paths
  // that don't thread the accumulator.
  llmUsage?: {
    numLlmCalls: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    /** Decimal string (sub-cent precision), e.g. "0.0123". */
    costUsd: string;
    byModel?: Record<
      string,
      {
        calls: number;
        prompt_tokens: number;
        completion_tokens: number;
        total_tokens: number;
        cost_usd: string;
      }
    >;
    /** Object-storage key of the full .usage.json ledger. */
    ledgerKey?: string | null;
    calls?: LlmCall[];
    callsTruncated?: boolean;
  };

  // ── Source identifier ────────────────────────────────────────────────────────
  // Identifies which generation service produced the code.
  //   'anton' — web app generator (default; SSH-based container pipeline)
  //   'dax'   — mobile app generator (DAX manages its own container workspace;
  //             CoreService skips SSH/git/npm steps and records the project)
  // Absent for legacy events from before this field was added (treated as 'anton').
  source?: 'anton' | 'dax';

  // ── DAX-only: preview URL ────────────────────────────────────────────────────
  // When source='dax', DAX provides the Expo Metro preview URL it already started.
  // CoreService records this in the deployments table and emits it in container.ready.
  // Absent for 'anton' events (CoreService starts the dev server itself).
  previewUrl?: string;

  // Optional: bucketed tech stack derived by Anton from blueprint.tech_stack.
  // Pipeline service uses this to pick the dev-server command; absent for
  // older runs and refinement events that pre-date this field.
  // 'nextjs' on backend signals fullstack mode: Next.js handles /api routes
  // inside its own dev server, so pipeline starts no separate backend
  // process and routes everything (incl. /api/*) to the frontend port.
  techStack?: {
    frontend: 'html' | 'framework';
    backend: 'javascript' | 'typescript' | 'python' | 'nextjs' | 'none';
  };
}

export interface TokensUsedEvent {
  projectId: ProjectId;
  userId: UserId;
  generationId: GenerationId;
  agent: string;
  inputTokens: number;
  outputTokens: number;
  cost: Cents;
  timestamp: number;
}
