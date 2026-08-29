// thread-attachments.ts — the images a turn was given: into the workspace,
// through a vision model, and into the prompt. (T107.)
//
// THE GAP THIS CLOSES. `POST /threads/:id/turns` has accepted an `attachments`
// array since T097 and stored it on the user's message, and T097's own log ends
// with the line "Attachments are accepted and stored on the message, and nothing
// reads them. The turn prompt does not reference them yet." So a user could
// attach a screenshot of the bug they were describing and the agent would never
// learn it existed — not a broken feature, a feature that looked complete from
// the outside and did nothing at all.
//
// THREE STEPS, AND THEY DEGRADE INDEPENDENTLY. That is the whole shape of this
// module, because the three fail for unrelated reasons and collapsing them would
// make the common failure take out the useful part:
//
//   1. STAGE the bytes at /app/.attachments/<id>.<ext>. This is the step that
//      matters most and is the least likely to fail: it is the same
//      putArchive the Figma context staging uses, against a container the turn
//      has already resolved. If it fails the agent is told NOTHING about the
//      images — a prompt naming files that are not on disk is worse than a
//      prompt that never mentioned them, because the model will go and read
//      them and get an error it has to recover from.
//
//   2. DESCRIBE each image with the vision model. Optional by construction: a
//      deployment with no `OPENROUTER_API_KEY`, or no `OPENROUTER_VISION_MODEL`,
//      skips this and the turn still gets the FILES. The agent can open them —
//      opencode's `read` tool handles images — so the pre-pass is an
//      accelerant, not a dependency. When it is skipped the caller is told
//      `visionPrepass: 'skipped'` and the prompt says so in a sentence, because
//      a silently missing description reads to the model as "there is nothing
//      interesting in this image".
//
//   3. INJECT the paths (and the descriptions, if there are any) into the turn
//      prompt.
//
// ONE CALL PER IMAGE, deliberately. `describeImages` takes N images in one
// request and returns one blob of prose, which is right for the generation
// pipeline — it is transcribing ONE design that may span several frames. A chat
// turn's two attachments are usually two different things (a screenshot and a
// mockup; a before and an after), and one merged description cannot be attached
// to either path. N calls at gemini-flash prices is a rounding error against the
// turn they precede.
//
// METERED, under its own stage. Every one of these calls is money the platform
// spends on behalf of a user inside a run, and the run's cost is read from
// `llm_call_events` — so a pre-pass that did not write there would be spend the
// product cannot see and the user is never billed for. `vision_prepass` is a
// separate tag from the pipeline's `vision` for the reason spelled out on the
// union in side-call-recorder.ts.

import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../config/index.js';
import type { AttachmentRecord } from '../generation/attachment.repository.js';
import type { AttachmentService } from '../generation/attachment.service.js';
import type { RecordedUsage } from '../generation/openrouter.client.js';
import type { LlmCallRow } from '../usage/llm-usage.repository.js';
import { SideCallRecorder } from '../usage/side-call-recorder.js';

/** Where a turn's images land inside the workspace. */
export const ATTACHMENT_STAGE_DIR = '/app/.attachments';

/**
 * What the vision model is asked for on a THREAD turn.
 *
 * Short, and about the WHOLE image rather than about how to rebuild it. The
 * default framing in `openrouter.client.ts` is the image-to-app one — a
 * complete rebuild spec with every visible string verbatim — which is correct
 * when the next step is "now build this" and actively wrong here: the user has
 * usually pasted a screenshot of something that is broken, and a 1,800-token
 * transcription of the surrounding UI buries the one sentence that mattered.
 */
const TURN_VISION_SYSTEM_PROMPT = [
  'You describe an image for a software engineer who cannot see it.',
  'Answer in 2-4 sentences of plain prose. Say what kind of image it is (a UI',
  'screenshot, a design mockup, a photo, a diagram, an error message), what it',
  'shows, and any text that is legible and load-bearing. If it is a user',
  'interface, name the components and the layout. Do not speculate about intent,',
  'do not give advice, do not use markdown headings or bullet lists.',
].join(' ');

/** Ceiling for one description. 2-4 sentences needs nothing like this much. */
const TURN_VISION_MAX_TOKENS = 400;

/** How the pre-pass went, in one word the response and the run row both carry. */
export type VisionPrepassStatus =
  /** Every image was described. */
  | 'ok'
  /** No vision credentials or no model configured — the files are still staged. */
  | 'skipped'
  /** Some images described, some not. */
  | 'partial'
  /** The model was configured and every call failed. */
  | 'failed'
  /** Nothing was attached, so nothing ran. */
  | 'none';

export interface StagedAttachment {
  id: string;
  /** Container-absolute, e.g. `/app/.attachments/<id>.png`. */
  path: string;
  contentType: string;
  bytes: number;
  /** null ⇒ the pre-pass was skipped or failed for this one. */
  description: string | null;
}

export interface ThreadAttachmentOutcome {
  staged: StagedAttachment[];
  visionPrepass: VisionPrepassStatus;
  /**
   * The block to splice into the turn prompt, or null when there is nothing to
   * say — nothing was attached, or staging failed and the agent must not be
   * told about files that are not there.
   */
  promptBlock: string | null;
  /** True when the bytes could not be put in the container. */
  stageFailed: boolean;
}

/**
 * The narrowest shape of `AttachmentService` this needs, so a unit test can
 * supply two functions instead of a Dockerode, a MinIO client and a Pool.
 */
export type AttachmentPort = Pick<
  AttachmentService,
  'stageIntoContainer' | 'describeForGeneration'
>;

export interface ThreadAttachmentDeps {
  log: FastifyBaseLogger;
  config: Pick<AppConfig, 'openrouter' | 'github'>;
  attachments: AttachmentPort;
  /** Absent ⇒ the pre-pass runs and is simply not written to the ledger. */
  llmUsage?: { insertCallEvents(rows: LlmCallRow[]): Promise<number> } | undefined;
}

export interface ThreadAttachmentInput {
  containerId: string;
  workspaceId: string;
  runId: string;
  userId: string;
  records: AttachmentRecord[];
}

/** Human bytes, for the prompt. The model reads "1.2 MB" better than 1258291. */
function humanBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * The prompt block. Exported for the test that pins what a model is told when
 * there is no description to give it.
 *
 * The closing sentence is not filler. Without it a model treats a two-sentence
 * summary as the whole of what the image contains and answers from the summary
 * — which is exactly the failure "describe the attached image" is used to catch.
 */
export function renderAttachmentBlock(
  staged: StagedAttachment[],
  visionPrepass: VisionPrepassStatus,
): string | null {
  if (staged.length === 0) return null;
  const plural = staged.length === 1 ? 'image' : 'images';
  const lines: string[] = [
    `The user attached ${staged.length} ${plural} to this message. ` +
      `${staged.length === 1 ? 'It is' : 'They are'} already in the workspace at the ` +
      `${staged.length === 1 ? 'path' : 'paths'} below — read ${staged.length === 1 ? 'it' : 'them'} ` +
      'with your file tools, or copy into the app, exactly as you would any other file.',
    '',
  ];
  staged.forEach((item, index) => {
    lines.push(`${index + 1}. ${item.path}  (${item.contentType}, ${humanBytes(item.bytes)})`);
    if (item.description) {
      lines.push(`   ${item.description.replace(/\s*\n\s*/g, ' ').trim()}`);
    } else {
      lines.push('   (no description available — open the file to see what it shows)');
    }
  });
  lines.push('');
  if (visionPrepass === 'skipped') {
    lines.push(
      'No automatic description was produced for these files (image description is ' +
        'not configured on this deployment). Open them yourself before answering ' +
        'anything about what they contain.',
    );
  } else {
    lines.push(
      'The descriptions above are a summary, not a substitute for the file. Open the ' +
        'image when the detail matters.',
    );
  }
  return lines.join('\n');
}

/**
 * Is a vision pre-pass possible at all on this deployment?
 *
 * Read off config rather than probed, because the answer has to be available
 * before any work is done — `POST /threads/:id/turns` reports it in its 202 —
 * and because the failure mode of guessing is worse than the cost of being
 * explicit: a caller told the pre-pass ran, when there was never a key, would
 * read an empty description as "the model saw nothing in the image".
 */
export function visionPrepassConfigured(
  openrouter: Pick<AppConfig['openrouter'], 'apiKey' | 'visionModel'>,
): boolean {
  return Boolean(openrouter.apiKey) && Boolean(openrouter.visionModel);
}

/**
 * Stage a turn's attachments, describe them, and produce the prompt block.
 *
 * NEVER THROWS. Everything here is an accelerant on a turn the user has already
 * asked for; a failure in any of it degrades to a turn with fewer facts, never
 * to a turn that did not happen. The one thing it will not do is lie: a staging
 * failure produces no prompt block, so the model is never pointed at a file
 * that is not on disk.
 */
export async function prepareThreadAttachments(
  deps: ThreadAttachmentDeps,
  input: ThreadAttachmentInput,
): Promise<ThreadAttachmentOutcome> {
  if (input.records.length === 0) {
    return { staged: [], visionPrepass: 'none', promptBlock: null, stageFailed: false };
  }

  // ── 1. The bytes ──────────────────────────────────────────────────────────
  let paths: string[];
  try {
    paths = await deps.attachments.stageIntoContainer(
      input.containerId,
      input.workspaceId,
      input.runId,
      input.records,
    );
  } catch (err) {
    // The turn continues WITHOUT knowing about the images. See the header: a
    // prompt naming files that do not exist costs the model a read, an error
    // and a recovery, and it cannot tell that from a file it lacks permission
    // for.
    deps.log.error(
      { err, runId: input.runId, workspaceId: input.workspaceId, count: input.records.length },
      'thread_attachment_stage_failed',
    );
    return { staged: [], visionPrepass: 'none', promptBlock: null, stageFailed: true };
  }

  const staged: StagedAttachment[] = input.records.map((record, index) => ({
    id: record.id,
    // Positional: `stageIntoContainer` builds its tar in the order it was given
    // and returns the paths in that same order. The fallback is defensive only.
    path: paths[index] ?? `${ATTACHMENT_STAGE_DIR}/${record.id}`,
    contentType: record.contentType,
    bytes: record.bytes,
    description: null,
  }));

  // ── 2. The descriptions ───────────────────────────────────────────────────
  if (!visionPrepassConfigured(deps.config.openrouter)) {
    deps.log.info(
      { runId: input.runId, count: staged.length },
      'thread_attachment_vision_prepass_skipped',
    );
    return {
      staged,
      visionPrepass: 'skipped',
      promptBlock: renderAttachmentBlock(staged, 'skipped'),
      stageFailed: false,
    };
  }

  const recorder = new SideCallRecorder({
    generationId: input.runId,
    projectId: input.workspaceId,
    userId: input.userId,
    // A turn's pre-pass is charged to the turn, and a thread turn after the
    // first is a refinement in every other ledger row it writes. This one has
    // no way to know which turn it is, and `false` is the value that cannot
    // over-claim: `is_refinement` is read as "this was iteration, not a first
    // build", and a wrong true there would move first-build spend out of the
    // bucket everyone counts.
    isRefinement: false,
  });

  let described = 0;
  for (const item of staged) {
    const record = input.records.find((r) => r.id === item.id);
    if (!record) continue;
    const text = await deps.attachments.describeForGeneration([record], {
      apiKey: deps.config.openrouter.apiKey,
      model: deps.config.openrouter.visionModel,
      timeoutMs: deps.config.openrouter.visionTimeoutMs,
      appUrl: deps.config.github.frontendUrl,
      systemPrompt: TURN_VISION_SYSTEM_PROMPT,
      instruction: 'Keep it to a few sentences.',
      maxTokens: TURN_VISION_MAX_TOKENS,
      onUsage: (usage: RecordedUsage) => recorder.record('vision_prepass', usage),
    });
    if (text && text.trim()) {
      item.description = text.trim();
      described += 1;
    }
  }

  // The ledger write is best-effort and the turn never waits on its outcome
  // being useful — but it is AWAITED, because the run this belongs to is about
  // to start and a row that lands after the charge has been computed is a row
  // the user was not billed for.
  const rows = recorder.drain();
  if (rows.length > 0 && deps.llmUsage) {
    await deps.llmUsage.insertCallEvents(rows).catch((err: unknown) => {
      deps.log.warn(
        { err, runId: input.runId, workspaceId: input.workspaceId },
        'thread_attachment_vision_ledger_write_failed',
      );
    });
  }

  const visionPrepass: VisionPrepassStatus =
    described === staged.length ? 'ok' : described === 0 ? 'failed' : 'partial';

  deps.log.info(
    {
      runId: input.runId,
      workspaceId: input.workspaceId,
      count: staged.length,
      described,
      calls: rows.length,
      visionPrepass,
    },
    'thread_attachment_vision_prepass',
  );

  return {
    staged,
    visionPrepass,
    promptBlock: renderAttachmentBlock(staged, visionPrepass),
    stageFailed: false,
  };
}
