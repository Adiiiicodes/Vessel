// Static analyzer — walks a cloned repo (read through RepoFileSystem) and emits a
// normalized AnalysisResult WITHOUT running anything (runtime.ran = false; runtime
// introspection arrives in M2). Degraded-safe: every phase is wrapped so a
// malformed file lowers confidence rather than throwing.

import type {
    AnalysisResult,
    AuthInfo,
    ClientCall,
    DbTable,
    MissingItem,
    PartialScope,
    PresentInventory,
    ProjectType,
    RepoFileSystem,
    RouteInfo,
    StackInfo,
    Workspace,
    WorkspaceKind,
} from './types.js';
import { detectStack, type ParsedManifests } from './framework-detect.js';

const MAX_FILES_SCANNED = 3000;
const MAX_ROUTES = 300;
const MAX_CLIENT_CALLS = 300;
const MAX_TABLES = 200;

const FRONTEND_FRAMEWORKS = new Set(['nextjs', 'react', 'vue', 'svelte', 'sveltekit', 'astro', 'nuxt']);
const BACKEND_FRAMEWORKS = new Set(['fastapi', 'django', 'flask', 'express', 'nestjs', 'fastify', 'koa']);
const MOBILE_FRAMEWORKS = new Set(['expo', 'react-native']);

function basename(path: string): string {
    const i = path.lastIndexOf('/');
    return i === -1 ? path : path.slice(i + 1);
}

function dirname(path: string): string {
    const i = path.lastIndexOf('/');
    return i === -1 ? '' : path.slice(0, i);
}

function degradedResult(reason: string): AnalysisResult {
    return {
        stack: {
            languages: [],
            frameworks: [],
            package_manager: null,
            database: null,
            styling: null,
            deploy_target: null,
            confidence: 0,
        },
        project_type: 'unknown',
        workspaces: [],
        present: { routes: [], client_calls: [], db_schema: [], auth: null, modules: [] },
        missing: [],
        runtime: { ran: false, reason, services_started: [], health: [] },
    };
}

async function readAll(
    fs: RepoFileSystem,
    files: string[],
): Promise<Map<string, string>> {
    const contents = new Map<string, string>();
    const slice = files.slice(0, MAX_FILES_SCANNED);
    await Promise.all(
        slice.map(async (f) => {
            try {
                const c = await fs.readFile(f);
                if (c !== null) contents.set(f, c);
            } catch {
                // skip unreadable file — degraded-safe
            }
        }),
    );
    return contents;
}

function parsePackageJsonDeps(content: string, into: Set<string>): void {
    try {
        const pkg = JSON.parse(content) as {
            dependencies?: Record<string, string>;
            devDependencies?: Record<string, string>;
        };
        for (const k of Object.keys(pkg.dependencies ?? {})) into.add(k);
        for (const k of Object.keys(pkg.devDependencies ?? {})) into.add(k);
    } catch {
        // malformed package.json — ignore
    }
}

function parsePyDeps(content: string, into: Set<string>): void {
    for (const rawLine of content.split('\n')) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        // requirements.txt: "fastapi==0.110.0" / "uvicorn[standard]>=0.20"
        const m = /^([A-Za-z0-9._-]+)/.exec(line);
        if (m?.[1]) into.add(m[1].toLowerCase());
    }
}

function parseManifests(files: string[], read: (p: string) => string | null): ParsedManifests {
    const nodeDeps = new Set<string>();
    const pyDeps = new Set<string>();
    let hasGoMod = false;
    for (const f of files) {
        const name = basename(f);
        if (name === 'package.json') {
            const c = read(f);
            if (c) parsePackageJsonDeps(c, nodeDeps);
        } else if (name === 'requirements.txt' || name === 'pyproject.toml' || name === 'Pipfile') {
            const c = read(f);
            if (c) parsePyDeps(c, pyDeps);
        } else if (name === 'go.mod') {
            hasGoMod = true;
        }
    }
    return { nodeDeps, pyDeps, hasGoMod };
}

function workspaceKindFor(deps: Set<string>): { kind: WorkspaceKind; framework: string | null } {
    if ([...MOBILE_FRAMEWORKS].some((d) => deps.has(d))) {
        return { kind: 'mobile', framework: deps.has('expo') ? 'expo' : 'react-native' };
    }
    for (const fw of ['nextjs', 'nuxt', 'sveltekit', 'astro', 'react', 'vue', 'svelte']) {
        const dep = fw === 'nextjs' ? 'next' : fw === 'sveltekit' ? '@sveltejs/kit' : fw;
        if (deps.has(dep)) return { kind: 'frontend', framework: fw };
    }
    for (const fw of ['express', 'nestjs', 'fastify', 'koa']) {
        const dep = fw === 'nestjs' ? '@nestjs/core' : fw;
        if (deps.has(dep)) return { kind: 'backend', framework: fw };
    }
    return { kind: 'unknown', framework: null };
}

/** Detect monorepo workspaces (each package.json under apps/ or packages/, or via
 *  a pnpm-workspace.yaml / package.json "workspaces"). Returns the single-package
 *  root when not a monorepo. */
function detectWorkspaces(
    files: string[],
    read: (p: string) => string | null,
    rootStack: StackInfo,
): Workspace[] {
    const pkgJsons = files.filter((f) => basename(f) === 'package.json');
    // Workspace package.jsons are those NOT at the repo root.
    const nested = pkgJsons.filter((f) => f.includes('/'));
    const isMonorepoMarker =
        files.some((f) => basename(f) === 'pnpm-workspace.yaml' || basename(f) === 'lerna.json' || basename(f) === 'turbo.json') ||
        nested.length >= 2;

    if (isMonorepoMarker && nested.length >= 1) {
        const workspaces: Workspace[] = [];
        for (const f of nested) {
            const c = read(f);
            if (!c) continue;
            const deps = new Set<string>();
            parsePackageJsonDeps(c, deps);
            const { kind, framework } = workspaceKindFor(deps);
            workspaces.push({ path: dirname(f) || '.', kind, framework });
        }
        if (workspaces.length > 0) return workspaces;
    }

    // Single-package repo — derive one workspace from the root stack.
    const fw = rootStack.frameworks[0] ?? null;
    let kind: WorkspaceKind = 'unknown';
    if (rootStack.frameworks.some((x) => MOBILE_FRAMEWORKS.has(x))) kind = 'mobile';
    else if (rootStack.frameworks.some((x) => FRONTEND_FRAMEWORKS.has(x))) kind = 'frontend';
    else if (rootStack.frameworks.some((x) => BACKEND_FRAMEWORKS.has(x))) kind = 'backend';
    return [{ path: '.', kind, framework: fw }];
}

const PY_ROUTE_RE = /@\s*\w+\.(get|post|put|patch|delete)\s*\(\s*["']([^"']*)["']/gi;
const JS_ROUTE_RE = /\b(?:app|router|api|server)\.(get|post|put|patch|delete)\s*\(\s*["'`]([^"'`]+)["'`]/gi;
const NEST_ROUTE_RE = /@(Get|Post|Put|Patch|Delete)\s*\(\s*["']([^"']*)["']\s*\)/g;

function detectRoutes(files: string[], read: (p: string) => string | null): RouteInfo[] {
    const routes: RouteInfo[] = [];
    for (const f of files) {
        if (routes.length >= MAX_ROUTES) break;
        const content = read(f);
        if (!content) continue;
        const isPy = f.endsWith('.py');
        const isJsTs = /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(f);
        if (!isPy && !isJsTs) continue;
        const regexes = isPy ? [PY_ROUTE_RE] : [JS_ROUTE_RE, NEST_ROUTE_RE];
        for (const re of regexes) {
            re.lastIndex = 0;
            let m: RegExpExecArray | null;
            while ((m = re.exec(content)) !== null && routes.length < MAX_ROUTES) {
                const method = (m[1] ?? '').toUpperCase();
                const path = m[2] ?? '';
                if (!method) continue;
                routes.push({ method, path, handler_ref: f });
            }
        }
    }
    return routes;
}

const FETCH_RE = /\bfetch\s*\(\s*["'`]([^"'`]+)["'`]/g;
const AXIOS_RE = /\baxios\s*\.\s*(get|post|put|patch|delete)\s*\(\s*["'`]([^"'`]+)["'`]/gi;

function detectClientCalls(files: string[], read: (p: string) => string | null): ClientCall[] {
    const calls: ClientCall[] = [];
    for (const f of files) {
        if (calls.length >= MAX_CLIENT_CALLS) break;
        if (!/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(f)) continue;
        const content = read(f);
        if (!content) continue;
        FETCH_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = FETCH_RE.exec(content)) !== null && calls.length < MAX_CLIENT_CALLS) {
            const path = m[1] ?? '';
            if (path.startsWith('/') || path.startsWith('http')) {
                calls.push({ method: 'GET', path, source_ref: f });
            }
        }
        AXIOS_RE.lastIndex = 0;
        while ((m = AXIOS_RE.exec(content)) !== null && calls.length < MAX_CLIENT_CALLS) {
            calls.push({ method: (m[1] ?? 'get').toUpperCase(), path: m[2] ?? '', source_ref: f });
        }
    }
    return calls;
}

function detectDbSchema(files: string[], read: (p: string) => string | null): DbTable[] {
    const tables: DbTable[] = [];
    const seen = new Set<string>();
    const push = (table: string, columns: string[]): void => {
        if (!table || seen.has(table) || tables.length >= MAX_TABLES) return;
        seen.add(table);
        tables.push({ table, columns });
    };
    for (const f of files) {
        if (tables.length >= MAX_TABLES) break;
        const content = read(f);
        if (!content) continue;
        if (f.endsWith('.py')) {
            // Split into class blocks so columns attach to the right table.
            const classRe = /class\s+\w+\s*\([^)]*\)\s*:/g;
            const starts: number[] = [];
            let cm: RegExpExecArray | null;
            while ((cm = classRe.exec(content)) !== null) starts.push(cm.index);
            starts.push(content.length);
            for (let i = 0; i < starts.length - 1; i++) {
                const block = content.slice(starts[i], starts[i + 1]);
                const tn = /__tablename__\s*=\s*["'](\w+)["']/.exec(block);
                if (!tn?.[1]) continue;
                const cols = new Set<string>();
                const colRe = /(\w+)\s*[:=][^=\n]*\b(?:Column|mapped_column|Mapped)\b/g;
                let col: RegExpExecArray | null;
                while ((col = colRe.exec(block)) !== null) {
                    if (col[1] && col[1] !== '__tablename__') cols.add(col[1]);
                }
                push(tn[1], [...cols]);
            }
        } else if (f.endsWith('.prisma')) {
            const modelRe = /model\s+(\w+)\s*\{([^}]*)\}/g;
            let mm: RegExpExecArray | null;
            while ((mm = modelRe.exec(content)) !== null) {
                const cols: string[] = [];
                for (const line of (mm[2] ?? '').split('\n')) {
                    const t = line.trim();
                    if (!t || t.startsWith('//') || t.startsWith('@@')) continue;
                    const fm = /^(\w+)\s+\w/.exec(t);
                    if (fm?.[1]) cols.push(fm[1]);
                }
                push(mm[1] ?? '', cols);
            }
        } else if (f.endsWith('.sql')) {
            const ctRe = /create\s+table\s+(?:if\s+not\s+exists\s+)?["'`]?(\w+)["'`]?/gi;
            let sm: RegExpExecArray | null;
            while ((sm = ctRe.exec(content)) !== null) push(sm[1] ?? '', []);
        }
    }
    return tables;
}

function detectAuth(
    m: ParsedManifests,
    files: string[],
    read: (p: string) => string | null,
): AuthInfo | null {
    const findRef = (needle: RegExp): string | null => {
        for (const f of files) {
            if (!/\.(ts|tsx|js|jsx|py)$/.test(f)) continue;
            const c = read(f);
            if (c && needle.test(c)) return f;
        }
        return null;
    };
    const has = (deps: Set<string>, ...keys: string[]): boolean => keys.some((k) => deps.has(k));

    if (has(m.pyDeps, 'pyjwt', 'python-jose') || has(m.nodeDeps, 'jsonwebtoken')) {
        return { scheme: 'jwt', ref: findRef(/jwt|OAuth2PasswordBearer/i) };
    }
    if (m.nodeDeps.has('next-auth')) return { scheme: 'oauth', ref: findRef(/next-auth/i) };
    if (m.nodeDeps.has('passport')) return { scheme: 'oauth', ref: findRef(/passport/i) };
    if (m.nodeDeps.has('express-session')) return { scheme: 'session', ref: findRef(/express-session|req\.session/i) };
    if (m.pyDeps.has('flask-login')) return { scheme: 'session', ref: findRef(/flask_login/i) };
    return null;
}

const GENERIC_SEGMENTS = new Set(['api', 'v1', 'v2', 'health', 'healthz', 'docs', 'openapi', 'static', '', 'ping']);

function detectModules(routes: RouteInfo[], files: string[]): string[] {
    const mods = new Set<string>();
    for (const r of routes) {
        const seg = r.path.split('/').filter(Boolean)[0];
        if (seg && !GENERIC_SEGMENTS.has(seg.toLowerCase()) && /^[A-Za-z][\w-]*$/.test(seg)) {
            mods.add(seg.toLowerCase());
        }
    }
    // Also notable feature dirs under common module roots.
    for (const f of files) {
        const m = /(?:^|\/)(?:routers?|modules|features|app\/api)\/([A-Za-z][\w-]*)\//.exec(f);
        if (m?.[1] && !GENERIC_SEGMENTS.has(m[1].toLowerCase())) mods.add(m[1].toLowerCase());
    }
    return [...mods].sort();
}

function inferProjectType(
    stack: StackInfo,
    workspaces: Workspace[],
    routes: RouteInfo[],
): ProjectType {
    if (workspaces.length > 1) return 'monorepo';
    const hasMobile = stack.frameworks.some((f) => MOBILE_FRAMEWORKS.has(f));
    if (hasMobile) return 'mobile';
    const frontend = stack.frameworks.some((f) => FRONTEND_FRAMEWORKS.has(f));
    const backend = stack.frameworks.some((f) => BACKEND_FRAMEWORKS.has(f)) || routes.length > 0;
    if (frontend && backend) return 'fullstack';
    if (backend) return 'backend';
    if (frontend) return 'frontend';
    return 'unknown';
}

/**
 * "This app has nowhere to put data." Derived from the inventory we already
 * collect: no ORM/driver dependency, no detected schema, no backend workspace,
 * and no client call to an absolute external API URL. A repo whose data lives in
 * component state / AsyncStorage matches all four.
 */
function hasPersistenceLayer(
    stack: StackInfo,
    present: PresentInventory,
    workspaces: Workspace[],
): boolean {
    return (
        stack.database !== null ||
        present.db_schema.length > 0 ||
        workspaces.some((w) => w.kind === 'backend' || w.kind === 'fullstack') ||
        // A relative '/api/...' call inside an Expo bundle reaches nothing; only an
        // absolute URL is evidence of a real server the app already talks to.
        present.client_calls.some((c) => /^https?:\/\//i.test(c.path))
    );
}

function rankMissing(
    stack: StackInfo,
    present: PresentInventory,
    projectType: ProjectType,
    workspaces: Workspace[],
): MissingItem[] {
    const missing: MissingItem[] = [];
    const hasMobile =
        stack.frameworks.some((f) => MOBILE_FRAMEWORKS.has(f)) ||
        workspaces.some((w) => w.kind === 'mobile');
    const hasFrontend =
        stack.frameworks.some((f) => FRONTEND_FRAMEWORKS.has(f)) ||
        workspaces.some((w) => w.kind === 'frontend') ||
        present.client_calls.length > 0;
    const hasBackend =
        stack.frameworks.some((f) => BACKEND_FRAMEWORKS.has(f)) ||
        workspaces.some((w) => w.kind === 'backend') ||
        present.routes.length > 0;

    // Pairing C — a MOBILE repo with nothing to persist into. Emitted instead of
    // (never alongside) `web_backend`: detectStack adds `react` to every Expo repo,
    // so the hasFrontend rule below reads TRUE on a mobile app and used to offer
    // `web_backend` for it — which routes to the ANTON (web) lane, makes the
    // project dual, and moves the user's app into /app/website. `mobile_backend`
    // keeps the DAX lane, hence a single /app, hence `server/` staged beside the
    // app where D1 wants it.
    const mobileNeedsBackend =
        hasMobile && !hasBackend && !hasPersistenceLayer(stack, present, workspaces);
    if (mobileNeedsBackend) {
        missing.push({
            kind: 'mobile_backend',
            summary: 'Build the API + database behind the existing mobile app',
            confidence: 0.9,
            rationale:
                'Mobile app present with no database, ORM, server workspace or external API calls — its data lives in local state only',
        });
    }

    // Pairing D — plausible but speculative, so it ranks below web_frontend (0.9)
    // and above the admin-panel/module fallbacks.
    if (hasBackend && !hasMobile) {
        missing.push({
            kind: 'mobile_app',
            summary: `Build a mobile app for the existing backend (${present.routes.length} endpoints detected)`,
            confidence: 0.5,
            rationale: 'Backend/API code present but no Expo/React Native app detected',
        });
    }

    if (hasBackend && !hasFrontend) {
        missing.push({
            kind: 'web_frontend',
            summary: `Build a web frontend for the existing backend (${present.routes.length} endpoints detected)`,
            confidence: 0.9,
            rationale: 'Backend/API code present but no frontend framework detected',
        });
    }
    if (hasFrontend && !hasBackend && !hasMobile) {
        missing.push({
            kind: 'web_backend',
            summary: `Build a backend/API for the existing frontend (${present.client_calls.length} client calls detected)`,
            confidence: 0.85,
            rationale: 'Frontend present but no backend/API routes detected',
        });
    }
    if (hasBackend && hasFrontend) {
        missing.push({
            kind: 'admin_panel',
            summary: 'Add an admin panel to manage the existing data models',
            confidence: 0.4,
            rationale: 'Full-stack app present; an admin surface is a common addition',
        });
    }
    if (projectType !== 'unknown' && missing.length === 0) {
        missing.push({
            kind: 'module',
            summary: 'Add a new feature module to the existing app',
            confidence: 0.3,
            rationale: 'Fallback suggestion when the primary surfaces are present',
        });
    }
    return missing.sort((a, b) => b.confidence - a.confidence);
}

/** Produce a normalized AnalysisResult for the repo. Never throws. */
export async function analyzeRepository(fs: RepoFileSystem): Promise<AnalysisResult> {
    try {
        const allFiles = await fs.listFiles();
        const files = allFiles
            .filter((f) => !f.includes('/node_modules/') && !f.startsWith('node_modules/') && !f.includes('/.git/'))
            .slice(0, MAX_FILES_SCANNED);
        const contents = await readAll(fs, files);
        const read = (p: string): string | null => contents.get(p) ?? null;

        const manifests = parseManifests(files, read);
        const stack = detectStack(manifests, files, read);
        const workspaces = detectWorkspaces(files, read, stack);
        const routes = detectRoutes(files, read);
        const client_calls = detectClientCalls(files, read);
        const db_schema = detectDbSchema(files, read);
        const auth = detectAuth(manifests, files, read);
        const modules = detectModules(routes, files);
        const present: PresentInventory = { routes, client_calls, db_schema, auth, modules };
        const project_type = inferProjectType(stack, workspaces, routes);
        const missing = rankMissing(stack, present, project_type, workspaces);

        return {
            stack,
            project_type,
            workspaces,
            present,
            missing,
            runtime: { ran: false, reason: 'static-only (M1)', services_started: [], health: [] },
        };
    } catch {
        return degradedResult('static-only (M1); analysis degraded');
    }
}

// Re-export so the partial_scope vocabulary is reachable from one import.
export type { AnalysisResult, PartialScope };
