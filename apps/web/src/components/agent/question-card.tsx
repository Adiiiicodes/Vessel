/**
 * The agent asked a question, and somebody is here to answer it.
 *
 * WHY THIS EXISTS AT ALL. `docs/specs/stream-contract.md` § 6.5 quotes the
 * the vendored opencode enables the `question` tool, nothing on
 * the host answered it, and a turn that asked one therefore ran to the
 * fifteen-minute tool ceiling every time — reported `running`, which is exactly
 * the state that suppresses the no-progress watchdog. T098 made the host answer
 * it; this card is the other half, where the answer comes from a person.
 *
 * IDS ARE LABELS, AND THAT IS DELIBERATE. opencode's options have no ids —
 * `POST /question/:id/reply` takes `{answers: string[][]}`, the selected option
 * LABELS, one entry per question, positionally. So `QuestionOption.id` on this
 * contract *is* the label and `Question.id` is the question's INDEX as a string.
 * A client echoes what it was given, the route forwards it verbatim, and a
 * free-typed answer is just an id the ask did not offer. Nothing here holds an
 * id→label table, because there is no table to hold.
 *
 * THE RECOMMENDED OPTION IS PRE-FOCUSED AND NOTHING IS PRE-SELECTED. § 6.5 is
 * explicit: the recommendation is a heuristic (opencode's schema has no flag for
 * it; its tool prompt tells the model to put it first and append
 * "(Recommended)"), and "a default that answers itself is the behaviour this
 * replaces". Focus is a shortcut for a person; a selection is an answer. So the
 * button gets the caret and Enter takes it, and a user who reads the question
 * and picks the second one has lost nothing.
 *
 * A SINGLE-SELECT SET OF ONE QUESTION ANSWERS ON CLICK. Requiring a second press
 * on Submit to confirm a radio button is a step that exists only because the
 * form has more than one shape. Multi-select and multi-question sets keep the
 * Submit, because there is genuinely no moment at which the answer is complete.
 *
 * IT SETTLES ON `question_resolved`, like the permission card and for the same
 * reason: the driver is the only writer on a run's stream, so the answer looks
 * identical whether it came from here, another tab, or the deadline expiring.
 */

'use client';

import { useEffect, useRef, useState } from 'react';

import { HelpCircle, Send } from 'lucide-react';

import type { AnswerEntry, Question } from '@vessel/contract';

import { cn } from '@/lib/utils';
import { useAgentStore, type QuestionAsk } from '@/stores/agent';

import { countdown } from './permission-card';

/**
 * The recommended option's id, when the ask marked one.
 *
 * The marker wins; the "(Recommended)" suffix in a label is the fallback, and
 * the first option is NOT treated as recommended just for being first — that
 * would make every question have a recommendation, which is how a heuristic
 * becomes a lie.
 */
export function recommendedOptionId(question: Question): string | null {
  const marked = question.options.find((option) => option.recommended);
  if (marked) return marked.id;
  const suffixed = question.options.find((option) => /\(recommended\)/i.test(option.label));
  return suffixed?.id ?? null;
}

/** The answer as the route wants it: one entry per question, in order. */
export function toAnswers(
  questions: Question[],
  selected: Record<string, string[]>,
  typed: Record<string, string>,
): AnswerEntry[] {
  return questions.map((question) => {
    const free = (typed[question.id] ?? '').trim();
    const picked = selected[question.id] ?? [];
    // A typed answer is an option id the ask did not offer — see the header.
    // It is appended rather than replacing, so "one of these, and also this"
    // is expressible on a multi-select.
    const ids = free ? [...picked.filter((id) => id !== free), free] : picked;
    return { questionId: question.id, optionIds: ids };
  });
}

export function QuestionCard({ runId, ask }: { runId: string; ask: QuestionAsk }) {
  const answerQuestion = useAgentStore((s) => s.answerQuestion);
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [now, setNow] = useState(() => Date.now());
  const recommended = useRef<HTMLButtonElement>(null);

  const pending = !ask.resolved;
  const questions = ask.questions;
  const single = questions.length === 1 && !questions[0]?.multiSelect;

  useEffect(() => {
    if (!pending || !ask.deadlineAt) return;
    const id = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, [pending, ask.deadlineAt]);

  // The caret, once, when the card appears. Not on every render: a person who
  // has tabbed to the free-text field must not be yanked back to a button by
  // the countdown ticking.
  useEffect(() => {
    if (pending) recommended.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ask.questionSetId]);

  const left = countdown(ask.deadlineAt, now);

  const submit = (override?: Record<string, string[]>): void => {
    if (!pending || ask.sending) return;
    const answers = toAnswers(questions, override ?? selected, typed);
    if (answers.every((entry) => entry.optionIds.length === 0)) return;
    void answerQuestion(runId, ask.questionSetId, answers);
  };

  const pick = (question: Question, optionId: string): void => {
    if (question.multiSelect) {
      setSelected((current) => {
        const have = current[question.id] ?? [];
        return {
          ...current,
          [question.id]: have.includes(optionId)
            ? have.filter((id) => id !== optionId)
            : [...have, optionId],
        };
      });
      return;
    }
    const next = { ...selected, [question.id]: [optionId] };
    setSelected(next);
    if (single) submit(next);
  };

  return (
    <div
      data-testid="agent-question"
      data-question-set-id={ask.questionSetId}
      data-state={ask.resolved ? 'resolved' : ask.sending ? 'sending' : 'pending'}
      data-questions={questions.length}
      className={cn(
        'rounded-lg border px-2 py-1.5',
        pending
          ? 'border-vessel-accent/35 bg-vessel-accent/[0.07]'
          : 'border-white/[0.06] bg-white/[0.02]',
      )}
    >
      <div className="flex items-center gap-1.5 text-[11px]">
        <HelpCircle className="size-3.5 shrink-0 text-vessel-accent" aria-hidden="true" />
        <span className="shrink-0 font-medium text-vessel-text">
          {questions.length === 1 ? 'The agent asked' : `${questions.length} questions`}
        </span>
        {pending && left !== null && (
          <span
            data-testid="agent-question-countdown"
            title="When the set auto-resolves to the recommended answers"
            className="ml-auto shrink-0 tabular-nums text-vessel-muted/70"
          >
            {left}
          </span>
        )}
      </div>

      {questions.map((question) => {
        const recommendedId = recommendedOptionId(question);
        const picked = selected[question.id] ?? [];
        return (
          <div key={question.id} data-testid="agent-question-item" className="mt-1">
            <p className="text-[11px] leading-relaxed text-vessel-text">{question.text}</p>

            {pending && (
              <div className="mt-1 flex flex-wrap gap-1">
                {question.options.map((option) => (
                  <button
                    key={option.id}
                    ref={option.id === recommendedId ? recommended : undefined}
                    type="button"
                    data-testid="agent-question-option"
                    data-option-id={option.id}
                    data-recommended={option.id === recommendedId}
                    aria-pressed={picked.includes(option.id)}
                    disabled={ask.sending}
                    title={option.description ?? option.label}
                    onClick={() => pick(question, option.id)}
                    className={cn(
                      'rounded px-2 py-0.5 text-left text-[11px] transition-colors disabled:opacity-50',
                      picked.includes(option.id)
                        ? 'bg-vessel-accent/30 text-vessel-text'
                        : 'bg-white/[0.06] text-vessel-text hover:bg-white/[0.1]',
                      option.id === recommendedId && 'ring-1 ring-vessel-accent/50',
                    )}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            )}

            {pending && question.allowCustom !== false && (
              <input
                data-testid="agent-question-text"
                data-question-id={question.id}
                aria-label={`Answer: ${question.text}`}
                value={typed[question.id] ?? ''}
                disabled={ask.sending}
                placeholder="…or type an answer"
                onChange={(event) =>
                  setTyped((current) => ({ ...current, [question.id]: event.target.value }))
                }
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    event.stopPropagation();
                    submit();
                  }
                }}
                className="mt-1 w-full rounded border border-white/[0.08] bg-vessel-bg px-1.5 py-1 text-[11px] text-vessel-text placeholder:text-vessel-muted/50 focus:border-vessel-accent/50 focus:outline-none"
              />
            )}
          </div>
        );
      })}

      {ask.error && (
        <p data-testid="agent-question-error" className="mt-1 text-[10px] text-vessel-danger">
          {ask.error}
        </p>
      )}

      {pending ? (
        // The Submit is absent exactly where it would be ceremony: one
        // single-select question answers on click.
        !single && (
          <button
            type="button"
            data-testid="agent-question-submit"
            disabled={ask.sending}
            onClick={() => submit()}
            className="mt-1.5 flex items-center gap-1 rounded bg-vessel-accent/20 px-2 py-0.5 text-[11px] font-medium text-vessel-accent hover:bg-vessel-accent/30 disabled:opacity-50"
          >
            <Send className="size-3" aria-hidden="true" />
            {ask.sending ? 'Sending…' : 'Answer'}
          </button>
        )
      ) : (
        <p data-testid="agent-question-outcome" className="mt-1 text-[10px] text-vessel-muted">
          Answered
          {ask.answers.length > 0 &&
            `: ${ask.answers.map((entry) => entry.optionIds.join(', ')).filter(Boolean).join(' · ')}`}
          {ask.source && ask.source !== 'user' ? ` (${ask.source.replace(/_/g, ' ')})` : ''}
        </p>
      )}
    </div>
  );
}
