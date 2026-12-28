import { describe, expect, it } from 'vitest';
import {
  PermissionCorrectedError,
  PermissionDeniedError,
  PermissionNotFoundError,
  PermissionRejectedError,
  PermissionService,
  disabledTools,
  evaluate,
  fromConfig,
  merge,
  visibleTools,
  wildcardMatch,
  type PermissionAskInput,
  type PermissionRequest,
  type PermissionRuleset,
} from './index.js';

describe('wildcardMatch', () => {
  it('matches * across separators and ? as a single character', () => {
    expect(wildcardMatch('src/a/b.ts', '*.ts')).toBe(true);
    expect(wildcardMatch('src/a/b.ts', 'src/*')).toBe(true);
    expect(wildcardMatch('a.ts', 'a.t?')).toBe(true);
    expect(wildcardMatch('a.tsx', 'a.t?')).toBe(false);
  });

  it('is anchored and escapes regex characters', () => {
    expect(wildcardMatch('xa.ts', 'a.ts')).toBe(false);
    expect(wildcardMatch('a+b', 'a+b')).toBe(true);
    expect(wildcardMatch('aab', 'a+b')).toBe(false);
    expect(wildcardMatch('(x)', '(x)')).toBe(true);
  });

  it('makes a trailing " *" optional', () => {
    expect(wildcardMatch('ls', 'ls *')).toBe(true);
    expect(wildcardMatch('ls -la', 'ls *')).toBe(true);
    expect(wildcardMatch('lsof', 'ls *')).toBe(false);
    expect(wildcardMatch('git status', 'git *')).toBe(true);
  });

  it('normalises backslashes on both sides', () => {
    expect(wildcardMatch('a\\b\\c.ts', 'a/b/*')).toBe(true);
    expect(wildcardMatch('a/b/c.ts', 'a\\b\\*')).toBe(true);
  });

  it('lets * match newlines', () => {
    expect(wildcardMatch('a\nb', 'a*b')).toBe(true);
  });
});

describe('evaluate', () => {
  it('takes the last matching rule', () => {
    const rules: PermissionRuleset = [
      { permission: 'edit', pattern: '*', action: 'deny' },
      { permission: 'edit', pattern: 'docs/*', action: 'allow' },
    ];
    expect(evaluate('edit', 'docs/a.md', rules).action).toBe('allow');
    expect(evaluate('edit', 'src/a.ts', rules).action).toBe('deny');
  });

  it('flattens several rulesets in order and defaults to ask', () => {
    const a: PermissionRuleset = [{ permission: 'bash', pattern: '*', action: 'deny' }];
    const b: PermissionRuleset = [{ permission: 'bash', pattern: 'ls *', action: 'allow' }];
    expect(evaluate('bash', 'ls -la', a, b).action).toBe('allow');
    expect(evaluate('bash', 'rm -rf x', a, b).action).toBe('deny');
    expect(evaluate('glob', '*', a, b)).toEqual({ action: 'ask', permission: 'glob', pattern: '*' });
  });

  it('matches the permission key as a wildcard too', () => {
    const rules: PermissionRuleset = [{ permission: '*', pattern: '*', action: 'allow' }];
    expect(evaluate('anything_at_all', 'x', rules).action).toBe('allow');
  });
});

describe('fromConfig', () => {
  it('keeps key order and expands strings and objects', () => {
    const rules = fromConfig({
      '*': 'allow',
      read: { '*': 'allow', '*.env': 'ask' },
      bash: 'deny',
    });
    expect(rules).toEqual([
      { permission: '*', pattern: '*', action: 'allow' },
      { permission: 'read', pattern: '*', action: 'allow' },
      { permission: 'read', pattern: '*.env', action: 'ask' },
      { permission: 'bash', pattern: '*', action: 'deny' },
    ]);
  });

  it('treats a bare action as { "*": action } and expands ~', () => {
    expect(fromConfig('allow')).toEqual([{ permission: '*', pattern: '*', action: 'allow' }]);
    const [rule] = fromConfig({ external_directory: { '~/x/*': 'allow' } });
    expect(rule?.pattern.endsWith('/x/*')).toBe(true);
    expect(rule?.pattern.startsWith('~')).toBe(false);
  });
});

describe('tool visibility (disabledTools)', () => {
  it('hides a tool only when the last matching rule is a "*" deny', () => {
    const rules = merge(fromConfig({ '*': 'allow', webfetch: 'deny', question: 'deny' }));
    expect([...disabledTools(['webfetch', 'question', 'read'], rules)].sort()).toEqual(['question', 'webfetch']);
  });

  it('does not hide a tool whose deny has a narrower pattern', () => {
    const rules = fromConfig({ edit: { 'components/admin/MicrodolphinWatermark.tsx': 'deny' } });
    expect(disabledTools(['edit', 'write'], rules).size).toBe(0);
  });

  it('maps edit, write and apply_patch to the edit key', () => {
    const rules = fromConfig({ edit: 'deny' });
    expect([...disabledTools(['edit', 'write', 'apply_patch', 'bash'], rules)].sort()).toEqual([
      'apply_patch',
      'edit',
      'write',
    ]);
  });

  it('lets a later allow re-enable a tool, as with design-dual-web (last edit rule is an allow)', () => {
    const rules = fromConfig({ edit: { '*': 'deny', '/app/shared-design/*': 'allow' } });
    expect(disabledTools(['edit'], rules).size).toBe(0);
  });

  it('visibleTools drops hidden entries', () => {
    const rules = fromConfig({ bash: 'deny' });
    expect(Object.keys(visibleTools({ bash: 1, read: 2 }, rules))).toEqual(['read']);
  });
});

describe('precedence consequences', () => {
  const defaults = fromConfig({
    '*': 'allow',
    doom_loop: 'ask',
    external_directory: { '*': 'ask', '/tmp/astra/*': 'allow' },
    question: 'deny',
    read: { '*': 'allow', '*.env': 'ask', '*.env.*': 'ask', '*.env.example': 'allow' },
  });
  const user = fromConfig({
    edit: 'allow',
    bash: 'allow',
    webfetch: 'deny',
    read: { '*.env': 'allow', '*.env.*': 'allow' },
    external_directory: { '*': 'deny', '/opt/resources/*': 'allow' },
  });

  it('user external_directory "*" deny overrides the default tmp allow', () => {
    const rules = merge(defaults, user);
    expect(evaluate('external_directory', '/tmp/astra/x', rules).action).toBe('deny');
    expect(evaluate('external_directory', '/opt/resources/skills/*', rules).action).toBe('allow');
    expect(evaluate('external_directory', '/etc/*', rules).action).toBe('deny');
  });

  it('a final allow for the truncation dir survives the user deny', () => {
    const rules = merge(defaults, user, fromConfig({ external_directory: { '/data/tool-output/*': 'allow' } }));
    expect(evaluate('external_directory', '/data/tool-output/*', rules).action).toBe('allow');
  });

  it('user edit: allow defeats an earlier plan-agent edit deny', () => {
    const plan = fromConfig({ edit: { '*': 'deny', '.astra/plans/*.md': 'allow' } });
    const rules = merge(defaults, plan, user);
    expect(evaluate('edit', 'src/app.ts', rules).action).toBe('allow');
  });

  it('only doom_loop can still ask once the user rules are merged', () => {
    const rules = merge(defaults, user);
    expect(evaluate('doom_loop', '*', rules).action).toBe('ask');
    expect(evaluate('read', '.env.local', rules).action).toBe('allow');
    expect(evaluate('read', '.env.example', rules).action).toBe('allow');
    expect(evaluate('bash', 'rm -rf x', rules).action).toBe('allow');
  });
});

function service(): { svc: PermissionService; asked: PermissionRequest[]; replied: unknown[] } {
  const asked: PermissionRequest[] = [];
  const replied: unknown[] = [];
  let n = 0;
  const svc = new PermissionService({
    newId: () => `per_${++n}`,
    onAsked: (r) => asked.push(r),
    onReplied: (e) => replied.push(e),
  });
  return { svc, asked, replied };
}

const askInput = (over: Partial<PermissionAskInput> = {}): PermissionAskInput => ({
  sessionID: 'ses_1',
  permission: 'bash',
  patterns: ['ls'],
  always: ['ls *'],
  metadata: {},
  ruleset: [],
  ...over,
});

describe('PermissionService', () => {
  it('resolves immediately without publishing when every pattern is allowed', async () => {
    const { svc, asked } = service();
    await svc.ask(askInput({ ruleset: fromConfig({ bash: 'allow' }) }));
    expect(asked).toHaveLength(0);
  });

  it('fails with the matching rules when a pattern is denied', async () => {
    const { svc } = service();
    const ruleset = fromConfig({ bash: 'deny', edit: 'allow' });
    const err = await svc.ask(askInput({ ruleset })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PermissionDeniedError);
    expect((err as Error).message).toContain(
      'The user has specified a rule which prevents you from using this specific tool call. Here are some of the relevant rules [{"permission":"bash","action":"deny","pattern":"*"}]',
    );
  });

  it('denies if any one pattern is denied even when another needs an ask', async () => {
    const { svc, asked } = service();
    const ruleset = fromConfig({ bash: { '*': 'ask', 'rm *': 'deny' } });
    await expect(svc.ask(askInput({ patterns: ['ls', 'rm -rf /'], ruleset }))).rejects.toBeInstanceOf(
      PermissionDeniedError,
    );
    expect(asked).toHaveLength(0);
  });

  it('parks an ask, publishes it, and resolves on once', async () => {
    const { svc, asked, replied } = service();
    const p = svc.ask(askInput());
    expect(asked).toHaveLength(1);
    expect(asked[0]?.id).toBe('per_1');
    expect(svc.list()).toHaveLength(1);
    svc.reply({ requestID: 'per_1', reply: 'once' });
    await p;
    expect(svc.list()).toHaveLength(0);
    expect(replied).toEqual([{ sessionID: 'ses_1', requestID: 'per_1', reply: 'once' }]);
    // once does not remember anything
    void svc.ask(askInput());
    expect(asked).toHaveLength(2);
  });

  it('always is remembered in memory and auto-resolves covered pending asks of the same session', async () => {
    const { svc, asked, replied } = service();
    const first = svc.ask(askInput({ patterns: ['git status'], always: ['git *'] }));
    const second = svc.ask(askInput({ patterns: ['git diff'], always: ['git *'] }));
    const other = svc.ask(askInput({ sessionID: 'ses_2', patterns: ['git log'], always: ['git *'] }));
    svc.reply({ requestID: 'per_1', reply: 'always' });
    await first;
    await second;
    expect(replied).toContainEqual({ sessionID: 'ses_1', requestID: 'per_2', reply: 'always' });
    // the other session stays parked
    expect(svc.list().map((r) => r.id)).toEqual(['per_3']);
    // later asks the approval covers resolve without publishing (approvals are instance-wide)
    const count = asked.length;
    await svc.ask(askInput({ sessionID: 'ses_3', patterns: ['git push'] }));
    expect(asked).toHaveLength(count);
    svc.reply({ requestID: 'per_3', reply: 'once' });
    await other;
  });

  it('reject cascades to every pending ask of the session only', async () => {
    const { svc, replied } = service();
    const a = svc.ask(askInput({ patterns: ['a'] }));
    const b = svc.ask(askInput({ patterns: ['b'] }));
    const c = svc.ask(askInput({ sessionID: 'ses_2', patterns: ['c'] }));
    const results = Promise.allSettled([a, b]);
    svc.reply({ requestID: 'per_1', reply: 'reject' });
    const [ra, rb] = await results;
    expect(ra?.status).toBe('rejected');
    expect((ra as PromiseRejectedResult).reason).toBeInstanceOf(PermissionRejectedError);
    expect((rb as PromiseRejectedResult).reason).toBeInstanceOf(PermissionRejectedError);
    expect(replied).toEqual([
      { sessionID: 'ses_1', requestID: 'per_1', reply: 'reject' },
      { sessionID: 'ses_1', requestID: 'per_2', reply: 'reject' },
    ]);
    expect(svc.list().map((r) => r.id)).toEqual(['per_3']);
    // a late reply to a cascaded id is "not found"
    expect(() => svc.reply({ requestID: 'per_2', reply: 'once' })).toThrow(PermissionNotFoundError);
    svc.reply({ requestID: 'per_3', reply: 'once' });
    await c;
  });

  it('reject with a message fails with the corrected error text', async () => {
    const { svc } = service();
    const p = svc.ask(askInput());
    svc.reply({ requestID: 'per_1', reply: 'reject', message: 'use pnpm' });
    const err = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PermissionCorrectedError);
    expect((err as Error).message).toBe(
      'The user rejected permission to use this specific tool call with the following feedback: use pnpm',
    );
  });

  it('rejected error text', async () => {
    const { svc } = service();
    const p = svc.ask(askInput());
    svc.reply({ requestID: 'per_1', reply: 'reject' });
    await expect(p).rejects.toThrow('The user rejected permission to use this specific tool call.');
  });

  it('replying to an unknown id throws not-found', () => {
    const { svc } = service();
    expect(() => svc.reply({ requestID: 'per_x', reply: 'once' })).toThrow(PermissionNotFoundError);
  });

  it('dispose rejects every pending ask and forgets approvals', async () => {
    const { svc, asked } = service();
    const p = svc.ask(askInput({ patterns: ['git status'], always: ['git *'] }));
    svc.reply({ requestID: 'per_1', reply: 'always' });
    await p;
    const q = svc.ask(askInput({ permission: 'edit', patterns: ['x'], always: ['*'] }));
    svc.dispose();
    await expect(q).rejects.toBeInstanceOf(PermissionRejectedError);
    const before = asked.length;
    void svc.ask(askInput({ patterns: ['git status'] }));
    expect(asked.length).toBe(before + 1);
  });

  it('carries the tool reference on the published request', () => {
    const { svc, asked } = service();
    void svc.ask(askInput({ tool: { messageID: 'msg_1', callID: 'call_1' } }));
    expect(asked[0]?.tool).toEqual({ messageID: 'msg_1', callID: 'call_1' });
  });

  it('drops a parked ask when its signal aborts, without a replied event', async () => {
    const { svc } = service();
    const controller = new AbortController();
    const p = svc.ask(askInput({ signal: controller.signal }));
    expect(svc.list()).toHaveLength(1);
    controller.abort();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    expect(svc.list()).toHaveLength(0);
    expect(() => svc.reply({ requestID: 'per_1', reply: 'once' })).toThrow(PermissionNotFoundError);
    await expect(svc.ask(askInput({ signal: controller.signal }))).rejects.toMatchObject({ name: 'AbortError' });
  });
});
