// TitleGenerator — replaces the placeholder project title + summary with an
// LLM-generated pair derived from the project's chat history.
//
// Called from `onStreamEnd` after a successful `completed` termination. The
// whole call is best-effort: parse failures, OpenRouter errors, and DB write
// failures are caught and logged but never propagate. The user already saw
// their generation finish; the cosmetic title can stay as the prompt prefix
// if the LLM call fails.

import type { FastifyBaseLogger } from 'fastify';
import { chatCompletions, OpenRouterError, type RecordedUsage } from '../../generation/openrouter.client.js';
import { stripReasoningBlocks } from '../../generation/utils/reasoning-strip.util.js';
import type { ProjectsRepository } from '../project.repository.js';
import type { ProjectMessageRow } from '../types/project.types.js';

const TITLE_SUMMARY_SYSTEM_PROMPT =
    'You write short, descriptive metadata for a code-generation project based on the chat history. ' +
    'Output STRICT JSON with two keys: "title" (max 60 chars, sentence case, no quotes, no trailing period) ' +
    'and "summary" (one or two sentences, max 200 chars, concrete: name what was built — frameworks, key features). ' +
    'Return ONLY the JSON object with no markdown fences and no surrounding prose.';

const TITLE_MAX_TOKENS = 200;
const TITLE_TEMPERATURE = 0.3;

/** Maximum size of the assembled chat dump we send to the LLM. */
const CHAT_DUMP_MAX_CHARS = 6_000;

export interface TitleGeneratorDeps {
    repo: ProjectsRepository;
    log: FastifyBaseLogger;
    apiKey: string;
    model: string;
    timeoutMs: number;
    appUrl: string;
    /**
     * Report this call's tokens and cost to the `llm_call_events` ledger. Absent
     * ⇒ unreported, the pre-existing behaviour, under which this post-generation
     * titling call was invisible to every per-generation cost the product
     * displayed.
     */
    onUsage?: ((usage: RecordedUsage) => void) | undefined;
}

export class TitleGenerator {
    constructor(private readonly deps: TitleGeneratorDeps) {}

    /**
     * Fetch messages for the project, ask OpenRouter for a {title, summary}
     * JSON pair, parse it, persist via repo.updateTitleAndSummary. Any failure
     * along the way is logged and swallowed.
     *
     * `onUsage` overrides `deps.onUsage` for this call only. This class is
     * constructed once per route-plugin registration (a shared singleton with
     * no per-request generationId), while the caller of a single
     * `generateAndPersist` — onStreamEnd.ts — knows exactly which generation
     * this title belongs to. A per-call override lets that attribution happen
     * without re-constructing a TitleGenerator per request.
     */
    async generateAndPersist(
        projectId: string,
        onUsage?: (usage: RecordedUsage) => void,
    ): Promise<void> {
        try {
            const messages = await this.deps.repo.findMessages(projectId);
            if (messages.length === 0) {
                this.deps.log.warn(
                    { projectId },
                    'title_generator_no_messages_skipping',
                );
                return;
            }

            const userPrompt = buildChatDump(messages);

            const result = await chatCompletions({
                systemPrompt: TITLE_SUMMARY_SYSTEM_PROMPT,
                userPrompt,
                apiKey: this.deps.apiKey,
                model: this.deps.model,
                maxTokens: TITLE_MAX_TOKENS,
                temperature: TITLE_TEMPERATURE,
                timeoutMs: this.deps.timeoutMs,
                appUrl: this.deps.appUrl,
                caller: 'title',
                log: this.deps.log,
                onUsage: onUsage ?? this.deps.onUsage,
                // Same exposure as the post-generation summary: a reasoning
                // model's scratchpad is charged against TITLE_MAX_TOKENS and
                // then lands in `projects.title` / `projects.summary`, which are
                // rendered to the user. Disable it where the gateway supports
                // that, and strip it below regardless of route.
                disableReasoning: true,
            });

            const parsed = parseTitleSummary(stripReasoningBlocks(result.text));
            if (!parsed) {
                this.deps.log.warn(
                    { projectId, raw: result.text.slice(0, 200) },
                    'title_generator_parse_failed',
                );
                return;
            }

            await this.deps.repo.updateTitleAndSummary(
                projectId,
                parsed.title,
                parsed.summary,
            );
        } catch (err) {
            if (err instanceof OpenRouterError) {
                this.deps.log.warn(
                    { err, projectId, code: err.code },
                    'title_generator_openrouter_failed',
                );
            } else {
                this.deps.log.warn(
                    { err, projectId },
                    'title_generator_unexpected_error',
                );
            }
        }
    }
}

function buildChatDump(messages: ProjectMessageRow[]): string {
    const lines: string[] = [];
    for (const m of messages) {
        // Strip the SSE event chatter from assistant content — only the
        // final assembled text is interesting for titling.
        const content = m.content.trim();
        if (!content) continue;
        lines.push(`${m.role.toUpperCase()}: ${content}`);
    }
    const dump = lines.join('\n\n');
    if (dump.length <= CHAT_DUMP_MAX_CHARS) return dump;
    // Keep the first user prompt + last assistant message — those carry
    // the most signal for a title.
    return (
        dump.slice(0, Math.floor(CHAT_DUMP_MAX_CHARS / 2)) +
        '\n... [truncated] ...\n' +
        dump.slice(dump.length - Math.floor(CHAT_DUMP_MAX_CHARS / 2))
    );
}

/**
 * Parse `{title, summary}` JSON from an LLM response. Tolerates surrounding
 * whitespace and (defensively) ```json fences even though the prompt asks for
 * pure JSON. Returns null on any parse / shape failure.
 */
function parseTitleSummary(raw: string): { title: string; summary: string } | null {
    const cleaned = stripCodeFence(raw.trim());
    let parsed: unknown;
    try {
        parsed = JSON.parse(cleaned);
    } catch {
        return null;
    }
    if (typeof parsed !== 'object' || parsed === null) return null;
    const obj = parsed as { title?: unknown; summary?: unknown };
    if (typeof obj.title !== 'string' || typeof obj.summary !== 'string') return null;
    const title = obj.title.trim();
    const summary = obj.summary.trim();
    if (title.length === 0 || summary.length === 0) return null;
    return { title: title.slice(0, 200), summary: summary.slice(0, 500) };
}

function stripCodeFence(s: string): string {
    if (s.startsWith('```')) {
        // Drop the opening fence (with or without `json` language hint) and
        // the trailing fence.
        const firstNewline = s.indexOf('\n');
        const lastFence = s.lastIndexOf('```');
        if (firstNewline > 0 && lastFence > firstNewline) {
            return s.slice(firstNewline + 1, lastFence).trim();
        }
    }
    return s;
}
