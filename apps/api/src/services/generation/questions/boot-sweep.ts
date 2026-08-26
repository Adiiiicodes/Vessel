// On-boot sweep of expired Astra clarifying-question sets — CONTRACT.md:
// "Deadline enforced by: in-process timeout, an on-boot sweep of expired
// pending sets, and lazy resolution at read time (whichever fires first
// wins; resolution is idempotent)."
//
// Covers the case a plain in-process timeout can't: a process restart (deploy,
// crash) while a pre-build gate's wait loop was still blocked. The original
// HTTP/SSE connection is gone either way (nothing left to write a live frame
// to), but the durable `question_resolved` event still needs to land so the
// project's history/timeline is complete and a future read of the question
// set sees a resolved state rather than a permanently-pending one.

import type { Redis } from 'ioredis';
import { QuestionsStore, type QuestionsStoreLog } from './questions.store.js';
import { GenerationEventStore } from '../utils/generation-event-store.js';
import { DURABLE_EVENT_RESOLVED, WIRE_EVENT_RESOLVED, recommendedAnswers } from './questions.types.js';
import type { AstraQuestionResolvedPayload } from './questions.types.js';

export interface BootSweepDeps {
  redis: Redis;
  eventStore: Pick<GenerationEventStore, 'record'>;
  log?: QuestionsStoreLog;
}

export interface BootSweepResult {
  candidates: number;
  swept: number;
}

/** Run once at server startup. Never throws — a sweep failure must not block boot. */
export async function sweepExpiredQuestionSets(deps: BootSweepDeps): Promise<BootSweepResult> {
  const store = new QuestionsStore(deps.redis, deps.log);
  let candidates: string[] = [];
  try {
    candidates = await store.expiredCandidates();
  } catch (err) {
    deps.log?.warn({ err }, 'astra_questions_boot_sweep_scan_failed');
    return { candidates: 0, swept: 0 };
  }

  let swept = 0;
  for (const questionSetId of candidates) {
    try {
      const pending = await store.get(questionSetId);
      if (!pending) {
        await store.forgetIndexEntry(questionSetId);
        continue;
      }
      const timeoutResolution: AstraQuestionResolvedPayload = {
        questionSetId,
        source: 'timeout',
        answers: recommendedAnswers(pending.questions),
      };
      const { resolution } = await store.resolve(questionSetId, timeoutResolution, pending.deadlineAt);
      if (await store.claimPersist(questionSetId, pending.deadlineAt)) {
        const record = `event: ${WIRE_EVENT_RESOLVED}\ndata: ${JSON.stringify(resolution)}\n\n`;
        deps.eventStore.record(pending.projectId, DURABLE_EVENT_RESOLVED, record);
        swept += 1;
      }
      await store.forgetIndexEntry(questionSetId);
    } catch (err) {
      deps.log?.warn({ err, questionSetId }, 'astra_questions_boot_sweep_item_failed');
    }
  }
  if (candidates.length > 0) {
    deps.log?.warn({ candidates: candidates.length, swept }, 'astra_questions_boot_sweep_done');
  }
  return { candidates: candidates.length, swept };
}
