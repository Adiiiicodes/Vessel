// Phase 2 seams (09-phase2-design.md section 7): the per-instance bundle the session layer talks to. One `Phase2` per
// directory instance (it lives in InstanceState and dies with it), so rigs in one process never share hooks or stashes.
import { newEventId, newMessageId, newPartId } from '../ids/index.js';
import type { EventType } from '../events/index.js';
import type { PreparedRequest } from '../llm/request.js';
import type { StepInput } from '../llm/stream.js';
import type { SessionOps } from '../session/ops.js';
import type { MessageWithParts, UserMessage } from '../store/index.js';
import type { ToolDefinition } from '../tools/types.js';
import { installBuiltins, type Installer, type Log } from './builtin/index.js';
import type { Routing } from '../routing/index.js';
import type { Roster } from '../subagent/roster.js';
import { resolveFeatures, type Features } from './features.js';
import { HookRegistry, type HookContext } from './hooks.js';
import { collectProvidedTools, type ToolProvider, type ToolProviderDeps } from './tool-providers.js';

export * from './features.js';
export * from './hooks.js';
export type { Installer, Log } from './builtin/index.js';
export type { ToolProvider, ToolProviderDeps } from './tool-providers.js';

/** The last request the loop handed to a main step, after `requestPrepare` (for the compaction fork, B1-B). References, not copies. */
export interface StashedRequest {
  input: Omit<StepInput, 'signal' | 'fetch'>;
  /** system + history as `prepareRequest` built them, with the merged provider options; set when the step reached the provider */
  prepared?: PreparedRequest;
  at: number;
}

export interface ContextBase {
  sessionID: string;
  agent: string;
  model: { providerID: string; modelID: string; variant?: string | undefined };
  signal: AbortSignal;
  step?: number;
}

export class Phase2 {
  readonly hooks: HookRegistry;
  /** last main-step request per session; filled only when `compaction.fork` is on */
  readonly stash = new Map<string, StashedRequest>();
  /** the loop's step counter per session, for hook contexts built outside the loop (compaction) */
  readonly steps = new Map<string, number>();
  /** next `astra.step.telemetry` record index per counter key (session id; `<id>:title` for title calls) */
  readonly telemetryCounters = new Map<string, number>();
  /** B2-R: present only with `routing.enabled` (set by `builtin/routing.ts`) */
  routing?: Routing;
  /** P3-D1: present only with `agents.roster` (set by `builtin/roster.ts`) */
  roster?: Roster;
  /** Phase 3 seam: tools a flagged builtin adds. Filled by installers, read once by `providedTools` when the registry is built */
  readonly toolProviders: ToolProvider[] = [];

  constructor(
    readonly features: Features,
    readonly log: Log,
    extra?: Installer,
  ) {
    this.hooks = new HookRegistry(log);
    installBuiltins(this);
    extra?.(this.hooks, features, log, this);
  }

  /** The extra tools for this instance's `ToolRegistry`, sorted by id; empty with every flag off. */
  providedTools(deps: ToolProviderDeps): ToolDefinition[] {
    return collectProvidedTools(this.toolProviders, deps, this.log);
  }

  get stashing(): boolean {
    return this.features.compaction.fork;
  }

  context(ops: SessionOps, base: ContextBase): HookContext {
    const { sessionID } = base;
    const budget = this.features.raw['budget'];
    const limits = typeof budget === 'object' && budget !== null ? (budget as { softUsd?: unknown; hardUsd?: unknown }) : undefined;
    const ctx: HookContext = {
      sessionID,
      agent: base.agent,
      model: { providerID: base.model.providerID, modelID: base.model.modelID },
      step: base.step ?? this.steps.get(sessionID) ?? 0,
      signal: base.signal,
      features: this.features,
      store: ops.store,
      messages: (): readonly MessageWithParts[] => ops.store.listMessages(sessionID),
      append: (text, meta) => {
        const user: UserMessage = {
          id: newMessageId(),
          role: 'user',
          sessionID,
          time: { created: Date.now() },
          agent: base.agent,
          model: { providerID: base.model.providerID, modelID: base.model.modelID, ...(base.model.variant === undefined ? {} : { variant: base.model.variant }) },
        };
        ops.updateMessage(user);
        const now = Date.now();
        ops.updatePart({
          id: newPartId(),
          messageID: user.id,
          sessionID,
          type: 'text',
          synthetic: true,
          ...(meta ? { metadata: { astra_hook: meta.kind } } : {}),
          text,
          time: { start: now, end: now },
        });
      },
      emit: (type, properties) => {
        ops.bus.emit({ id: newEventId(), type: type as EventType, properties: properties as never, location: { directory: ops.directory } });
      },
    };
    if (limits && (typeof limits.softUsd === 'number' || typeof limits.hardUsd === 'number')) {
      const spentUsd = ops.store.listMessages(sessionID).reduce((sum, m) => sum + (m.info.role === 'assistant' ? m.info.cost : 0), 0);
      ctx.budget = {
        spentUsd,
        ...(typeof limits.softUsd === 'number' ? { softUsd: limits.softUsd } : {}),
        ...(typeof limits.hardUsd === 'number' ? { hardUsd: limits.hardUsd } : {}),
      };
    }
    return ctx;
  }
}

/** Flags from `config.experimental.astra` and env `ASTRA_FEATURES`, hooks from the builtin modules (and `extra`, the test seam). */
export function createPhase2(input: { experimental?: unknown; envValue?: string | undefined; log: Log; extra?: Installer }): Phase2 {
  const features = resolveFeatures({
    experimental: input.experimental,
    envValue: input.envValue,
    onIgnored: (path) => input.log('warn', 'ignored ASTRA_FEATURES entry', { path }),
  });
  return new Phase2(features, input.log, input.extra);
}
