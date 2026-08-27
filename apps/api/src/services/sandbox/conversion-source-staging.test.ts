// FIX-H2 — the source app's own data files must reach the conversion workspace.
//
// A conversion is a greenfield rebuild driven by the prompt ALONE, and the
// prompt's source-data digest is bounded (~60 rows × a few fields). Run-003
// reproduced all 10 source meal TITLES character-for-character and then invented
// every body — wrong durations, no matching ingredients or steps — and shipped
// `imageUrl: ''` on all 10. Bodies don't fit a prompt; files do, so they are
// staged at /app/.source and the agent transforms them.
//
// These pin what the staging actually writes (content, path, identity), and the
// disposal contract that keeps .source out of everything the user receives.

import { describe, it, expect, vi } from 'vitest';

import { SandboxPipelineService } from './pipeline.service.js';
import { buildDehydrateExcludes } from './volume.service.js';
import { SOURCE_DATA_STAGE_DIR } from '../conversion/prompt-builder.js';
import { WORKSPACE_USER } from './pipeline.service.js';

const CONTAINER = 'cid';
const CTX = { projectId: 'p1', generationId: 'g1' };

type StagingView = {
  stageConversionSourceData(
    containerId: string,
    files: Array<{ path: string; content: string }>,
    ctx: { projectId: string; generationId: string; onChunk?: (t: string) => void },
  ): Promise<void>;
  makeExec(containerId: string, user?: string): (cmd: string) => Promise<string>;
};

function makePipeline(): { view: StagingView; calls: Array<{ user?: string; cmd: string }> } {
  const calls: Array<{ user?: string; cmd: string }> = [];
  const container = { getDockerRef: () => ({}) } as never;
  const config = { neon: { apiKey: 'k', projectId: 'p' }, docker: {}, preview: {}, adminPanel: {} } as never;
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;
  const svc = new SandboxPipelineService({} as never, container, {} as never, config, log);

  const view = svc as unknown as StagingView;
  vi.spyOn(view, 'makeExec').mockImplementation((_cid: string, user?: string) => async (cmd: string) => {
    calls.push(user === undefined ? { cmd } : { user, cmd });
    return '';
  });
  return { view, calls };
}

describe('stageConversionSourceData', () => {
  it('writes each file under /app/.source at its ORIGINAL repo path', async () => {
    const { view, calls } = makePipeline();
    await view.stageConversionSourceData(
      CONTAINER,
      [
        { path: 'data/dummy-data.js', content: 'export const MEALS = [];' },
        { path: 'src/models/meal.js', content: 'class Meal {}' },
      ],
      CTX,
    );

    const script = calls.map((c) => c.cmd).join('\n');
    expect(script).toContain("cat > '/app/.source/data/dummy-data.js'");
    expect(script).toContain("mkdir -p '/app/.source/data'");
    expect(script).toContain("cat > '/app/.source/src/models/meal.js'");
    expect(script).toContain("mkdir -p '/app/.source/src/models'");
    expect(script).toContain('export const MEALS = [];');
    expect(script).toContain('class Meal {}');
  });

  // The file body is data, not shell. A meals data file is full of `$`, quotes
  // and backticks; an expanding heredoc would corrupt exactly the content this
  // fix exists to preserve.
  it('writes the body through a QUOTED heredoc so nothing is expanded', async () => {
    const { view, calls } = makePipeline();
    const body = 'const s = `${price} ${"a"} \\`x\\` $HOME`;';
    await view.stageConversionSourceData(CONTAINER, [{ path: 'data/d.js', content: body }], CTX);

    const write = calls.map((c) => c.cmd).find((c) => c.includes('cat >')) ?? '';
    expect(write).toContain("<<'__ASTRA_SOURCE_EOF__'");
    expect(write).toContain(body);
    expect(write).toContain('\n__ASTRA_SOURCE_EOF__\n');
  });

  // /app is 1777+sticky and the sandbox cannot chown, so anything written for the
  // uid-1100 engine has to be written BY it.
  it('runs every write as the workspace owner (astra)', async () => {
    const { view, calls } = makePipeline();
    await view.stageConversionSourceData(CONTAINER, [{ path: 'data/d.js', content: 'x' }], CTX);
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c.user).toBe(WORKSPACE_USER);
  });

  it('resets a warm container’s stale .source and marks the fresh one read-only', async () => {
    const { view, calls } = makePipeline();
    await view.stageConversionSourceData(CONTAINER, [{ path: 'data/d.js', content: 'x' }], CTX);

    expect(calls[0]?.cmd).toBe('rm -rf /app/.source; mkdir -p /app/.source');
    expect(calls[calls.length - 1]?.cmd).toContain('chmod -R a-w /app/.source');
  });

  it('is a complete no-op when there is nothing to stage', async () => {
    const { view, calls } = makePipeline();
    await view.stageConversionSourceData(CONTAINER, [], CTX);
    expect(calls).toEqual([]);
  });

  it('drops a traversal path instead of writing outside .source', async () => {
    const { view, calls } = makePipeline();
    await view.stageConversionSourceData(
      CONTAINER,
      [
        { path: '../../etc/passwd', content: 'pwned' },
        { path: 'data/ok.js', content: 'fine' },
      ],
      CTX,
    );
    const script = calls.map((c) => c.cmd).join('\n');
    expect(script).not.toContain('pwned');
    expect(script).toContain("cat > '/app/.source/data/ok.js'");
  });

  // Reference material is worth having, never worth losing a run over.
  it('never throws when the container exec fails', async () => {
    const { view } = makePipeline();
    vi.spyOn(view, 'makeExec').mockReturnValue(() => Promise.reject(new Error('container gone')));
    await expect(
      view.stageConversionSourceData(CONTAINER, [{ path: 'data/d.js', content: 'x' }], CTX),
    ).resolves.toBeUndefined();
  });
});

// .source is generation-scoped reference material. It must never reach the user's
// download, their repo, or a resumed workspace — the same disposal .figma gets.
describe('.source is excluded from everything the user receives', () => {
  it('is the dot-dir the prompt names, so tsc/next never compile it', () => {
    expect(SOURCE_DATA_STAGE_DIR).toBe('.source');
    expect(SOURCE_DATA_STAGE_DIR.startsWith('.')).toBe(true);
  });

  it('is excluded from the volume dehydrate, like .figma', () => {
    const excludes = buildDehydrateExcludes();
    expect(excludes).toContain('--exclude="./.source"');
    expect(excludes).toContain('--exclude="./.source/*"');
    expect(excludes).toContain('--exclude="./.figma"');
  });
});
