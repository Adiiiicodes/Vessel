// The agent's LLM gateway: `POST /internal/agent-llm/:provider/chat/completions`.
//
// WHY. The launcher used to put the platform's OPENROUTER_API_KEY (or
// DEEPINFRA_API_KEY) in every workspace container, where the user's terminal,
// their code and any npm postinstall could read it and take it home (audit
// 2026-12-28, item 4). Now the container's only "key" is a token minted for
// that one container (token.ts) and the sealed config points the provider's
// base URL here. This route swaps the token for the real key and forwards.
//
// WHO MAY CALL. A valid token, for a container that is running, sent FROM THAT
// CONTAINER: the TCP peer must be the container's own address on the sandbox
// network. The token is readable by everything in the container, so on its own
// it would be a key to the platform's provider account for whoever copied it
// out. A request that came through a proxy (the edge adds X-Forwarded-For; a
// sandbox never does) is refused outright rather than trusted to name its
// origin.
//
// NOT behind the internal shared secret (no container holds it) and not behind
// a user JWT (the agent is not a user). The `/internal/` prefix is what lets it
// past the route guard and the per-IP rate limiter; everything else it must
// check itself, here.
//
// A FORWARDER, NOT AN API. The body goes up as the exact bytes the SDK sent and
// the response is piped back as it arrives — it is server-sent events, and a
// gateway that buffered it would turn live output into one lump at the end.
// Only hop-by-hop headers and the credential are rewritten. node:http(s), not
// fetch: fetch would decode content-encoding and change the bytes.
//
// NOT METERED HERE, SO BOUNDED HERE. A turn's cost is counted from the token
// usage on the agent's own events (controller spend watchdog); a row per
// forwarded call would count it twice. But the token is readable by the user's
// terminal, and a call made with it outside a turn is seen by no watchdog and
// no wallet gate. So a token is honoured only while its workspace has a run
// open, only for the models the sealed config names, and only up to a
// per-container rate and concurrency — a tenant looping curl gets what one
// agent turn could have used, on a turn that is being billed.
//
// REFUSED BEFORE THE BODY IS READ. Everything that does not need the body is
// checked in an onRequest hook. Fastify buffers the body (up to 32 MiB here)
// before a handler runs, `/internal/` is exempt from the per-IP rate limiter
// and the edge forwards it, so checks in the handler would hand that buffer to
// anyone, unauthenticated and unmetered.
//
// ponytail: counters and the admission cache are per API process. With N API
// replicas a container gets N times the caps; move them to Redis if that matters.
import http from 'node:http';
import https from 'node:https';
import { pipeline } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { OPENROUTER_BASE_URL } from '../controller/opencode-config.js';
import { DEEPINFRA_ENGINE_BASE_URL, routeEngineModelRef, stripGatewayPrefix } from '../controller/llm-routing.js';
import { LLM_GATEWAY_PATH, verifyLlmGatewayToken } from './token.js';

// A turn late in a long session resends the whole conversation, images included.
export const LLM_GATEWAY_BODY_LIMIT_BYTES = 32 * 1024 * 1024;

// Per container. One agent loop is sequential and a turn is a few hundred calls
// over minutes; subagents and the title call overlap it. Both are far above
// that and far below what a relay serving strangers needs. Over the cap is a
// 429, which the harness retries with backoff.
export const LLM_GATEWAY_MAX_IN_FLIGHT = 8;
export const LLM_GATEWAY_MAX_PER_MINUTE = 300;
// How long a container's admission (its address, and that a run is open) is
// reused. Without it every model call is a Docker round trip and a query, a
// few hundred times a turn, through the socket proxy container starts share.
// The cost: a token stays good this long after its run ends or container stops.
const ADMISSION_TTL_MS = 5_000;
// Silence from the provider for this long ends the call. A hijacked reply is
// outside Fastify's own timeouts, so nothing else would ever close the socket.
const UPSTREAM_IDLE_MS = 5 * 60_000;

const HOP_BY_HOP = ['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization', 'transfer-encoding', 'upgrade', 'te', 'trailer'];
// Dropped on the way up: framing (rebuilt), the container's credential
// (replaced), and anything that describes the hop.
const REQUEST_DROP = new Set([...HOP_BY_HOP, 'host', 'expect', 'content-length', 'authorization', 'x-api-key', 'api-key', 'cookie', 'forwarded', 'via']);
const RESPONSE_DROP = new Set([...HOP_BY_HOP, 'set-cookie']);
const FORWARDED_HEADERS = ['x-forwarded-for', 'x-real-ip', 'forwarded'];

export interface LlmGatewayRouteOptions {
  /**
   * The address of the RUNNING container with this id on the sandbox network,
   * or null when there is none. THROWS when Docker could not be asked: that is
   * a 503 the harness retries, where "no container" is a 403 it does not.
   * Test seam; production asks Docker.
   */
  lookup?: (containerId: string) => Promise<string | null>;
  /** Whether the container's workspace has a run open. Test seam; production asks the database. */
  hasOpenRun?: (containerId: string) => Promise<boolean>;
  /** Test seam: the provider base URL, instead of the pinned one. */
  upstream?: string;
  /** Test seams for the limits above. */
  upstreamIdleMs?: number;
  maxInFlight?: number;
  maxPerMinute?: number;
}

interface Usage {
  inFlight: number;
  windowStart: number;
  count: number;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by the gateway's onRequest hook once every bodiless check has passed. */
    llmGatewayContainerId?: string;
  }
}

/** What the production admission needs from Docker and Postgres; a seam so it can be tested without either. */
export interface AdmissionDeps {
  listContainers(opts: { filters: string }): Promise<
    { Labels?: Record<string, string>; NetworkSettings?: { Networks?: Record<string, { IPAddress?: string } | undefined> } }[]
  >;
  query(sql: string, params: unknown[]): Promise<{ rowCount: number | null }>;
  sandboxNetworkName: string;
  publishHostPorts: boolean;
}

/**
 * The production answers to "where is this container" and "does its workspace
 * have a run open".
 *
 * THE WORKSPACE COMES FROM THE CONTAINER'S OWN LABEL, not from
 * `project_containers.container_id`. The token is keyed by the launcher's
 * tracking id (`vessel.container_id`), and that column holds DOCKER's id for a
 * workspace-bound container (`rebindToWorkspace` stores what dockerode
 * returned). Joining the two never matched, so on the first live stack every
 * model call of every turn was refused `no_open_run` and the turn failed in two
 * seconds with a clean 403 — a defect no unit test could see, because each side
 * was right about its own id. The label is set by the launcher at creation and
 * a tenant cannot change it, so it is the same trust as the address check.
 *
 * The join on the row is kept as a second way in, for a deployment (or a
 * future launcher) whose row does carry the tracking id.
 */
export function productionAdmission(deps: AdmissionDeps): {
  lookup: (containerId: string) => Promise<string | null>;
  hasOpenRun: (containerId: string) => Promise<boolean>;
} {
  /** tracking id -> the workspace its container was launched for, learned by `lookup` */
  const workspaceOf = new Map<string, string>();
  return {
    lookup: async (containerId) => {
      // With published host ports every sandbox connection arrives from Docker's
      // own gateway, so "from that container" cannot be established. The launcher
      // hands out real keys in that mode (token.ts llmGatewayBase); refuse here too.
      if (deps.publishHostPorts) return null;
      // One list call, running containers only, and it carries the address. NOT
      // containerService.getContainerEndpoints: that swallows every Docker error
      // into null, so a socket-proxy hiccup would read as "container gone" and
      // fail a healthy turn with a 403 the harness never retries.
      const [match] = await deps.listContainers({
        filters: JSON.stringify({ label: [`vessel.container_id=${containerId}`] }),
      });
      const workspaceId = match?.Labels?.['vessel.project_id'];
      if (workspaceId) workspaceOf.set(containerId, workspaceId);
      else workspaceOf.delete(containerId);
      return match?.NetworkSettings?.Networks?.[deps.sandboxNetworkName]?.IPAddress || null;
    },
    hasOpenRun: async (containerId) => {
      const { rowCount } = await deps.query(
        `SELECT 1 FROM runs r
          WHERE r.status IN ('queued','running')
            AND (r.workspace_id::text = $2
                 OR r.workspace_id IN (SELECT pc.project_id FROM project_containers pc WHERE pc.container_id = $1))
          LIMIT 1`,
        [containerId, workspaceOf.get(containerId) ?? null],
      );
      return (rowCount ?? 0) > 0;
    },
  };
}

export async function agentLlmGatewayRoutes(fastify: FastifyInstance, options: LlmGatewayRouteOptions = {}): Promise<void> {
  const { config } = fastify;
  const production = productionAdmission({
    listContainers: (filters) => fastify.containerService.getDockerRef().listContainers(filters),
    query: (sql, params) => fastify.db.query(sql, params),
    sandboxNetworkName: config.docker.sandboxNetworkName,
    publishHostPorts: config.docker.publishHostPorts,
  });
  const lookup = options.lookup ?? production.lookup;
  const hasOpenRun = options.hasOpenRun ?? production.hasOpenRun;
  const maxInFlight = options.maxInFlight ?? LLM_GATEWAY_MAX_IN_FLIGHT;
  const maxPerMinute = options.maxPerMinute ?? LLM_GATEWAY_MAX_PER_MINUTE;

  // The model ids the sealed config can put on the wire (opencode-config.ts
  // routes the same refs the same way), provider prefix off. A blank ref is
  // "not configured", and a ref this route cannot serve is not served.
  const routeEnv = { DEEPINFRA_ENABLED: config.llmRoute === 'deepinfra' ? 'true' : 'false' };
  const allowedModels = new Set<string>();
  for (const ref of [config.agent.model, config.agent.smallModel, config.agent.plannerModel, config.agent.safetyClassifierModel]) {
    if (!ref) continue;
    try {
      allowedModels.add(stripGatewayPrefix(routeEngineModelRef(ref, routeEnv)));
    } catch {
      /* unmapped on this route: boot validation reports it; here it is simply not allowed */
    }
  }

  // Keyed by container id. Only a verified token creates an entry, so the map
  // is bounded by the containers this deployment has launched.
  const usage = new Map<string, Usage>();
  const admitted = new Map<string, { ip: string; until: number }>();

  // The shape OpenAI-compatible SDKs read an error message from.
  const refuse = (
    request: FastifyRequest,
    reply: FastifyReply,
    status: number,
    type: string,
    message: string,
    reason: string,
    containerId: string | null = null,
  ): FastifyReply => {
    request.log.warn({ op: 'agent_llm_gateway_refused', status, reason, containerId }, 'agent_llm_gateway_refused');
    return reply.code(status).send({ error: { type, code: type, message } });
  };

  // onRequest: before the body is parsed. This plugin is encapsulated and has
  // the one route, so the hook is the route's.
  fastify.addHook<{ Params: { provider: string; '*': string } }>('onRequest', async (request, reply): Promise<FastifyReply | void> => {
    if (FORWARDED_HEADERS.some((name) => request.headers[name] !== undefined)) {
      return refuse(request, reply, 403, 'permission_error', 'The gateway only serves sandboxes directly', 'forwarded');
    }
    const bearer = /^Bearer (\S+)$/.exec(request.headers.authorization ?? '')?.[1];
    const containerId = bearer ? verifyLlmGatewayToken(bearer, config.internal.sharedSecret) : null;
    if (!containerId) return refuse(request, reply, 401, 'authentication_error', 'Invalid gateway credentials', 'bad_token');

    // One provider is live at a time (config.llmRoute), and `openrouter.apiKey`
    // is already that route's key. The only call the harness's SDK makes is the
    // chat completion; models, embeddings, files and the rest stay closed.
    // Before the lookup: a wrong path must not cost a Docker call.
    if (request.params.provider !== config.llmRoute || !config.openrouter.apiKey || request.params['*'] !== 'chat/completions') {
      return refuse(request, reply, 404, 'not_found_error', 'Unknown gateway path', 'not_found', containerId);
    }

    // Counted before Docker and the database are asked, so a looping container
    // cannot drive either faster than the cap.
    const now = Date.now();
    let used = usage.get(containerId);
    if (!used) usage.set(containerId, (used = { inFlight: 0, windowStart: now, count: 0 }));
    if (now - used.windowStart >= 60_000) {
      used.windowStart = now;
      used.count = 0;
    }
    if (used.inFlight >= maxInFlight || used.count >= maxPerMinute) {
      void reply.header('retry-after', '5');
      return refuse(request, reply, 429, 'rate_limit_error', 'Too many model calls from this workspace', 'rate_limited', containerId);
    }
    used.count += 1;
    used.inFlight += 1;
    const counted = used;
    reply.raw.once('close', () => {
      counted.inFlight -= 1;
      if (counted.inFlight === 0 && Date.now() - counted.windowStart >= 60_000) usage.delete(containerId);
    });

    let containerIp = admitted.get(containerId);
    if (!containerIp || containerIp.until <= now) {
      admitted.delete(containerId);
      let ip: string | null;
      let open: boolean;
      try {
        ip = await lookup(containerId);
        open = ip ? await hasOpenRun(containerId) : false;
      } catch (err) {
        // Not knowing is not a refusal: 503 is retried by the harness, 403 ends the turn.
        request.log.error({ op: 'agent_llm_gateway_lookup_failed', containerId, err: (err as Error).message }, 'agent_llm_gateway_lookup_failed');
        void reply.header('retry-after', '1');
        return refuse(request, reply, 503, 'api_error', 'The gateway could not verify this container; try again', 'lookup_failed', containerId);
      }
      if (!ip) return refuse(request, reply, 403, 'permission_error', 'No running container for this token', 'container_gone', containerId);
      if (!open) return refuse(request, reply, 403, 'permission_error', 'The gateway only serves a workspace while a run is open', 'no_open_run', containerId);
      admitted.set(containerId, (containerIp = { ip, until: now + ADMISSION_TTL_MS }));
    }
    // The socket's address, never `request.ip`: that one honours trustProxy.
    const peer = (request.raw.socket.remoteAddress ?? '').replace(/^::ffff:/i, '');
    if (peer !== containerIp.ip) {
      return refuse(request, reply, 403, 'permission_error', 'The gateway only serves a token from its own container', 'not_from_container', containerId);
    }
    request.llmGatewayContainerId = containerId;
  });

  // Forwarded as the bytes the SDK sent: never parsed, whatever the content type.
  // Scoped to this plugin, so the rest of the API keeps its JSON parser and limit.
  fastify.removeAllContentTypeParsers();
  fastify.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: LLM_GATEWAY_BODY_LIMIT_BYTES }, (_request, body, done) => done(null, body));

  fastify.post<{ Params: { provider: string; '*': string } }>(
    `${LLM_GATEWAY_PATH}/:provider/*`,
    { bodyLimit: LLM_GATEWAY_BODY_LIMIT_BYTES },
    async (request, reply) => {
      const started = Date.now();
      const containerId = request.llmGatewayContainerId ?? null;
      const apiKey = config.openrouter.apiKey;

      const upstream = new URL(options.upstream ?? (config.llmRoute === 'deepinfra' ? DEEPINFRA_ENGINE_BASE_URL : OPENROUTER_BASE_URL));
      const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
      // Read, never rewritten: the bytes still go up as sent. The body names the
      // model, and without this a token would buy the dearest model the provider
      // sells against a spend cap tuned for the configured ones.
      // `models` is OpenRouter's fallback list: it names models too, so it is refused.
      let asked: { model?: unknown; models?: unknown } | null;
      try {
        asked = JSON.parse(body.toString('utf8')) as typeof asked;
      } catch {
        return refuse(request, reply, 400, 'invalid_request_error', 'The request body is not JSON', 'bad_body', containerId);
      }
      const model = asked?.model;
      if (typeof model !== 'string' || !allowedModels.has(model) || asked?.models !== undefined) {
        return refuse(request, reply, 403, 'permission_error', 'This model is not served by the gateway', 'model_not_allowed', containerId);
      }

      const headers: Record<string, string | string[]> = {};
      for (const [name, value] of Object.entries(request.headers)) {
        if (value !== undefined && !REQUEST_DROP.has(name)) headers[name] = value;
      }
      headers['authorization'] = `Bearer ${apiKey}`;
      headers['content-length'] = String(body.length);
      // Captured so no closure below holds the Buffer: the reply can stream for
      // minutes and the body can be 32 MiB.
      const bytesIn = body.length;

      void reply.hijack();
      const res = reply.raw;
      const up = (upstream.protocol === 'https:' ? https : http).request(
        {
          protocol: upstream.protocol,
          hostname: upstream.hostname,
          port: upstream.port || undefined,
          method: 'POST',
          path: `${upstream.pathname.replace(/\/+$/, '')}/chat/completions`,
          headers,
        },
        (ur) => {
          const out: Record<string, string | string[]> = {};
          for (const [name, value] of Object.entries(ur.headers)) {
            if (value !== undefined && !RESPONSE_DROP.has(name)) out[name] = value;
          }
          // The provider's status and body go back unchanged, errors included, so
          // the harness's own retry sees what the provider actually said.
          res.writeHead(ur.statusCode ?? 502, out);
          res.flushHeaders();
          pipeline(ur, res, () => {
            /* a mid-stream failure tears the client connection down, as a direct call would */
          });
        },
      );
      up.on('error', (err) => {
        if (res.destroyed) return;
        request.log.error({ op: 'agent_llm_gateway_upstream_failed', containerId, err: err.message }, 'agent_llm_gateway_upstream_failed');
        if (res.headersSent) return void res.destroy();
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'api_error', code: 'api_error', message: 'The model provider could not be reached' } }));
      });
      // A client that goes away (the harness aborting a turn) must not leave the
      // provider generating tokens nobody will read, and somebody will pay for.
      res.on('close', () => {
        if (!res.writableFinished) up.destroy();
        request.log.debug(
          { op: 'agent_llm_gateway_call', containerId, status: res.statusCode, durationMs: Date.now() - started, bytesIn, aborted: !res.writableFinished },
          'agent_llm_gateway_call',
        );
      });
      up.setTimeout(options.upstreamIdleMs ?? UPSTREAM_IDLE_MS, () => up.destroy(new Error('provider idle timeout')));
      up.end(body);
      // Fastify keeps the request, and so its body, until the reply closes.
      request.body = undefined;
    },
  );
}
