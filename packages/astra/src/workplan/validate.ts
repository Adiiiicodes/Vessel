// Deterministic plan validation (docs/astra-rebuild/24 section 4.2, items 1-6). Pure: the caller supplies the file list (the template
// as it stands) and, when the host armed an acceptance checklist, the routes the brief names. Every message is model-visible.
import { routeOfFile } from '../guard/acceptance.js';
import { wildcardMatch } from '../permission/wildcard.js';
import { hasWildcard, normPath } from './files.js';
import { MAX_BRIEF_CHARS, MAX_PLAN_BYTES, MAX_PROBES, MAX_UNITS, type Unit, type WorkPlan } from './schema.js';

export const MAX_WAVES = 2;
const WEB_ROOTS = ['app/', 'components/', 'lib/', 'public/', 'backend/src/'];
const MOBILE_ROOTS = ['app/', 'src/', 'components/'];
/** Files a unit may never own: only the foundation or the integration turn change them. */
const FORBIDDEN = /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|tsconfig[^/]*|next\.config\.[^/]+|tailwind\.config\.[^/]+|drizzle\.config\.[^/]+|schema\.(ts|js))$|^drizzle\//;
const FORBIDDEN_SAMPLES = ['package.json', 'tsconfig.json', 'next.config.js', 'tailwind.config.ts', 'drizzle/0000.sql', 'backend/src/db/schema.ts'];

export interface ValidateOptions {
  /** relative POSIX paths that exist in the session directory now (the template) */
  files: readonly string[];
  /** routes the brief names (the host's acceptance probes of kind route); undefined = no checklist armed */
  hostRoutes?: readonly string[] | undefined;
}

export const isMobile = (lane: WorkPlan['lane']): boolean => lane === 'mobile' || lane === 'dual-mobile';

const prefixOf = (glob: string): string => {
  const at = glob.search(/[*?]/);
  return at < 0 ? glob : glob.slice(0, at);
};

/** Whether two owned patterns can name the same file. Concrete vs glob is exact; glob vs glob is conservative (shared file, else nested literal prefixes). */
export function overlaps(a: string, b: string, files: readonly string[]): boolean {
  const wa = hasWildcard(a);
  const wb = hasWildcard(b);
  if (!wa && !wb) return a === b;
  if (wa && !wb) return wildcardMatch(b, a);
  if (!wa && wb) return wildcardMatch(a, b);
  if (files.some((f) => wildcardMatch(f, a) && wildcardMatch(f, b))) return true;
  const pa = prefixOf(a);
  const pb = prefixOf(b);
  return pa.startsWith(pb) || pb.startsWith(pa);
}

/** `/menu`, `app/(tabs)/menu`, `src/app/menu` to `/menu`. */
export function normRoute(route: string, mobile: boolean): string {
  const parts = normPath(route)
    .replace(/^src\//, '')
    .replace(/^app\//, '')
    .split('/')
    .filter((s) => s !== '' && !(s.startsWith('(') && s.endsWith(')')));
  if (mobile && parts[parts.length - 1] === 'index') parts.pop();
  return `/${parts.join('/')}`;
}

const inRoots = (p: string, roots: readonly string[]): boolean => roots.some((r) => prefixOf(p).startsWith(r));
export const ownedBy = (file: string, owns: readonly string[]): boolean => owns.some((o) => (hasWildcard(o) ? wildcardMatch(file, o) : o === file));

export function validatePlan(plan: WorkPlan, opts: ValidateOptions): string[] {
  const errors: string[] = [];
  const mobile = isMobile(plan.lane);
  const roots = mobile ? MOBILE_ROOTS : WEB_ROOTS;
  const files = opts.files;

  const bytes = JSON.stringify(plan).length;
  if (bytes > MAX_PLAN_BYTES) errors.push(`plan is ${bytes} bytes, the limit is ${MAX_PLAN_BYTES}: shorten briefs and drop optional detail`);
  if (plan.units.length < 1 || plan.units.length > MAX_UNITS) errors.push(`plan has ${plan.units.length} units, it needs 1 to ${MAX_UNITS}`);

  const ids = new Set<string>();
  for (const unit of plan.units) {
    if (ids.has(unit.id)) errors.push(`unit id "${unit.id}" appears twice`);
    ids.add(unit.id);
  }

  // paths are normalised in place so every later check and the stored plan agree
  const norm = (where: string, list: string[]): void => {
    list.forEach((p, i) => {
      list[i] = normPath(p);
      if (/^([A-Za-z]:)?\//.test(list[i] as string) || (list[i] as string).split('/').includes('..')) {
        errors.push(`${where}: "${p}" must be a path relative to the project directory, without ".."`);
      }
    });
  };
  norm('foundation.owns', plan.foundation.owns);
  norm('integration.owns', plan.integration.owns);
  for (const unit of plan.units) norm(`unit ${unit.id} owns`, unit.owns);

  // 1. disjoint ownership
  const owners: { id: string; owns: string[]; unit: boolean }[] = [
    { id: 'foundation', owns: plan.foundation.owns, unit: false },
    { id: 'integration', owns: plan.integration.owns, unit: false },
    ...plan.units.map((u) => ({ id: u.id, owns: u.owns, unit: true })),
  ];
  for (let i = 0; i < owners.length; i++) {
    for (let j = i + 1; j < owners.length; j++) {
      const a = owners[i]!;
      const b = owners[j]!;
      if (!a.unit && !b.unit) continue;
      const hit = a.owns.flatMap((x) => b.owns.filter((y) => overlaps(x, y, files)).map((y) => (x === y ? `"${x}"` : `"${x}" and "${y}"`)))[0];
      if (hit) errors.push(`ownership overlap: ${a.id} and ${b.id} both own ${hit}`);
    }
  }

  // 2. allowed roots, forbidden files
  for (const unit of plan.units) {
    for (const p of unit.owns) {
      if (!inRoots(p, roots)) errors.push(`unit ${unit.id} owns "${p}", outside the allowed roots for lane ${plan.lane} (${roots.join(', ')})`);
      const forbidden = hasWildcard(p) ? FORBIDDEN_SAMPLES.some((s) => wildcardMatch(s, p)) : FORBIDDEN.test(p);
      if (forbidden) errors.push(`unit ${unit.id} owns "${p}": package.json, lockfiles, tsconfig, next/tailwind/drizzle config and the schema belong to the foundation or integration`);
    }
  }

  for (const component of plan.foundation.sharedComponents) {
    if (!ownedBy(normPath(component.file), plan.foundation.owns)) errors.push(`foundation.sharedComponents "${component.file}" is not inside foundation.owns`);
  }

  // 3. entry file per unit
  for (const unit of plan.units) {
    const entry = unit.owns[0];
    const concrete = entry !== undefined && !hasWildcard(entry);
    if (mobile && unit.kind === 'page') errors.push(`unit ${unit.id}: kind "page" is for web lanes, use "screen"`);
    if (!mobile && unit.kind === 'screen') errors.push(`unit ${unit.id}: kind "screen" is for mobile lanes, use "page"`);
    if (unit.kind === 'page' || unit.kind === 'screen') {
      if (!unit.route) errors.push(`unit ${unit.id}: a ${unit.kind} unit needs a route`);
      else if (!concrete) errors.push(`unit ${unit.id}: owns[0] must be the route file, not a glob`);
      else if (routeOfFile(entry, mobile ? 'expo' : 'next') !== normRoute(unit.route, mobile)) {
        errors.push(`unit ${unit.id}: owns[0] "${entry}" does not serve route "${unit.route}"`);
      }
    } else if (unit.kind === 'section') {
      if (!concrete) errors.push(`unit ${unit.id}: owns[0] must be the section's entry file, not a glob`);
      if (!unit.exports?.length) errors.push(`unit ${unit.id}: a section needs exports (file and symbol the parent page imports)`);
    } else if (unit.kind === 'backend-module') {
      if (mobile) errors.push(`unit ${unit.id}: backend-module units belong to the web lane`);
      for (const p of unit.owns) if (!prefixOf(p).startsWith('backend/src/')) errors.push(`unit ${unit.id}: backend-module owns "${p}" outside backend/src/`);
    }
    for (const exp of unit.exports ?? []) {
      if (!ownedBy(normPath(exp.file), unit.owns)) errors.push(`unit ${unit.id}: export file "${exp.file}" is not in its owns`);
    }
  }

  // 4. coverage of the brief (only when the host armed a checklist)
  if (opts.hostRoutes?.length) {
    const covered = new Set<string>(plan.units.flatMap((u) => (u.route ? [normRoute(u.route, mobile)] : [])));
    for (const f of plan.foundation.owns) {
      const r = hasWildcard(f) ? undefined : routeOfFile(f, mobile ? 'expo' : 'next');
      if (r) covered.add(r);
    }
    for (const route of opts.hostRoutes) {
      if (!covered.has(normRoute(route, mobile))) errors.push(`the brief names route ${route}, but no unit has that route and the foundation does not own it`);
    }
  }
  if (plan.lane === 'dual-web' && plan.contract) {
    for (const entity of plan.contract.entities) {
      const names = new Set([entity.name.toLowerCase(), entity.name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()]);
      const matching = plan.units.filter(
        (u) =>
          u.kind === 'backend-module' &&
          u.owns.some((p) => {
            const m = /^backend\/src\/routes\/([^/]+)\.[a-z]+$/.exec(p);
            return m !== null && names.has(m[1] as string);
          }),
      );
      if (matching.length !== 1) errors.push(`contract entity ${entity.name} must be owned by exactly one backend-module unit (backend/src/routes/<entity>.ts), found ${matching.length}`);
    }
  }

  // 5. graph sanity
  const byId = new Map(plan.units.map((u) => [u.id, u]));
  for (const unit of plan.units) {
    for (const dep of unit.dependsOn ?? []) {
      if (dep === unit.id) errors.push(`unit ${unit.id} depends on itself`);
      else if (!byId.has(dep)) errors.push(`unit ${unit.id} depends on unknown unit "${dep}"`);
    }
  }
  const { waves, cyclic } = waveInfo(plan);
  if (cyclic) errors.push('dependsOn has a cycle');
  else if (waves > MAX_WAVES) errors.push(`dependsOn chains make ${waves} waves, the limit is ${MAX_WAVES}: flatten the dependencies`);

  // 6. probe sanity and brief size
  for (const unit of plan.units) {
    if (unit.brief.length > MAX_BRIEF_CHARS) errors.push(`unit ${unit.id}: brief is ${unit.brief.length} characters, the limit is ${MAX_BRIEF_CHARS}`);
    if (unit.probes.length > MAX_PROBES) errors.push(`unit ${unit.id}: ${unit.probes.length} probes, the limit is ${MAX_PROBES}`);
    for (const probe of unit.probes) {
      if (probe.kind === 'route') continue;
      const file = normPath(probe.kind === 'file' ? probe.path : probe.file);
      if (!ownedBy(file, unit.owns)) errors.push(`unit ${unit.id}: probe ${probe.kind} "${file}" is outside the unit's own files`);
    }
  }
  return errors;
}

/** Longest dependsOn chain (waves) and whether the graph has a cycle. */
export function waveInfo(plan: WorkPlan): { waves: number; cyclic: boolean } {
  const byId = new Map(plan.units.map((u) => [u.id, u]));
  const depth = new Map<string, number>();
  const visiting = new Set<string>();
  let cyclic = false;
  const go = (u: Unit): number => {
    const known = depth.get(u.id);
    if (known !== undefined) return known;
    if (visiting.has(u.id)) {
      cyclic = true;
      return 1;
    }
    visiting.add(u.id);
    const deps = (u.dependsOn ?? []).flatMap((d) => (d !== u.id && byId.has(d) ? [go(byId.get(d) as Unit)] : []));
    visiting.delete(u.id);
    const value = 1 + Math.max(0, ...deps);
    depth.set(u.id, value);
    return value;
  };
  const waves = Math.max(0, ...plan.units.map(go));
  return { waves, cyclic };
}
