import { describe, it, expect } from 'vitest';
import {
  chooseDevServer,
  pinDevServerToInternalPort,
  applyDevServerAllowedHosts,
  commandFromTechStack,
  detectPackageManager,
  detectClonedRepoRunner,
  type ClonedRepoInput,
  type DevServerInput,
  type DevServerStrategy,
} from '../../../src/services/sandbox/dev-server.strategy.js';

describe('chooseDevServer', () => {
  it('npm-dev when package.json has a dev script (Next.js / Vite / etc.)', () => {
    const r = chooseDevServer({
      files: new Set(['package.json', 'src/index.ts']),
      packageJson: { scripts: { dev: 'next dev' } },
    });
    expect(r).toEqual({
      command: 'nohup npm run dev > /app/.dev.log 2>&1 &',
      cwd: '/app',
      expectedPort: 3000,
      label: 'npm-dev',
    });
  });

  it('npm-start when only a start script exists (plain Node servers)', () => {
    const r = chooseDevServer({
      files: new Set(['package.json', 'server.js']),
      packageJson: { scripts: { start: 'node server.js' } },
    });
    expect(r.label).toBe('npm-start');
    expect(r.command).toContain('npm start');
    expect(r.expectedPort).toBe(3000);
  });

  it('prefers npm-dev over npm-start when both scripts exist', () => {
    const r = chooseDevServer({
      files: new Set(['package.json']),
      packageJson: { scripts: { dev: 'vite', start: 'node server.js' } },
    });
    expect(r.label).toBe('npm-dev');
  });

  it('static-html for frontend/index.html', () => {
    const r = chooseDevServer({
      files: new Set(['frontend/index.html', 'frontend/styles.css']),
      packageJson: null,
    });
    expect(r).toEqual({
      command:
        'nohup python3 -m http.server 3000 --directory /app/frontend > /app/.dev.log 2>&1 &',
      cwd: '/app',
      expectedPort: 3000,
      label: 'static-html',
    });
  });

  it('static-html for root index.html', () => {
    const r = chooseDevServer({
      files: new Set(['index.html', 'main.js']),
      packageJson: null,
    });
    expect(r.label).toBe('static-html');
    expect(r.command).toContain('--directory /app ');
    expect(r.command).not.toContain('--directory /app/frontend');
    expect(r.expectedPort).toBe(3000);
  });

  it('returns label=none when no entry point can be identified', () => {
    const r = chooseDevServer({
      files: new Set(['README.md']),
      packageJson: null,
    });
    expect(r.label).toBe('none');
    expect(r.command).toBe('');
    expect(r.expectedPort).toBe(3000); // still report the contract port
  });

  it('prefers npm-dev when both package.json#dev and index.html exist (Next.js convention)', () => {
    const r = chooseDevServer({
      files: new Set(['package.json', 'public/index.html', 'pages/index.tsx']),
      packageJson: { scripts: { dev: 'next dev' } },
    });
    expect(r.label).toBe('npm-dev');
  });

  it('static-html for frontend/ wins over root index.html when both exist', () => {
    // Edge case: Anton's frontend agent writes to /app/frontend/ but a
    // stray /app/index.html exists. Prefer the more specific path.
    const r = chooseDevServer({
      files: new Set(['index.html', 'frontend/index.html']),
      packageJson: null,
    });
    expect(r.command).toContain('--directory /app/frontend');
  });

  it('ignores empty-string scripts (treats them like missing)', () => {
    const r = chooseDevServer({
      files: new Set(['package.json', 'index.html']),
      packageJson: { scripts: { dev: '', start: '' } },
    });
    // Falls through to static-html since dev/start are empty.
    expect(r.label).toBe('static-html');
  });
});

// â”€â”€ RC-A: the npm strategies must be PINNED to the sandbox's one published port.
// `npm run dev` alone only lands on :3000 for the platform's own Next templates â€”
// an imported Vite app binds 5173 and a CRA app binds localhost, so the host-side
// readiness probe on container:3000 never succeeds and the lane is never registered.
describe('pinDevServerToInternalPort', () => {
  function pin(
    packageJson: DevServerInput['packageJson'],
    files: string[] = ['package.json'],
  ): DevServerStrategy {
    const input: DevServerInput = { files: new Set(files), packageJson };
    return pinDevServerToInternalPort(chooseDevServer(input), input.packageJson);
  }

  it('Vite dep â‡’ env prefix AND the -- --port/--host flags (Vite ignores PORT)', () => {
    const r = pin({ scripts: { dev: 'vite' }, devDependencies: { vite: '^5.2.0' } });
    expect(r.command).toBe(
      'nohup env PORT=3000 HOST=0.0.0.0 BROWSER=none NEXT_DIST_DIR=.next npm run dev ' +
        '-- --port 3000 --host 0.0.0.0 > /app/.dev.log 2>&1 &',
    );
    // The nohup/background shape and the strategy identity survive untouched, so
    // retargetStrategyCwd can still rewrite /app afterwards.
    expect(r.command.startsWith('nohup ')).toBe(true);
    expect(r.command.endsWith(' > /app/.dev.log 2>&1 &')).toBe(true);
    expect(r.cwd).toBe('/app');
    expect(r.expectedPort).toBe(3000);
    expect(r.label).toBe('npm-dev');
  });

  it('Vite in `dependencies` (not devDependencies) is detected too', () => {
    const r = pin({ scripts: { dev: 'vite' }, dependencies: { vite: '^5.2.0' } });
    expect(r.command).toContain('-- --port 3000 --host 0.0.0.0');
  });

  it('Vite whose own script already pins a port â‡’ env only, no flags', () => {
    // Overriding the author's explicit port is worse than an honest miss.
    const long = pin({ scripts: { dev: 'vite --port 4000' }, devDependencies: { vite: '^5' } });
    expect(long.command).toBe(
      'nohup env PORT=3000 HOST=0.0.0.0 BROWSER=none NEXT_DIST_DIR=.next npm run dev > /app/.dev.log 2>&1 &',
    );
    const short = pin({ scripts: { dev: 'vite -p 4000' }, devDependencies: { vite: '^5' } });
    expect(short.command).not.toContain('--port');
  });

  it('CRA (react-scripts start) â‡’ env only â€” react-scripts rejects the -- flags', () => {
    const r = pin({
      scripts: { start: 'react-scripts start' },
      dependencies: { 'react-scripts': '5.0.1' },
    });
    expect(r.label).toBe('npm-start');
    expect(r.command).toBe(
      'nohup env PORT=3000 HOST=0.0.0.0 BROWSER=none NEXT_DIST_DIR=.next npm start > /app/.dev.log 2>&1 &',
    );
    expect(r.command).not.toContain('--port');
    expect(r.command).not.toContain('--host');
  });

  it('Next.js â‡’ env only â€” `next dev --host` is not a valid flag', () => {
    const r = pin({ scripts: { dev: 'next dev' }, dependencies: { next: '^14.2.0' } });
    expect(r.command).toBe(
      'nohup env PORT=3000 HOST=0.0.0.0 BROWSER=none NEXT_DIST_DIR=.next npm run dev > /app/.dev.log 2>&1 &',
    );
    expect(r.command).not.toContain(' -- ');
  });

  it('a package.json with no deps at all still gets the env prefix', () => {
    const r = pin({ scripts: { dev: 'node server.js' } });
    expect(r.command).toContain('env PORT=3000 HOST=0.0.0.0 BROWSER=none NEXT_DIST_DIR=.next npm run dev');
    expect(r.command).not.toContain(' -- ');
  });

  it('static-html is returned UNCHANGED (it already binds 3000 explicitly)', () => {
    const strategy = chooseDevServer({ files: new Set(['index.html']), packageJson: null });
    expect(pinDevServerToInternalPort(strategy, null)).toBe(strategy);
  });

  it('label=none is returned UNCHANGED (there is no command to pin)', () => {
    const strategy = chooseDevServer({ files: new Set(['README.md']), packageJson: null });
    expect(strategy.label).toBe('none');
    expect(pinDevServerToInternalPort(strategy, null)).toBe(strategy);
  });

  it('never mutates its input strategy', () => {
    const strategy = chooseDevServer({
      files: new Set(['package.json']),
      packageJson: { scripts: { dev: 'vite' } },
    });
    const before = { ...strategy };
    const pinned = pinDevServerToInternalPort(strategy, {
      scripts: { dev: 'vite' },
      devDependencies: { vite: '^5' },
    });
    expect(strategy).toEqual(before);
    expect(strategy.command).toBe('nohup npm run dev > /app/.dev.log 2>&1 &');
    expect(pinned).not.toBe(strategy);
  });
});

// â”€â”€ T12-B: an imported Vite (or CRA) repo's own dev server has to accept the
// proxied preview hostname, not just listen on the right port (RC-A above gets
// it listening; this gets requests through it). Run AFTER
// pinDevServerToInternalPort in the real pipeline, so several cases here start
// from an already-pinned command rather than a bare `npm run dev`.
describe('applyDevServerAllowedHosts', () => {
  const WORK_DIR = '/app';

  describe('Vite', () => {
    it('appends --config and writes a bare allowedHosts wrapper when the repo has no vite config', () => {
      const packageJson = { scripts: { dev: 'vite' }, dependencies: { vite: '^5.4.12' } };
      const strategy = pinDevServerToInternalPort(
        chooseDevServer({ files: new Set(), packageJson }),
        packageJson,
      );
      const patch = applyDevServerAllowedHosts(strategy, packageJson, new Set<string>(), WORK_DIR);

      expect(patch.configFile).toBeDefined();
      expect(patch.configFile?.path).toBe('/app/vite.config.microdolphin-allowed-hosts.mjs');
      expect(patch.configFile?.contents).toContain('allowedHosts: true');
      expect(patch.configFile?.contents).not.toContain('mergeConfig'); // no base config to merge
      expect(patch.strategy.command).toContain(`--config ${patch.configFile?.path}`);
      // The pinned port/host flags must survive untouched.
      expect(patch.strategy.command).toContain('--port 3000 --host 0.0.0.0');
      // Still a well-formed nohup launch line.
      expect(patch.strategy.command).toMatch(/^nohup .+ > \/app\/\.dev\.log 2>&1 &$/);
    });

    it('generates a mergeConfig wrapper that extends the repo\'s own vite.config.ts', () => {
      const files = new Set(['vite.config.ts']);
      const packageJson = { scripts: { dev: 'vite' }, dependencies: { vite: '^6.0.9' } };
      const strategy = pinDevServerToInternalPort(chooseDevServer({ files, packageJson }), packageJson);
      const patch = applyDevServerAllowedHosts(strategy, packageJson, files, WORK_DIR);

      expect(patch.configFile?.contents).toContain("import baseConfigExport from './vite.config.ts'");
      expect(patch.configFile?.contents).toContain('mergeConfig');
      expect(patch.configFile?.contents).toContain('allowedHosts: true');
    });

    it('picks the first matching config candidate when several vite.config.* exist', () => {
      const files = new Set(['vite.config.mjs', 'vite.config.js']);
      const packageJson = { scripts: { dev: 'vite' }, dependencies: { vite: '^5.4.12' } };
      const strategy = pinDevServerToInternalPort(chooseDevServer({ files, packageJson }), packageJson);
      const patch = applyDevServerAllowedHosts(strategy, packageJson, files, WORK_DIR);

      // VITE_CONFIG_CANDIDATES orders .ts/.mts/.cts before .js/.mjs/.cjs; among the
      // two present here .js sorts before .mjs.
      expect(patch.configFile?.contents).toContain("from './vite.config.js'");
    });

    it('opens a fresh -- section when the script already pins its own port (pin skipped it)', () => {
      const files = new Set<string>();
      const packageJson = { scripts: { dev: 'vite --port 4000' }, dependencies: { vite: '^5.4.12' } };
      const strategy = pinDevServerToInternalPort(chooseDevServer({ files, packageJson }), packageJson);
      // pinDevServerToInternalPort must NOT have inserted a `--` section here.
      expect(strategy.command).not.toContain(' -- ');

      const patch = applyDevServerAllowedHosts(strategy, packageJson, files, WORK_DIR);
      expect(patch.strategy.command).toContain(` -- --config ${patch.configFile?.path}`);
    });

    it('is a no-op for a vite dependency paired with a static-html/none strategy', () => {
      const packageJson = { dependencies: { vite: '^5.4.12' } };
      const strategy: DevServerStrategy = { command: '', cwd: WORK_DIR, expectedPort: 3000, label: 'none' };
      const patch = applyDevServerAllowedHosts(strategy, packageJson, new Set(), WORK_DIR);
      expect(patch.configFile).toBeUndefined();
      expect(patch.strategy).toEqual(strategy);
    });
  });

  describe('CRA', () => {
    it('sets DANGEROUSLY_DISABLE_HOST_CHECK and writes no config file', () => {
      const files = new Set<string>();
      const packageJson = { scripts: { start: 'react-scripts start' }, dependencies: { 'react-scripts': '5.0.1' } };
      const strategy = pinDevServerToInternalPort(chooseDevServer({ files, packageJson }), packageJson);
      const patch = applyDevServerAllowedHosts(strategy, packageJson, files, WORK_DIR);

      expect(patch.configFile).toBeUndefined();
      expect(patch.strategy.command).toContain('DANGEROUSLY_DISABLE_HOST_CHECK=true');
      // Chained envs stay well-formed shell â€” both prefixes visible before npm.
      expect(patch.strategy.command).toMatch(
        /env PORT=3000 HOST=0\.0\.0\.0 BROWSER=none NEXT_DIST_DIR=.next env DANGEROUSLY_DISABLE_HOST_CHECK=true npm start/,
      );
    });
  });

  describe('no-ops', () => {
    it('leaves a Next.js app untouched (no vite/react-scripts dep)', () => {
      const files = new Set<string>();
      const packageJson = { scripts: { dev: 'next dev' }, dependencies: { next: '14.2.0' } };
      const strategy = pinDevServerToInternalPort(chooseDevServer({ files, packageJson }), packageJson);
      const before = strategy.command;
      const patch = applyDevServerAllowedHosts(strategy, packageJson, files, WORK_DIR);

      expect(patch.configFile).toBeUndefined();
      expect(patch.strategy.command).toBe(before);
    });

    it('leaves a static-html strategy untouched', () => {
      const files = new Set(['index.html']);
      const strategy = chooseDevServer({ files, packageJson: null });
      const patch = applyDevServerAllowedHosts(strategy, null, files, WORK_DIR);
      expect(patch).toEqual({ strategy });
    });

    it('leaves a plain Node app (no vite/react-scripts) untouched', () => {
      const files = new Set<string>();
      const packageJson = { scripts: { start: 'node server.js' } };
      const strategy = pinDevServerToInternalPort(chooseDevServer({ files, packageJson }), packageJson);
      const before = strategy.command;
      const patch = applyDevServerAllowedHosts(strategy, packageJson, files, WORK_DIR);
      expect(patch.strategy.command).toBe(before);
      expect(patch.configFile).toBeUndefined();
    });
  });
});

describe('commandFromTechStack', () => {
  it('frontend=html â†’ python3 -m http.server on port 3000 serving /app/frontend', () => {
    // Anton's frontend codegen agent always writes html_css_js to
    // /app/frontend/; default must match. Serving /app instead leaks a
    // directory listing when generation fails mid-flight.
    const r = commandFromTechStack({ frontend: 'html', backend: 'none' });
    expect(r.label).toBe('static-html');
    expect(r.command).toContain('python3 -m http.server 3000');
    expect(r.command).toContain('--directory /app/frontend');
    expect(r.expectedPort).toBe(3000);
  });

  it('frontend=framework â†’ npm run dev', () => {
    const r = commandFromTechStack({ frontend: 'framework', backend: 'typescript' });
    expect(r.label).toBe('npm-dev');
    expect(r.command).toBe('nohup npm run dev > /app/.dev.log 2>&1 &');
    expect(r.expectedPort).toBe(3000);
  });

  it('backend bucket does not affect frontend command choice', () => {
    // Pipeline service ignores the backend bucket for now; the frontend
    // command must be the same regardless of what backend was generated.
    const frontends = (['python', 'typescript', 'javascript', 'none'] as const).map(
      (b) => commandFromTechStack({ frontend: 'framework', backend: b }).command,
    );
    expect(new Set(frontends).size).toBe(1);
  });
});

// â”€â”€ B-M2-01: cloned-repo runner detection â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
describe('detectPackageManager', () => {
  it('bun.lockb â†’ bun', () => {
    expect(detectPackageManager(new Set(['package.json', 'bun.lockb']))).toBe('bun');
  });
  it('pnpm-lock.yaml â†’ pnpm', () => {
    expect(detectPackageManager(new Set(['package.json', 'pnpm-lock.yaml']))).toBe('pnpm');
  });
  it('yarn.lock â†’ yarn', () => {
    expect(detectPackageManager(new Set(['package.json', 'yarn.lock']))).toBe('yarn');
  });
  it('package-lock.json â†’ npm', () => {
    expect(detectPackageManager(new Set(['package.json', 'package-lock.json']))).toBe('npm');
  });
  it('no lockfile â†’ npm (default)', () => {
    expect(detectPackageManager(new Set(['package.json']))).toBe('npm');
  });
  it('precedence: bun > pnpm > yarn > npm when several lockfiles coexist', () => {
    expect(detectPackageManager(new Set(['bun.lockb', 'pnpm-lock.yaml', 'yarn.lock', 'package-lock.json']))).toBe('bun');
    expect(detectPackageManager(new Set(['pnpm-lock.yaml', 'yarn.lock', 'package-lock.json']))).toBe('pnpm');
    expect(detectPackageManager(new Set(['yarn.lock', 'package-lock.json']))).toBe('yarn');
  });
});

describe('detectClonedRepoRunner', () => {
  const run = (files: string[], extra: Partial<ClonedRepoInput> = {}) =>
    detectClonedRepoRunner({ files: new Set(files), packageJson: null, ...extra });

  describe('Node â€” honours the repo package manager', () => {
    it('pnpm + dev script â†’ pnpm dev', () => {
      const r = run(['package.json', 'pnpm-lock.yaml'], { packageJson: { scripts: { dev: 'next dev' } } });
      expect(r.runtime).toBe('node');
      expect(r.packageManager).toBe('pnpm');
      expect(r.command).toBe('nohup pnpm dev > /app/.dev.log 2>&1 &');
      expect(r.portIsGuessOnly).toBe(true);
    });
    it('yarn + dev script â†’ yarn dev', () => {
      const r = run(['package.json', 'yarn.lock'], { packageJson: { scripts: { dev: 'vite' } } });
      expect(r.command).toBe('nohup yarn dev > /app/.dev.log 2>&1 &');
    });
    it('bun + dev script â†’ bun run dev', () => {
      const r = run(['package.json', 'bun.lockb'], { packageJson: { scripts: { dev: 'vite' } } });
      expect(r.command).toBe('nohup bun run dev > /app/.dev.log 2>&1 &');
    });
    it('npm + only start script â†’ npm run start', () => {
      const r = run(['package.json', 'package-lock.json'], { packageJson: { scripts: { start: 'node server.js' } } });
      expect(r.command).toBe('nohup npm run start > /app/.dev.log 2>&1 &');
    });
    it('vite dep â†’ guessed port 5173; next/other â†’ 3000', () => {
      const vite = run(['package.json'], { packageJson: { scripts: { dev: 'vite' }, devDependencies: { vite: '^5' } } });
      expect(vite.expectedPort).toBe(5173);
      const next = run(['package.json'], { packageJson: { scripts: { dev: 'next dev' }, dependencies: { next: '^14' } } });
      expect(next.expectedPort).toBe(3000);
    });
  });

  describe('Python â€” forces the bind where the framework allows', () => {
    it('manage.py â†’ Django runserver on 0.0.0.0:3000 (port known)', () => {
      const r = run(['manage.py', 'requirements.txt']);
      expect(r.runtime).toBe('python-django');
      expect(r.command).toContain('python manage.py runserver 0.0.0.0:3000');
      expect(r.expectedPort).toBe(3000);
      expect(r.portIsGuessOnly).toBe(false);
    });
    it('fastapi in requirements â†’ uvicorn --port 3000', () => {
      const r = run(['requirements.txt', 'main.py'], { manifests: { requirementsTxt: 'fastapi==0.110\nuvicorn[standard]' } });
      expect(r.runtime).toBe('python-fastapi');
      expect(r.command).toContain('uvicorn main:app --host 0.0.0.0 --port 3000');
      expect(r.portIsGuessOnly).toBe(false);
    });
    it('fastapi with app/main.py â†’ app.main:app target', () => {
      const r = run(['pyproject.toml', 'app/main.py'], { manifests: { pyprojectToml: 'dependencies = ["fastapi"]' } });
      expect(r.command).toContain('uvicorn app.main:app');
    });
    it('flask in requirements â†’ flask run --port 3000', () => {
      const r = run(['requirements.txt', 'app.py'], { manifests: { requirementsTxt: 'Flask==3.0' } });
      expect(r.runtime).toBe('python-flask');
      expect(r.command).toContain('flask run --host 0.0.0.0 --port 3000');
      expect(r.portIsGuessOnly).toBe(false);
    });
    it('unclassified python with main.py â†’ python main.py (port is a guess)', () => {
      const r = run(['requirements.txt', 'main.py'], { manifests: { requirementsTxt: 'requests\nnumpy' } });
      expect(r.runtime).toBe('python-generic');
      expect(r.command).toBe('nohup python main.py > /app/.dev.log 2>&1 &');
      expect(r.portIsGuessOnly).toBe(true);
    });
  });

  it('Go module â†’ go run . (port is a guess)', () => {
    const r = run(['go.mod', 'main.go']);
    expect(r.runtime).toBe('go');
    expect(r.command).toBe('nohup go run . > /app/.dev.log 2>&1 &');
    expect(r.portIsGuessOnly).toBe(true);
  });

  it('Rails app â†’ rails server -b 0.0.0.0 -p 3000', () => {
    const r = run(['bin/rails', 'Gemfile', 'config.ru']);
    expect(r.runtime).toBe('ruby-rails');
    expect(r.command).toContain('rails server -b 0.0.0.0 -p 3000');
    expect(r.portIsGuessOnly).toBe(false);
  });

  it('static index.html â†’ http.server on 3000', () => {
    const r = run(['index.html', 'styles.css']);
    expect(r.runtime).toBe('static-html');
    expect(r.command).toContain('http.server 3000 --directory /app');
    expect(r.portIsGuessOnly).toBe(false);
  });

  it('Node wins over a stray index.html (package.json is the stronger signal)', () => {
    const r = run(['package.json', 'index.html'], { packageJson: { scripts: { dev: 'next dev' } } });
    expect(r.runtime).toBe('node');
  });

  it('empty / unrecognised repo â†’ unknown, empty command', () => {
    const r = run(['README.md', 'LICENSE']);
    expect(r.runtime).toBe('unknown');
    expect(r.command).toBe('');
    expect(r.packageManager).toBeNull();
  });
});
