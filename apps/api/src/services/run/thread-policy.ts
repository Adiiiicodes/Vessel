// thread-policy.ts — what a thread turn is ALLOWED to do, per intent.
//
// One table and two preambles. Both exist because a chat thread has turns that
// are not builds, and every guardrail in the engine was sized for a turn that
// is.
//
// THE ARM THAT HAD TO BECOME OPT-IN. `noWriteProgressMs` ends a turn that has
// not written a file in N minutes. It is the arm that would have ended web
// run-4 at ten minutes instead of thirty-four, and on a build it is exactly
// right: a build turn exists to change files, so "no write" is a well-defined
// failure. Point it at "what does this project do?" and it is a timer that
// kills every correct answer. The generation pipeline never had to decide this
// — it passed the arm on build turns and simply did not pass it on the plan
// turn — but a thread route takes the intent from a user, so the decision has
// to be written down somewhere a reader can check it.
//
// THE ARM THAT DID NOT. `noProgressMs` ends a turn that has emitted NO EVENT
// AT ALL for N minutes. That is a stall in any vocabulary: a chat turn that has
// gone silent for three minutes is not thinking deeply, it is a session that
// died with a run row still open and a container still held. Every intent keeps
// it. It is in the table anyway, as a boolean rather than an implicit default,
// because "we considered it and kept it" and "nobody thought about it" look
// identical in code that does not say.

import type { AppConfig } from '../../config/index.js';

/** What the user asked for. `POST /threads/:id/turns` takes this verbatim. */
export type TurnIntent = 'build' | 'chat' | 'refine';

export const TURN_INTENTS: readonly TurnIntent[] = ['build', 'chat', 'refine'];

export function isTurnIntent(value: unknown): value is TurnIntent {
  return typeof value === 'string' && (TURN_INTENTS as readonly string[]).includes(value);
}

/**
 * opencode's built-in read-only planning agent.
 *
 * A CHAT TURN RUNS AS THIS, and that is enforcement rather than instruction.
 * The alternative is the ordinary build agent plus a sentence in the prompt
 * asking it not to write, which is the same class of guarantee that let a
 * "NEVER WRITE A NEW 3D SCENE" rule produce `AuroraWaves`. If a chat turn
 * cannot write, the no-write arm being off for chat is not a hole — there is
 * nothing for it to catch — and a user asking a question about their code
 * cannot have their code changed by the answer.
 *
 * The same constant is spelled in `turn.ts` for the generation pipeline's plan
 * phase; it is duplicated rather than shared because the two would not move
 * together if opencode renamed one of them, and a wrong agent name here fails
 * loudly (opencode 400s) rather than silently.
 */
export const CHAT_AGENT = 'plan';

/** The arms an intent opts into. */
export interface TurnArms {
  /** No inbound event for N ms ends the turn. */
  noProgress: boolean;
  /** No file written for N ms ends the turn. */
  noWrite: boolean;
  /** Which opencode agent answers. Absent ⇒ the configured default (`build`). */
  agent?: string;
  /**
   * Does this turn ASK THE USER when the agent needs permission, or answer for
   * it?
   *
   * True on every intent, and it is in the table anyway rather than hard-coded
   * at the call site, because it is a per-turn decision that happens to have one
   * answer today. Every intent here arrives from `POST /threads/:id/turns`,
   * which is the IDE — there is a person watching by construction. The turns
   * that must NOT ask are the ones that never reach this table: the generation
   * pipeline drives `runAstraOverHttp` directly and gets the `auto` default, and
   * a thread turn explicitly marked `headless` overrides this to `auto` in
   * `thread-turn.ts`.
   */
  asksUser: boolean;
  /** Ledger `stage` for this turn's rows. */
  stage: string;
  /**
   * Is this turn part of a refinement rather than a first build?
   *
   * Every turn of a thread after the first is, by definition — the workspace
   * already exists and the user is changing it. `build` is the only intent that
   * can be a first build, and a `build` turn on turn twelve of a thread is a
   * user adding a feature, which the ledger has always called a refinement.
   */
  isRefinement: boolean;
}

/**
 * The table. Deliberately exhaustive over the intent union, so adding a fourth
 * intent is a compile error here rather than a silent inheritance of whatever
 * `build` happens to do.
 */
export const TURN_ARMS: Record<TurnIntent, TurnArms> = {
  build: {
    noProgress: true,
    noWrite: true,
    asksUser: true,
    stage: 'astra_build',
    isRefinement: false,
  },
  refine: {
    noProgress: true,
    noWrite: true,
    asksUser: true,
    stage: 'astra_refine',
    isRefinement: true,
  },
  chat: {
    noProgress: true,
    noWrite: false,
    asksUser: true,
    agent: CHAT_AGENT,
    stage: 'astra_chat',
    isRefinement: true,
  },
};

/** The watchdog budgets for one thread turn, in milliseconds. */
export interface TurnBudgets {
  noProgressMs: number;
  maxWallclockMs: number;
  toolExecutionMs: number;
  /** 0 ⇒ the arm is off. */
  noWriteProgressMs: number;
  maxSpendUsd: number;
  spendWinddownRatio: number;
  /**
   * How long an ask may sit unanswered before the turn is reaped.
   *
   * TWO NUMBERS, chosen by who is being asked, because they measure different
   * things. The headless one is "the reply never landed", which is a bug and
   * should be caught in a minute. The user one is "somebody is reading a diff",
   * which is ten. Using one number for both means either a bug hides for ten
   * minutes or a user loses a race they cannot see.
   */
  permissionAskMs: number;
}

/**
 * Resolve an intent's budgets from config.
 *
 * The numbers are the platform's, not this module's — a thread turn is metered
 * against the same `VESSEL_AGENT_MAX_SPEND_USD` as everything else, and a
 * second set of ceilings would be a second thing to keep in step. What the
 * intent decides is which arms are ARMED, and `0` is the documented "off" value
 * that `SpendWatchdog` already honours.
 */
export function budgetsForIntent(
  intent: TurnIntent,
  agent: Pick<
    AppConfig['agent'],
    | 'noProgressMs'
    | 'maxWallclockMs'
    | 'toolExecutionMs'
    | 'noWriteProgressMs'
    | 'maxSpendUsd'
    | 'spendWinddownRatio'
    | 'permissionAskMs'
    | 'userPermissionAskMs'
  >,
  /** False ⇒ this turn is headless, whatever the intent's arms say. */
  asksUser = true,
): TurnBudgets {
  const arms = TURN_ARMS[intent];
  return {
    noProgressMs: arms.noProgress ? agent.noProgressMs : 0,
    maxWallclockMs: agent.maxWallclockMs,
    toolExecutionMs: agent.toolExecutionMs,
    noWriteProgressMs: arms.noWrite ? agent.noWriteProgressMs : 0,
    maxSpendUsd: agent.maxSpendUsd,
    spendWinddownRatio: agent.spendWinddownRatio,
    permissionAskMs:
      arms.asksUser && asksUser ? agent.userPermissionAskMs : agent.permissionAskMs,
  };
}

/**
 * What a COLD session is told before the user's first words.
 *
 * Sent only when the session is cold, and that is the whole design. A warm
 * session has this in its own history already; re-sending it every turn would
 * pay for the same tokens on every message of a long thread and, worse, would
 * push a fresh copy of the rules in front of the model each time — which reads
 * as a correction rather than as context and makes a model re-litigate
 * decisions it already made.
 *
 * Short on purpose. The generation pipeline's prompt is ~24,000 characters
 * because it is building an application from a sentence; a thread turn is
 * editing an application that already exists, with a user watching, and the
 * expensive failure there is not under-specification — it is a model that
 * rewrites half the workspace because the preamble told it to be thorough.
 */
export const THREAD_BUILD_PREAMBLE = [
  'You are working inside an existing project at /app. It is already set up and',
  'its dev server is already running — do not create a new project, do not run',
  'the dev server, and do not run a production build unless you are asked to.',
  '',
  'Make the smallest change that does what the user asked. Read the files you',
  'need and no more. When you are done, reply with one or two sentences saying',
  'what you changed and which files you touched — no code blocks, no summary of',
  'the whole project.',
].join('\n');

/**
 * What a COLD chat session is told.
 *
 * It repeats the read-only rule that {@link CHAT_AGENT} already enforces. That
 * is not redundancy for its own sake: a model told nothing about its own
 * permissions will happily announce an edit, attempt it, be refused, and spend
 * a recovery round explaining itself to the user — so saying it up front is
 * cheaper than the permission denial it prevents.
 */
export const THREAD_CHAT_PREAMBLE = [
  'You are answering a question about the project at /app. This turn is',
  'READ-ONLY: you cannot write, edit or create files, and you should not try.',
  '',
  'Read whatever you need to answer accurately, then answer in prose. Be',
  'concise — a few sentences unless the question genuinely needs more.',
].join('\n');

/**
 * The prompt one turn sends.
 *
 * `warmSession` is the whole of the decision for the PREAMBLE: a continued
 * session already holds it and everything the thread has said since, so the
 * turn is the user's words and nothing else.
 *
 * `context` is NOT subject to that rule, and the difference is the point (T107).
 * The preamble describes the world the session lives in and is therefore said
 * once; a context block describes THIS message — the images attached to it, a
 * design just imported into the workspace — and a warm session has never seen
 * it. Dropping it on a warm session would mean attachments worked on the first
 * turn of a thread and silently stopped working on every turn after it, which
 * is the worst of the three possible behaviours because it looks like it works.
 *
 * Blocks go BEFORE the user's words. A model reads the last thing in a prompt as
 * the instruction, and the instruction is the sentence the user typed; the file
 * paths are the context it is carried out against.
 */
export function renderThreadPrompt(input: {
  intent: TurnIntent;
  prompt: string;
  warmSession: boolean;
  /** Per-message context, injected on warm and cold sessions alike. */
  context?: readonly (string | null | undefined)[];
}): string {
  const blocks = (input.context ?? []).filter(
    (block): block is string => typeof block === 'string' && block.trim().length > 0,
  );
  const body = blocks.length > 0 ? `${blocks.join('\n\n')}\n\n${input.prompt}` : input.prompt;
  if (input.warmSession) return body;
  const preamble = input.intent === 'chat' ? THREAD_CHAT_PREAMBLE : THREAD_BUILD_PREAMBLE;
  return `${preamble}\n\n${body}`;
}
