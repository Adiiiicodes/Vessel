// The first line of a container's log: what this harness is and how it is configured. Provider KEYS are never read into the line,
// only whether one is present; flags are listed only when they differ from their defaults.
import type { FastifyInstance } from 'fastify';
import { brokerConfigured } from '../broker/index.js';
import { resolveDirectory } from '../server/instance.js';
import { FEATURE_DEFAULTS } from '../phase2/features.js';
import type { Logger } from './logger.js';

function changedFlags(current: unknown, defaults: unknown, path: string, out: string[]): void {
  if (typeof defaults === 'object' && defaults !== null) {
    for (const [key, value] of Object.entries(defaults)) changedFlags((current as Record<string, unknown> | undefined)?.[key], value, path ? `${path}.${key}` : key, out);
  } else if (current !== undefined && current !== defaults) out.push(`${path}=${String(current)}`);
}

export function startupSummary(app: FastifyInstance, log: Logger, input: { version: string; host: string; port: number; dbPath: string; logFile?: string | undefined; processEnv?: NodeJS.ProcessEnv }): void {
  const env = input.processEnv ?? process.env;
  const flags: string[] = [];
  changedFlags(app.astra.features, FEATURE_DEFAULTS, '', flags);

  const providers: string[] = [];
  try {
    const config = app.astra.config.get(resolveDirectory()) as { provider?: Record<string, { env?: string[]; options?: Record<string, unknown> }> };
    for (const [id, provider] of Object.entries(config.provider ?? {})) {
      const keyed = provider.options?.['apiKey'] !== undefined || (provider.env ?? []).some((name) => Boolean(env[name]));
      providers.push(`${id}(${keyed ? 'key' : 'no key'})`);
    }
  } catch {
    providers.push('config unreadable');
  }

  const broker = brokerConfigured(env);
  log.info(
    'server.start',
    `server start · astra v${input.version} · listening ${input.host}:${input.port} · pid ${process.pid} · node ${process.version} · log ${log.level}${input.logFile ? ` → ${input.logFile}` : ''} · flags [${flags.join(', ') || 'none'}] · providers [${providers.join(', ') || 'none'}] · broker ${broker ? 'on' : 'off'}`,
    { version: input.version, host: input.host, port: input.port, pid: process.pid, node: process.version, db: input.dbPath, logLevel: log.level, flags, providers, broker },
  );
}
