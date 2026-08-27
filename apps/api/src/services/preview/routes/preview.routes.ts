// Preview API routes (served on the MAIN api host, not the proxy port):
//   POST /internal/dax/preview     — DAX registers a running Expo dev server
//   GET  /preview/:projectId/info  — authenticated discovery of preview URLs + QR
//   GET  /preview/:projectId/qr.svg — QR image, rendered in-process
//
// The proxied dev-server traffic itself is handled by PreviewProxyServer on its
// own port — these routes are only the control plane.
//
// T12-C: /qr.svg used to be a passthrough — it fetched
// `${DAX_URL}/api/v1/dax/preview/:projectId/qr.svg` and streamed the result
// back. That upstream is the legacy DAX engine, which a dual/Astra project (the
// `previewRoutes` module's OTHER consumer — see resolvePreviewSource below)
// never runs, so the fetch threw `TypeError: fetch failed` /
// `AggregateError ... internalConnectMultiple` (ECONNREFUSED to a service that
// was never started for this project) and the route 502'd — logged as
// `preview_qr_passthrough_failed`, now retired along with the fetch. The QR is
// generated in-process instead (the `qrcode` package), from whichever preview
// URL is actually live for this project; see `resolvePreviewSource`.

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { toString as renderQrCodeSvg } from 'qrcode';
import { verifyPreviewToken, previewCookieName } from '../../../utils/preview-token.util.js';
import { isSafeUpstreamHost } from '../preview-proxy.util.js';
import { PORT_WEB, PORT_MOBILE, type PreviewNotifyBody, type PreviewTarget } from '../preview.types.js';
import { publishPreviewReadiness } from '../../sandbox/preview-readiness.js';

/**
 * Where the "Preview on your phone" tab's content comes from — one of two
 * shapes, resolved in priority order (see `resolvePreviewSource`).
 */
export interface ResolvedPreviewSource {
  status: string;
  strategy: string | null;
  /** exp:// deep link (Expo Go), when the legacy DAX registration has one. */
  expUrl: string | null;
  /** Browser URL for the mobile/Expo-web preview, when one exists. */
  webPreviewUrl: string | null;
  /** What the QR should actually encode — expUrl if we have one, else webPreviewUrl. */
  qrTargetUrl: string | null;
  updatedAt: number | null;
}

/** The slice of container state resolvePreviewSource needs — kept minimal so it's easy to fake in tests. */
export interface PreviewSourceContainerState {
  status: string;
  mobilePreviewUrl?: string;
  startedAt?: number;
}

/** Narrow dependency shape for `resolvePreviewSource` — real callers pass the fastify decorations. */
export interface PreviewSourceDeps {
  previewRegistry: { get(projectId: string): Promise<PreviewTarget | null> };
  containerService: { getState(projectId: string): Promise<PreviewSourceContainerState | null> };
}

/**
 * Resolve what the Phone tab / QR button should show for a project, in
 * priority order:
 *
 *  1. The legacy DAX/Expo-Go registration (`preview:target:{projectId}`,
 *     written by `POST /internal/dax/preview`). A mobile-only DAX project
 *     hands us a real `exp://` deep link here — the QR should encode that,
 *     since it opens the native Expo Go client.
 *  2. The dual/Astra pipeline's mobile lane (`ContainerState.mobilePreviewUrl`,
 *     written by `bootPreviewBestEffort` — see pipeline.service.ts). This lane
 *     is `expo start --web` (react-native-web) on the `mobile-<projectId>`
 *     proxy host, NOT a native Expo Go server, so there is no exp:// deep
 *     link to hand out — the QR encodes the browser URL directly.
 *  3. Neither — no preview to show.
 *
 * A dual/Astra project never touches (1); a DAX project never populates (2).
 * Checking both keeps this route correct for either engine without needing to
 * know in advance which one produced the running preview. Exported (and
 * dependency-injected rather than closing over `fastify`) so this — the
 * business logic behind T12-C — is unit-testable without booting a Fastify app.
 */
export async function resolvePreviewSource(
  deps: PreviewSourceDeps,
  projectId: string,
): Promise<ResolvedPreviewSource> {
  const legacy = await deps.previewRegistry.get(projectId).catch(() => null);
  if (legacy) {
    return {
      status: legacy.status,
      strategy: legacy.strategy,
      expUrl: legacy.expUrl ?? null,
      webPreviewUrl: legacy.webUrl ?? legacy.publicBaseUrl ?? null,
      qrTargetUrl: legacy.expUrl ?? legacy.webUrl ?? legacy.publicBaseUrl ?? null,
      updatedAt: legacy.updatedAt,
    };
  }

  const state = await deps.containerService.getState(projectId).catch(() => null);
  if (state?.mobilePreviewUrl) {
    return {
      status: state.status === 'running' ? 'ready' : 'starting',
      strategy: 'dual-mobile-web',
      expUrl: null,
      webPreviewUrl: state.mobilePreviewUrl,
      qrTargetUrl: state.mobilePreviewUrl,
      updatedAt: state.startedAt ?? null,
    };
  }

  return { status: 'none', strategy: null, expUrl: null, webPreviewUrl: null, qrTargetUrl: null, updatedAt: null };
}

export async function previewRoutes(fastify: FastifyInstance): Promise<void> {
  const { preview } = fastify.config;

  /** Accept the DAX callback iff x-internal-auth matches a configured secret. */
  function internalAuthOk(request: FastifyRequest): boolean {
    if (preview.internalAuthSecrets.length === 0) return false; // loud-fail: no secret configured
    const provided =
      (request.headers['x-internal-auth'] as string | undefined) ??
      (request.headers['x-internal-secret'] as string | undefined) ??
      '';
    return provided !== '' && preview.internalAuthSecrets.includes(provided);
  }

  // ── POST /internal/dax/preview ───────────────────────────────────────────
  // Called by DAX when an Expo dev server is up. Registers the proxy target and
  // mirrors the Anton-style readiness key so existing consumers keep working.
  fastify.post(
    '/internal/dax/preview',
    async (request: FastifyRequest<{ Body: PreviewNotifyBody }>, reply: FastifyReply) => {
      if (!internalAuthOk(request)) {
        return reply.status(preview.internalAuthSecrets.length === 0 ? 503 : 401).send({
          error:
            preview.internalAuthSecrets.length === 0
              ? 'Preview callback disabled: no internal auth secret configured'
              : 'Unauthorized',
        });
      }

      const body = request.body ?? ({} as PreviewNotifyBody);
      const projectId = (body.project_id ?? '').trim();
      if (!projectId) {
        return reply.status(400).send({ error: 'project_id is required' });
      }

      const upstreamHost = (body.upstream_host ?? '127.0.0.1').trim();
      if (!isSafeUpstreamHost(upstreamHost)) {
        // A non-loopback/non-private host is either a misconfig or an attempt to
        // turn the proxy into an SSRF gadget. Reject loudly.
        return reply.status(400).send({ error: `Unsafe upstream_host: ${upstreamHost}` });
      }

      const metroPort = Number(body.metro_port);
      if (!Number.isInteger(metroPort) || metroPort <= 0 || metroPort > 65535) {
        return reply.status(400).send({ error: 'metro_port must be a valid port' });
      }
      const webPortRaw = Number(body.web_port);
      const webPort =
        Number.isInteger(webPortRaw) && webPortRaw > 0 && webPortRaw <= 65535 ? webPortRaw : undefined;

      const target: PreviewTarget = {
        projectId,
        containerIp: upstreamHost,
        // Metro is the native lane; the optional web port is the browser lane.
        // Named now rather than positional, so a project serving a third thing
        // has somewhere to put it.
        ports: [
          { name: PORT_MOBILE, port: metroPort, visibility: 'public' },
          ...(webPort !== undefined
            ? [{ name: PORT_WEB, port: webPort, visibility: 'public' as const }]
            : []),
        ],
        ...(body.public_base_url ? { publicBaseUrl: body.public_base_url } : {}),
        ...(body.exp_url ? { expUrl: body.exp_url } : {}),
        ...(body.web_url ? { webUrl: body.web_url } : {}),
        strategy: body.strategy ?? 'expo-proxy',
        status: 'ready',
        updatedAt: Date.now(),
      };

      try {
        await fastify.previewRegistry.set(target);
        // Same readiness contract the web boot path publishes — via the shared
        // module, not a second inline copy of the JSON shape. Two writers
        // open-coding one format is how the fields drift apart.
        await publishPreviewReadiness(
          fastify.redis,
          projectId,
          {
            state: 'ready',
            strategyLabel: target.strategy,
            ...(target.expUrl ? { previewUrl: target.expUrl } : {}),
            ...(body.dev_log_tail ? { devLogTail: body.dev_log_tail } : {}),
          },
          preview.targetTtlS,
        );
      } catch (err) {
        fastify.log.error({ err, projectId }, 'preview_target_register_failed');
        return reply.status(500).send({ error: 'Failed to register preview target' });
      }

      fastify.log.info(
        { projectId, upstreamHost, metroPort, webPort, strategy: target.strategy },
        'preview_target_registered',
      );
      return reply.send({ ok: true, project_id: projectId, preview_url: target.expUrl ?? null });
    },
  );

  /**
   * Authorize a /preview/:projectId/* discovery request: preview token (cookie
   * or ?preview_token in non-prod) OR a JWT whose user owns the project. Mirrors
   * the sandbox files-route authorization so the frontend can use either.
   */
  async function authorizePreviewRead(
    request: FastifyRequest<{ Params: { projectId: string }; Querystring?: { preview_token?: string } }>,
    reply: FastifyReply,
  ): Promise<boolean> {
    const { projectId } = request.params;
    const token =
      request.cookies?.[previewCookieName(projectId)] ??
      (fastify.config.server.env !== 'production' ? request.query?.preview_token : undefined);

    if (token) {
      const { valid } = verifyPreviewToken(token, projectId, fastify.config.docker.previewTokenSecret);
      if (valid) return true;
    }

    try {
      await fastify.authenticate(request, reply);
    } catch {
      void reply.status(401).send({ error: 'Authentication required' });
      return false;
    }
    if (!request.userId) {
      void reply.status(401).send({ error: 'Authentication required' });
      return false;
    }
    // Ownership check via the project_containers row (present for Docker-backed
    // runs). Absent in local plain-process mode, where a valid JWT is enough.
    const row = await fastify.containerService.getProjectContainerRow(projectId);
    if (row && row.user_id && row.user_id !== request.userId) {
      void reply.status(404).send({ error: 'No preview for this project' });
      return false;
    }
    return true;
  }

  // Bound to this fastify instance's decorations once, so both routes below
  // pass the module-level (unit-tested) `resolvePreviewSource` a stable deps
  // object rather than re-closing over `fastify` each time.
  const previewSourceDeps: PreviewSourceDeps = {
    previewRegistry: fastify.previewRegistry,
    containerService: fastify.containerService,
  };

  // ── GET /preview/:projectId/info ───────────────────────────────────────────
  fastify.get(
    '/preview/:projectId/info',
    async (request: FastifyRequest<{ Params: { projectId: string }; Querystring: { preview_token?: string } }>, reply: FastifyReply) => {
      if (!(await authorizePreviewRead(request, reply))) return;
      const { projectId } = request.params;

      const source = await resolvePreviewSource(previewSourceDeps, projectId);
      if (source.status === 'none') {
        return reply.status(404).send({ status: 'none', error: 'No running preview for this project' });
      }

      return reply.send({
        status: source.status,
        strategy: source.strategy,
        // Expo Go deep link, when there is one (legacy DAX projects only).
        exp_url: source.expUrl,
        // Browser preview URL — the dual/Astra mobile lane, or DAX's Expo-web URL.
        web_preview_url: source.webPreviewUrl,
        qr_svg_path: `/preview/${projectId}/qr.svg`,
        updated_at: source.updatedAt,
      });
    },
  );

  // ── GET /preview/:projectId/qr.svg ─────────────────────────────────────────
  // Rendered in-process from resolvePreviewSource's target URL — see the T12-C
  // note at the top of this file for why this is no longer a DAX passthrough.
  fastify.get(
    '/preview/:projectId/qr.svg',
    async (request: FastifyRequest<{ Params: { projectId: string }; Querystring: { preview_token?: string } }>, reply: FastifyReply) => {
      if (!(await authorizePreviewRead(request, reply))) return;
      const { projectId } = request.params;

      try {
        const source = await resolvePreviewSource(previewSourceDeps, projectId);
        if (!source.qrTargetUrl) {
          return reply.status(404).send({ error: 'No preview available for this project' });
        }
        const svg = await renderQrCodeSvg(source.qrTargetUrl, { type: 'svg', margin: 1 });
        return reply.header('content-type', 'image/svg+xml').header('cache-control', 'no-store').send(svg);
      } catch (err) {
        // Defence in depth only — resolvePreviewSource and renderQrCodeSvg are
        // both local/in-process now (no upstream fetch), so this should be
        // unreachable in practice. Still caught, still a clean JSON 5xx (with
        // CORS headers already attached by the global onRequest hook in
        // plugins/cors.ts, which runs before this handler), never an unhandled
        // throw that reaches the client as a bare connection failure.
        fastify.log.warn({ err, projectId }, 'preview_qr_generate_failed');
        return reply.status(500).send({ error: 'QR unavailable' });
      }
    },
  );
}
