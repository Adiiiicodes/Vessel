// POST /generate/questions/:questionSetId/answers — CONTRACT.md HTTP endpoint.
//
// Resolves a pending Astra clarifying-question set. Idempotent: the actual
// SET-NX race is owned by QuestionsStore.resolve — this route just validates
// the request, proposes a resolution, and reports whether it won or lost the
// race (409 already_resolved either way it lost, 200 accepted if it won).
//
// The route does NOT itself emit the `astra_question_resolved` SSE frame or
// the durable `question_resolved` event — the blocking pre-build-gate wait
// loop (or the boot sweep, for an orphaned set) does that once it notices the
// resolution, via QuestionsStore.claimPersist's exactly-once guard. This
// keeps a single writer for the live stream (this HTTP request has no SSE
// reply to write to) and avoids a duplicate durable row.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError } from '@vessel/shared';
import { ProjectsRepository } from '../../project/project.repository.js';
import { QuestionsStore } from '../questions/questions.store.js';
import { recommendedAnswers } from '../questions/questions.types.js';
import type { AnswerEntry, AnswersRequestBody, AstraQuestionResolvedPayload, PendingQuestionSet } from '../questions/questions.types.js';

interface Params {
  questionSetId: string;
}

function notFound(message: string): AppError {
  return new AppError(message, { code: 'NOT_FOUND', statusCode: 404 });
}

function validationError(message: string): AppError {
  return new AppError(message, { code: 'VALIDATION_FAILED', statusCode: 400 });
}

/** Validate the caller's answers against the pending set's actual questions/options. */
function parseUserAnswers(pending: PendingQuestionSet, raw: unknown): AnswerEntry[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw validationError('`answers` must be a non-empty array');
  }
  const byId = new Map(pending.questions.map((q) => [q.id, q]));
  const seen = new Set<string>();
  const answers: AnswerEntry[] = raw.map((entry) => {
    if (!entry || typeof entry !== 'object') throw validationError('Each answer must be an object');
    const { questionId, optionIds } = entry as { questionId?: unknown; optionIds?: unknown };
    if (typeof questionId !== 'string' || !byId.has(questionId)) {
      throw validationError(`Unknown questionId "${String(questionId)}"`);
    }
    if (!Array.isArray(optionIds) || optionIds.length === 0 || !optionIds.every((o) => typeof o === 'string')) {
      throw validationError(`"${questionId}" needs a non-empty optionIds array`);
    }
    const question = byId.get(questionId)!;
    const validOptionIds = new Set(question.options.map((o) => o.id));
    for (const optionId of optionIds as string[]) {
      if (!validOptionIds.has(optionId)) {
        throw validationError(`"${optionId}" is not a valid option for "${questionId}"`);
      }
    }
    seen.add(questionId);
    return { questionId, optionIds: optionIds as string[] };
  });
  if (seen.size !== pending.questions.length) {
    throw validationError('Every question in the set must be answered');
  }
  return answers;
}

export async function questionsRoutes(fastify: FastifyInstance): Promise<void> {
  const projectsRepo = new ProjectsRepository(fastify.db);
  const store = new QuestionsStore(fastify.redis, fastify.log);

  fastify.post<{ Params: Params; Body: AnswersRequestBody }>(
    '/questions/:questionSetId/answers',
    { preHandler: [fastify.authenticate] },
    async (request: FastifyRequest<{ Params: Params; Body: AnswersRequestBody }>, reply) => {
      const userId = request.userId!;
      const { questionSetId } = request.params;

      const pending = await store.get(questionSetId);
      if (!pending) throw notFound('Question set not found');

      // Project-scoped auth, same as the other /generate routes — 404, never
      // 403, so a question-set id cannot be used to probe project ownership.
      const project = await projectsRepo.findByIdForUser(pending.projectId, userId);
      if (!project) throw notFound('Question set not found');

      const already = await store.getResolution(questionSetId);
      if (already) {
        return reply.status(409).send({ status: 'already_resolved', resolution: already });
      }

      const body = request.body ?? {};
      const proposed: AstraQuestionResolvedPayload =
        body.useRecommended === true
          ? { questionSetId, source: 'recommended_button', answers: recommendedAnswers(pending.questions) }
          : { questionSetId, source: 'user', answers: parseUserAnswers(pending, body.answers) };

      const { won, resolution } = await store.resolve(questionSetId, proposed, pending.deadlineAt);
      if (!won) {
        return reply.status(409).send({ status: 'already_resolved', resolution });
      }
      return reply.status(200).send({ status: 'accepted' });
    },
  );
}
