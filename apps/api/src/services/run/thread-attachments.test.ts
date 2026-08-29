// The turn's image pre-pass: staging, description, metering, injection. (T107.)
//
// Everything here is about DEGRADATION, because that is the whole design: three
// steps that fail for unrelated reasons, and the useful part of the turn has to
// survive any of them failing. The tests are therefore mostly "what does the
// model get told when X did not happen", which is the question a live run cannot
// answer cheaply — a deployment either has a vision key or it does not.

import { describe, it, expect, vi } from 'vitest';
import type { AttachmentRecord } from '../generation/attachment.repository.js';
import type { LlmCallRow } from '../usage/llm-usage.repository.js';
import {
  prepareThreadAttachments,
  renderAttachmentBlock,
  visionPrepassConfigured,
  type AttachmentPort,
  type ThreadAttachmentDeps,
} from './thread-attachments.js';
import { renderThreadPrompt } from './thread-policy.js';

const RUN = 'run-1';
const WORKSPACE = 'ws-1';
const USER = 'user-1';
const CONTAINER = 'ctr-1';

function record(id: string, over: Partial<AttachmentRecord> = {}): AttachmentRecord {
  return {
    id,
    userId: USER,
    storageKey: `attachments/${USER}/${id}.png`,
    contentType: 'image/png',
    bytes: 2048,
    projectId: WORKSPACE,
    generationId: null,
    threadId: 'th-1',
    createdAt: new Date('2026-08-29T10:00:00Z'),
    attachedAt: null,
    ...over,
  };
}

const LOG = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;

interface Harness {
  deps: ThreadAttachmentDeps;
  staged: Array<{ containerId: string; workspaceId: string; runId: string; ids: string[] }>;
  described: Array<{ ids: string[]; cfg: Record<string, unknown> }>;
  ledger: LlmCallRow[];
}

function harness(
  over: {
    apiKey?: string;
    visionModel?: string;
    describe?: (ids: string[]) => string | null;
    stageThrows?: boolean;
    usage?: boolean;
  } = {},
): Harness {
  const staged: Harness['staged'] = [];
  const described: Harness['described'] = [];
  const ledger: LlmCallRow[] = [];

  const attachments: AttachmentPort = {
    stageIntoContainer: (async (
      containerId: string,
      workspaceId: string,
      runId: string,
      records: AttachmentRecord[],
    ) => {
      if (over.stageThrows) throw new Error('putArchive: no such container');
      staged.push({ containerId, workspaceId, runId, ids: records.map((r) => r.id) });
      return records.map((r) => `/app/.attachments/${r.id}.png`);
    }) as unknown as AttachmentPort['stageIntoContainer'],
    describeForGeneration: (async (
      records: AttachmentRecord[],
      cfg: Record<string, unknown> & { onUsage?: (u: Record<string, unknown>) => void },
    ) => {
      described.push({ ids: records.map((r) => r.id), cfg });
      // A real call reports usage whether or not it produces text — an empty
      // completion still costs input tokens, and the ledger has to see it.
      if (over.usage !== false) {
        cfg.onUsage?.({
          caller: 'image_describe',
          model: 'google/gemini-2.5-flash',
          tokensIn: 900,
          tokensOut: 40,
          costUsd: 0.00021,
          latencyMs: 700,
          finishReason: 'stop',
          providerGenId: 'gen-abc',
          providerName: 'Google',
          servedModel: 'google/gemini-2.5-flash',
        });
      }
      return over.describe ? over.describe(records.map((r) => r.id)) : 'A dark hero section.';
    }) as unknown as AttachmentPort['describeForGeneration'],
  };

  return {
    staged,
    described,
    ledger,
    deps: {
      log: LOG,
      config: {
        openrouter: {
          apiKey: over.apiKey ?? 'sk-test',
          visionModel: over.visionModel ?? 'google/gemini-2.5-flash',
          visionTimeoutMs: 30_000,
        },
        github: { frontendUrl: 'https://app.test' },
      } as never,
      attachments,
      llmUsage: {
        insertCallEvents: async (rows: LlmCallRow[]) => {
          ledger.push(...rows);
          return rows.length;
        },
      },
    },
  };
}

interface PrepareInput {
  containerId: string;
  workspaceId: string;
  runId: string;
  userId: string;
  records: AttachmentRecord[];
}

const input = (records: AttachmentRecord[]): PrepareInput => ({
  containerId: CONTAINER,
  workspaceId: WORKSPACE,
  runId: RUN,
  userId: USER,
  records,
});

describe('staging', () => {
  it('puts every image in the container and reports its in-container path', async () => {
    const h = harness();
    const out = await prepareThreadAttachments(h.deps, input([record('a'), record('b')]));

    expect(h.staged).toEqual([
      { containerId: CONTAINER, workspaceId: WORKSPACE, runId: RUN, ids: ['a', 'b'] },
    ]);
    expect(out.staged.map((s) => s.path)).toEqual([
      '/app/.attachments/a.png',
      '/app/.attachments/b.png',
    ]);
    expect(out.stageFailed).toBe(false);
  });

  it('tells the model NOTHING when the bytes could not be staged', async () => {
    // A prompt naming files that are not on disk costs the model a read, an
    // error and a recovery — and it cannot tell that from a permissions
    // failure. Better to run the turn without the images than to lie about
    // where they are.
    const h = harness({ stageThrows: true });
    const out = await prepareThreadAttachments(h.deps, input([record('a')]));

    expect(out.stageFailed).toBe(true);
    expect(out.promptBlock).toBeNull();
    expect(out.staged).toEqual([]);
    expect(h.described).toEqual([]);
  });

  it('does nothing at all when nothing is attached', async () => {
    const h = harness();
    const out = await prepareThreadAttachments(h.deps, input([]));
    expect(out).toEqual({ staged: [], visionPrepass: 'none', promptBlock: null, stageFailed: false });
    expect(h.staged).toEqual([]);
  });
});

describe('the vision pre-pass', () => {
  it('describes each image with ONE call per image', async () => {
    // Two attachments on a chat turn are usually two different things, and one
    // merged description cannot be attached to either path.
    const h = harness();
    const out = await prepareThreadAttachments(h.deps, input([record('a'), record('b')]));

    expect(h.described.map((d) => d.ids)).toEqual([['a'], ['b']]);
    expect(out.visionPrepass).toBe('ok');
    expect(out.staged.every((s) => s.description === 'A dark hero section.')).toBe(true);
  });

  it('asks for a SHORT description, not the image-to-app rebuild spec', async () => {
    const h = harness();
    await prepareThreadAttachments(h.deps, input([record('a')]));
    const cfg = h.described[0]?.cfg ?? {};
    expect(String(cfg['systemPrompt'])).toContain('2-4 sentences');
    expect(cfg['maxTokens']).toBe(400);
  });

  it('SKIPS cleanly with no api key, and still stages the files', async () => {
    const h = harness({ apiKey: '' });
    const out = await prepareThreadAttachments(h.deps, input([record('a')]));

    expect(out.visionPrepass).toBe('skipped');
    expect(h.described).toEqual([]);
    expect(h.staged).toHaveLength(1);
    // …and the model is TOLD there is no description rather than left to read
    // the silence as "there was nothing in the image".
    expect(out.promptBlock).toContain('/app/.attachments/a.png');
    expect(out.promptBlock).toContain('no description available');
    expect(out.promptBlock).toContain('not configured on this deployment');
  });

  it('skips with a key but no model configured', async () => {
    const h = harness({ visionModel: '' });
    const out = await prepareThreadAttachments(h.deps, input([record('a')]));
    expect(out.visionPrepass).toBe('skipped');
    expect(visionPrepassConfigured({ apiKey: 'k', visionModel: '' })).toBe(false);
    expect(visionPrepassConfigured({ apiKey: '', visionModel: 'm' })).toBe(false);
    expect(visionPrepassConfigured({ apiKey: 'k', visionModel: 'm' })).toBe(true);
  });

  it('reports `failed` when the model was configured and produced nothing', async () => {
    const h = harness({ describe: () => null });
    const out = await prepareThreadAttachments(h.deps, input([record('a')]));
    expect(out.visionPrepass).toBe('failed');
    // The files are staged either way — a failed description is not a failed
    // attachment.
    expect(h.staged).toHaveLength(1);
  });

  it('reports `partial` when only some images were described', async () => {
    const h = harness({ describe: (ids) => (ids[0] === 'a' ? 'A screenshot.' : null) });
    const out = await prepareThreadAttachments(h.deps, input([record('a'), record('b')]));
    expect(out.visionPrepass).toBe('partial');
    expect(out.staged[0]?.description).toBe('A screenshot.');
    expect(out.staged[1]?.description).toBeNull();
  });
});

describe('the ledger', () => {
  it('meters every pre-pass call against the RUN, under vision_prepass', async () => {
    const h = harness();
    await prepareThreadAttachments(h.deps, input([record('a'), record('b')]));

    expect(h.ledger).toHaveLength(2);
    expect(h.ledger[0]).toMatchObject({
      run_id: RUN,
      workspace_id: WORKSPACE,
      user_id: USER,
      stage: 'vision_prepass',
      model: 'google/gemini-2.5-flash',
      provider_name: 'Google',
      cost_usd: '0.000210',
    });
    // NEGATIVE, DESCENDING — the engine owns 0..N on `(run_id, call_index)` and
    // a collision there is silently dropped by the ON CONFLICT DO NOTHING
    // ingest, which turns a reporting gap into one that also looks fixed.
    const indexes = h.ledger.map((r) => r.call_index);
    expect(indexes.every((i) => i < 0)).toBe(true);
    expect(new Set(indexes).size).toBe(2);
  });

  it('writes nothing when the pre-pass was skipped', async () => {
    const h = harness({ apiKey: '' });
    await prepareThreadAttachments(h.deps, input([record('a')]));
    expect(h.ledger).toEqual([]);
  });

  it('still describes when there is no ledger to write to', async () => {
    const h = harness();
    const deps = { ...h.deps };
    delete (deps as { llmUsage?: unknown }).llmUsage;
    const out = await prepareThreadAttachments(deps, input([record('a')]));
    expect(out.visionPrepass).toBe('ok');
  });
});

describe('what the model is told', () => {
  it('names the path, the type and the size of every image', async () => {
    const h = harness();
    const out = await prepareThreadAttachments(
      h.deps,
      input([record('a', { bytes: 12_800, contentType: 'image/png' })]),
    );
    expect(out.promptBlock).toContain('/app/.attachments/a.png');
    expect(out.promptBlock).toContain('image/png');
    expect(out.promptBlock).toContain('12.5 KB');
    expect(out.promptBlock).toContain('A dark hero section.');
    expect(out.promptBlock).toContain('not a substitute');
  });

  it('flattens a multi-line description onto its own single line', async () => {
    // The block is read as a list; a description with its own newlines would
    // break the numbering the model is following.
    const h = harness({ describe: () => 'Line one.\n\n  Line two.' });
    const out = await prepareThreadAttachments(h.deps, input([record('a')]));
    expect(out.promptBlock).toContain('Line one. Line two.');
  });

  it('renders nothing at all for an empty list', () => {
    expect(renderAttachmentBlock([], 'none')).toBeNull();
  });
});

describe('injection into the turn prompt', () => {
  it('goes BEFORE the user’s words, on a cold session, after the preamble', async () => {
    const h = harness();
    const out = await prepareThreadAttachments(h.deps, input([record('a')]));
    const prompt = renderThreadPrompt({
      intent: 'build',
      prompt: 'add it as the hero image',
      warmSession: false,
      context: [out.promptBlock],
    });
    expect(prompt.indexOf('existing project at /app')).toBeLessThan(
      prompt.indexOf('/app/.attachments/a.png'),
    );
    expect(prompt.indexOf('/app/.attachments/a.png')).toBeLessThan(
      prompt.indexOf('add it as the hero image'),
    );
  });

  it('is STILL injected on a warm session, unlike the preamble', async () => {
    // The preamble describes the world and is said once; a context block
    // describes THIS message and a warm session has never seen it. Dropping it
    // would make attachments work on turn one and silently stop on turn two.
    const h = harness();
    const out = await prepareThreadAttachments(h.deps, input([record('a')]));
    const prompt = renderThreadPrompt({
      intent: 'build',
      prompt: 'and again here',
      warmSession: true,
      context: [out.promptBlock],
    });
    expect(prompt).not.toContain('existing project at /app');
    expect(prompt).toContain('/app/.attachments/a.png');
    expect(prompt.endsWith('and again here')).toBe(true);
  });

  it('changes nothing for a turn with no context', () => {
    expect(renderThreadPrompt({ intent: 'chat', prompt: 'hello', warmSession: true })).toBe('hello');
    expect(
      renderThreadPrompt({ intent: 'chat', prompt: 'hello', warmSession: true, context: [null, ''] }),
    ).toBe('hello');
  });

  it('joins several blocks — an import and an attachment can arrive together', () => {
    const prompt = renderThreadPrompt({
      intent: 'build',
      prompt: 'build the homepage',
      warmSession: true,
      context: ['DESIGN BRIEF', 'ATTACHED IMAGES'],
    });
    expect(prompt).toBe('DESIGN BRIEF\n\nATTACHED IMAGES\n\nbuild the homepage');
  });
});
