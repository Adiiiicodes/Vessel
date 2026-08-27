// DEVELOPMENT-ONLY routes. Registered by app.ts only when NODE_ENV !== 'production'.
//
// WHY THESE EXIST (T045). The substrate — warm pool, workspace volume, template
// staging, dev-server boot, preview proxy — had never been exercised end to end.
// Every piece had unit tests and none of them proved a request reaches a running
// dev server. These routes do exactly that, and deliberately nothing more: they
// drive the SAME code paths as a generation, minus the model.
//
// They are unauthenticated (see PUBLIC_ROUTES in plugins/route-guard.ts), which
// is why they must never exist in production. app.ts is the single gate.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { signPreviewToken } from '../../utils/preview-token.util.js';

/**
 * A stable local identity to own dev workspaces. `projects.user_id` is NOT NULL
 * and references `users`, so a project needs a user; a fixed uuid keeps repeated
 * runs from littering the table.
 */
const DEV_USER_ID = '00000000-0000-4000-8000-000000000001';

interface CreateBody {
  template?: string;
  title?: string;
}

export async function devRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.post(
    '/workspaces',
    async (request: FastifyRequest<{ Body: CreateBody }>, reply) => {
      const startedAt = Date.now();
      const body = request.body ?? {};

      // The task's shape is {"template":"web-blank"}. web-blank is what
      // stageStarterTemplate picks for a standard, non-database web workspace,
      // so the honest thing is to accept that value and reject anything else
      // rather than accept a template name we would then ignore.
      const template = body.template ?? 'web-blank';
      if (template !== 'web-blank') {
        return reply.code(400).send({
          error: 'unsupported_template',
          message:
            `Only 'web-blank' is wired here. The template is chosen by ` +
            `stageStarterTemplate from motion level + database need, and this ` +
            `route asks for standard/no-database, which resolves to web-blank.`,
        });
      }

      await fastify.db.query(
        `INSERT INTO users (id, email, name, handle, provider, email_verified)
         VALUES ($1, 'dev@vessel.local', 'Dev', 'dev', 'email', true)
         ON CONFLICT (id) DO NOTHING`,
        [DEV_USER_ID],
      );

      const { rows } = await fastify.db.query<{ id: string }>(
        `INSERT INTO projects (user_id, title, status, engine)
         VALUES ($1, $2, 'ready', 'web')
         RETURNING id`,
        [DEV_USER_ID, body.title ?? 'dev workspace'],
      );
      const projectId = rows[0]?.id;
      if (!projectId) return reply.code(500).send({ error: 'project_insert_failed' });

      try {
        const r = await fastify.sandboxPipeline.provisionDevWorkspace(projectId, DEV_USER_ID);
        const suffix = fastify.config.preview.hostSuffix;
        // The WEB lane is `private`, so the proxy demands a preview token. Mint
        // one with the SAME signer the generation routes use, rather than
        // unsetting the secret to make the gate fail open — the point of an
        // end-to-end test is to go through the controls, not around them.
        // Returned as a ready-to-use URL because a `?preview_token=` query param
        // is the path a real client takes when the cookie is cross-site.
        const secret = fastify.config.docker.previewTokenSecret;
        const expiresAt = Date.now() + 60 * 60 * 1000;
        const previewToken = secret
          ? signPreviewToken(projectId, DEV_USER_ID, expiresAt, secret)
          : null;
        const base = suffix ? `https://${r.previewPort}-${projectId}${suffix}/` : null;
        return reply.send({
          workspaceId: projectId,
          containerId: r.containerId,
          containerIp: r.containerIp,
          previewPort: r.previewPort,
          // The lane grammar: `<port-or-name>-<projectId>` in ONE DNS label.
          previewUrl: base,
          // The gate is real: `previewUrl` alone returns 401.
          previewUrlWithToken:
            base && previewToken ? `${base}?preview_token=${previewToken}` : base,
          previewToken,
          timings: {
            claimMs: r.claimMs,
            stageMs: r.stageMs,
            bootMs: r.bootMs,
            totalMs: Date.now() - startedAt,
          },
        });
      } catch (err) {
        request.log.error({ err, projectId }, 'dev_workspace_provision_failed');
        return reply.code(500).send({
          error: 'provision_failed',
          workspaceId: projectId,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );

  // ── Sleep and wake (T046) ────────────────────────────────────────────────
  //
  // The three states a workspace can be in, each reachable on its own so the
  // transitions can be measured rather than argued about. Stop leaves the
  // container `exited`; resume starts THAT container back up; delete is the only
  // thing that removes it.

  fastify.post(
    '/workspaces/:id/stop',
    async (request: FastifyRequest<{ Params: { id: string } }>, reply) => {
      const startedAt = Date.now();
      await fastify.containerService.stopProjectContainer(request.params.id);
      return reply.send({ workspaceId: request.params.id, stoppedInMs: Date.now() - startedAt });
    },
  );

  fastify.post(
    '/workspaces/:id/resume',
    async (request: FastifyRequest<{ Params: { id: string } }>, reply) => {
      const projectId = request.params.id;
      const startedAt = Date.now();
      try {
        const r = await fastify.resumeService.resume(projectId);
        const suffix = fastify.config.preview.hostSuffix;
        const secret = fastify.config.docker.previewTokenSecret;
        const base = suffix ? `https://${r.previewPort}-${projectId}${suffix}/` : null;
        const token = secret
          ? signPreviewToken(projectId, DEV_USER_ID, Date.now() + 60 * 60 * 1000, secret)
          : null;
        return reply.send({
          workspaceId: projectId,
          previewPort: r.previewPort,
          alreadyRunning: r.alreadyRunning,
          previewUrlWithToken: base && token ? `${base}?preview_token=${token}` : base,
          // The number this task exists to produce.
          wakeMs: Date.now() - startedAt,
        });
      } catch (err) {
        request.log.error({ err, projectId }, 'dev_workspace_resume_failed');
        return reply.code(500).send({
          error: 'resume_failed',
          workspaceId: projectId,
          wakeMs: Date.now() - startedAt,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );

  fastify.delete(
    '/workspaces/:id',
    async (request: FastifyRequest<{ Params: { id: string } }>, reply) => {
      // The ONLY path that removes the container.
      await fastify.containerService.deleteProjectContainer(request.params.id);
      return reply.send({ workspaceId: request.params.id, deleted: true });
    },
  );
}
