import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeHarness, makeTempDir } from './__fixtures__/testkit.js';
import { bashPrefix } from './bash-arity.js';
import { renderBashDescription } from './bash-description.js';
import { scanBashCommand, wholeFilesystemScan } from './bash-scan.js';
import { createBashTool, resolveShell, scrubbedEnv, tailText } from './bash.js';

// the old harness description for this deployment (captured from the wire, CRLF folded)
const captured = JSON.parse(readFileSync(new URL('./__fixtures__/old-tool-descriptions.json', import.meta.url), 'utf8')) as Record<string, string>;

const bashAvailable = ((): boolean => {
  try {
    return existsSync(resolveShell(undefined)) && path.basename(resolveShell(undefined)).startsWith('bash');
  } catch {
    return false;
  }
})();
const run = bashAvailable ? describe : describe.skip;

describe('bash description', () => {
  it('matches the description the old harness sent (linux, bash, 120 s, 2000 lines / 50 KB)', () => {
    const text = renderBashDescription({
      platform: 'linux',
      shell: 'bash',
      tmpDir: '/tmp/astra',
      limits: { maxLines: 2000, maxBytes: 51200 },
      defaultTimeoutMs: 120000,
    });
    // the only intentional difference is the product name inside the tmp dir path
    expect(text).toBe(captured['bash']);
  });
});

describe('bash permission scan', () => {
  const base = makeTempDir();
  const outside = makeTempDir();
  const scan = (command: string, cwd = base): ReturnType<typeof scanBashCommand> =>
    scanBashCommand(command, { cwd, directory: base, worktree: base });

  it('records each command with its arity prefix and skips cd', async () => {
    const result = await scan('cd src && npm run dev | grep ready; git status');
    expect([...result.patterns]).toEqual(['npm run dev', 'grep ready', 'git status']);
    expect([...result.always]).toEqual(['npm run dev *', 'grep *', 'git status *']);
    expect(result.dirs.size).toBe(0);
  });

  it('keeps redirections in the pattern', async () => {
    const result = await scan('echo hi > out.txt');
    expect([...result.patterns]).toEqual(['echo hi > out.txt']);
  });

  it('flags file commands that touch paths outside the instance', async () => {
    const target = path.join(outside, 'x.txt');
    const result = await scan(`rm -rf "${target.replaceAll('\\', '/')}"`);
    expect([...result.dirs].map((d) => path.resolve(d))).toEqual([path.resolve(outside)]);
  });

  it('ignores flags, globs-first args and dynamic paths', async () => {
    const result = await scan('rm -rf *.log $HOME/x $(pwd)/y');
    expect(result.dirs.size).toBe(0);
  });

  it('uses the literal prefix before a glob', async () => {
    await mkdir(path.join(outside, 'sub'), { recursive: true });
    const result = await scan(`cat ${outside.replaceAll('\\', '/')}/sub/*.txt`);
    expect([...result.dirs].map((d) => path.resolve(d))).toEqual([path.resolve(outside, 'sub')]);
  });

  it('asks for a working directory outside the instance', async () => {
    const result = await scan('ls', outside);
    expect([...result.dirs]).toEqual([outside]);
  });

  it('arity: longest prefix wins, unknown commands keep one token', () => {
    expect(bashPrefix(['git', 'checkout', 'main'])).toEqual(['git', 'checkout']);
    expect(bashPrefix(['npm', 'run', 'dev'])).toEqual(['npm', 'run', 'dev']);
    expect(bashPrefix(['mytool', 'script.py'])).toEqual(['mytool']);
    expect(bashPrefix(['constructor'])).toEqual(['constructor']);
    expect(bashPrefix([])).toEqual([]);
  });
});

describe('bash permission scan follows a cd (tools.cdTrack)', () => {
  // the dual website lane: the call runs in <root>/website, the backend it owns is the sibling <root>/backend
  const root = makeTempDir();
  const website = path.join(root, 'website');
  const backendSrc = path.join(root, 'backend', 'src');
  const posix = (p: string): string => p.replaceAll('\\', '/');
  const scan = async (command: string, trackCd: boolean): Promise<string[]> =>
    [...(await scanBashCommand(command, { cwd: website, directory: website, worktree: website, ...(trackCd ? { trackCd } : {}) })).dirs].map((d) => path.resolve(d)).sort();
  const underBackend = (dirs: string[]): boolean => dirs.every((d) => path.resolve(d) === path.resolve(root, 'backend') || path.resolve(d).startsWith(path.resolve(root, 'backend') + path.sep));
  // the command shape of the denied 21 KB call of dual run 958c1934 (a heredoc write, a relative rm, then `cd ..`), the heredoc body shortened
  const denied = `cd ${posix(backendSrc)} && cat > routes/bookings.ts <<'EOF'
export const x = 1;
EOF
rm routes/items.ts; cd .. && npx tsc --noEmit`;

  it('before: the trailing cd .. is resolved against the call directory and asks for the parent of the lane', async () => {
    await mkdir(backendSrc, { recursive: true });
    await mkdir(website, { recursive: true });
    const dirs = await scan(denied, false);
    expect(dirs).toContain(path.resolve(root)); // `/app` in the live run: not in the lane's allow list, so the whole command was denied unrun
    expect(underBackend(dirs)).toBe(false);
  });

  it('after: every directory it asks for is the backend the lane owns', async () => {
    const dirs = await scan(denied, true);
    expect(dirs).not.toContain(path.resolve(root));
    expect(dirs).toContain(path.resolve(root, 'backend')); // the glob `/app/backend/*` the lane allows
    expect(underBackend(dirs)).toBe(true);
  });

  it('a path that really leaves the tree after a cd is still asked for', async () => {
    const dirs = await scan(`cd ${posix(backendSrc)} && cat ../../../outside-of-all/x.txt`, true);
    expect(dirs).toContain(path.resolve(root, '..', 'outside-of-all'));
  });

  it('a cd in a subshell or a pipeline does not move the directory of the commands after it', async () => {
    expect(await scan(`(cd ${posix(backendSrc)}; ls) ; cd ..`, true)).toContain(path.resolve(root));
    expect(await scan(`cd ${posix(backendSrc)} | cat; cd ..`, true)).toContain(path.resolve(root));
  });

  it('a cd it cannot read (variable, glob, cd -, several words) leaves the directory alone', async () => {
    for (const cd of ['cd "$DIR"', 'cd *', 'cd -', 'cd a b']) expect(await scan(`${cd}; cd ..`, true), cd).toContain(path.resolve(root));
  });

  it('flag off: a cd changes nothing about what the scan asks for (the old scan)', async () => {
    const plain = await scan('cat ../a', false);
    expect(plain).toEqual([path.resolve(root)]);
    for (const cd of [`cd ${posix(backendSrc)} && cat ../a`, 'cd sub; cat ../a']) expect(await scan(cd, false), cd).toEqual(plain.concat(cd.includes('backend') ? [path.resolve(backendSrc)] : []).sort());
  });
});

describe('tailText', () => {
  it('keeps the last lines', () => {
    const text = Array.from({ length: 10 }, (_, i) => `l${i}`).join('\n');
    expect(tailText(text, 3, 1000)).toEqual({ text: 'l7\nl8\nl9', cut: true });
    expect(tailText(text, 100, 1000).cut).toBe(false);
  });

  it('cuts one oversized last line on a UTF-8 boundary', () => {
    const out = tailText('é'.repeat(100), 10, 11);
    expect(Buffer.byteLength(out.text)).toBeLessThanOrEqual(11);
    expect(out.text).toBe('é'.repeat(5));
    expect(out.cut).toBe(true);
  });
});

describe('whole-filesystem scan detection (tools.failFast)', () => {
  const walker = (command: string): Promise<string | undefined> => wholeFilesystemScan(command);

  it('names the tree walker that starts at /', async () => {
    expect(await walker('find / -name backend.verify.json')).toBe('find');
    expect(await walker("find / -name 'backend.verify.json' 2>/dev/null | head")).toBe('find');
    expect(await walker('cd /app && find / -type f -name x')).toBe('find');
    expect(await walker('grep -r backend.verify /')).toBe('grep');
    expect(await walker('grep -rn "x" / --include=*.md')).toBe('grep');
    expect(await walker('rg backend.verify /')).toBe('rg');
    expect(await walker('ls -R /')).toBe('ls');
    expect(await walker('du -sh /')).toBe('du');
    expect(await walker('/usr/bin/find / -iname "*.json"')).toBe('find');
  });

  it('lets scoped, shallow and non-recursive commands through', async () => {
    for (const ok of [
      'find /app -name backend.verify.json',
      'find . -name x',
      'find /opt/resources/skills -name SKILL.md',
      'find / -maxdepth 1',
      'find / -maxdepth 2 -name x',
      'grep -r backend.verify /app',
      'grep backend.verify /etc/hostname',
      'grep -n x file / ',
      'ls /',
      'ls -la /app',
      'cat /etc/os-release',
      'echo find /',
      'rg backend.verify',
    ]) expect(await walker(ok), ok).toBeUndefined();
  });

  it('a deeper -maxdepth is still a scan', async () => {
    expect(await walker('find / -maxdepth 6 -name x')).toBe('find');
  });
});

run('bash tool', () => {
  const tool = (h: ReturnType<typeof makeHarness>): ReturnType<typeof createBashTool> => createBashTool(h.deps);

  it('runs a command, merges stderr and reports exit metadata', async () => {
    const h = makeHarness();
    const result = await tool(h).run({ command: 'echo out; echo err 1>&2' }, h.ctx);
    expect(result.output.replaceAll('\r', '')).toMatch(/^(out\nerr|err\nout)\n$/);
    expect(result.title).toBe('echo out; echo err 1>&2');
    expect(result.metadata).toMatchObject({ exit: 0, truncated: false });
    expect(String(result.metadata['output']).replaceAll('\r', '')).toMatch(/out/);
    expect(h.asks.map((a) => a.permission)).toEqual(['bash']);
    expect(h.asks[0]?.patterns).toEqual(['echo out', 'echo err 1>&2']);
  });

  it('with tools.failFast set, a scan from / returns at once with where things are, and runs nothing (no permission ask)', async () => {
    const h = makeHarness();
    h.deps.failFast = true;
    const t0 = Date.now();
    const result = await tool(h).run({ command: 'find / -name backend.verify.json 2>/dev/null; echo RAN-MARKER' }, h.ctx);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(result.output).toContain('Not run');
    expect(result.output).toContain(h.dir);
    expect(result.output).not.toContain('RAN-MARKER');
    expect(result.metadata).toMatchObject({ guarded: true, exit: 2 });
    expect(h.asks).toEqual([]);
  });

  it('with the flag unset the same command is not intercepted (the old behaviour), and a scoped find still runs under the flag', async () => {
    const off = makeHarness();
    const result = await tool(off).run({ command: 'ls -R / | head -n 1; echo RAN-MARKER' }, off.ctx);
    expect(result.output).toContain('RAN-MARKER');
    const on = makeHarness();
    on.deps.failFast = true;
    const scoped = await tool(on).run({ command: 'ls -R . | head -n 1; echo scoped-ok' }, on.ctx);
    expect(scoped.output).toContain('scoped-ok');
  });

  it('prints (no output) and keeps a non-zero exit code', async () => {
    const h = makeHarness();
    const result = await tool(h).run({ command: 'exit 3' }, h.ctx);
    expect(result.output).toBe('(no output)');
    expect(result.metadata['exit']).toBe(3);
  });

  it('runs in workdir', async () => {
    const h = makeHarness();
    await mkdir(path.join(h.dir, 'sub'));
    const result = await tool(h).run({ command: 'pwd', workdir: 'sub' }, h.ctx);
    expect(result.output.trim().toLowerCase()).toMatch(/sub$/);
  });

  it('streams output through ctx.metadata while running', async () => {
    const h = makeHarness();
    await tool(h).run({ command: 'echo one; sleep 0.2; echo two' }, h.ctx);
    expect(h.metadataCalls[0]).toEqual({ metadata: { output: '' } });
    expect(h.metadataCalls.length).toBeGreaterThan(1);
    expect(String(h.metadataCalls.at(-1)?.metadata?.['output'])).toContain('two');
  });

  it('terminates on timeout and says so inside <shell_metadata>', async () => {
    const h = makeHarness();
    const started = Date.now();
    const result = await tool(h).run({ command: 'echo started; sleep 20', timeout: 400 }, h.ctx);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(result.output).toContain('started');
    expect(result.output).toContain(
      '\n\n<shell_metadata>\nshell tool terminated command after exceeding timeout 400 ms. If this command is expected to take longer and is not waiting for interactive input, retry with a larger timeout value in milliseconds.\n</shell_metadata>',
    );
    expect(result.metadata['exit']).toBeNull();
  }, 20_000);

  it('returns (not throws) when aborted, with a note for the model', async () => {
    const h = makeHarness();
    const pending = tool(h).run({ command: 'echo begun; sleep 20' }, h.ctx);
    setTimeout(() => h.controller.abort(), 400);
    const result = await pending;
    expect(result.output).toContain('begun');
    expect(result.output).toContain('<shell_metadata>\nUser aborted the command\n</shell_metadata>');
  }, 20_000);

  it('tail-truncates to 2000 lines, saves the full output and flags the part truncated', async () => {
    const h = makeHarness();
    const result = await tool(h).run({ command: 'seq 1 3000' }, h.ctx);
    const out = result.output.replaceAll('\r', '');
    const file = String(result.metadata['outputPath']);
    expect(out.startsWith(`...output truncated...\n\nFull output saved to: ${file}\n\n`)).toBe(true);
    expect(out).toContain('\n3000\n');
    expect(out).not.toContain('\n1001\n');
    // 2000 kept lines = the 1999 last numbers plus the empty element after the final newline
    expect(out).toContain('\n1002\n');
    expect(result.metadata['truncated']).toBe(true);
    expect(path.dirname(file)).toBe(h.outputDir);
    const saved = (await readFile(file, 'utf8')).replaceAll('\r', '');
    expect(saved.split('\n').filter(Boolean)).toHaveLength(3000);
  });

  it('truncates by bytes too', async () => {
    const h = makeHarness({ limits: { maxBytes: 200 } });
    const result = await tool(h).run({ command: 'seq 1 500' }, h.ctx);
    expect(result.metadata['truncated']).toBe(true);
    expect(Buffer.byteLength(result.output.split('\n\n').slice(2).join('\n\n'))).toBeLessThanOrEqual(200);
    expect(result.output.replaceAll('\r', '')).toContain('500');
  });

  it('asks external_directory before bash for a command that reaches outside', async () => {
    const h = makeHarness();
    const outside = makeTempDir();
    await tool(h).run({ command: `ls "${outside.replaceAll('\\', '/')}/nothing"` }, h.ctx);
    // ls is not a file command: no external ask; only the bash ask
    expect(h.asks.map((a) => a.permission)).toEqual(['bash']);
    const h2 = makeHarness();
    await tool(h2).run({ command: 'ls', workdir: outside }, h2.ctx);
    expect(h2.asks.map((a) => a.permission)).toEqual(['external_directory', 'bash']);
    expect(h2.asks[0]?.patterns).toEqual([path.join(outside, '*')]);
  });

  it('with tools.cdTrack set on the deps (what the registry passes down), a later cd .. asks for the directory the command is really in', async () => {
    const outside = makeTempDir();
    await mkdir(path.join(outside, 'sub'), { recursive: true });
    const command = `cd "${outside.replaceAll('\\', '/')}/sub" && cd ..`;
    const off = makeHarness();
    await tool(off).run({ command }, off.ctx);
    const on = makeHarness();
    on.deps.trackCd = true;
    await tool(on).run({ command }, on.ctx);
    const asked = (h: ReturnType<typeof makeHarness>): string[] => h.asks.filter((a) => a.permission === 'external_directory').flatMap((a) => a.patterns);
    expect(asked(off)).toContain(path.join(path.dirname(off.dir), '*')); // `..` resolved from the call's own directory: the parent of the workspace
    expect(asked(on)).toContain(path.join(outside, '*')); // `..` resolved from where the cd went
    expect(asked(on)).not.toContain(path.join(path.dirname(on.dir), '*'));
  });

  it('does not run the command when the ask is rejected', async () => {
    const h = makeHarness({ ask: async () => Promise.reject(new Error('rejected')) });
    await expect(tool(h).run({ command: 'echo hi > made.txt' }, h.ctx)).rejects.toThrow('rejected');
    expect(existsSync(path.join(h.dir, 'made.txt'))).toBe(false);
  });

  it('stops consuming output once the tool has returned (background processes keep the pipes open)', async () => {
    const h = makeHarness();
    const result = await tool(h).run({ command: 'echo start; (sleep 0.5; seq 1 200000) &' }, h.ctx);
    expect(result.output).toContain('start');
    const calls = h.metadataCalls.length;
    const files = readdirSync(h.outputDir).length;
    await new Promise((resolve) => setTimeout(resolve, 2000));
    expect(h.metadataCalls.length).toBe(calls);
    expect(readdirSync(h.outputDir).length).toBe(files);
  }, 20_000);

  it('validates the timeout argument', async () => {
    const h = makeHarness();
    await expect(tool(h).run({ command: 'ls', timeout: 0 }, h.ctx)).rejects.toThrow(
      'The bash tool was called with invalid arguments: SchemaError(Expected a value greater than 0, got 0\n  at ["timeout"]).',
    );
  });

  it('is not a login shell: the environment comes from deps.env', async () => {
    const h = makeHarness();
    h.deps.env['ASTRA_TEST_VAR'] = 'present';
    const result = await createBashTool(h.deps).run({ command: 'echo $ASTRA_TEST_VAR' }, h.ctx);
    expect(result.output.trim()).toBe('present');
  });

  it('never hands provider keys, internal secrets or credentialed URLs to the model shell', async () => {
    const h = makeHarness();
    Object.assign(h.deps.env, {
      DEEPSEEK_API_KEY: 'sk-deepseek', MOONSHOT_API_KEY: 'sk-moon', ANTHROPIC_API_KEY: 'sk-ant', OPENAI_API_KEY: 'sk-oai',
      INTERNAL_TOKEN: 't', MINIO_SECRET_KEY: 'm', EXPO_TOKEN: 'e', NGROK_AUTHTOKEN: 'n', EXA_API_KEY: 'x',
      REDIS_URL: 'redis://:pw@host:6379', POSTGRES_DSN: 'postgres://u:pw@host/db', HTTPS_PROXY: 'http://u:pw@proxy:3128',
      NEXT_PUBLIC_API_KEY_HINT: 'public', ASTRA_TEST_VAR: 'present',
    });
    const result = await createBashTool(h.deps).run({
      command: 'echo "[$DEEPSEEK_API_KEY|$MOONSHOT_API_KEY|$ANTHROPIC_API_KEY|$OPENAI_API_KEY|$INTERNAL_TOKEN|$MINIO_SECRET_KEY|$EXPO_TOKEN|$NGROK_AUTHTOKEN|$EXA_API_KEY|$REDIS_URL|$POSTGRES_DSN]"; env',
    }, h.ctx);
    expect(result.output).toContain('[||||||||||]');
    expect(result.output).toContain('ASTRA_TEST_VAR=present');
    expect(result.output).toContain('HTTPS_PROXY=http://u:pw@proxy:3128');
    expect(result.output).toContain('NEXT_PUBLIC_API_KEY_HINT=public');
    for (const secret of ['sk-deepseek', 'sk-moon', 'sk-ant', 'sk-oai', 'redis://:pw', 'postgres://u:pw']) expect(result.output).not.toContain(secret);
  });

  it('scrubbedEnv keeps ordinary variables untouched', () => {
    expect(scrubbedEnv({ PATH: '/bin', HOME: '/home/u', NODE_ENV: 'test', OPENAI_API_KEY: 'k', X: undefined })).toEqual({ PATH: '/bin', HOME: '/home/u', NODE_ENV: 'test' });
  });

  it('with bash.maxTimeoutMs set, clamps the requested timeout and says so; unset, the model timeout stands', async () => {
    const clamped = makeHarness();
    clamped.deps.bashMaxTimeoutMs = 300;
    const slow = Date.now();
    const result = await tool(clamped).run({ command: 'sleep 5', timeout: 60_000 }, clamped.ctx);
    expect(Date.now() - slow).toBeLessThan(4000);
    expect(result.output).toContain('exceeding timeout 300 ms, the longest a command may run');
    expect(result.output).toContain('background');

    const free = makeHarness();
    const out = await tool(free).run({ command: 'sleep 0.5; echo done', timeout: 60_000 }, free.ctx);
    expect(out.output.trim()).toBe('done');
    const plain = await tool(free).run({ command: 'sleep 5', timeout: 300 }, free.ctx);
    expect(plain.output).toContain('retry with a larger timeout value');
  }, 20_000);

  it('clamps the default timeout too', async () => {
    const h = makeHarness({ bashDefaultTimeoutMs: 120_000 });
    h.deps.bashMaxTimeoutMs = 300;
    const result = await tool(h).run({ command: 'sleep 5' }, h.ctx);
    expect(result.output).toContain('exceeding timeout 300 ms');
  }, 20_000);
});
