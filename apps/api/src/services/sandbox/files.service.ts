// FilesService — read-only access to per-project sandbox containers.
// Uses Dockerode container.exec (argv-array for stat/head; sh -c for find).

import type Dockerode from 'dockerode';
import type { FastifyBaseLogger } from 'fastify';
import { PassThrough, type Readable } from 'node:stream';
import { createGzip } from 'node:zlib';
import { resolveSandboxContainer } from './container-launcher.js';
import type { ListTreeResult, TreeNode, FileContent } from './files.types.js';
import { validateRelPath } from '../../utils/safe-path.util.js';

const FIND_EXCLUSIONS = [
  '*/node_modules', '*/node_modules/*',
  '*/.git', '*/.git/*',
  '*/.next', '*/.next/*', '*/.next-verify', '*/.next-verify/*',
  '*/dist', '*/dist/*',
  '*/build', '*/build/*',
  '*/.cache', '*/.cache/*',
  '*/.turbo', '*/.turbo/*',
  '*/.pnpm-store', '*/.pnpm-store/*',
  // Same class as node_modules — vendored dependencies, caches and build
  // artefacts that are regenerable, enormous in entry COUNT, and never
  // interesting in the code tab. Every one of these has been observed pushing a
  // real cloned/imported repo toward the entry cap: `.venv` (python site-packages),
  // `vendor` (Go/PHP/Ruby vendored deps), `coverage` (per-file HTML reports),
  // `.yarn` (Yarn Berry's cache/releases), `.expo` (Metro's cache).
  '*/.venv', '*/.venv/*',
  '*/vendor', '*/vendor/*',
  '*/coverage', '*/coverage/*',
  '*/.yarn', '*/.yarn/*',
  '*/.expo', '*/.expo/*',
  // Astra internals — present in the sandbox /app for the harness to run, but
  // NEVER shown to the user or included in the exported artifact: the session DB,
  // the dehydrate scratch snapshot, the harness steering prompt + template marker,
  // the dev-server supervisor files/log, and the TS incremental build cache.
  '*/.opencode', '*/.opencode/*',
  '*/.astra-engine', '*/.astra-engine/*', '*/.astra', '*/.astra/*',
  '*/__astra_dehydrate_snap__', '*/__astra_dehydrate_snap__/*',
  '*/.figma', '*/.figma/*',
  '*/AGENTS.md',
  '*/.vessel-template',
  // The restructure's original-path → new-path mapping. Platform bookkeeping that
  // delivery reads to rebuild the user's own paths; never their code.
  '*/.vessel-layout.json',
  '*/.dev-server.*',
  '*/.dev.log',
  '*/tsconfig.tsbuildinfo',
];

const TREE_ENTRY_CAP = 5000;
const EXEC_BACKSTOP_SECONDS = 60;
/**
 * Echoed as the LAST line of the tree-scan script. Its absence means the scan did
 * not run to completion — almost always because `timeout EXEC_BACKSTOP_SECONDS`
 * SIGTERM'd the whole `sh -c`. Without it a killed scan produced a silently
 * partial tree reported as `truncated: false`, which is the one thing the flag
 * exists to prevent.
 */
const SCAN_DONE_MARKER = '__MD_TREE_SCAN_DONE__';
// A whole-project tar can take longer than a single stat/head; give it more room.
const ARCHIVE_BACKSTOP_SECONDS = 120;

function buildArchiveArgv(): string[] {
  // tar the project dir to stdout, excluding the same heavy/uninteresting trees
  // the tree listing hides (node_modules, VCS, build output). Uncompressed here;
  // gzip is applied in Node so we don't depend on the image's tar having -z.
  const excludeFlags = FIND_EXCLUSIONS.map((p) => `--exclude=${p}`);
  return [
    'timeout', String(ARCHIVE_BACKSTOP_SECONDS),
    'tar', 'cf', '-',
    ...excludeFlags,
    '-C', '/app', '.',
  ];
}

function buildFindArgv(): string[] {
  // BusyBox find (Alpine/node:alpine images) does not support GNU -printf.
  // We run two passes via sh -c and prefix each line with the type char using awk:
  //   d<TAB>/app/path   for directories
  //   f<TAB>/app/path   for files
  // Patterns are single-quoted inside the script to prevent glob expansion.
  // timeout without --signal uses SIGTERM (BusyBox default) — fine for a find backstop.
  //
  // -prune, NOT -not -path. `-not -path` only suppresses PRINTING an excluded
  // entry: find still walks every file inside node_modules/.git/.venv/… and
  // evaluates the whole predicate list against each one. On a cloned repo that is
  // tens of thousands of stat() calls, which is what made the `timeout` above a
  // live risk. `-prune` stops the descent at the directory itself, so the excluded
  // subtree costs one test instead of one per file. The few FILE patterns in the
  // list (AGENTS.md, .dev.log, …) still work: -prune succeeds on a non-directory
  // and the `-o` keeps the entry from reaching -print.
  const pruneExpr = FIND_EXCLUSIONS.map((pattern) => `-path '${pattern}'`).join(' -o ');
  const base = `find /app -mindepth 1 -maxdepth 12 \\( ${pruneExpr} \\) -prune -o`;
  // FILES FIRST. The two passes are sequential, and the caller caps the combined
  // output at TREE_ENTRY_CAP lines — so whichever pass runs SECOND is the one that
  // gets discarded. With directories first, a dir-heavy tree (a half-restructured
  // monorepo, a repo with deep fixture trees) consumed nearly the entire budget and
  // almost every FILE line was dropped, leaving the code tab showing empty folders
  // and a stray package.json. Files-first inverts that, and nothing is lost:
  // buildNestedTree's ensureDir recreates every parent directory implicitly from a
  // file's path, so a dropped dir line only costs a genuinely EMPTY directory.
  const script =
    `${base} -type f -print | awk '{print "f\\t"$0}'; ` +
    `${base} -type d -print | awk '{print "d\\t"$0}'; ` +
    `echo '${SCAN_DONE_MARKER}'`;
  return ['timeout', String(EXEC_BACKSTOP_SECONDS), 'sh', '-c', script];
}

// Strip Docker multiplex framing: [streamType(1), 0,0,0, size(4), payload]
function* demuxDockerStream(buf: Buffer): Generator<string> {
  let off = 0;
  while (off + 8 <= buf.length) {
    const size = buf.readUInt32BE(off + 4);
    const text = buf.subarray(off + 8, off + 8 + size).toString('utf8');
    yield text;
    off += 8 + size;
  }
}

async function collectStream(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as ArrayBuffer));
  }
  return Buffer.concat(chunks);
}

const TEXT_CONTENT_CAP = 1_048_576; // 1 MiB
const IMAGE_CONTENT_CAP = 524_288;  // 512 KiB

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg']);
const IMAGE_MIME: Record<string, string> = {
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif':  'image/gif',
  '.webp': 'image/webp',
  '.svg':  'image/svg+xml',
};

function getExt(rel: string): string {
  const slash = rel.lastIndexOf('/');
  const base = slash >= 0 ? rel.slice(slash + 1) : rel;
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  return base.slice(dot).toLowerCase();
}

function isImageExt(rel: string): boolean {
  return IMAGE_EXTENSIONS.has(getExt(rel));
}

function imageMime(rel: string): string {
  return IMAGE_MIME[getExt(rel)] ?? 'application/octet-stream';
}

function buildStatArgv(absPath: string): string[] {
  // BusyBox timeout uses positional SECS (no --signal flag needed for stat backstop).
  return ['timeout', String(EXEC_BACKSTOP_SECONDS), 'stat', '-c', '%s', absPath];
}

function buildHeadArgv(absPath: string, maxBytes: number): string[] {
  return ['timeout', String(EXEC_BACKSTOP_SECONDS), 'head', '-c', String(maxBytes), absPath];
}

function extractStdout(buf: Buffer): Buffer {
  const chunks: Buffer[] = [];
  let off = 0;
  while (off + 8 <= buf.length) {
    const sz = buf.readUInt32BE(off + 4);
    const streamType = buf[off]!;
    const payload = buf.subarray(off + 8, off + 8 + sz);
    if (streamType === 1) chunks.push(payload);
    off += 8 + sz;
  }
  return Buffer.concat(chunks);
}

export class FilesService {
  constructor(
    private readonly docker: Dockerode,
    private readonly log?: FastifyBaseLogger,
  ) {}

  async listTree(containerId: string): Promise<ListTreeResult> {
    const container = await resolveSandboxContainer(this.docker, containerId);
    const exec = await container.exec({
      Cmd: buildFindArgv(),
      AttachStdout: true,
      AttachStderr: true,
    });
    const stream = await exec.start({ hijack: true, stdin: false });
    const buf = await collectStream(stream);

    let stdout = '';
    for (const part of demuxDockerStream(buf)) stdout += part;

    const rawLines = stdout.split('\n').filter(l => l.length > 0);
    // The scan ran to completion only if its terminating marker made it out.
    const completed = rawLines.includes(SCAN_DONE_MARKER);
    const lines = rawLines.filter(l => l !== SCAN_DONE_MARKER);

    // Budget FILES first, then spend whatever is left on directories. The script
    // already emits them in that order, but partitioning here makes the guarantee
    // independent of the script's ordering (and of a `timeout` that cut the second
    // pass short): the user's actual code is never the thing that gets dropped.
    const fileLines: string[] = [];
    const dirLines: string[] = [];
    for (const line of lines) {
      (line.startsWith('d\t') ? dirLines : fileLines).push(line);
    }
    const usedLines = fileLines.slice(0, TREE_ENTRY_CAP);
    if (usedLines.length < TREE_ENTRY_CAP) {
      usedLines.push(...dirLines.slice(0, TREE_ENTRY_CAP - usedLines.length));
    }
    // Honest in BOTH directions: entries we deliberately dropped at the cap, and
    // entries we never received because the scan was killed by its own timeout.
    const truncated = !completed || lines.length > TREE_ENTRY_CAP;
    if (!completed) {
      this.log?.warn(
        { containerId, entries: lines.length },
        'files_tree_scan_incomplete',
      );
    }

    const tree = buildNestedTree(usedLines);
    return { root: '/app', tree, truncated };
  }

  async readContent(containerId: string, relPath: string): Promise<FileContent> {
    const validation = validateRelPath(relPath);
    if (!validation.valid) {
      throw { kind: 'invalid_path', reason: validation.reason };
    }
    const safe = validation.normalized;
    const absPath = `/app/${safe}`;

    const container = await resolveSandboxContainer(this.docker, containerId);

    // 1. stat for size
    const statExec = await container.exec({
      Cmd: buildStatArgv(absPath),
      AttachStdout: true,
      AttachStderr: true,
    });
    const statStream = await statExec.start({ hijack: true, stdin: false });
    const statBuf = await collectStream(statStream);
    let statOut = '';
    for (const part of demuxDockerStream(statBuf)) statOut += part;
    const statInfo = await statExec.inspect();
    if ((statInfo.ExitCode ?? 1) !== 0) {
      throw { kind: 'not_found' };
    }
    const size = parseInt(statOut.trim(), 10);
    if (!Number.isFinite(size) || size < 0) {
      throw { kind: 'container_error', message: `stat returned non-numeric size: ${statOut.trim()}` };
    }

    // 2. Decide based on (size, isImage)
    const image = isImageExt(safe);
    if (image && size > IMAGE_CONTENT_CAP) {
      return { path: safe, kind: 'too_large', size };
    }
    if (!image && size > TEXT_CONTENT_CAP) {
      return { path: safe, kind: 'too_large', size };
    }

    if (!image) {
      // Text path: head -c 1MB, sniff for binary (null bytes in first 8KB)
      const cap = TEXT_CONTENT_CAP;
      const headExec = await container.exec({
        Cmd: buildHeadArgv(absPath, cap),
        AttachStdout: true,
        AttachStderr: true,
      });
      const headStream = await headExec.start({ hijack: true, stdin: false });
      const headBuf = await collectStream(headStream);
      const body = extractStdout(headBuf);

      const sniff = body.subarray(0, Math.min(body.length, 8192));
      const hasNull = sniff.includes(0x00);
      if (hasNull) {
        return { path: safe, kind: 'binary', size };
      }
      const content = body.toString('utf8');
      const truncated = body.length === cap && size > cap;
      return { path: safe, kind: 'text', size, content, truncated };
    }

    // Image path: head -c 512KiB, base64 → data URL
    const headExec = await container.exec({
      Cmd: buildHeadArgv(absPath, IMAGE_CONTENT_CAP),
      AttachStdout: true,
      AttachStderr: true,
    });
    const headStream = await headExec.start({ hijack: true, stdin: false });
    const headBuf = await collectStream(headStream);
    const body = extractStdout(headBuf);
    const dataUrl = `data:${imageMime(safe)};base64,${body.toString('base64')}`;
    return { path: safe, kind: 'image', size, mime: imageMime(safe), dataUrl };
  }

  /**
   * Stream a gzipped tar of the container's /app directory (minus node_modules,
   * VCS, and build output). Unlike readContent there is NO size cap — every
   * file, including large and binary ones, is included. Backs the "download
   * code" fallback for projects with no stored artifact (e.g. a failed pipeline
   * that never uploaded a zip): it reads the live container directly.
   */
  async streamArchive(containerId: string): Promise<Readable> {
    const container = await resolveSandboxContainer(this.docker, containerId);
    const exec = await container.exec({
      Cmd: buildArchiveArgv(),
      AttachStdout: true,
      AttachStderr: true,
    });
    const stream = await exec.start({ hijack: true, stdin: false });

    // Docker multiplexes stdout+stderr into one framed stream. Demux so only the
    // tar bytes (stdout) reach the client — stderr is captured (not discarded)
    // so a tar failure can be logged instead of silently vanishing.
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stderrChunks: Buffer[] = [];
    stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    this.docker.modem.demuxStream(stream, stdout, stderr);

    const gzip = createGzip();
    stdout.pipe(gzip);

    // tar's exit code is only known once the exec stream ends — inspect() then
    // and, on a non-zero exit, error the returned stream instead of letting a
    // clean 200 finish with a truncated/empty .tar.gz.
    stream.on('end', () => {
      void (async () => {
        try {
          const info = await exec.inspect();
          const exitCode = info.ExitCode ?? -1;
          if (exitCode !== 0) {
            const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim().slice(0, 2000);
            this.log?.warn({ containerId, exitCode, stderr: stderrText }, 'files_archive_tar_nonzero_exit');
            gzip.destroy(new Error(`tar exited ${exitCode}${stderrText ? `: ${stderrText}` : ''}`));
            return;
          }
        } catch (err) {
          this.log?.warn({ err, containerId }, 'files_archive_exec_inspect_failed');
          gzip.destroy(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        stdout.end();
        stderr.end();
      })();
    });
    stream.on('error', (err: Error) => {
      gzip.destroy(err);
    });

    return gzip;
  }
}

// Convert raw "%y\t%p" lines (relative to /app) into a sorted, nested tree.
function buildNestedTree(lines: string[]): TreeNode[] {
  type RawEntry = { rel: string; kind: 'file' | 'dir' };
  const entries: RawEntry[] = [];

  for (const line of lines) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const typeChar = line.charAt(0);
    const absPath = line.slice(tab + 1);
    if (!absPath.startsWith('/app/')) continue;
    const rel = absPath.slice('/app/'.length);
    if (rel.length === 0) continue;
    if (typeChar === 'd') entries.push({ rel, kind: 'dir' });
    else if (typeChar === 'f') entries.push({ rel, kind: 'file' });
  }

  // Sort directories before files, alphabetic within each
  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
    return a.rel.localeCompare(b.rel);
  });

  const root: TreeNode[] = [];
  const dirIndex = new Map<string, TreeNode>(); // rel -> dir node

  function ensureDir(rel: string): TreeNode {
    const existing = dirIndex.get(rel);
    if (existing) return existing;
    const segments = rel.split('/');
    const name = segments[segments.length - 1]!;
    const node: TreeNode = { name, path: rel, kind: 'dir', children: [] };
    dirIndex.set(rel, node);
    if (segments.length === 1) {
      root.push(node);
    } else {
      const parentRel = segments.slice(0, -1).join('/');
      const parent = ensureDir(parentRel);
      parent.children!.push(node);
    }
    return node;
  }

  for (const e of entries) {
    if (e.kind === 'dir') {
      ensureDir(e.rel);
      continue;
    }
    const segments = e.rel.split('/');
    const name = segments[segments.length - 1]!;
    const fileNode: TreeNode = { name, path: e.rel, kind: 'file' };
    if (segments.length === 1) {
      root.push(fileNode);
    } else {
      const parentRel = segments.slice(0, -1).join('/');
      const parent = ensureDir(parentRel);
      parent.children!.push(fileNode);
    }
  }

  // Final sort within each level: dirs first, alpha within kind
  function sortLevel(nodes: TreeNode[]): void {
    nodes.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const n of nodes) if (n.children) sortLevel(n.children);
  }
  sortLevel(root);

  return root;
}
