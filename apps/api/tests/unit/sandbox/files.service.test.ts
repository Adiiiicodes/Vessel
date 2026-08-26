import { describe, it, expect, vi } from 'vitest';
import { Readable } from 'node:stream';
import type Dockerode from 'dockerode';
import { FilesService } from '../../../src/services/sandbox/files.service.js';

// Terminating marker the tree-scan script echoes once BOTH find passes finish.
// Its absence is how listTree knows the scan was cut short (timeout) rather than
// simply short — so every "complete scan" fixture below must end with it.
const SCAN_DONE = '__MD_TREE_SCAN_DONE__\n';

// Build a Docker-multiplexed log chunk: [streamType(1), 0,0,0, size(4), payload]
function makeDockerChunk(text: string, streamType = 1): Buffer {
  const payload = Buffer.from(text);
  const header = Buffer.alloc(8);
  header[0] = streamType;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

function makeExecMock(stdoutText: string, exitCode = 0): { exec: ReturnType<typeof vi.fn>; getContainer: ReturnType<typeof vi.fn> } {
  const stream = Readable.from([makeDockerChunk(stdoutText)]);
  const exec = vi.fn().mockResolvedValue({
    start: vi.fn().mockResolvedValue(stream),
    inspect: vi.fn().mockResolvedValue({ ExitCode: exitCode, Pid: 12345, Running: false }),
    id: 'exec-1',
  });
  const getContainer = vi.fn().mockReturnValue({ exec });
  return { exec, getContainer };
}

describe('FilesService.listTree', () => {
  it('parses find output into a nested tree relative to /app', async () => {
    const { getContainer } = makeExecMock(
      'd\t/app/src\n' +
      'f\t/app/src/index.ts\n' +
      'd\t/app/src/pages\n' +
      'f\t/app/src/pages/home.tsx\n' +
      'f\t/app/package.json\n' +
      SCAN_DONE,
    );
    const docker = { getContainer } as unknown as Dockerode;

    const svc = new FilesService(docker);
    const result = await svc.listTree('container-abc');

    expect(result.root).toBe('/app');
    expect(result.truncated).toBe(false);
    expect(result.tree).toEqual([
      {
        name: 'src',
        path: 'src',
        kind: 'dir',
        children: [
          {
            name: 'pages',
            path: 'src/pages',
            kind: 'dir',
            children: [
              { name: 'home.tsx', path: 'src/pages/home.tsx', kind: 'file' },
            ],
          },
          { name: 'index.ts', path: 'src/index.ts', kind: 'file' },
        ],
      },
      { name: 'package.json', path: 'package.json', kind: 'file' },
    ]);
  });

  it('uses sh -c with a BusyBox-compatible find script including all exclusions', async () => {
    const { exec, getContainer } = makeExecMock('');
    const docker = { getContainer } as unknown as Dockerode;

    await new FilesService(docker).listTree('container-abc');

    expect(exec).toHaveBeenCalledTimes(1);
    const argv = exec.mock.calls[0]![0]!.Cmd as string[];
    expect(Array.isArray(argv)).toBe(true);
    // Outer wrapper: ['timeout', '<secs>', 'sh', '-c', <script>]
    expect(argv[0]).toBe('timeout');
    expect(argv[2]).toBe('sh');
    expect(argv[3]).toBe('-c');
    const script = argv[4] as string;
    // Script must embed all exclusion patterns and run two typed find passes
    expect(script).toContain('find /app');
    expect(script).toContain('*/node_modules');
    expect(script).toContain('*/node_modules/*');
    expect(script).toContain('*/.git');
    expect(script).toContain('*/.next');
    expect(script).toContain('*/dist');
    expect(script).toContain('*/build');
    expect(script).toContain('*/.cache');
    expect(script).toContain('*/.turbo');
    expect(script).toContain('*/.pnpm-store');
    expect(script).toContain('-type d');
    expect(script).toContain('-type f');
    // awk prefixes: d<tab> for dirs, f<tab> for files
    expect(script).toContain('"d\\t"');
    expect(script).toContain('"f\\t"');
  });

  // `-not -path` still WALKS every excluded subtree (one predicate evaluation per
  // file inside node_modules/.git/.venv/…), which is what put the 60s backstop in
  // play on a real cloned repo. `-prune` stops the descent at the directory.
  it('prunes excluded trees instead of merely not printing them', async () => {
    const { exec, getContainer } = makeExecMock(SCAN_DONE);
    const docker = { getContainer } as unknown as Dockerode;

    await new FilesService(docker).listTree('container-abc');
    const script = (exec.mock.calls[0]![0]!.Cmd as string[])[4] as string;

    expect(script).toContain('-prune');
    expect(script).not.toContain('-not -path');
    // Heavy trees that pushed real repos toward the entry cap.
    for (const pattern of ['*/.venv', '*/vendor', '*/coverage', '*/.yarn', '*/.expo']) {
      expect(script).toContain(pattern);
    }
  });

  // THE truncation-order bug: the two find passes are sequential and the caller
  // caps the COMBINED output, so whichever pass runs second is what gets dropped.
  // Directories ran first, so a dir-heavy tree spent the whole budget on folders
  // and the user's code vanished from the tab.
  it('emits the file pass BEFORE the directory pass', async () => {
    const { exec, getContainer } = makeExecMock(SCAN_DONE);
    const docker = { getContainer } as unknown as Dockerode;

    await new FilesService(docker).listTree('container-abc');
    const script = (exec.mock.calls[0]![0]!.Cmd as string[])[4] as string;

    expect(script.indexOf('-type f')).toBeLessThan(script.indexOf('-type d'));
    // …and the completeness marker is the last thing the script does.
    expect(script.trimEnd().endsWith("echo '__MD_TREE_SCAN_DONE__'")).toBe(true);
  });

  it('truncates after 5000 entries', async () => {
    const lines = Array.from({ length: 6000 }, (_, i) => `f\t/app/file-${i}.ts`).join('\n');
    const { getContainer } = makeExecMock(`${lines}\n${SCAN_DONE}`);
    const docker = { getContainer } as unknown as Dockerode;

    const result = await new FilesService(docker).listTree('container-abc');

    expect(result.truncated).toBe(true);
    function countFiles(nodes: typeof result.tree): number {
      return nodes.reduce((acc, n) => acc + (n.kind === 'file' ? 1 : 0) + countFiles(n.children ?? []), 0);
    }
    expect(countFiles(result.tree)).toBe(5000);
  });

  // Regression for "only frontend/package.json showed up". A half-restructured
  // monorepo is DIRECTORY-heavy; every one of its files must still be listed.
  it('keeps every file when a dir-heavy tree blows past the entry cap', async () => {
    const files = [
      'f\t/app/website/package.json',
      'f\t/app/website/frontend/package.json',
      'f\t/app/website/frontend/src/App.tsx',
      'f\t/app/website/backend/package.json',
      'f\t/app/website/backend/src/server.js',
      'f\t/app/mobile-app/package.json',
    ];
    // 5000 empty directories — on their own they would exhaust the whole budget.
    const dirs = Array.from({ length: 5000 }, (_, i) => `d\t/app/website/fixtures/dir-${i}`);
    const { getContainer } = makeExecMock(
      `${[...files, ...dirs].join('\n')}\n${SCAN_DONE}`,
    );
    const docker = { getContainer } as unknown as Dockerode;

    const result = await new FilesService(docker).listTree('container-abc');

    // Over the cap, so the drop is reported…
    expect(result.truncated).toBe(true);
    // …but what got dropped is EMPTY DIRECTORIES, never the code.
    const paths = new Set<string>();
    (function walk(nodes: typeof result.tree): void {
      for (const n of nodes) {
        if (n.kind === 'file') paths.add(n.path);
        walk(n.children ?? []);
      }
    })(result.tree);
    expect(paths).toEqual(
      new Set([
        'website/package.json',
        'website/frontend/package.json',
        'website/frontend/src/App.tsx',
        'website/backend/package.json',
        'website/backend/src/server.js',
        'mobile-app/package.json',
      ]),
    );
    // Parent dirs are reconstructed from the file paths even with no dir line kept.
    expect(result.tree.map((n) => n.path).sort()).toEqual(['mobile-app', 'website']);
  });

  // A scan killed by its own `timeout 60` yields a partial listing. Reporting that
  // as truncated:false is the exact dishonesty the marker exists to close.
  it('reports truncated=true when the scan never reached its completion marker', async () => {
    const { getContainer } = makeExecMock('f\t/app/package.json\nf\t/app/src/index.ts\n');
    const docker = { getContainer } as unknown as Dockerode;

    const result = await new FilesService(docker).listTree('container-abc');

    expect(result.truncated).toBe(true);
    expect(result.tree.length).toBeGreaterThan(0);
  });

  it('never surfaces the completion marker as a tree entry', async () => {
    const { getContainer } = makeExecMock(`f\t/app/package.json\n${SCAN_DONE}`);
    const docker = { getContainer } as unknown as Dockerode;

    const result = await new FilesService(docker).listTree('container-abc');

    expect(result.truncated).toBe(false);
    expect(result.tree).toEqual([{ name: 'package.json', path: 'package.json', kind: 'file' }]);
  });

  it('orders directories before files even when alphabet would invert it', async () => {
    // 'aardvark.txt' alphabetically precedes 'zebras' (dir).
    // Dirs-first ordering must put 'zebras' before 'aardvark.txt'.
    const { getContainer } = makeExecMock(
      'f\t/app/aardvark.txt\n' +
      'd\t/app/zebras\n' +
      'f\t/app/zebras/baby.txt\n' +
      SCAN_DONE,
    );
    const docker = { getContainer } as unknown as Dockerode;

    const result = await new FilesService(docker).listTree('container-abc');

    expect(result.tree).toEqual([
      {
        name: 'zebras',
        path: 'zebras',
        kind: 'dir',
        children: [
          { name: 'baby.txt', path: 'zebras/baby.txt', kind: 'file' },
        ],
      },
      { name: 'aardvark.txt', path: 'aardvark.txt', kind: 'file' },
    ]);
  });
});

describe('FilesService.readContent — text and too_large', () => {
  function makeStatThenContent(statText: string, statExit: number, contentText: string): { exec: ReturnType<typeof vi.fn>; getContainer: ReturnType<typeof vi.fn> } {
    const exec = vi.fn();
    let call = 0;
    exec.mockImplementation(async () => {
      const isStatCall = call === 0;
      call += 1;
      const out = isStatCall ? statText : contentText;
      const stream = Readable.from([makeDockerChunk(out)]);
      return {
        start: vi.fn().mockResolvedValue(stream),
        inspect: vi.fn().mockResolvedValue({ ExitCode: isStatCall ? statExit : 0, Pid: 1, Running: false }),
        id: 'exec-x',
      };
    });
    const getContainer = vi.fn().mockReturnValue({ exec });
    return { exec, getContainer };
  }

  it('rejects an invalid relative path with kind=invalid_path', async () => {
    const { getContainer } = makeStatThenContent('0\n', 0, '');
    const docker = { getContainer } as unknown as Dockerode;

    const svc = new FilesService(docker);
    await expect(svc.readContent('container-abc', '../etc/passwd')).rejects.toMatchObject({
      kind: 'invalid_path',
    });
  });

  it('returns kind=not_found when stat exits non-zero', async () => {
    const { getContainer } = makeStatThenContent('', 1, '');
    const docker = { getContainer } as unknown as Dockerode;

    await expect(new FilesService(docker).readContent('container-abc', 'missing.ts'))
      .rejects.toMatchObject({ kind: 'not_found' });
  });

  it('returns text content for a small text file', async () => {
    const { getContainer } = makeStatThenContent('42\n', 0, 'hello world\n');
    const docker = { getContainer } as unknown as Dockerode;

    const result = await new FilesService(docker).readContent('container-abc', 'src/index.ts');

    expect(result).toEqual({
      path: 'src/index.ts',
      kind: 'text',
      size: 42,
      content: 'hello world\n',
      truncated: false,
    });
  });

  it('returns too_large when size > 1MB and not an image', async () => {
    const oversized = 1_048_577;
    const { getContainer } = makeStatThenContent(`${oversized}\n`, 0, '');
    const docker = { getContainer } as unknown as Dockerode;

    const result = await new FilesService(docker).readContent('container-abc', 'big.log');

    expect(result).toEqual({
      path: 'big.log',
      kind: 'too_large',
      size: oversized,
    });
  });

  it('passes argv array to head -c with the right cap (1MB for text)', async () => {
    const { exec, getContainer } = makeStatThenContent('100\n', 0, 'small');
    const docker = { getContainer } as unknown as Dockerode;

    await new FilesService(docker).readContent('container-abc', 'src/index.ts');

    expect(exec).toHaveBeenCalledTimes(2);
    const statArgv = exec.mock.calls[0]![0]!.Cmd as string[];
    expect(statArgv).toEqual([
      'timeout', '60',
      'stat', '-c', '%s', '/app/src/index.ts',
    ]);
    const contentArgv = exec.mock.calls[1]![0]!.Cmd as string[];
    expect(contentArgv).toEqual([
      'timeout', '60',
      'head', '-c', '1048576', '/app/src/index.ts',
    ]);
  });

  it('marks truncated=true when stat reports >1MB but it is an oversized image (still too_large)', async () => {
    const oversized = 600_000;
    const { getContainer } = makeStatThenContent(`${oversized}\n`, 0, '');
    const docker = { getContainer } as unknown as Dockerode;

    const result = await new FilesService(docker).readContent('container-abc', 'logo.png');
    expect(result).toEqual({ path: 'logo.png', kind: 'too_large', size: oversized });
  });
});

describe('FilesService.readContent — image and binary', () => {
  function makeStatThenBinary(statText: string, contentBytes: Buffer): { exec: ReturnType<typeof vi.fn>; getContainer: ReturnType<typeof vi.fn> } {
    const exec = vi.fn();
    let call = 0;
    exec.mockImplementation(async () => {
      const isStatCall = call === 0;
      call += 1;
      if (isStatCall) {
        const stream = Readable.from([makeDockerChunk(statText)]);
        return {
          start: vi.fn().mockResolvedValue(stream),
          inspect: vi.fn().mockResolvedValue({ ExitCode: 0, Pid: 1, Running: false }),
          id: 'exec-stat',
        };
      }
      // Binary content — frame raw bytes in Docker mux
      const header = Buffer.alloc(8);
      header[0] = 1;
      header.writeUInt32BE(contentBytes.length, 4);
      const framed = Buffer.concat([header, contentBytes]);
      const stream = Readable.from([framed]);
      return {
        start: vi.fn().mockResolvedValue(stream),
        inspect: vi.fn().mockResolvedValue({ ExitCode: 0, Pid: 1, Running: false }),
        id: 'exec-content',
      };
    });
    const getContainer = vi.fn().mockReturnValue({ exec });
    return { exec, getContainer };
  }

  it('returns kind=image with data URL for a small PNG', async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const { getContainer } = makeStatThenBinary('8\n', pngBytes);
    const docker = { getContainer } as unknown as Dockerode;

    const result = await new FilesService(docker).readContent('container-abc', 'logo.png');

    expect(result.kind).toBe('image');
    if (result.kind === 'image') {
      expect(result.mime).toBe('image/png');
      expect(result.size).toBe(8);
      expect(result.dataUrl).toBe('data:image/png;base64,iVBORw0KGgo=');
    }
  });

  it('returns kind=image for .svg with the right mime', async () => {
    const svgBytes = Buffer.from('<svg></svg>');
    const { getContainer } = makeStatThenBinary(`${svgBytes.length}\n`, svgBytes);
    const docker = { getContainer } as unknown as Dockerode;

    const result = await new FilesService(docker).readContent('container-abc', 'icon.svg');

    expect(result.kind).toBe('image');
    if (result.kind === 'image') expect(result.mime).toBe('image/svg+xml');
  });

  it('returns kind=binary for a non-image file containing null bytes', async () => {
    const binBytes = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x00, 0x00, 0x00]); // ELF header
    const { getContainer } = makeStatThenBinary(`${binBytes.length}\n`, binBytes);
    const docker = { getContainer } as unknown as Dockerode;

    const result = await new FilesService(docker).readContent('container-abc', 'a.out');

    expect(result.kind).toBe('binary');
    if (result.kind === 'binary') expect(result.size).toBe(8);
  });

  it('uses the 500KB cap for image fetches', async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const { exec, getContainer } = makeStatThenBinary('100\n', pngBytes);
    const docker = { getContainer } as unknown as Dockerode;

    await new FilesService(docker).readContent('container-abc', 'logo.png');

    const contentArgv = exec.mock.calls[1]![0]!.Cmd as string[];
    expect(contentArgv).toEqual([
      'timeout', '60',
      'head', '-c', '524288', '/app/logo.png',
    ]);
  });
});

describe('FilesService.streamArchive', () => {
  // Minimal stand-in for dockerode's Modem#demuxStream: splits the same
  // 8-byte-framed protocol makeDockerChunk() produces into stdout/stderr sinks.
  function fakeModem() {
    return {
      demuxStream(
        source: Readable,
        stdoutSink: NodeJS.WritableStream,
        stderrSink: NodeJS.WritableStream,
      ) {
        source.on('data', (buf: Buffer) => {
          let off = 0;
          while (off + 8 <= buf.length) {
            const streamType = buf[off]!;
            const size = buf.readUInt32BE(off + 4);
            const payload = buf.subarray(off + 8, off + 8 + size);
            (streamType === 1 ? stdoutSink : stderrSink).write(payload);
            off += 8 + size;
          }
        });
      },
    };
  }

  function makeArchiveExecMock(
    stdoutText: string,
    exitCode: number,
    stderrText = '',
  ): { getContainer: ReturnType<typeof vi.fn>; modem: ReturnType<typeof fakeModem>; inspect: ReturnType<typeof vi.fn> } {
    const chunks = [makeDockerChunk(stdoutText, 1)];
    if (stderrText) chunks.push(makeDockerChunk(stderrText, 2));
    const stream = Readable.from(chunks);
    const inspect = vi.fn().mockResolvedValue({ ExitCode: exitCode, Pid: 1, Running: false });
    const exec = vi.fn().mockResolvedValue({
      start: vi.fn().mockResolvedValue(stream),
      inspect,
      id: 'exec-archive',
    });
    const getContainer = vi.fn().mockReturnValue({ exec });
    return { getContainer, modem: fakeModem(), inspect };
  }

  it('errors the returned stream instead of ending cleanly when tar exits non-zero', async () => {
    const { getContainer, modem, inspect } = makeArchiveExecMock('', 2, 'tar: /app/broken: Cannot stat');
    const docker = { getContainer, modem } as unknown as Dockerode;

    const svc = new FilesService(docker);
    const archiveStream = await svc.streamArchive('container-abc');

    const outcome = await new Promise<'end' | 'error'>((resolve) => {
      archiveStream.on('data', () => {});
      archiveStream.once('end', () => resolve('end'));
      archiveStream.once('error', () => resolve('error'));
    });

    expect(outcome).toBe('error');
    expect(inspect).toHaveBeenCalled();
  });

  it('completes cleanly with gzip bytes when tar exits zero', async () => {
    const { getContainer, modem } = makeArchiveExecMock('some tar bytes here', 0);
    const docker = { getContainer, modem } as unknown as Dockerode;

    const svc = new FilesService(docker);
    const archiveStream = await svc.streamArchive('container-abc');

    const chunks: Buffer[] = [];
    const outcome = await new Promise<'end' | 'error'>((resolve) => {
      archiveStream.on('data', (c) => chunks.push(c as Buffer));
      archiveStream.once('end', () => resolve('end'));
      archiveStream.once('error', () => resolve('error'));
    });

    expect(outcome).toBe('end');
    expect(Buffer.concat(chunks).length).toBeGreaterThan(0);
  });
});
