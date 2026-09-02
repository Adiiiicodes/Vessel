// The Figma ingest, run end to end against a stub that speaks the Figma API.
//
// WHY THIS FILE EXISTS. The ingest has never executed. There is no Figma OAuth
// app on this deployment, so `POST /workspaces/:id/import/figma` answers
// `FIGMA_NOT_CONFIGURED` and everything past it — the request shape, the
// document parse, what lands in the workspace, and every error path — is
// unproved. The next thing to happen to this code is a real credential being
// pasted in, and the only useful thing to know beforehand is whether the
// credential is the ONLY unknown left.
//
// The seam needed for it already existed: `FIGMA_API_BASE` →
// `config.figma.apiBase` → `FigmaClient`. Nothing was added for this test.
//
// REAL: the client, its auth-header selection, the retry/backoff ladder, the
// node-tree fetch, the render + download of the reference PNG, the distillation
// into a `FigmaContext`, the staged file list, and the error translation.
// STUBBED: the Figma API itself (a real HTTP server on loopback), the database
// row holding the connection, and the object store.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { createCipheriv, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';

import { FigmaService } from '../figma.service.js';
import {
  FigmaNotConnectedError,
  FigmaUpstreamError,
  FigmaRateLimitError,
  FigmaInvalidUrlError,
} from '../utils/figma-errors.js';
import type { AppConfig } from '../../../config/index.js';

/** Not a credential — a fixture the stub compares against. */
const FAKE_FIGMA_TOKEN = 'figd_stubTokenForTheIngestProof0000000000';
const KEY_B64 = randomBytes(32).toString('base64');
const USER = 'user-1';
const PROJECT = 'project-1';
const FILE_KEY = 'AbCdEf123456';
const NODE_ID = '1:23';

// ── the stub ─────────────────────────────────────────────────────────────────

interface Seen {
  method: string;
  path: string;
  /** Every header EXCEPT the credential-bearing one, whose PRESENCE is recorded. */
  headers: Record<string, string>;
  authHeaderName: string | null;
  authHeaderMatched: boolean;
}

let seen: Seen[] = [];
/** path → handler. Set per test; a miss is a 404 with a Figma-shaped body. */
let routes: Record<string, (res: ServerResponse) => void> = {};
let server: Server;
let base: string;

function record(req: IncomingMessage): void {
  const headers: Record<string, string> = {};
  let authHeaderName: string | null = null;
  let matched = false;
  for (const [k, v] of Object.entries(req.headers)) {
    const value = Array.isArray(v) ? v.join(',') : (v ?? '');
    if (k.toLowerCase() === 'x-figma-token' || k.toLowerCase() === 'authorization') {
      authHeaderName = k.toLowerCase();
      matched = value === FAKE_FIGMA_TOKEN || value === `Bearer ${FAKE_FIGMA_TOKEN}`;
      continue;
    }
    headers[k.toLowerCase()] = value;
  }
  seen.push({
    method: req.method ?? 'GET',
    path: req.url ?? '',
    headers,
    authHeaderName,
    authHeaderMatched: matched,
  });
}

/** A 1x1 PNG, real enough for `parsePngDimensions` to read its IHDR. */
function png(width: number, height: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4);
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  ihdr[16] = 8;
  ihdr[17] = 6;
  return Buffer.concat([sig, ihdr, Buffer.from('IENDFAKE')]);
}

/** The node-tree Figma returns for one frame. */
function nodesBody(): unknown {
  return {
    name: 'Stub File',
    lastModified: '2026-01-01T00:00:00Z',
    version: '999',
    nodes: {
      [NODE_ID]: {
        document: {
          id: NODE_ID,
          name: 'Landing',
          type: 'FRAME',
          absoluteBoundingBox: { x: 0, y: 0, width: 1440, height: 1024 },
          backgroundColor: { r: 1, g: 1, b: 1, a: 1 },
          children: [
            {
              id: '1:24',
              name: 'Headline',
              type: 'TEXT',
              characters: 'Ship the thing',
              absoluteBoundingBox: { x: 40, y: 40, width: 600, height: 64 },
              style: { fontFamily: 'Inter', fontSize: 48, fontWeight: 700, lineHeightPx: 64 },
              fills: [{ type: 'SOLID', color: { r: 0.06, g: 0.06, b: 0.08, a: 1 } }],
            },
            {
              id: '1:25',
              name: 'Hero image',
              type: 'RECTANGLE',
              absoluteBoundingBox: { x: 40, y: 140, width: 1360, height: 700 },
              fills: [{ type: 'IMAGE', imageRef: 'IMGREF1', scaleMode: 'FILL' }],
            },
          ],
        },
      },
    },
  };
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

beforeAll(async () => {
  server = createServer((req, res) => {
    record(req);
    const path = (req.url ?? '').split('?')[0] ?? '';
    const handler = routes[path];
    if (handler) return handler(res);
    // Figma's own 404 shape.
    return json(res, 404, { status: 404, err: 'Not found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

// ── the service under test ───────────────────────────────────────────────────

function encrypt(token: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(KEY_B64, 'base64'), iv);
  const ct = Buffer.concat([cipher.update(token, 'utf-8'), cipher.final()]);
  return `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${ct.toString('hex')}`;
}

const logLines: unknown[] = [];
const log = {
  info: (...a: unknown[]) => logLines.push(a),
  warn: (...a: unknown[]) => logLines.push(a),
  error: (...a: unknown[]) => logLines.push(a),
  debug: () => {},
};

const uploads: { key: string; bytes: number; contentType: string }[] = [];

function makeService(apiBase: string): FigmaService {
  const db = {
    query: async (sql: string) => {
      if (sql.includes('figma_connections')) {
        return {
          rows: [
            {
              id: 'conn-1',
              user_id: USER,
              figma_user_id: 'fig-1',
              figma_handle: 'stub',
              access_token_encrypted: encrypt(FAKE_FIGMA_TOKEN),
              refresh_token_encrypted: encrypt('refresh-fixture'),
              // Far outside the refresh window, so the refresh path stays out
              // of this test's way.
              expires_at: new Date(Date.now() + 30 * 24 * 3600 * 1000),
              scopes: 'file_content:read',
              status: 'active',
              created_at: new Date(),
              updated_at: new Date(),
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  const redis = {
    get: async () => null,
    setex: async () => 'OK',
    set: async () => 'OK',
    del: async () => 1,
  };
  const storage = {
    uploadAssetBuffer: async (key: string, buf: Buffer, contentType: string) => {
      uploads.push({ key, bytes: buf.length, contentType });
      return { url: `https://assets.example.test/${key}` };
    },
  };
  const config = {
    figma: {
      apiBase,
      clientId: 'stub-client-id',
      clientSecret: 'stub-client-secret',
      callbackUrl: 'https://api.vessel.test/figma/callback',
      tokenEncryptionKey: KEY_B64,
    },
  } as unknown as AppConfig;

  return new FigmaService(
    db as never,
    redis as never,
    config,
    log as never,
    storage as never,
  );
}

beforeEach(() => {
  seen = [];
  routes = {};
  uploads.length = 0;
  logLines.length = 0;
});

// ── the happy path ───────────────────────────────────────────────────────────

describe('a full ingest against the stub', () => {
  beforeEach(() => {
    routes = {
      [`/v1/files/${FILE_KEY}/nodes`]: (res) => json(res, 200, nodesBody()),
      [`/v1/images/${FILE_KEY}`]: (res) =>
        json(res, 200, { err: null, images: { [NODE_ID]: `${base}/render/frame.png` } }),
      [`/v1/files/${FILE_KEY}/images`]: (res) =>
        json(res, 200, { error: false, status: 200, meta: { images: { IMGREF1: `${base}/render/fill.png` } } }),
      '/render/frame.png': (res) => {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(png(1440, 1024));
      },
      '/render/fill.png': (res) => {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(png(1360, 700));
      },
    };
  });

  it('sends the credential in the header Figma requires for a PAT, and nowhere else', async () => {
    await makeService(base).ingestDesign(USER, PROJECT, { fileKey: FILE_KEY, nodeId: NODE_ID });

    const api = seen.filter((s) => s.path.startsWith('/v1/'));
    expect(api.length).toBeGreaterThan(0);
    for (const req of api) {
      expect(req.method).toBe('GET');
      // A `figd_` token is a PERSONAL ACCESS TOKEN, and Figma rejects those on
      // `Authorization: Bearer` with a 403. `figmaAuthHeaders` picks by prefix.
      expect(req.authHeaderName).toBe('x-figma-token');
      expect(req.authHeaderMatched).toBe(true);
      // Never in the URL, never in a query parameter, never in any other header.
      expect(req.path).not.toContain(FAKE_FIGMA_TOKEN);
      expect(JSON.stringify(req.headers)).not.toContain(FAKE_FIGMA_TOKEN);
    }

    // The asset downloads are unauthenticated by design — they are presigned
    // CDN URLs, and sending the token to a third-party host would be the leak.
    for (const req of seen.filter((s) => s.path.startsWith('/render/'))) {
      expect(req.authHeaderName).toBeNull();
    }
  });

  it('asks for the node subtree with the depth, geometry and ids the parser needs', async () => {
    await makeService(base).ingestDesign(USER, PROJECT, { fileKey: FILE_KEY, nodeId: NODE_ID });

    const nodes = seen.find((s) => s.path.startsWith(`/v1/files/${FILE_KEY}/nodes`));
    expect(nodes).toBeDefined();
    const q = new URLSearchParams((nodes as Seen).path.split('?')[1] ?? '');
    expect(q.get('ids')).toBe(NODE_ID);
    // NODES_FETCH_DEPTH. The doc comment above `ingestDesign` still says
    // "depth ~8"; the constant is 12. The wire is the authority.
    expect(q.get('depth')).toBe('12');
    // `geometry=paths` is what makes a logo render as a shape instead of a box.
    expect(q.get('geometry')).toBe('paths');

    // The image-fill leg ran too: the frame has a RECTANGLE with an IMAGE fill,
    // so the imageRef -> URL map is fetched and the fill downloaded.
    expect(seen.some((r) => r.path.startsWith(`/v1/files/${FILE_KEY}/images`))).toBe(true);
    expect(seen.some((r) => r.path === '/render/fill.png')).toBe(true);
  });

  it('parses the document into a context and stages the files the container reads', async () => {
    const { context, files } = await makeService(base).ingestDesign(USER, PROJECT, {
      fileKey: FILE_KEY,
      nodeId: NODE_ID,
    });

    expect(context.source.fileKey).toBe(FILE_KEY);
    expect(context.source.nodeId).toBe(NODE_ID);
    // The frame's copy survived the distillation — the single most load-bearing
    // thing about the ingest, because the model builds from this text.
    expect(JSON.stringify(context)).toContain('Ship the thing');

    const paths = files.map((f) => f.path);
    expect(paths).toContain('.figma/assets/reference.png');
    const ref = files.find((f) => f.path === '.figma/assets/reference.png');
    expect(ref?.buffer.subarray(0, 4).toString('hex')).toBe('89504e47');

    // The reference is re-hosted best-effort, under a key scoped to the user,
    // the project and the node.
    expect(uploads.some((u) => u.key.startsWith(`figma/${USER}/${PROJECT}/${FILE_KEY}/`))).toBe(true);
    expect(uploads.every((u) => !u.key.includes(FAKE_FIGMA_TOKEN))).toBe(true);
  });

  it('leaks no credential into anything it logged', async () => {
    await makeService(base).ingestDesign(USER, PROJECT, { fileKey: FILE_KEY, nodeId: NODE_ID });
    expect(JSON.stringify(logLines)).not.toContain(FAKE_FIGMA_TOKEN);
  });
});

// ── the error paths ──────────────────────────────────────────────────────────

describe('what the ingest does when the provider says no', () => {
  it('401 becomes "reconnect Figma", not a 500, and quotes no credential', async () => {
    routes = {
      [`/v1/files/${FILE_KEY}/nodes`]: (res) =>
        json(res, 401, { status: 401, err: 'Invalid token' }),
    };
    const err = await makeService(base)
      .ingestDesign(USER, PROJECT, { fileKey: FILE_KEY, nodeId: NODE_ID })
      .then(() => null)
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(FigmaNotConnectedError);
    expect((err as Error).message).toContain('reconnect');
    expect((err as Error).message).not.toContain(FAKE_FIGMA_TOKEN);
    // A 4xx that is not 429 is NOT retried — one attempt, then the verdict.
    expect(seen.filter((s) => s.path.startsWith('/v1/files')).length).toBe(1);
  });

  it('403 is the same answer, because a revoked scope is not the user being wrong', async () => {
    routes = {
      [`/v1/files/${FILE_KEY}/nodes`]: (res) => json(res, 403, { status: 403, err: 'Forbidden' }),
    };
    const err = await makeService(base)
      .ingestDesign(USER, PROJECT, { fileKey: FILE_KEY, nodeId: NODE_ID })
      .then(() => null)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FigmaNotConnectedError);
  });

  it('404 on the file surfaces as an upstream error carrying the status and no secret', async () => {
    // No route registered ⇒ the stub answers Figma's own 404 shape.
    const err = await makeService(base)
      .ingestDesign(USER, PROJECT, { fileKey: 'NoSuchFile', nodeId: NODE_ID })
      .then(() => null)
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(FigmaUpstreamError);
    expect((err as FigmaUpstreamError).status).toBe(404);
    expect((err as Error).message).not.toContain(FAKE_FIGMA_TOKEN);
  });

  it('a document with no node is a 400-shaped invalid-URL error, not a crash', async () => {
    routes = {
      [`/v1/files/${FILE_KEY}/nodes`]: (res) => json(res, 200, { name: 'Stub', nodes: {} }),
    };
    const err = await makeService(base)
      .ingestDesign(USER, PROJECT, { fileKey: FILE_KEY, nodeId: NODE_ID })
      .then(() => null)
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(FigmaInvalidUrlError);
    expect((err as Error).message).toContain('specific frame');
  });

  it('a malformed body — 200 with prose instead of JSON — fails rather than half-parsing', async () => {
    routes = {
      [`/v1/files/${FILE_KEY}/nodes`]: (res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('<html>maintenance</html>');
      },
    };
    const err = await makeService(base)
      .ingestDesign(USER, PROJECT, { fileKey: FILE_KEY, nodeId: NODE_ID })
      .then(() => null)
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect(String((err as Error).message)).not.toContain(FAKE_FIGMA_TOKEN);
  });

  it('a 429 whose Retry-After is longer than we will wait degrades instead of stalling', async () => {
    routes = {
      [`/v1/files/${FILE_KEY}/nodes`]: (res) =>
        json(res, 429, { status: 429, err: 'Rate limited' }, { 'retry-after': '600' }),
    };
    const started = Date.now();
    const err = await makeService(base)
      .ingestDesign(USER, PROJECT, { fileKey: FILE_KEY, nodeId: NODE_ID })
      .then(() => null)
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(FigmaRateLimitError);
    expect((err as FigmaRateLimitError).retryAfter).toBe(600);
    // It did NOT sit there for ten minutes. That is the whole point of the cap.
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('an unreachable provider is retried and then reported, never hung', async () => {
    // A closed port: the same branch a connect timeout takes.
    const dead = createServer();
    await new Promise<void>((r) => dead.listen(0, '127.0.0.1', r));
    const port = (dead.address() as AddressInfo).port;
    await new Promise<void>((r) => dead.close(() => r()));

    const err = await makeService(`http://127.0.0.1:${port}`)
      .ingestDesign(USER, PROJECT, { fileKey: FILE_KEY, nodeId: NODE_ID })
      .then(() => null)
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(FigmaUpstreamError);
    expect((err as FigmaUpstreamError).status).toBe(0);
    expect((err as Error).message).not.toContain(FAKE_FIGMA_TOKEN);
  }, 20_000);
});

// ── the capability answer ────────────────────────────────────────────────────

describe('the deployment answer stays truthful', () => {
  it('isConfigured() is false with no OAuth app and true with one', () => {
    const configured = makeService(base);
    expect(configured.isConfigured()).toBe(true);

    const bare = new FigmaService(
      { query: async () => ({ rows: [], rowCount: 0 }) } as never,
      { get: async () => null } as never,
      { figma: { apiBase: base, clientId: '', clientSecret: '', callbackUrl: '', tokenEncryptionKey: KEY_B64 } } as unknown as AppConfig,
      log as never,
    );
    expect(bare.isConfigured()).toBe(false);
  });

  it('a user with no connection is told to connect, before any request is made', async () => {
    const svc = new FigmaService(
      { query: async () => ({ rows: [], rowCount: 0 }) } as never,
      { get: async () => null } as never,
      {
        figma: {
          apiBase: base, clientId: 'x', clientSecret: 'y',
          callbackUrl: 'z', tokenEncryptionKey: KEY_B64,
        },
      } as unknown as AppConfig,
      log as never,
      { uploadAssetBuffer: async () => ({ url: '' }) } as never,
    );

    const err = await svc
      .ingestDesign(USER, PROJECT, { fileKey: FILE_KEY, nodeId: NODE_ID })
      .then(() => null)
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(FigmaNotConnectedError);
    expect(seen).toHaveLength(0);
  });
});
