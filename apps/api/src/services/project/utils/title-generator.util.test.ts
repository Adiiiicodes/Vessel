// TitleGenerator — unit tests with a mocked OpenRouter client.
//
// The chatCompletions import is mocked via vi.mock so we never make a real
// network call. ProjectsRepository is mocked at the method level — we only
// care that findMessages is called and updateTitleAndSummary is called with
// the parsed values.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { TitleGenerator } from './title-generator.util.js';
import { OpenRouterError } from '../../generation/openrouter.client.js';
import type { ProjectsRepository } from '../project.repository.js';
import type { ProjectMessageRow } from '../types/project.types.js';

vi.mock('../../generation/openrouter.client.js', async () => {
    const actual = await vi.importActual<typeof import('../../generation/openrouter.client.js')>(
        '../../generation/openrouter.client.js',
    );
    return {
        ...actual,
        chatCompletions: vi.fn(),
    };
});

import { chatCompletions } from '../../generation/openrouter.client.js';

const chatCompletionsMock = chatCompletions as unknown as ReturnType<typeof vi.fn>;

function makeMessage(role: 'user' | 'assistant', content: string): ProjectMessageRow {
    return {
        id: 'm1',
        thread_id: 't1',
        workspace_id: 'p1',
        role,
        content,
        stream_events: [],
    attachments: null,
        run_id: 'g1',
        created_at: new Date(),
    };
}

interface LoggerMock {
    log: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
    warnCalls: () => unknown[][];
}

function makeLogger(): LoggerMock {
    const warn: ReturnType<typeof vi.fn> = vi.fn();
    const info: ReturnType<typeof vi.fn> = vi.fn();
    const error: ReturnType<typeof vi.fn> = vi.fn();
    return {
        log: { info, warn, error },
        warnCalls: (): unknown[][] => warn.mock.calls as unknown[][],
    };
}

interface RepoMock {
    repo: ProjectsRepository;
    updateSpy: ReturnType<typeof vi.fn>;
    findSpy: ReturnType<typeof vi.fn>;
}

function makeRepoMock(messages: ProjectMessageRow[]): RepoMock {
    const findSpy: ReturnType<typeof vi.fn> = vi.fn();
    findSpy.mockResolvedValue(messages);
    const updateSpy: ReturnType<typeof vi.fn> = vi.fn();
    updateSpy.mockResolvedValue(undefined);
    const repo = {
        findMessages: findSpy,
        updateTitleAndSummary: updateSpy,
    } as unknown as ProjectsRepository;
    return { repo, updateSpy, findSpy };
}

const baseDeps = {
    apiKey: 'sk-test',
    model: 'test-model',
    timeoutMs: 5_000,
    appUrl: 'https://app.test',
};

describe('TitleGenerator', () => {
    beforeEach(() => {
        chatCompletionsMock.mockReset();
    });

    it('parses a clean JSON response and persists title + summary', async () => {
        chatCompletionsMock.mockResolvedValueOnce({
            text: '{"title":"Build a todo app","summary":"A React + Express todo manager with auth."}',
            costUsd: 0.001,
            tokensIn: 30,
            tokensOut: 20,
        });
        const { repo, updateSpy } = makeRepoMock([
            makeMessage('user', 'Make me a todo app'),
            makeMessage('assistant', 'Done — built it with React + Express'),
        ]);
        const { log } = makeLogger();

        const gen = new TitleGenerator({ repo, log: log as never, ...baseDeps });
        await gen.generateAndPersist('p1');

        expect(updateSpy).toHaveBeenCalledWith(
            'p1',
            'Build a todo app',
            'A React + Express todo manager with auth.',
        );
    });

    it('strips ```json fences if the LLM wrapped its output', async () => {
        chatCompletionsMock.mockResolvedValueOnce({
            text: '```json\n{"title":"X","summary":"Y"}\n```',
            costUsd: 0,
            tokensIn: 0,
            tokensOut: 0,
        });
        const { repo, updateSpy } = makeRepoMock([makeMessage('user', 'hi')]);
        const { log } = makeLogger();

        const gen = new TitleGenerator({ repo, log: log as never, ...baseDeps });
        await gen.generateAndPersist('p1');

        expect(updateSpy).toHaveBeenCalledWith('p1', 'X', 'Y');
    });

    it('skips persisting when there are no messages', async () => {
        const { repo, updateSpy } = makeRepoMock([]);
        const { log, warnCalls } = makeLogger();

        const gen = new TitleGenerator({ repo, log: log as never, ...baseDeps });
        await gen.generateAndPersist('p1');

        expect(chatCompletionsMock).not.toHaveBeenCalled();
        expect(updateSpy).not.toHaveBeenCalled();
        expect(warnCalls().some((c) => String(c[1]).includes('no_messages'))).toBe(true);
    });

    it('logs warn and does not throw when OpenRouter raises OpenRouterError', async () => {
        chatCompletionsMock.mockRejectedValueOnce(
            new OpenRouterError('timeout', 504, 'timed out'),
        );
        const { repo, updateSpy } = makeRepoMock([makeMessage('user', 'hi')]);
        const { log, warnCalls } = makeLogger();

        const gen = new TitleGenerator({ repo, log: log as never, ...baseDeps });
        await expect(gen.generateAndPersist('p1')).resolves.toBeUndefined();
        expect(updateSpy).not.toHaveBeenCalled();
        expect(warnCalls().some((c) => String(c[1]).includes('openrouter_failed'))).toBe(true);
    });

    it('logs warn and does not throw when the LLM returns non-JSON', async () => {
        chatCompletionsMock.mockResolvedValueOnce({
            text: 'just some prose, no JSON here',
            costUsd: 0,
            tokensIn: 0,
            tokensOut: 0,
        });
        const { repo, updateSpy } = makeRepoMock([makeMessage('user', 'hi')]);
        const { log, warnCalls } = makeLogger();

        const gen = new TitleGenerator({ repo, log: log as never, ...baseDeps });
        await gen.generateAndPersist('p1');
        expect(updateSpy).not.toHaveBeenCalled();
        expect(warnCalls().some((c) => String(c[1]).includes('parse_failed'))).toBe(true);
    });

    it('logs warn and does not throw when JSON has wrong shape (missing summary)', async () => {
        chatCompletionsMock.mockResolvedValueOnce({
            text: '{"title":"only-title"}',
            costUsd: 0,
            tokensIn: 0,
            tokensOut: 0,
        });
        const { repo, updateSpy } = makeRepoMock([makeMessage('user', 'hi')]);
        const { log } = makeLogger();

        const gen = new TitleGenerator({ repo, log: log as never, ...baseDeps });
        await gen.generateAndPersist('p1');
        expect(updateSpy).not.toHaveBeenCalled();
    });

    it('swallows updateTitleAndSummary failure without rethrowing', async () => {
        chatCompletionsMock.mockResolvedValueOnce({
            text: '{"title":"X","summary":"Y"}',
            costUsd: 0,
            tokensIn: 0,
            tokensOut: 0,
        });
        const { repo } = makeRepoMock([makeMessage('user', 'hi')]);
        (repo.updateTitleAndSummary as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
            new Error('db down'),
        );
        const { log } = makeLogger();

        const gen = new TitleGenerator({ repo, log: log as never, ...baseDeps });
        await expect(gen.generateAndPersist('p1')).resolves.toBeUndefined();
    });
});
