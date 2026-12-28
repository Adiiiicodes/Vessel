// Astra CLI entry: `astra serve --port <n> --hostname <h> [--print-logs] [--log-level LEVEL]`.
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readEnv } from './config/index.js';
import { createSessionRuntime } from './session/index.js';
import { buildServer, type ServerOptions } from './server/index.js';
import { openStore } from './store/index.js';
import { attachLogging, createServeLogger, getLog, setLog, startupSummary, type LogObserver } from './log/index.js';

const pkg = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as { version: string };

export const VERSION = pkg.version;
export { buildServer };

const USAGE = 'usage: astra serve --port <n> --hostname <h> [--print-logs] [--log-level DEBUG|INFO|WARN|ERROR]\n';

async function main(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  if (cmd !== 'serve') {
    process.stderr.write(USAGE);
    process.exit(2);
  }
  const { values } = parseArgs({
    args: rest,
    options: {
      port: { type: 'string', default: '4096' },
      hostname: { type: 'string', default: '127.0.0.1' },
      'print-logs': { type: 'boolean', default: false },
      'log-level': { type: 'string' },
    },
  });

  // Open the store before listening (like the old harness migrating at startup): a bad file is quarantined here,
  // never crashes the server, and a missing directory is created.
  const env = readEnv();
  // Logging first, so even a quarantined store is reported: human lines on stderr with --print-logs (docker logs), JSONL file always.
  const log = createServeLogger({ printLogs: values['print-logs'] === true, level: values['log-level'], dbPath: env.dbPath });
  setLog(log);
  const opened = openStore(env.dbPath);
  if (opened.quarantinedTo) log.warn('store.quarantined', `unusable engine store moved to ${opened.quarantinedTo}`, { quarantinedTo: opened.quarantinedTo });

  const observer: { current?: LogObserver } = {};
  const options: ServerOptions = {
    env,
    store: opened.store,
    runtime: (ctx) =>
      createSessionRuntime({
        ctx,
        version: VERSION,
        log: (level, message, data) => {
          // the engine's own free-text lines; the per-step `loop` chatter is DEBUG (the activity log already prints every step)
          const noisy = message === 'loop' || message === 'exiting loop';
          const sessionID = typeof data?.['sessionID'] === 'string' ? data['sessionID'] : undefined;
          log.log(noisy ? 'DEBUG' : (level.toUpperCase() as 'INFO' | 'WARN' | 'ERROR'), 'engine', message, { ...data, ...observer.current?.fields(sessionID) });
        },
      }),
  };
  const server = buildServer(options);
  observer.current = attachLogging(server, log);

  const stop = (): void => {
    log.info('server.stop', 'server stopping (signal)');
    void server
      .close()
      .then(() => opened.store.close())
      .finally(() => {
        log.close();
        process.exit(0);
      });
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  const host = values.hostname ?? '127.0.0.1';
  const port = Number(values.port);
  // Like the old server: an explicit port 0 prefers 4096, then any free port.
  const candidates = port === 0 ? [4096, 0] : [port];
  for (const [index, candidate] of candidates.entries()) {
    try {
      await server.listen({ port: candidate, host });
      startupSummary(server, log, { version: VERSION, host, port: candidate === 0 ? Number((server.server.address() as { port: number } | null)?.port ?? 0) : candidate, dbPath: env.dbPath, logFile: log.filePath });
      return;
    } catch (error) {
      if (index === candidates.length - 1) throw error;
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).catch((err: unknown) => {
    getLog().error('server.fatal', `fatal: ${err instanceof Error ? err.message : String(err)}`, getLog().errorFields(err));
    process.stderr.write(`${String(err)}\n`);
    process.exit(1);
  });
}
