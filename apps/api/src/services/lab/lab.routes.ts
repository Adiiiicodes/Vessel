// Lab routes — test-mode only (/lab/*). All endpoints return 404 when
// TEST_MODE !== 'true' so they are invisible in production.

import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import jwt from 'jsonwebtoken';
import AdmZip from 'adm-zip';
import { buildPreviewUrl } from '../../utils/preview-url.util.js';

const LAB_TOKEN_TTL = 60 * 60 * 24 * 365; // 365 days — effectively non-expiring in test mode
const ZIP_MAX_BYTES = 2 * 1024 * 1024;     // 2 MB total file content cap

export async function labRoutes(fastify: FastifyInstance): Promise<void> {
  // Guard: entire /lab surface is 404 outside of test mode
  fastify.addHook('onRequest', (_req, reply, done) => {
    if (process.env.TEST_MODE !== 'true') {
      void reply.code(404).send({ error: 'Not found' });
      return;
    }
    done();
  });

  // ── POST /lab/auth/token ──────────────────────────────────────────────────
  // Public — issues a long-lived JWT for the configured test user.
  // Credentials validated against env vars (no bcrypt, no DB hit for auth).
  fastify.post('/auth/token', async (request, reply) => {
    if (process.env.TEST_MODE !== 'true') return reply.code(403).send({ error: 'Forbidden' });

    const { email, password } = (request.body ?? {}) as { email?: string; password?: string };
    if (
      !email || !password ||
      email !== process.env.TEST_USER_EMAIL ||
      password !== process.env.TEST_USER_PASSWORD
    ) {
      return reply.code(401).send({ error: 'Invalid credentials' });
    }

    // Resolve the user ID from the DB so the token works with existing auth middleware
    const row = await fastify.db.query<{ id: string }>(
      'SELECT id FROM users WHERE email = $1 LIMIT 1',
      [email],
    );
    if (!row.rows[0]) {
      return reply.code(401).send({ error: 'Test user not found in DB — seed the database first' });
    }

    const token = jwt.sign(
      { sub: row.rows[0].id, jti: randomUUID(), type: 'access' },
      fastify.config.jwt.privateKey,
      { algorithm: 'RS256', expiresIn: LAB_TOKEN_TTL, issuer: fastify.config.jwt.issuer },
    );

    return reply.send({ accessToken: token });
  });

  // ── POST /lab/projects ────────────────────────────────────────────────────
  // Create a stub project row so the lab home screen can navigate to a project
  // before /generate/plan/stream has run.
  fastify.post('/projects', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const { name } = (request.body ?? {}) as { name?: string };
    const result = await fastify.db.query<{ id: string }>(
      `INSERT INTO projects (user_id, title, status)
       VALUES ($1, $2, 'generating')
       RETURNING id`,
      [request.userId!, (name ?? 'Untitled').slice(0, 255)],
    );
    return reply.code(201).send({ id: result.rows[0]!.id });
  });

  // ── GET /lab/usage/llm-calls ──────────────────────────────────────────────
  // Per-call LLM usage for the Tokens tab. Polled during and after generation.
  fastify.get('/usage/llm-calls', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const { projectId, limit = '200' } = request.query as { projectId?: string; limit?: string };
    if (!projectId) return reply.code(400).send({ error: 'projectId is required' });

    const rows = await fastify.db.query<{
      id: string;
      agent: string | null;
      model: string;
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
      cost_usd: string;
      latency_ms: number | null;
      call_ts: string | null;
      created_at: string;
    }>(
      `SELECT id, agent, model, prompt_tokens, completion_tokens, total_tokens,
              cost_usd, latency_ms, call_ts, created_at
       FROM llm_call_events
       WHERE project_id = $1
       ORDER BY created_at ASC
       LIMIT $2`,
      [projectId, Math.min(parseInt(limit, 10) || 200, 1000)],
    );

    const calls = rows.rows.map((r) => ({
      id: String(r.id),
      stage: r.agent ?? 'unknown',
      model: r.model,
      promptTokens: r.prompt_tokens,
      completionTokens: r.completion_tokens,
      totalTokens: r.total_tokens,
      costUsdMicros: Math.round(parseFloat(r.cost_usd) * 1_000_000),
      durationMs: r.latency_ms ?? 0,
      createdAt: r.call_ts ?? r.created_at,
    }));

    const totals = calls.reduce(
      (acc, c) => ({
        promptTokens: acc.promptTokens + c.promptTokens,
        completionTokens: acc.completionTokens + c.completionTokens,
        totalTokens: acc.totalTokens + c.totalTokens,
        costUsdMicros: acc.costUsdMicros + c.costUsdMicros,
        calls: acc.calls + 1,
      }),
      { promptTokens: 0, completionTokens: 0, totalTokens: 0, costUsdMicros: 0, calls: 0 },
    );

    return reply.send({ calls, totals });
  });

  // ── GET /lab/events/raw ───────────────────────────────────────────────────
  // Persisted SSE events from project_messages.stream_events, flattened for
  // the Replay tab. Rows are StreamEvent records (`{ type, ...payload, ts }`,
  // see project.types.ts) written by mapToStreamEvents; a legacy
  // `{ event, data }` shape is tolerated for older rows.
  fastify.get('/events/raw', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const { projectId } = request.query as { projectId?: string };
    if (!projectId) return reply.code(400).send({ error: 'projectId is required' });

    const rows = await fastify.db.query<{
      stream_events: Array<Record<string, unknown>>;
    }>(
      `SELECT stream_events FROM project_messages
       WHERE project_id = $1 AND role = 'assistant'
       ORDER BY created_at ASC`,
      [projectId],
    );

    let seq = 0;
    const events = rows.rows.flatMap((row) =>
      (row.stream_events ?? []).map((e) => {
        if (typeof e.event === 'string') {
          // legacy shape: { event, data }
          let data = e.data;
          if (typeof data === 'string') {
            try { data = JSON.parse(data); } catch { /* keep as string */ }
          }
          return { id: String(seq++), type: e.event, data };
        }
        const { type, ...data } = e;
        return { id: String(seq++), type: typeof type === 'string' ? type : 'unknown', data };
      }),
    );

    return reply.send({ events });
  });

  // ── GET /lab/projects/:id/download ───────────────────────────────────────
  // Returns a presigned URL to the Supabase S3 zip artifact as JSON (not a
  // redirect — a cross-origin browser fetch() can't follow a 302 to S3,
  // which has no CORS configured).
  fastify.get('/projects/:id/download', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const { id } = request.params as { id: string };

    const row = await fastify.db.query<{ artifact_url: string | null; title: string | null }>(
      'SELECT artifact_url, title FROM projects WHERE id = $1 AND user_id = $2',
      [id, request.userId!],
    );
    const project = row.rows[0];
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    if (!project.artifact_url) return reply.code(404).send({ error: 'No artifact yet' });

    const safeName = (project.title ?? 'project').replace(/[^a-z0-9_\-. ]/gi, '-').trim() || 'project';
    // Backend-aware (Supabase in prod, MinIO locally) — the storage service picks
    // the store from ARTIFACT_BACKEND so a locally-uploaded zip is downloadable.
    const url = await fastify.storageService.getPresignedDownloadUrl(project.artifact_url);

    return reply.send({ url, filename: `${safeName}.zip` });
  });

  // ── GET /lab/projects/:id/files ───────────────────────────────────────────
  // Source file tree extracted from the zip artifact for the Code tab.
  fastify.get('/projects/:id/files', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const { id } = request.params as { id: string };

    const row = await fastify.db.query<{ artifact_url: string | null }>(
      'SELECT artifact_url FROM projects WHERE id = $1 AND user_id = $2',
      [id, request.userId!],
    );
    const project = row.rows[0];
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    if (!project.artifact_url) return reply.code(404).send({ error: 'No artifact yet' });

    // Backend-aware read (Supabase in prod, MinIO locally) via the storage service.
    const buffer = await fastify.storageService.readArtifactBuffer(project.artifact_url);

    const zip = new AdmZip(buffer);
    let totalBytes = 0;
    const files: Array<{ path: string; content: string }> = [];

    for (const entry of zip.getEntries()) {
      if (entry.isDirectory) continue;
      const path = entry.entryName.replace(/\\/g, '/');
      if (path.includes('node_modules/') || path.includes('.git/')) continue;

      const size = entry.header.size;
      if (totalBytes + size > ZIP_MAX_BYTES) continue;
      totalBytes += size;

      const content = entry.getData().toString('utf-8');
      if (content.includes('\0')) continue; // binary file

      files.push({ path, content });
    }

    return reply.send({ files });
  });

  // ── GET /lab/projects/:id/preview ─────────────────────────────────────────
  // Returns the iframe-embeddable preview URL for the project.
  // DAX (Expo) projects use the preview registry; Anton (web) projects use
  // the container's published preview port.
  fastify.get('/projects/:id/preview', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const { id } = request.params as { id: string };

    const ownerRow = await fastify.db.query<{ id: string }>(
      'SELECT id FROM projects WHERE id = $1 AND user_id = $2',
      [id, request.userId!],
    );
    if (!ownerRow.rows[0]) return reply.code(404).send({ error: 'Project not found' });

    // DAX Expo web preview
    const target = await fastify.previewRegistry.get(id);
    if (target) {
      const url = target.webUrl ?? target.publicBaseUrl ?? null;
      return reply.send({ url, status: url ? 'ready' : 'building' });
    }

    // Anton web preview — derive URL from the container's live preview port
    const container = await fastify.containerService.getProjectContainerRow(id);
    if (container?.preview_port && container.status === 'running') {
      const url = buildPreviewUrl(id, container.preview_port, {
        hostSuffix: fastify.config.preview.hostSuffix,
        publicScheme: fastify.config.preview.publicScheme,
        previewBaseUrl: fastify.config.docker.previewBaseUrl,
        previewHost: fastify.config.docker.previewHost,
      });
      return reply.send({ url, status: 'ready' });
    }

    return reply.send({
      url: null,
      status: container ? (container.status === 'stopped' ? 'stopped' : 'building') : 'none',
    });
  });
}
