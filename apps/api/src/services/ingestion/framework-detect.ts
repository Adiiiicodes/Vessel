// Static stack detection — package manager, languages, frameworks, database,
// styling — from manifest files + lockfiles + config files. All functions are
// pure and degraded-safe (never throw; return null/[] on uncertainty).

import type { StackInfo } from './types.js';

/** Dependencies parsed from a repo's manifests. */
export interface ParsedManifests {
    /** Union of dependencies + devDependencies across all package.json files. */
    nodeDeps: Set<string>;
    /** Python package names from requirements.txt / pyproject.toml. */
    pyDeps: Set<string>;
    /** Whether a go.mod is present. */
    hasGoMod: boolean;
}

function basename(path: string): string {
    const i = path.lastIndexOf('/');
    return i === -1 ? path : path.slice(i + 1);
}

function ext(path: string): string {
    const b = basename(path);
    const i = b.lastIndexOf('.');
    return i === -1 ? '' : b.slice(i).toLowerCase();
}

const NODE_LOCKFILES: Array<[string, string]> = [
    ['pnpm-lock.yaml', 'pnpm'],
    ['bun.lockb', 'bun'],
    ['yarn.lock', 'yarn'],
    ['package-lock.json', 'npm'],
];

export function detectPackageManager(files: string[]): string | null {
    const names = new Set(files.map(basename));
    for (const [lockfile, manager] of NODE_LOCKFILES) {
        if (names.has(lockfile)) return manager;
    }
    if (names.has('poetry.lock')) return 'poetry';
    if (names.has('Pipfile')) return 'pipenv';
    if (names.has('requirements.txt') || names.has('pyproject.toml')) return 'pip';
    if (names.has('go.mod')) return 'go modules';
    if (names.has('package.json')) return 'npm';
    return null;
}

const LANGUAGE_BY_EXT: Record<string, string> = {
    '.py': 'python',
    '.ts': 'typescript',
    '.tsx': 'typescript',
    '.js': 'javascript',
    '.jsx': 'javascript',
    '.mjs': 'javascript',
    '.cjs': 'javascript',
    '.go': 'go',
    '.rb': 'ruby',
    '.java': 'java',
    '.rs': 'rust',
    '.php': 'php',
    '.kt': 'kotlin',
    '.swift': 'swift',
};

export function detectLanguages(files: string[]): string[] {
    const found = new Set<string>();
    for (const f of files) {
        const lang = LANGUAGE_BY_EXT[ext(f)];
        if (lang) found.add(lang);
    }
    return [...found].sort();
}

const NODE_FRAMEWORK_BY_DEP: Array<[string, string]> = [
    ['next', 'nextjs'],
    ['@sveltejs/kit', 'sveltekit'],
    ['svelte', 'svelte'],
    ['nuxt', 'nuxt'],
    ['vue', 'vue'],
    ['astro', 'astro'],
    ['react', 'react'],
    ['@nestjs/core', 'nestjs'],
    ['express', 'express'],
    ['fastify', 'fastify'],
    ['koa', 'koa'],
    ['expo', 'expo'],
    ['react-native', 'react-native'],
];

const PY_FRAMEWORK_BY_DEP: Array<[string, string]> = [
    ['fastapi', 'fastapi'],
    ['django', 'django'],
    ['flask', 'flask'],
];

export function detectFrameworks(m: ParsedManifests, _files: string[]): string[] {
    const found = new Set<string>();
    for (const [dep, fw] of NODE_FRAMEWORK_BY_DEP) {
        if (m.nodeDeps.has(dep)) found.add(fw);
    }
    for (const [dep, fw] of PY_FRAMEWORK_BY_DEP) {
        if (m.pyDeps.has(dep)) found.add(fw);
    }
    return [...found].sort();
}

export function detectDatabase(
    m: ParsedManifests,
    files: string[],
    read: (path: string) => string | null,
): string | null {
    // Prisma: read the datasource provider.
    const prismaSchema = files.find((f) => f.endsWith('prisma/schema.prisma') || basename(f) === 'schema.prisma');
    if (prismaSchema) {
        const content = read(prismaSchema) ?? '';
        const m2 = /provider\s*=\s*["'](\w+)["']/.exec(content);
        if (m2?.[1]) {
            const p = m2[1].toLowerCase();
            if (p.includes('postgres')) return 'postgresql';
            if (p === 'mysql') return 'mysql';
            if (p === 'sqlite') return 'sqlite';
            if (p === 'mongodb') return 'mongodb';
        }
    }
    const has = (deps: Set<string>, ...keys: string[]): boolean => keys.some((k) => deps.has(k));
    if (has(m.nodeDeps, 'pg', 'postgres') || has(m.pyDeps, 'psycopg2', 'psycopg2-binary', 'asyncpg', 'psycopg')) {
        return 'postgresql';
    }
    if (has(m.nodeDeps, 'mysql', 'mysql2') || has(m.pyDeps, 'pymysql', 'mysqlclient', 'aiomysql')) {
        return 'mysql';
    }
    if (has(m.nodeDeps, 'mongodb', 'mongoose') || has(m.pyDeps, 'pymongo', 'motor')) {
        return 'mongodb';
    }
    if (has(m.nodeDeps, 'sqlite3', 'better-sqlite3')) return 'sqlite';
    return null;
}

export function detectStyling(m: ParsedManifests, files: string[]): string | null {
    const names = files.map(basename);
    const hasTailwindConfig = names.some((n) => /^tailwind\.config\.(js|cjs|mjs|ts)$/.test(n));
    if (hasTailwindConfig || m.nodeDeps.has('tailwindcss')) return 'tailwind';
    if (m.nodeDeps.has('styled-components')) return 'styled_components';
    if (files.some((f) => /\.module\.(css|scss|sass)$/.test(f))) return 'css_modules';
    if (m.nodeDeps.has('@emotion/react') || m.nodeDeps.has('@emotion/styled')) return 'emotion';
    return null;
}

/** Combine the detectors into a StackInfo with a heuristic confidence. */
export function detectStack(
    m: ParsedManifests,
    files: string[],
    read: (path: string) => string | null,
): StackInfo {
    const languages = detectLanguages(files);
    const frameworks = detectFrameworks(m, files);
    const package_manager = detectPackageManager(files);
    const database = detectDatabase(m, files, read);
    const styling = detectStyling(m, files);

    // Confidence: high when we identified at least one framework + a package
    // manager; lower when we're inferring from sparse signals.
    let confidence = 0.3;
    if (frameworks.length > 0) confidence += 0.4;
    if (package_manager) confidence += 0.2;
    if (languages.length > 0) confidence += 0.1;
    confidence = Math.min(confidence, 0.95);

    return {
        languages,
        frameworks,
        package_manager,
        database,
        styling,
        deploy_target: null,
        confidence: Number(confidence.toFixed(2)),
    };
}
