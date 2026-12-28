// Plan validation, stubs and the fan-out schedule (docs/astra-rebuild/24 sections 4.1-4.3): pure functions, no server.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { webPlan } from './__fixtures__/plan.js';
import { listFiles } from './files.js';
import { planSchedule } from './schedule.js';
import { parsePlan } from './schema.js';
import { STUB_MARKER, writeStubs } from './stubs.js';
import { overlaps, validatePlan } from './validate.js';

const FILES = ['app/layout.tsx', 'app/page.tsx', 'package.json'];
const check = (mutate: Parameters<typeof webPlan>[0], extra: { hostRoutes?: string[]; files?: string[] } = {}): string[] => validatePlan(webPlan(mutate), { files: extra.files ?? FILES, hostRoutes: extra.hostRoutes });

describe('validatePlan', () => {
  it('accepts a good plan', () => expect(check(undefined)).toEqual([]));

  it('rejects overlapping ownership between units, naming both', () => {
    const errors = check((p) => void p.units[1]!.owns.push('app/contact/page.tsx'));
    expect(errors).toEqual(['ownership overlap: menu and contact both own "app/contact/page.tsx"']);
  });

  it('rejects a unit glob that covers another unit or the foundation', () => {
    expect(check((p) => void (p.units[0]!.owns = ['app/page.tsx', 'app/**']))[0]).toMatch(/ownership overlap: (foundation|home) and (home|menu|contact)/);
    expect(check((p) => void p.units[2]!.owns.push('components/nav.tsx'))).toEqual(['ownership overlap: foundation and contact both own "components/nav.tsx"']);
  });

  it('rejects paths outside the lane roots and forbidden files', () => {
    expect(check((p) => void p.units[2]!.owns.push('scripts/x.ts'))).toEqual(['unit contact owns "scripts/x.ts", outside the allowed roots for lane web (app/, components/, lib/, public/, backend/src/)']);
    expect(check((p) => void p.units[2]!.owns.push('lib/schema.ts'))[0]).toMatch(/belong to the foundation or integration/);
    expect(check((p) => void p.units[2]!.owns.push('app/contact/../../package.json')).join('\n')).toMatch(/without "\.\."/);
    expect(check((p) => void p.units[2]!.owns.push('/etc/passwd')).join('\n')).toMatch(/relative to the project directory/);
  });

  it('checks the entry file against the route', () => {
    expect(check((p) => void (p.units[1]!.route = '/carte'))).toEqual(['unit menu: owns[0] "app/menu/page.tsx" does not serve route "/carte"']);
    expect(check((p) => void (p.units[1]!.owns = ['components/units/menu/**', 'app/menu/page.tsx']))[0]).toMatch(/owns\[0\] must be the route file/);
    expect(check((p) => void (p.units[1]!.route = undefined))).toEqual(['unit menu: a page unit needs a route']);
    expect(check((p) => void (p.units[1]!.kind = 'screen'))[0]).toMatch(/"screen" is for mobile lanes/);
  });

  it('needs exports for a section and keeps them inside the unit', () => {
    const section = (p: ReturnType<typeof webPlan>): void => {
      p.units[2] = { ...p.units[2]!, kind: 'section', route: undefined, owns: ['components/units/contact/form.tsx'], probes: [] };
    };
    expect(check(section)).toEqual(['unit contact: a section needs exports (file and symbol the parent page imports)']);
    expect(check((p) => (section(p), void (p.units[2]!.exports = [{ file: 'components/other.tsx', symbol: 'Form' }])))).toEqual(['unit contact: export file "components/other.tsx" is not in its owns']);
    expect(check((p) => (section(p), void (p.units[2]!.exports = [{ file: 'components/units/contact/form.tsx', symbol: 'Form' }])))).toEqual([]);
  });

  it('covers the routes the brief names (only when the host armed a checklist)', () => {
    expect(check(undefined, { hostRoutes: ['/', '/menu', '/contact'] })).toEqual([]);
    expect(check(undefined, { hostRoutes: ['/', '/gallery'] })).toEqual(['the brief names route /gallery, but no unit has that route and the foundation does not own it']);
    // the foundation may own a route file itself
    expect(check((p) => void p.foundation.owns.push('app/gallery/page.tsx'), { hostRoutes: ['/gallery'] })).toEqual([]);
  });

  it('allows at most 2 waves, with known ids and no cycle', () => {
    expect(check((p) => void (p.units[1]!.dependsOn = ['home']))).toEqual([]);
    expect(check((p) => ((p.units[1]!.dependsOn = ['home']), void (p.units[2]!.dependsOn = ['menu'])))).toEqual(['dependsOn chains make 3 waves, the limit is 2: flatten the dependencies']);
    expect(check((p) => void (p.units[1]!.dependsOn = ['nope']))).toEqual(['unit menu depends on unknown unit "nope"']);
    expect(check((p) => ((p.units[0]!.dependsOn = ['menu']), void (p.units[1]!.dependsOn = ['home']))).join()).toMatch(/cycle/);
  });

  it('keeps probes inside the unit and enforces the size caps', () => {
    expect(check((p) => void p.units[1]!.probes.push({ kind: 'file', path: 'app/page.tsx' }))).toEqual(['unit menu: probe file "app/page.tsx" is outside the unit\'s own files']);
    expect(check((p) => void (p.units[1]!.brief = 'x'.repeat(601)))).toEqual(['unit menu: brief is 601 characters, the limit is 600']);
    expect(check((p) => void (p.units[1]!.probes = Array.from({ length: 6 }, () => ({ kind: 'route' as const, path: '/menu' }))))).toEqual(['unit menu: 6 probes, the limit is 5']);
    expect(check((p) => void (p.units = Array.from({ length: 13 }, (_, i) => ({ ...p.units[2]!, id: `u${i}`, owns: [`components/units/u${i}/a.tsx`], route: undefined, kind: 'feature' as const, probes: [] }))))).toContain('plan has 13 units, it needs 1 to 12');
    expect(check((p) => void (p.summary = ['x'.repeat(13_000)])).join()).toMatch(/limit is 12288/);
    expect(check((p) => void (p.units[1]!.id = 'home'))).toContain('unit id "home" appears twice');
  });

  it('requires one backend-module per contract entity in a dual web lane', () => {
    const dual = (p: ReturnType<typeof webPlan>): void => {
      p.lane = 'dual-web';
      p.contract = { entities: [{ name: 'Task', fields: { title: 'string' } }, { name: 'Project', fields: {} }] };
      p.units.push({ id: 'tasks-api', title: 'Tasks API', kind: 'backend-module', owns: ['backend/src/routes/task.ts'], reads: [], brief: 'tasks routes', estOutputTokens: 3000, probes: [] });
    };
    expect(check(dual)).toEqual(['contract entity Project must be owned by exactly one backend-module unit (backend/src/routes/<entity>.ts), found 0']);
    expect(check((p) => (dual(p), void p.units.push({ id: 'projects-api', title: 'Projects API', kind: 'backend-module', owns: ['backend/src/routes/project.ts'], reads: [], brief: 'p', estOutputTokens: 3000, probes: [] })))).toEqual([]);
  });

  it('knows which owned patterns can name the same file', () => {
    expect(overlaps('app/a.tsx', 'app/a.tsx', [])).toBe(true);
    expect(overlaps('app/a.tsx', 'app/b/**', [])).toBe(false);
    expect(overlaps('app/menu/**', 'app/gallery/**', [])).toBe(false);
    expect(overlaps('app/menu/**', 'app/menu/x/**', [])).toBe(true);
    expect(overlaps('app/*.tsx', 'app/menu/**', [])).toBe(true);
  });
});

describe('parsePlan', () => {
  it('reports schema problems with their path', () => {
    const result = parsePlan({ version: 1, lane: 'web', units: [{ id: 'Bad Id' }] });
    expect('errors' in result && result.errors.join('\n')).toMatch(/units\[0\]\.id: must be kebab-case/);
  });
});

describe('writeStubs', () => {
  it('writes a marked stub for each entry file, never over an existing file', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'astra-stubs-'));
    mkdirSync(path.join(dir, 'app'), { recursive: true });
    writeFileSync(path.join(dir, 'app', 'page.tsx'), 'export default function Home() { return <main/>; }');
    const plan = webPlan((p) => {
      p.units.push({ id: 'cart', title: 'Cart', kind: 'section', owns: ['components/units/cart/cart.tsx'], exports: [{ file: 'components/units/cart/cart.tsx', symbol: 'Cart' }], reads: [], brief: 'cart', estOutputTokens: 2600, probes: [] });
      p.units.push({ id: 'api', title: 'Api', kind: 'backend-module', owns: ['backend/src/routes/x.ts'], exports: [{ file: 'backend/src/routes/x.ts', symbol: 'xRoutes' }], reads: [], brief: 'api', estOutputTokens: 2600, probes: [] });
    });
    const result = writeStubs(plan, dir);
    expect(result.existing).toEqual(['app/page.tsx']);
    expect(result.created).toEqual(['app/menu/page.tsx', 'app/contact/page.tsx', 'components/units/cart/cart.tsx', 'backend/src/routes/x.ts']);
    expect(readFileSync(path.join(dir, 'app/page.tsx'), 'utf8')).toContain('Home');
    expect(readFileSync(path.join(dir, 'app/menu/page.tsx'), 'utf8')).toBe(`// ${STUB_MARKER} unit=menu\nexport default function Stub(): null {\n  return null;\n}\n`);
    expect(readFileSync(path.join(dir, 'components/units/cart/cart.tsx'), 'utf8')).toContain('export function Cart(): null');
    expect(readFileSync(path.join(dir, 'backend/src/routes/x.ts'), 'utf8')).toContain('export async function xRoutes(): Promise<void> {}');
    expect(writeStubs(plan, dir).created).toEqual([]);
  });
});

describe('planSchedule', () => {
  it('stays single below the thresholds', () => {
    expect(planSchedule(webPlan((p) => p.units.forEach((u) => (u.estOutputTokens = 1000)))).mode).toBe('single');
    expect(planSchedule(webPlan((p) => ((p.units[1]!.estOutputTokens = 500), (p.units[2]!.estOutputTokens = 500)))).mode).toBe('single');
  });

  it('packs units into k groups by estimate, deterministically, keeping dependent units together', () => {
    const s = planSchedule(webPlan());
    expect(s).toEqual({ mode: 'fanout', k: 3, groups: [['home'], ['menu'], ['contact']] });
    const dep = planSchedule(webPlan((p) => void (p.units[2]!.dependsOn = ['home'])));
    expect(dep.groups.find((g) => g.includes('home'))).toEqual(['home', 'contact']);
    expect(planSchedule(webPlan(), { maxWorkers: 2 }).groups).toHaveLength(2);
    expect(planSchedule(webPlan(), { maxWorkers: 99 }).k).toBeLessThanOrEqual(6);
  });
});

describe('the host plan of a Figma website (core-services `src/flows/figma/lanes.ts`, which pins this same fixture)', () => {
  const GOLOBE = ['/', '/flights-search', '/flight-listing', '/flight-detail', '/hotel-search', '/hotel-listing', '/booking-detail', '/login', '/sign-up', '/account'];
  const raw: unknown = JSON.parse(readFileSync(new URL('./__fixtures__/figma-golobe-plan.json', import.meta.url), 'utf8'));
  it('is accepted on the starter template with the design\'s routes as host checks (home is the foundation\'s), and fans out to six workers', () => {
    const parsed = parsePlan(raw);
    if ('errors' in parsed) throw new Error(parsed.errors.join('; '));
    expect(validatePlan(parsed.plan, { files: ['app/page.tsx', 'app/layout.tsx', 'app/globals.css', 'package.json'], hostRoutes: GOLOBE })).toEqual([]);
    expect(planSchedule(parsed.plan, { maxWorkers: 6 })).toMatchObject({ mode: 'fanout', k: 6 });
  });
  it('stubs every unit page; the starter home is left to the host, which stubs it before the plan is sent', () => {
    const parsed = parsePlan(raw);
    if ('errors' in parsed) throw new Error(parsed.errors.join('; '));
    const dir = mkdtempSync(path.join(os.tmpdir(), 'figma-plan-'));
    mkdirSync(path.join(dir, 'app'));
    writeFileSync(path.join(dir, 'app/page.tsx'), 'export default function Home() { return null; }\n');
    const stubs = writeStubs(parsed.plan, dir);
    expect(stubs.existing).toEqual(['app/page.tsx']);
    expect(stubs.created).toHaveLength(9);
    expect(readFileSync(path.join(dir, 'app/hotel-search/page.tsx'), 'utf8')).toContain(`${STUB_MARKER} unit=hotel-search`);
  });
});

describe('listFiles (plan globs and the fork snapshot)', () => {
  it('never lists the harness live state: a fork join restored the engine log and the SQLite shm file under a live database', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'list-files-'));
    for (const f of ['app/page.tsx', '.astra-engine/astra.db-shm', '.astra-engine/logs/astra.jsonl', 'node_modules/x/index.js']) {
      mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      writeFileSync(path.join(dir, f), 'x');
    }
    expect(listFiles(dir)).toEqual(['app/page.tsx']);
  });
});
