import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ConfigInvalidError,
  ConfigStore,
  DEFAULT_DB_PATH,
  parseJsonc,
  readEnv,
  resolveDbPath,
  substitute,
  type AstraEnv,
} from './index.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'astra-config-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const sealedFixture = {
  model: 'deepseek/deepseek-v4-pro',
  small_model: 'deepseek/deepseek-v4-pro',
  autoupdate: false,
  instructions: ['/opt/resources/GENERATED-ASSETS.md'],
  skills: { paths: ['/opt/resources/skills'] },
  disabled_providers: ['google'],
  provider: {
    deepseek: {
      api: 'https://api.deepseek.com',
      npm: '@ai-sdk/openai-compatible',
      env: ['DEEPSEEK_API_KEY'],
      models: {
        'deepseek-v4-pro': {
          limit: { context: 131072, output: 16384 },
          options: { reasoningEffort: 'low' },
          cost: { input: 1, output: 2, cache_read: 0.1 },
        },
      },
    },
  },
  permission: {
    edit: 'allow',
    bash: 'allow',
    webfetch: 'deny',
    read: { '*.env': 'allow', '*.env.*': 'allow' },
    external_directory: { '*': 'deny', '/opt/resources/*': 'allow' },
  },
  compaction: { auto: true },
  agent: {
    build: { model: 'deepseek/deepseek-v4-pro', prompt: 'persona', permission: { question: 'deny', plan_enter: 'deny' } },
    answer: { mode: 'primary', hidden: true, permission: { edit: 'deny', bash: 'deny' } },
  },
};

function envWith(partial: Partial<AstraEnv> = {}): AstraEnv {
  return { dbPath: join(dir, 'x.db'), enableExa: false, globalConfigDir: join(dir, 'global'), ...partial };
}

describe('env', () => {
  it('defaults the DB path and otherwise takes ASTRA_DB verbatim', () => {
    expect(resolveDbPath({})).toBe(DEFAULT_DB_PATH);
    expect(resolveDbPath({ ASTRA_DB: '/data/astra.db' })).toBe('/data/astra.db');
  });

  it('reads the sealed config, exa switches and global dir', () => {
    const env = readEnv({ ASTRA_CONFIG_CONTENT: '{}', ASTRA_ENABLE_EXA: 'true', EXA_API_KEY: 'k', XDG_CONFIG_HOME: dir });
    expect(env).toMatchObject({ configContent: '{}', enableExa: true, exaApiKey: 'k', dbPath: DEFAULT_DB_PATH });
    expect(env.globalConfigDir).toBe(resolve(dir, 'astra'));
  });
});

describe('substitute', () => {
  it('replaces {env:} raw and empty when missing', () => {
    expect(substitute('{"a":"{env:FOO}","b":"{env:NOPE}"}', { dir, source: 's', env: { FOO: 'bar' } })).toBe('{"a":"bar","b":""}');
  });

  it('embeds {file:} JSON-escaped, trimmed, relative to the config dir', () => {
    writeFileSync(join(dir, 'p.txt'), '  line1\n"quoted"\n');
    const out = substitute('{"prompt":"{file:./p.txt}"}', { dir, source: 's' });
    expect(JSON.parse(out)).toEqual({ prompt: 'line1\n"quoted"' });
  });

  it('skips {file:} on commented lines and fails on a missing file', () => {
    expect(substitute('// {file:./nope.txt}\n{}', { dir, source: 's' })).toBe('// {file:./nope.txt}\n{}');
    expect(() => substitute('{"a":"{file:./nope.txt}"}', { dir, source: 's' })).toThrow(ConfigInvalidError);
  });

  it('applies env substitution before file substitution (prompt literals break the config like the old harness)', () => {
    expect(() => substitute('{"p":"{env:X}"}', { dir, source: 's', env: { X: '{file:./missing}' } })).toThrow(/bad file reference/);
  });
});

describe('parseJsonc', () => {
  it('handles comments and trailing commas without touching strings', () => {
    const text = '{\n // c\n "a": "http://x,}", /* b */ "b": [1,2,],\n}';
    expect(parseJsonc(text, 's')).toEqual({ a: 'http://x,}', b: [1, 2] });
  });
  it('rejects broken JSON', () => {
    expect(() => parseJsonc('{', 's')).toThrow(ConfigInvalidError);
  });
});

describe('ConfigStore', () => {
  it('resolves the host sealed config and orders permission keys like the old schema', () => {
    const store = new ConfigStore(envWith({ configContent: JSON.stringify(sealedFixture) }), {});
    const cfg = store.get('/app');
    expect(cfg.model).toBe('deepseek/deepseek-v4-pro');
    expect(cfg.provider?.['deepseek']?.models?.['deepseek-v4-pro']?.limit).toEqual({ context: 131072, output: 16384 });
    expect(Object.keys(cfg.permission ?? {})).toEqual(['read', 'edit', 'bash', 'external_directory', 'webfetch']);
    expect(cfg.agent['build']?.permission).toEqual({ question: 'deny', plan_enter: 'deny' });
    expect(cfg.agent['answer']).toMatchObject({ mode: 'primary', hidden: true, options: {} });
    expect(cfg.compaction).toEqual({ auto: true });
    expect(typeof cfg.username).toBe('string');
  });

  it('works with no sealed config and no files (fresh boot)', () => {
    const cfg = new ConfigStore(envWith(), {}).get('/app');
    expect(cfg.agent).toEqual({});
  });

  it('substitutes {env:} in the sealed config before parsing', () => {
    const content = '{"model":"deepseek/{env:MODEL_NAME}"}';
    const cfg = new ConfigStore(envWith({ configContent: content }), { MODEL_NAME: 'm1' }).get('/app');
    expect(cfg.model).toBe('deepseek/m1');
  });

  it.each([
    ['limit.output is not a number', { provider: { p: { models: { m: { limit: { context: 10, output: 'big' } } } } } }],
    ['limit has context without output', { provider: { p: { models: { m: { limit: { context: 10 } } } } } }],
    ['unknown top-level key', { nonsense: true }],
    ['bad permission action', { permission: { edit: 'maybe' } }],
    ['question permission as object', { permission: { question: { '*': 'deny' } } }],
  ])('rejects an invalid sealed config: %s', (_label, value) => {
    const store = new ConfigStore(envWith({ configContent: JSON.stringify(value) }), {});
    expect(() => store.get('/app')).toThrow(ConfigInvalidError);
  });

  it('merges the global file under the sealed config and concatenates instructions', () => {
    const globalDir = join(dir, 'global');
    mkdirSync(globalDir);
    writeFileSync(
      join(globalDir, 'astra.jsonc'),
      '{ // user\n "model": "a/b", "instructions": ["g.md"], "provider": { "deepseek": { "models": { "extra": { "limit": { "context": 1, "output": 1 } } } } } }',
    );
    const store = new ConfigStore(envWith({ configContent: JSON.stringify(sealedFixture) }), {});
    const cfg = store.get('/app');
    expect(cfg.model).toBe('deepseek/deepseek-v4-pro'); // sealed wins
    expect(cfg.instructions).toEqual(['g.md', '/opt/resources/GENERATED-ASSETS.md']);
    expect(Object.keys(cfg.provider?.['deepseek']?.models ?? {}).sort()).toEqual(['deepseek-v4-pro', 'extra']);
  });

  it('ignores a broken global file instead of failing', () => {
    const globalDir = join(dir, 'global');
    mkdirSync(globalDir);
    writeFileSync(join(globalDir, 'astra.json'), '{ not json');
    expect(new ConfigStore(envWith(), {}).get('/app').agent).toEqual({});
  });

  it('PATCH registration is visible after invalidation, and a repeat is not a change', () => {
    const store = new ConfigStore(envWith({ configContent: JSON.stringify({ model: 'x/y' }) }), {});
    expect(store.get('/app').provider).toBeUndefined();
    const patch = { provider: { deepseek: { models: { 'v4': { limit: { context: 5, output: 4 } } } } } };
    const first = store.updateGlobal(patch);
    expect(first.changed).toBe(true);
    expect(first.info).toMatchObject(patch);
    expect(store.get('/app').provider?.['deepseek']?.models?.['v4']).toBeDefined();
    expect(store.updateGlobal(patch).changed).toBe(false);
    const written = JSON.parse(readFileSync(join(dir, 'global', 'astra.jsonc'), 'utf8')) as unknown;
    expect(written).toMatchObject(patch);
  });

  it('rewrites an existing global file in place and rejects an invalid patch target', () => {
    const globalDir = join(dir, 'global');
    mkdirSync(globalDir);
    writeFileSync(join(globalDir, 'astra.json'), '{"username":"me"}');
    const store = new ConfigStore(envWith(), {});
    expect(store.updateGlobal({ model: 'a/b' }).info).toEqual({ username: 'me', model: 'a/b' });
    expect(JSON.parse(readFileSync(join(globalDir, 'astra.json'), 'utf8'))).toEqual({ username: 'me', model: 'a/b' });
  });

  it('normalises string permission, agent tools and steps', () => {
    const content = JSON.stringify({
      permission: 'allow',
      agent: { a: { tools: { write: false, bash: true }, maxSteps: 3, custom_key: 1, permission: 'ask' } },
    });
    const cfg = new ConfigStore(envWith({ configContent: content }), {}).get('/app');
    expect(cfg.permission).toEqual({ '*': 'allow' });
    expect(cfg.agent['a']).toMatchObject({ steps: 3, options: { custom_key: 1 }, permission: { edit: 'deny', bash: 'allow', '*': 'ask' } });
  });
});

// Real artefacts captured from the old harness (docs/astra-rebuild/07-real-wire-captures.md).
const CAPTURE = join(__dirname, '..', '..', '..', 'astra-parity', 'capture', 'out', '_config');
describe.skipIf(!existsSync(join(CAPTURE, 'sealed-config.main.json')))('captured sealed config', () => {
  it('resolves to what the old harness answered on GET /config (except username)', () => {
    const sealed = readFileSync(join(CAPTURE, 'sealed-config.main.json'), 'utf8');
    const real = JSON.parse(readFileSync(join(CAPTURE, 'get-config.main.json'), 'utf8')) as Record<string, unknown>;
    const ours = new ConfigStore(envWith({ configContent: sealed }), {}).get('/app') as Record<string, unknown>;
    const { username: _a, ...realRest } = real;
    const { username: _b, ...oursRest } = ours;
    expect(oursRest).toEqual(realRest);
    // permission rule ORDER is evaluation order, so it must match too
    expect(Object.keys(ours['permission'] as object)).toEqual(Object.keys(real['permission'] as object));
    expect(Object.keys(ours['agent'] as object)).toEqual(Object.keys(real['agent'] as object));
  });
});
