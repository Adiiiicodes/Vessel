import { timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { ConfigStore, readEnv, type AstraEnv } from '../config/index.js';
import { EventBus } from '../events/index.js';
import { getLog } from '../log/logger.js';
import { ENV_NAMES } from '../config/index.js';
import { resolveFeatures, type Features } from '../phase2/features.js';
import { openStore, type Store } from '../store/index.js';
import type { ServerContext } from './context.js';
import { InstanceRegistry, resolveDirectory } from './instance.js';
import { stubRuntime, type SessionRuntime } from './runtime.js';
import { registerRoutes } from './routes.js';
import { StreamSet } from './sse.js';

declare module 'fastify' {
  interface FastifyInstance {
    /** Shared state of this server: bus, config, instances, store, runtime. */
    astra: ServerContext;
  }
}

export interface ServerOptions {
  env?: AstraEnv;
  processEnv?: NodeJS.ProcessEnv;
  /** Inject an already opened store (the server then does not close it). */
  store?: Store;
  bus?: EventBus;
  /** The session runtime, or a factory receiving the server context (W3/W4 plug in here). */
  runtime?: SessionRuntime | ((ctx: ServerContext) => SessionRuntime);
  heartbeatMs?: number;
}

/** Large prompts (pasted files, long briefs) must not hit Fastify's 1 MiB default. */
/** Boot-time flags for the server layer. A broken config must not stop boot (health stays up), so it only loses the config half. */
function serverFeatures(config: ConfigStore, processEnv: NodeJS.ProcessEnv | undefined): Features {
  let experimental: unknown;
  try {
    experimental = config.get(resolveDirectory())['experimental'];
  } catch {
    // ignored: flags from the environment still apply
  }
  return resolveFeatures({ experimental, envValue: (processEnv ?? process.env)[ENV_NAMES.features] });
}

/** Constant-time compare of two strings (a length mismatch short-circuits: the length of the per-container password is not a secret). */
function sameSecret(given: string, expected: string): boolean {
  const a = new Uint8Array(Buffer.from(given));
  const b = new Uint8Array(Buffer.from(expected));
  return a.length === b.length && timingSafeEqual(a, b);
}

const BODY_LIMIT = 256 * 1024 * 1024;

export function buildServer(opts: ServerOptions = {}): FastifyInstance {
  const app = Fastify({
    // Fastify's own pino logger is off: src/log/ owns every line (human stderr + JSONL), see docs/astra-rebuild/14
    logger: false,
    bodyLimit: BODY_LIMIT,
    // The blocking prompt POST holds its response for the whole turn: no request or connection timeouts.
    requestTimeout: 0,
    connectionTimeout: 0,
  });

  // Any content type, empty body allowed: the host POSTs /global/dispose with a JSON content-type and no body,
  // which Fastify's built-in JSON parser rejects, so it is replaced.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'string' }, (_request, body, done) => {
    const text = typeof body === 'string' ? body : body.toString('utf8');
    if (text.trim() === '') return done(null, undefined);
    try {
      done(null, JSON.parse(text));
    } catch {
      const error = new Error('Body is not valid JSON') as Error & { statusCode: number };
      error.statusCode = 400;
      done(error, undefined);
    }
  });

  // Per-container password (ASTRA_SERVER_PASSWORD, set by the host launcher): HTTP Basic, user `astra`, on EVERY route including
  // health, because the host probes send it too. Unset = no check (local runs). Other containers on the bridge must not drive this agent.
  const serverPassword = (opts.processEnv ?? process.env)['ASTRA_SERVER_PASSWORD'];
  if (serverPassword) {
    const expected = `astra:${serverPassword}`;
    app.addHook('onRequest', async (request, reply) => {
      const header = request.headers.authorization;
      const decoded = typeof header === 'string' && /^Basic /i.test(header) ? Buffer.from(header.slice(6).trim(), 'base64').toString('utf8') : '';
      if (!sameSecret(decoded, expected)) {
        return reply.status(401).header('www-authenticate', 'Basic realm="astra"').send({ name: 'Unauthorized', message: 'Invalid server credentials' });
      }
    });
  }

  const env = opts.env ?? readEnv(opts.processEnv);
  const bus = opts.bus ?? new EventBus();
  let store = opts.store;
  let ownsStore = false;
  let runtime: SessionRuntime = stubRuntime;

  const config = new ConfigStore(env, opts.processEnv);
  const features = serverFeatures(config, opts.processEnv);
  bus.setReplay(features.sse.replayEvents);

  const ctx: ServerContext = {
    bus,
    env,
    config,
    features,
    instances: new InstanceRegistry({ bus, onDispose: (instance) => runtime.disposeInstance(instance) }),
    get runtime(): SessionRuntime {
      return runtime;
    },
    store(): Store {
      if (!store) {
        const opened = openStore(env.dbPath);
        store = opened.store;
        ownsStore = true;
        if (opened.quarantinedTo) getLog().warn('store.quarantined', `engine store was unusable and was moved to ${opened.quarantinedTo}`, { quarantinedTo: opened.quarantinedTo });
      }
      return store;
    },
    heartbeatMs: opts.heartbeatMs ?? 10_000,
  };
  if (typeof opts.runtime === 'function') runtime = opts.runtime(ctx);
  else if (opts.runtime) runtime = opts.runtime;
  app.decorate('astra', ctx);

  const streams = new StreamSet();
  registerRoutes(app, ctx, streams);

  // preClose runs before the listener closes: open SSE sockets would otherwise block close() forever.
  app.addHook('preClose', (done) => {
    streams.endAll();
    done();
  });
  app.addHook('onClose', (_instance, done) => {
    if (ownsStore && store) store.close();
    done();
  });

  return app;
}
