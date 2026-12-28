import { newPermissionId } from '../ids/index.js';
import {
  PermissionCorrectedError,
  PermissionDeniedError,
  PermissionNotFoundError,
  PermissionRejectedError,
} from './errors.js';
import { evaluate, type PermissionRule, type PermissionRuleset } from './rules.js';
import { wildcardMatch } from './wildcard.js';

export type PermissionReply = 'once' | 'always' | 'reject';

/** What `permission.asked` carries. */
export interface PermissionRequest {
  id: string;
  sessionID: string;
  permission: string;
  patterns: string[];
  metadata: Record<string, unknown>;
  always: string[];
  tool?: { messageID: string; callID: string } | undefined;
}

export interface PermissionAskInput {
  id?: string;
  sessionID: string;
  permission: string;
  patterns: string[];
  metadata: Record<string, unknown>;
  always: string[];
  tool?: { messageID: string; callID: string } | undefined;
  /** agent rules merged with the session rules; evaluated before the in-memory `always` approvals */
  ruleset: PermissionRuleset;
  /**
   * Aborting drops a parked ask (no `permission.replied`, like the old harness losing the waiting fiber) and rejects
   * the call with an AbortError. Without it a parked ask outlives an aborted run.
   */
  signal?: AbortSignal | undefined;
}

export interface PermissionReplyInput {
  requestID: string;
  reply: PermissionReply;
  message?: string | undefined;
}

export interface PermissionHooks {
  /** publishes `permission.asked` */
  onAsked(request: PermissionRequest): void;
  /** publishes `permission.replied` */
  onReplied(event: { sessionID: string; requestID: string; reply: PermissionReply }): void;
  /** a parked ask was dropped because its run was aborted (the host-visible pending entry must go) */
  onCancelled?(request: PermissionRequest): void;
  newId?: () => string;
}

interface Pending {
  info: PermissionRequest;
  resolve(): void;
  reject(error: PermissionRejectedError | PermissionCorrectedError): void;
}

/**
 * Per-instance permission state: pending asks plus the in-memory `always` approvals.
 *
 * - `ask` resolves immediately when every pattern is allowed, fails with PermissionDeniedError when any pattern is
 *   denied, and otherwise parks forever until a reply (there is no timeout).
 * - `reject` fails the ask AND every other pending ask of the same session.
 * - `always` approvals live only here: restarting or disposing the instance forgets them.
 */
export class PermissionService {
  private readonly pending = new Map<string, Pending>();
  private readonly approved: PermissionRule[] = [];

  constructor(private readonly hooks: PermissionHooks) {}

  async ask(input: PermissionAskInput): Promise<void> {
    const { ruleset, signal, ...request } = input;
    let needsAsk = false;

    for (const pattern of request.patterns) {
      const rule = evaluate(request.permission, pattern, ruleset, this.approved);
      if (rule.action === 'deny') {
        throw new PermissionDeniedError(ruleset.filter((item) => wildcardMatch(request.permission, item.permission)));
      }
      if (rule.action === 'allow') continue;
      needsAsk = true;
    }
    if (!needsAsk) return;

    const id = request.id ?? (this.hooks.newId ?? newPermissionId)();
    const info: PermissionRequest = {
      id,
      sessionID: request.sessionID,
      permission: request.permission,
      patterns: request.patterns,
      metadata: request.metadata,
      always: request.always,
      tool: request.tool,
    };

    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    let onAbort: (() => void) | undefined;
    return new Promise<void>((resolve, reject) => {
      this.pending.set(id, { info, resolve, reject });
      onAbort = () => {
        if (!this.pending.delete(id)) return;
        reject(new DOMException('Aborted', 'AbortError'));
        this.hooks.onCancelled?.(info);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.hooks.onAsked(info);
    }).finally(() => {
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      this.pending.delete(id);
    });
  }

  reply(input: PermissionReplyInput): void {
    const existing = this.pending.get(input.requestID);
    if (!existing) throw new PermissionNotFoundError(input.requestID);

    this.pending.delete(input.requestID);
    this.hooks.onReplied({ sessionID: existing.info.sessionID, requestID: existing.info.id, reply: input.reply });

    if (input.reply === 'reject') {
      existing.reject(input.message ? new PermissionCorrectedError(input.message) : new PermissionRejectedError());
      for (const [id, item] of [...this.pending.entries()]) {
        if (item.info.sessionID !== existing.info.sessionID) continue;
        this.pending.delete(id);
        this.hooks.onReplied({ sessionID: item.info.sessionID, requestID: item.info.id, reply: 'reject' });
        item.reject(new PermissionRejectedError());
      }
      return;
    }

    existing.resolve();
    if (input.reply === 'once') return;

    for (const pattern of existing.info.always) {
      this.approved.push({ permission: existing.info.permission, pattern, action: 'allow' });
    }

    // Other pending asks of the session that the new approvals now cover are answered `always`.
    for (const [id, item] of [...this.pending.entries()]) {
      if (item.info.sessionID !== existing.info.sessionID) continue;
      const ok = item.info.patterns.every(
        (pattern) => evaluate(item.info.permission, pattern, this.approved).action === 'allow',
      );
      if (!ok) continue;
      this.pending.delete(id);
      this.hooks.onReplied({ sessionID: item.info.sessionID, requestID: item.info.id, reply: 'always' });
      item.resolve();
    }
  }

  list(): PermissionRequest[] {
    return Array.from(this.pending.values(), (item) => item.info);
  }

  /** Instance disposal: every pending ask fails as rejected, approvals are forgotten. */
  dispose(): void {
    for (const item of [...this.pending.values()]) item.reject(new PermissionRejectedError());
    this.pending.clear();
    this.approved.length = 0;
  }
}
