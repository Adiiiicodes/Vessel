// Blocking IMAGE-CHOICE question — "which of these photos should we use?".
//
// Same machinery as the pre-build ambiguity gate (persist → emit
// `astra_question` → block until resolved → emit `astra_question_resolved`
// exactly once), but the question is SYNTHESISED from candidate photos instead
// of produced by an LLM, and the answer is consumed by the caller (image→video)
// rather than appended to the build prompt.
//
// LABEL-ONLY INVARIANT (CONTRACT.md → "Image options", prompt-suffix.util.ts):
// the image URLs live on the OPTION, never in the build prompt. This module
// never builds a prompt suffix; it hands the caller back the chosen UnsplashPhoto.
//
// FAIL-OPEN by construction — this must never be the reason a generation stalls
// or errors:
//   • fewer than 2 candidates              ⇒ null (no question worth asking)
//   • the pending set can't be persisted   ⇒ recommended candidate, source 'timeout'
//                                            (nobody could have answered it anyway)
//   • deadline miss / caller cancel        ⇒ recommended candidate, source 'timeout'
//   • anything thrown                      ⇒ null
// Every one of those returns; none of them rethrows.

import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import type { UsageLogger } from './ambiguity-gate.js';
import { waitForResolution, type QuestionEmitter } from './pre-build-gate.js';
import { QuestionsStore } from './questions.store.js';
import {
  DURABLE_EVENT_ASKED,
  DURABLE_EVENT_RESOLVED,
  QUESTION_DEADLINE_MS,
  WIRE_EVENT_ASKED,
  WIRE_EVENT_RESOLVED,
  type AstraQuestionPayload,
  type AstraQuestionResolvedPayload,
  type PendingQuestionSet,
  type Question,
  type QuestionOption,
  type ResolutionSource,
} from './questions.types.js';
import type { UnsplashPhoto } from '../../images/unsplash.client.js';

/** Stable id for the single question in an image-choice set. */
export const IMAGE_CHOICE_QUESTION_ID = 'image_choice';

/** Below this, there is nothing to choose between — askImageChoice returns null. */
export const MIN_IMAGE_CANDIDATES = 2;

/** CONTRACT.md caps a question at 4 options; extra candidates are dropped. */
export const MAX_IMAGE_CANDIDATES = 4;

/** Option labels stay short — they are grid captions, not descriptions. */
const MAX_LABEL_CHARS = 60;

/**
 * Alt text is read aloud, not laid out, so it may be longer than the caption —
 * but it is still Unsplash-supplied free text on the wire and gets a bound of
 * its own. Uncapped, one runaway `alt_description` sat in every SSE frame, the
 * durable event log and the persisted pending set.
 */
const MAX_ALT_CHARS = 120;

/**
 * Photographer credit, rendered by the frontend as the option's description
 * line. Unsplash's API guidelines require the credit wherever the photo is
 * shown, and the picker IS a place it is shown — so the attribution travels on
 * the option rather than being reconstructed downstream.
 */
const MAX_DESCRIPTION_CHARS = 100;

export interface AskImageChoiceOptions {
  projectId: string;
  generationId: string | null;
  /** 2..4 candidates. Fewer than 2 ⇒ null; more than 4 ⇒ the first 4 are used. */
  candidates: UnsplashPhoto[];
  /** Noun phrase for the question text, e.g. "scroll video hero". */
  subject: string;
  redis: Redis;
  log?: UsageLogger;
  /** Same emitter the routes hand runPreBuildQuestionGate (SSE + durable event). */
  emitter: QuestionEmitter;
  /** Sync check — the caller's AbortController.signal.aborted (client Stop/disconnect). */
  isCancelled: () => boolean;
}

export interface ImageChoiceResult {
  chosen: UnsplashPhoto;
  source: ResolutionSource;
}

/** Deterministic option id for candidate `index` — short, safe on the wire, and
 *  independent of Unsplash ids (which are only unique, not URL-safe by contract). */
function optionIdFor(index: number): string {
  return `img_${index + 1}`;
}

function capitalise(text: string): string {
  return text.length === 0 ? text : text[0]!.toUpperCase() + text.slice(1);
}

/** Newlines and runs of spaces → single spaces. Every wire string gets this. */
function collapseWhitespace(text: string | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * Truncate ALREADY-COLLAPSED text on a word boundary near `max`, with an
 * ellipsis. Falls back to a hard cut when the only boundary is in the first
 * half (a long unbroken token), so the bound always holds.
 */
function truncateAt(raw: string, max: number): string {
  if (raw.length <= max) return raw;
  const cut = raw.slice(0, max);
  const lastSpace = cut.lastIndexOf(' ');
  const body = lastSpace > max / 2 ? cut.slice(0, lastSpace) : cut;
  return `${body.trimEnd()}…`;
}

/**
 * Photo alt → a short grid caption. Collapses whitespace, truncates on a word
 * boundary near MAX_LABEL_CHARS, and falls back to "Option N" for a photo with
 * no usable alt text (so the option is ALWAYS a well-formed text option — the
 * backward-compatibility property questions.types.ts calls load-bearing).
 */
export function humanizeCandidateLabel(alt: string | undefined, index: number): string {
  const raw = collapseWhitespace(alt);
  if (raw.length === 0) return `Option ${index + 1}`;
  return capitalise(truncateAt(raw, MAX_LABEL_CHARS));
}

/** Longest subject phrase allowed into the question text. */
const MAX_SUBJECT_CHARS = 80;

/** One leading indefinite/definite article, so the phrase reads as a label. */
const LEADING_ARTICLE_RE = /^(?:an?|the)\s+/i;

/** Sentence punctuation and dangling connectors at the end of the phrase. */
const TRAILING_PUNCTUATION_RE = /[\s.,;:!?–—-]+$/u;

/**
 * Turn the planner's `subject` — an arbitrary free-text noun phrase like
 * `"a person performing a traditional craft"` — into something that can be
 * dropped into a sentence.
 *
 * The old template was `Which image should drive your <subject>?`, which put the
 * phrase straight after a possessive and produced "your a person performing a
 * traditional craft?" for every subject the classifier wrote with an article —
 * i.e. most of them. Two things fix it, and both are needed:
 *
 * 1. **Strip the leading article** here, so the phrase is a label rather than a
 *    sentence fragment.
 * 2. **Stop wedging it after a possessive** — see {@link buildImageChoiceQuestion},
 *    which now appends it after an em dash. That is what makes the result
 *    grammatical for ANY phrase, including ones no normalisation could rescue
 *    ("close-up of steam rising off a flat white").
 *
 * > CAPITALISATION IS DELIBERATELY LEFT ALONE. A sentence-cased opening word is
 * > ambiguous without a dictionary — `"Tokyo at night"` and `"Chrome espresso
 * > machine"` are the same shape — and after an em dash a capital reads
 * > perfectly well, while lowercasing a real place or brand name is a visible
 * > defect. The only forced change would be a downgrade.
 *
 * Also collapses whitespace and bounds the length: this is model-derived text
 * that goes out on the SSE wire, into the durable event log and into the
 * persisted pending set.
 */
export function normalizeQuestionSubject(subject: string): string {
  const collapsed = (typeof subject === 'string' ? subject : '').replace(/\s+/g, ' ').trim();
  if (collapsed.length === 0) return '';

  // An article-only subject ("the") would strip to nothing — keep the original.
  const stripped = collapsed.replace(LEADING_ARTICLE_RE, '').trim();
  const body = stripped.length > 0 ? stripped : collapsed;

  // Bound on a word boundary where there is one past the halfway mark, so the
  // sentence's own full stop is not glued onto half a word.
  let bounded = body;
  if (bounded.length > MAX_SUBJECT_CHARS) {
    const cut = bounded.slice(0, MAX_SUBJECT_CHARS);
    const lastSpace = cut.lastIndexOf(' ');
    bounded = lastSpace > MAX_SUBJECT_CHARS / 2 ? cut.slice(0, lastSpace) : cut;
  }

  // The template supplies the full stop; a phrase ending in its own punctuation
  // would otherwise render "… craft.." or "… craft —.".
  const tidied = bounded.replace(TRAILING_PUNCTUATION_RE, '').trim();
  return tidied.length > 0 ? tidied : bounded.trim();
}

/**
 * Synthesise the single-question set for a candidate list. Exported for tests
 * and for any caller that wants the wire shape without blocking on an answer.
 * The FIRST candidate is the recommended one (Unsplash relevance order), which
 * is also what a timeout resolves to via recommendedAnswers().
 */
export function buildImageChoiceQuestion(candidates: UnsplashPhoto[], subject: string): Question {
  // Subject is caller-supplied free text that goes out on the wire — normalised
  // and bounded so a runaway or article-led string can't become the title.
  const label = normalizeQuestionSubject(subject);
  // Sliced HERE as well as in askImageChoice so a direct caller can't build a
  // 10-option set (CONTRACT.md caps a question at 4 options).
  const options: QuestionOption[] = candidates.slice(0, MAX_IMAGE_CANDIDATES).map((photo, index) => {
    const caption = humanizeCandidateLabel(photo.alt, index);
    const option: QuestionOption = {
      id: optionIdFor(index),
      label: caption,
      kind: 'image',
      imageUrl: photo.url,
      // thumbUrl is always populated by the client (it degrades to `url`), but
      // fall back here too rather than emit an empty string.
      thumbUrl: photo.thumbUrl || photo.url,
      // Never empty: an image option with no alt is an accessibility hole, and
      // consumers are documented to fall back to `label` — keep them identical
      // rather than relying on that. Bounded like the label (Unsplash alt text
      // is arbitrary-length free text), just with more room to be descriptive.
      alt: truncateAt(collapseWhitespace(photo.alt), MAX_ALT_CHARS) || caption,
    };
    // The photographer credit, on the card the user is looking at — the
    // Unsplash attribution requirement, met where the photo is actually shown.
    // The frontend already renders `description`, so this needs no wire change.
    const credit = truncateAt(collapseWhitespace(photo.attribution), MAX_DESCRIPTION_CHARS);
    if (credit) option.description = credit;
    if (index === 0) option.recommended = true;
    return option;
  });
  return {
    id: IMAGE_CHOICE_QUESTION_ID,
    // The subject sits after an em dash rather than after "your", which is what
    // makes the sentence hold for an arbitrary noun phrase — see
    // normalizeQuestionSubject. With no usable subject it is simply omitted.
    text: label.length > 0
      ? `Pick the image for your scroll-video hero — ${label}.`
      : 'Pick the image for your scroll-video hero.',
    options,
    multiSelect: false,
  };
}

// Both the logger and the emitter are CALLER-SUPPLIED, so both are treated as
// hostile: this module's "never throws / never loses a user's answer" contract
// must not depend on either behaving. In particular a logger that throws inside
// the final catch below would escape askImageChoice entirely.
function safeInfo(log: UsageLogger | undefined, obj: Record<string, unknown>, msg: string): void {
  try {
    log?.info(obj, msg);
  } catch {
    /* best-effort */
  }
}

function safeWarn(log: UsageLogger | undefined, obj: Record<string, unknown>, msg: string): void {
  try {
    log?.warn(obj, msg);
  } catch {
    /* best-effort */
  }
}

/** Emit without letting an emitter bug lose a resolution the user already gave. */
function safeEmit(
  emitter: QuestionEmitter,
  wireEvent: string,
  durableEvent: string,
  payload: unknown,
  log?: UsageLogger,
): void {
  try {
    emitter.emit(wireEvent, durableEvent, payload);
  } catch (err) {
    safeWarn(log, { err, wireEvent }, 'astra_image_choice_emit_failed');
  }
}

const KNOWN_SOURCES: readonly ResolutionSource[] = ['user', 'recommended_button', 'timeout'];

/**
 * The resolution payload comes back through Redis (JSON, possibly written by an
 * older/newer build or a boot sweep), so `source` is only *typed* as a
 * ResolutionSource. Normalise an unrecognised value to 'timeout' rather than
 * handing a caller a string their switch has no branch for.
 */
function normalizeSource(source: unknown): ResolutionSource {
  return KNOWN_SOURCES.includes(source as ResolutionSource) ? (source as ResolutionSource) : 'timeout';
}

/** Map a resolution back onto the candidate list; undefined when unmappable. */
function chosenFrom(
  resolution: AstraQuestionResolvedPayload,
  candidates: UnsplashPhoto[],
): UnsplashPhoto | undefined {
  const answers = Array.isArray(resolution.answers) ? resolution.answers : [];
  const answer = answers.find((a) => a?.questionId === IMAGE_CHOICE_QUESTION_ID) ?? answers[0];
  const optionId = answer?.optionIds?.[0];
  if (!optionId) return undefined;
  const index = candidates.findIndex((_, i) => optionIdFor(i) === optionId);
  return index === -1 ? undefined : candidates[index];
}

/**
 * Ask the user to pick one of `candidates` and BLOCK until they do, the 5-minute
 * deadline passes, or the caller cancels.
 *
 * Returns the chosen photo plus how it was resolved, or null when no question
 * was worth asking / something threw. Never throws.
 */
export async function askImageChoice(opts: AskImageChoiceOptions): Promise<ImageChoiceResult | null> {
  const candidates = (Array.isArray(opts.candidates) ? opts.candidates : [])
    .filter((p): p is UnsplashPhoto => Boolean(p?.url))
    .slice(0, MAX_IMAGE_CANDIDATES);
  if (candidates.length < MIN_IMAGE_CANDIDATES) return null;
  const recommended = candidates[0]!;

  try {
    const store = new QuestionsStore(opts.redis, opts.log);
    const questionSetId = `qs_${randomUUID()}`;
    const deadlineAt = new Date(Date.now() + QUESTION_DEADLINE_MS).toISOString();
    const question = buildImageChoiceQuestion(candidates, opts.subject);
    const pending: PendingQuestionSet = {
      questionSetId,
      projectId: opts.projectId,
      generationId: opts.generationId,
      phase: 'pre_build',
      deadlineAt,
      questions: [question],
      createdAt: new Date().toISOString(),
    };

    // No pending record ⇒ the answers endpoint could never look this set up, so
    // asking would show the user a picker that can never resolve. Skip the
    // question entirely and proceed with the recommended candidate.
    const created = await store.create(pending);
    if (!created) {
      safeWarn(
        opts.log,
        { projectId: opts.projectId, questionSetId },
        'astra_image_choice_persist_failed_using_recommended',
      );
      return { chosen: recommended, source: 'timeout' };
    }

    const askedPayload: AstraQuestionPayload = {
      questionSetId,
      phase: 'pre_build',
      deadlineAt,
      questions: pending.questions,
    };
    safeEmit(opts.emitter, WIRE_EVENT_ASKED, DURABLE_EVENT_ASKED, askedPayload, opts.log);

    const resolution = await waitForResolution(store, pending, opts.isCancelled);

    // Exactly-once emission of the resolved event, whichever path (this wait, the
    // answers endpoint, or a boot sweep) resolved the set first.
    if (await store.claimPersist(questionSetId, deadlineAt)) {
      safeEmit(opts.emitter, WIRE_EVENT_RESOLVED, DURABLE_EVENT_RESOLVED, resolution, opts.log);
    }

    // An unmappable answer (stale option id, empty optionIds) degrades to the
    // recommended candidate rather than dropping the feature — the user asked
    // for a video hero either way.
    const chosen = chosenFrom(resolution, candidates) ?? recommended;
    const source = normalizeSource(resolution.source);
    safeInfo(
      opts.log,
      {
        projectId: opts.projectId,
        questionSetId,
        source,
        candidates: candidates.length,
        chosenId: chosen.id,
      },
      'astra_image_choice_resolved',
    );
    return { chosen, source };
  } catch (err) {
    // Reachable in practice only via a caller-supplied isCancelled() that
    // throws — every store call swallows its own errors and both the emitter
    // and the logger are wrapped above. The pending set is left for the answers
    // endpoint / boot sweep to resolve, exactly as runPreBuildQuestionGate does.
    safeWarn(opts.log, { err, projectId: opts.projectId }, 'astra_image_choice_failed_open');
    return null;
  }
}
