// Human-readable stack description + a persistence heuristic, derived from the
// static AnalysisResult. Used by the conversion service to (a) tell the model
// what the SOURCE product is built with, and (b) decide whether an app→web
// conversion needs the database-backed web scaffold. Pure + degraded-safe.

import type { AnalysisResult } from './types.js';

const FRAMEWORK_LABELS: Record<string, string> = {
    nextjs: 'Next.js',
    react: 'React',
    vue: 'Vue',
    svelte: 'Svelte',
    sveltekit: 'SvelteKit',
    astro: 'Astro',
    nuxt: 'Nuxt',
    expo: 'Expo (React Native)',
    'react-native': 'React Native',
    fastapi: 'FastAPI',
    django: 'Django',
    flask: 'Flask',
    express: 'Express',
    nestjs: 'NestJS',
    fastify: 'Fastify',
    koa: 'Koa',
};

const STYLING_LABELS: Record<string, string> = {
    tailwind: 'Tailwind CSS',
    styled_components: 'styled-components',
    css_modules: 'CSS Modules',
    emotion: 'Emotion',
};

const DATABASE_LABELS: Record<string, string> = {
    postgresql: 'PostgreSQL',
    mysql: 'MySQL',
    mongodb: 'MongoDB',
    sqlite: 'SQLite',
};

const LANGUAGE_LABELS: Record<string, string> = {
    typescript: 'TypeScript',
    javascript: 'JavaScript',
    python: 'Python',
    go: 'Go',
    ruby: 'Ruby',
    java: 'Java',
    rust: 'Rust',
    php: 'PHP',
    kotlin: 'Kotlin',
    swift: 'Swift',
};

function label(map: Record<string, string>, key: string): string {
    return map[key] ?? key;
}

/**
 * A compact, human-readable one-liner describing the source stack, e.g.
 * "Next.js + Tailwind CSS + PostgreSQL (TypeScript)". Never throws; returns a
 * generic phrase when nothing was detected.
 */
export function describeStack(analysis: AnalysisResult): string {
    const stack = analysis.stack;
    const parts: string[] = [];

    const frameworks = stack.frameworks.map((f) => label(FRAMEWORK_LABELS, f));
    if (frameworks.length > 0) parts.push(frameworks.join(' + '));

    if (stack.styling) parts.push(label(STYLING_LABELS, stack.styling));
    if (stack.database) parts.push(label(DATABASE_LABELS, stack.database));

    const primaryLang = stack.languages[0];
    const langSuffix = primaryLang ? ` (${label(LANGUAGE_LABELS, primaryLang)})` : '';

    if (parts.length === 0) {
        // Nothing framework-level detected — fall back to language/project type.
        if (primaryLang) return `a ${label(LANGUAGE_LABELS, primaryLang)} ${analysis.project_type} project`;
        return `a ${analysis.project_type} project`;
    }

    return `${parts.join(' + ')}${langSuffix}`;
}

/**
 * Does the source carry real persistence/auth (a database, a schema, or an auth
 * scheme)? Drives the DB-backed web scaffold for app→web conversions of
 * data-driven apps. Conservative: presence of any one signal is enough.
 */
export function looksDataDriven(analysis: AnalysisResult): boolean {
    return (
        analysis.stack.database !== null ||
        analysis.present.db_schema.length > 0 ||
        analysis.present.auth !== null
    );
}
