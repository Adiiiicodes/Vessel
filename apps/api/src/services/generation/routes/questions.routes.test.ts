// HTTP-level tests for POST /generate/questions/:questionSetId/answers.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';
import { AppError, UnauthorizedError, createUserId } from '@vessel/shared';
import { createFakeRedis } from '../questions/__tests__/fake-redis.js';
import { QuestionsStore } from '../questions/questions.store.js';
import type { PendingQuestionSet } from '../questions/questions.types.js';

const OWNED_PROJECT_ID = 'proj-owned';
const OTHER_PROJECT_ID = 'proj-not-owned';
const USER_ID = '11111111-1111-4111-8111-111111111111';

const findByIdForUserMock = vi.fn<[string, string], Promise<{ id: string } | null>>();
vi.mock('../../project/project.repository.js', () => ({
  ProjectsRepository: vi.fn().mockImplementation(() => ({
    findByIdForUser: findByIdForUserMock,
  })),
}));

import { questionsRoutes } from './questions.routes.js';

function pendingFixture(overrides: Partial<PendingQuestionSet> = {}): PendingQuestionSet {
  return {
    questionSetId: 'qs_1',
    projectId: OWNED_PROJECT_ID,
    generationId: 'gen-1',
    phase: 'pre_build',
    deadlineAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    questions: [
      {
        id: 'q1',
        text: 'What feeling should this give visitors?',
        multiSelect: false,
        options: [
          { id: 'a', label: 'Warm and homely', recommended: true },
          { id: 'b', label: 'Modern and minimal' },
        ],
      },
    ],
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

/** Mirrors production's AppError -> JSON mapping (tests/integration/generation.routes.test.ts does the same). */
function installErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.statusCode).send({
        error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) },
      });
    }
    const withStatus = err as { statusCode?: number };
    return reply.status(withStatus.statusCode ?? 500).send({ error: { code: 'INTERNAL_ERROR', message: err.message } });
  });
}

async function buildApp(fakeRedis: ReturnType<typeof createFakeRedis>['redis']): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  installErrorHandler(app);
  app.decorate('redis', fakeRedis as unknown as Redis);
  app.decorate('db', {} as never);
  app.decorate('authenticate', async (request: FastifyRequest) => {
    request.userId = createUserId(USER_ID);
  });
  await app.register(questionsRoutes, { prefix: '/generate' });
  await app.ready();
  return app;
}

describe('POST /generate/questions/:questionSetId/answers', () => {
  beforeEach(() => {
    findByIdForUserMock.mockReset();
    findByIdForUserMock.mockImplementation((projectId: string) =>
      Promise.resolve(projectId === OWNED_PROJECT_ID ? { id: OWNED_PROJECT_ID } : null),
    );
  });

  it('401s with no auth', async () => {
    const { redis } = createFakeRedis();
    const app = Fastify({ logger: false });
    installErrorHandler(app);
    app.decorate('redis', redis as unknown as Redis);
    app.decorate('db', {} as never);
    app.decorate('authenticate', async () => {
      throw new UnauthorizedError('Missing or invalid authorization header');
    });
    await app.register(questionsRoutes, { prefix: '/generate' });
    await app.ready();
    const res = await app.inject({ method: 'POST', url: '/generate/questions/qs_1/answers', payload: {} });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('404s an unknown question set', async () => {
    const { redis } = createFakeRedis();
    const app = await buildApp(redis);
    const res = await app.inject({ method: 'POST', url: '/generate/questions/qs_missing/answers', payload: {} });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it('404s — never leaks — a question set for a project the caller does not own', async () => {
    const { redis } = createFakeRedis();
    const store = new QuestionsStore(redis as never);
    await store.create(pendingFixture({ questionSetId: 'qs_foreign', projectId: OTHER_PROJECT_ID }));
    const app = await buildApp(redis);
    const res = await app.inject({ method: 'POST', url: '/generate/questions/qs_foreign/answers', payload: {} });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it('200s and accepts a valid user answer', async () => {
    const { redis } = createFakeRedis();
    const store = new QuestionsStore(redis as never);
    const pending = pendingFixture();
    await store.create(pending);
    const app = await buildApp(redis);

    const res = await app.inject({
      method: 'POST',
      url: `/generate/questions/${pending.questionSetId}/answers`,
      payload: { answers: [{ questionId: 'q1', optionIds: ['b'] }] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'accepted' });

    const resolution = await store.getResolution(pending.questionSetId);
    expect(resolution).toMatchObject({ source: 'user', answers: [{ questionId: 'q1', optionIds: ['b'] }] });
    await app.close();
  });

  it('200s useRecommended:true and ignores any answers body', async () => {
    const { redis } = createFakeRedis();
    const store = new QuestionsStore(redis as never);
    const pending = pendingFixture();
    await store.create(pending);
    const app = await buildApp(redis);

    const res = await app.inject({
      method: 'POST',
      url: `/generate/questions/${pending.questionSetId}/answers`,
      payload: { useRecommended: true, answers: [{ questionId: 'q1', optionIds: ['b'] }] },
    });
    expect(res.statusCode).toBe(200);
    const resolution = await store.getResolution(pending.questionSetId);
    expect(resolution).toMatchObject({ source: 'recommended_button', answers: [{ questionId: 'q1', optionIds: ['a'] }] });
    await app.close();
  });

  it('409s already_resolved with the winning resolution when answered twice', async () => {
    const { redis } = createFakeRedis();
    const store = new QuestionsStore(redis as never);
    const pending = pendingFixture();
    await store.create(pending);
    const app = await buildApp(redis);

    const first = await app.inject({
      method: 'POST',
      url: `/generate/questions/${pending.questionSetId}/answers`,
      payload: { answers: [{ questionId: 'q1', optionIds: ['a'] }] },
    });
    expect(first.statusCode).toBe(200);

    const second = await app.inject({
      method: 'POST',
      url: `/generate/questions/${pending.questionSetId}/answers`,
      payload: { answers: [{ questionId: 'q1', optionIds: ['b'] }] },
    });
    expect(second.statusCode).toBe(409);
    const body = second.json<{ status: string; resolution: { answers: unknown[] } }>();
    expect(body.status).toBe('already_resolved');
    // The FIRST caller's answer wins, not the second's.
    expect(body.resolution.answers).toEqual([{ questionId: 'q1', optionIds: ['a'] }]);
    await app.close();
  });

  it('409s already_resolved (never a plain error) when the deadline already fired', async () => {
    const { redis } = createFakeRedis();
    const store = new QuestionsStore(redis as never);
    const pending = pendingFixture();
    await store.create(pending);
    await store.resolve(
      pending.questionSetId,
      { questionSetId: pending.questionSetId, source: 'timeout', answers: [{ questionId: 'q1', optionIds: ['a'] }] },
      pending.deadlineAt,
    );
    const app = await buildApp(redis);

    const res = await app.inject({
      method: 'POST',
      url: `/generate/questions/${pending.questionSetId}/answers`,
      payload: { answers: [{ questionId: 'q1', optionIds: ['b'] }] },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json<{ status: string }>().status).toBe('already_resolved');
    await app.close();
  });

  it('400s a malformed answers body', async () => {
    const { redis } = createFakeRedis();
    const store = new QuestionsStore(redis as never);
    const pending = pendingFixture();
    await store.create(pending);
    const app = await buildApp(redis);

    for (const payload of [
      {},
      { answers: [] },
      { answers: [{ questionId: 'nope', optionIds: ['a'] }] },
      { answers: [{ questionId: 'q1', optionIds: ['nope'] }] },
      { answers: [{ questionId: 'q1', optionIds: [] }] },
    ]) {
      const res = await app.inject({
        method: 'POST',
        url: `/generate/questions/${pending.questionSetId}/answers`,
        payload,
      });
      expect(res.statusCode).toBe(400);
    }
    await app.close();
  });
});
