// A TRUE fork of the parent session (docs/astra-rebuild/24 D3): the child keeps the parent's agent, model, variant and options, gets a verbatim
// copy of its frozen prefix row and of every stored message, and ONE appended assignment message. Its first request is therefore the parent's
// last request plus the parent's final output plus the assignment, which is exactly the shape the provider's prefix cache hits (E5: 98.9%).
//
// The copy writes the store directly, never through SessionOps: ops would publish a `message.part.updated` per copied step-finish and the
// host meters child spend from those events, so every copied step would be billed again. Copied assistant messages and step-finish parts have
// their cost zeroed (a session's cost is the sum of its stored costs); their tokens stay, the overflow check reads them.
import { randomBytes } from 'node:crypto';
import { newMessageId, newPartId } from '../ids/index.js';
import type { SessionOps } from '../session/ops.js';
import type { MessageWithParts, PermissionRule, SessionInfo, UserMessage } from '../store/index.js';
import type { WorkPlan } from '../workplan/schema.js';
import { assignmentText } from './assignment.js';
import { FORK_ASSIGNMENT_META, workerRules, workerWritable } from './worker.js';

export interface ForkBudget {
  maxSteps: number;
  maxOutputTokens: number;
  timeoutMs: number;
}

export interface ForkChild {
  sessionID: string;
  unitIds: string[];
  assignmentMessageID: string;
  budget: ForkBudget;
}

export class ForkError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ForkError';
  }
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Every id reference remapped, ids minted in message order so the copy sorts like the original. */
export function copyHistory(ops: SessionOps, messages: readonly MessageWithParts[], childID: string): Map<string, string> {
  const ids = new Map<string, string>();
  for (const m of messages) ids.set(m.info.id, newMessageId());
  const mapId = (id: string): string => ids.get(id) ?? id;
  for (const m of messages) {
    const info = clone(m.info);
    info.id = mapId(info.id);
    info.sessionID = childID;
    if (info.role === 'assistant') {
      info.parentID = mapId(info.parentID);
      info.cost = 0;
    }
    ops.store.upsertMessage(info);
    for (const original of m.parts) {
      const part = clone(original);
      part.id = newPartId();
      part.messageID = info.id;
      part.sessionID = childID;
      if (part.type === 'step-finish') part.cost = 0;
      if (part.type === 'compaction' && part.tail_start_id) part.tail_start_id = mapId(part.tail_start_id);
      if (part.type === 'tool' && part.state.status === 'completed' && part.state.attachments) {
        for (const a of part.state.attachments) {
          a.id = newPartId();
          a.messageID = info.id;
          a.sessionID = childID;
        }
      }
      ops.store.upsertPart(part);
    }
  }
  return ids;
}

/** The parent is at a clean point: its last assistant message finished and left no tool call open. */
export function assertCleanPoint(messages: readonly MessageWithParts[]): void {
  const last = [...messages].reverse().find((m) => m.info.role === 'assistant');
  if (!last) throw new ForkError(409, 'parent_not_ready', 'The parent session has no assistant step yet: build the foundation first.');
  if (last.info.role === 'assistant' && (!last.info.time.completed || last.info.error)) {
    throw new ForkError(409, 'parent_not_ready', 'The parent session\'s last step did not finish cleanly.');
  }
  if (last.parts.some((p) => p.type === 'tool' && (p.state.status === 'pending' || p.state.status === 'running'))) {
    throw new ForkError(409, 'parent_not_ready', 'The parent session still has a tool call in flight.');
  }
}

export interface CreateForkInput {
  ops: SessionOps;
  parent: SessionInfo;
  plan: WorkPlan;
  groups: string[][];
  budgets: ForkBudget[];
  worktree: string;
  snapshotDir: string;
  now: number;
}

export function createForks(input: CreateForkInput): { forkId: string; children: ForkChild[] } {
  const { ops, parent, plan } = input;
  const row = ops.store.getPrefix(parent.id);
  if (!row) throw new ForkError(409, 'parent_not_ready', 'The parent session has no frozen prefix: it has not run a build-class step yet.');
  const messages = ops.store.listMessages(parent.id);
  assertCleanPoint(messages);
  const lastUser = [...messages].reverse().find((m) => m.info.role === 'user')?.info as UserMessage | undefined;
  if (!lastUser) throw new ForkError(409, 'parent_not_ready', 'The parent session has no user message.');

  const forkId = `fk_${input.now.toString(36)}${randomBytes(3).toString('hex')}`;
  const byId = new Map(plan.units.map((u) => [u.id, u]));
  const children: ForkChild[] = [];

  input.groups.forEach((unitIds, index) => {
    const units = unitIds.map((id) => byId.get(id) as NonNullable<ReturnType<typeof byId.get>>);
    const writable = workerWritable(unitIds, units.flatMap((u) => u.owns));
    const permission: PermissionRule[] = [...(parent.permission ?? []), ...workerRules({ directory: parent.directory, worktree: input.worktree, writable })];
    const child = ops.store.createSession({
      directory: parent.directory,
      parentID: parent.id,
      title: `Worker ${unitIds.join(', ')} (fork)`,
      ...(parent.agent === undefined ? {} : { agent: parent.agent }),
      ...(parent.model === undefined ? {} : { model: parent.model }),
      permission,
      metadata: { role: 'worker', forkId, unitIds, budget: input.budgets[index] as unknown as Record<string, unknown> },
    });

    const ids = copyHistory(ops, messages, child.id);
    ops.store.setPrefix({ ...row, sessionID: child.id, anchor: ids.get(row.anchor) ?? row.anchor });

    // the assignment goes last, with the per-turn fields of the parent's newest user message: the loop reads `tools`, `system` and `format` from it
    const assignmentMessageID = newMessageId();
    const info: UserMessage = {
      id: assignmentMessageID,
      role: 'user',
      sessionID: child.id,
      time: { created: Date.now() },
      agent: lastUser.agent,
      model: clone(lastUser.model),
      ...(lastUser.tools === undefined ? {} : { tools: clone(lastUser.tools) }),
      ...(lastUser.system === undefined ? {} : { system: lastUser.system }),
      ...(lastUser.format === undefined ? {} : { format: clone(lastUser.format) }),
    };
    ops.store.upsertMessage(info);
    const now = Date.now();
    ops.store.upsertPart({
      id: newPartId(),
      messageID: assignmentMessageID,
      sessionID: child.id,
      type: 'text',
      text: assignmentText(plan, units),
      time: { start: now, end: now },
      metadata: { [FORK_ASSIGNMENT_META]: forkId },
    });
    ops.store.patchSession(child.id, { metadata: { ...(child.metadata ?? {}), assignmentMessageID } });
    // `session.created` with `parentID` is what the host adopts a child by; it goes out only when the child is complete
    ops.bus.publish(parent.directory, 'session.created', { sessionID: child.id, info: ops.store.requireSession(child.id) });
    children.push({ sessionID: child.id, unitIds, assignmentMessageID, budget: input.budgets[index] as ForkBudget });
  });
  return { forkId, children };
}
