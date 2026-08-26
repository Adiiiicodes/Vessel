// Static analyzer tests over three in-memory fixture trees (FastAPI backend,
// Next.js frontend, pnpm monorepo). Pure logic — always run.

import { describe, it, expect } from 'vitest';
import { analyzeRepository } from './analyzer.js';
import type { RepoFileSystem } from './types.js';

function memFs(files: Record<string, string>): RepoFileSystem {
    return {
        listFiles: () => Promise.resolve(Object.keys(files)),
        readFile: (p: string) => Promise.resolve(Object.prototype.hasOwnProperty.call(files, p) ? files[p] ?? null : null),
    };
}

const fastapiRepo: Record<string, string> = {
    'requirements.txt':
        'fastapi==0.110.0\nuvicorn[standard]==0.29.0\nsqlalchemy==2.0.0\npsycopg2-binary==2.9.9\npyjwt==2.8.0\n',
    'app/main.py': [
        'from fastapi import FastAPI',
        'from .auth import router as auth_router',
        'app = FastAPI()',
        '',
        '@app.get("/health")',
        'def health():',
        '    return {"ok": True}',
        '',
        '@app.get("/users")',
        'def list_users():',
        '    return []',
        '',
        'app.include_router(auth_router)',
        '',
    ].join('\n'),
    'app/auth.py': [
        'from fastapi import APIRouter',
        'import jwt',
        'router = APIRouter()',
        '',
        '@router.post("/auth/login")',
        'def login():',
        '    return {"token": jwt.encode({}, "secret")}',
        '',
    ].join('\n'),
    'app/models.py': [
        'from sqlalchemy import Column, Integer, String',
        'from sqlalchemy.orm import declarative_base',
        'Base = declarative_base()',
        '',
        'class User(Base):',
        '    __tablename__ = "users"',
        '    id = Column(Integer, primary_key=True)',
        '    email = Column(String)',
        '    name = Column(String)',
        '',
        'class Order(Base):',
        '    __tablename__ = "orders"',
        '    id = Column(Integer, primary_key=True)',
        '    user_id = Column(Integer)',
        '',
    ].join('\n'),
};

const nextjsRepo: Record<string, string> = {
    'package.json': JSON.stringify({
        name: 'web',
        dependencies: { next: '14.2.0', react: '18.3.0', 'react-dom': '18.3.0' },
        devDependencies: { tailwindcss: '3.4.0', typescript: '5.4.0' },
    }),
    'pnpm-lock.yaml': 'lockfileVersion: 6.0\n',
    'tailwind.config.ts': 'export default { content: [] }\n',
    'app/page.tsx': [
        'export default async function Page() {',
        "  const res = await fetch('/api/products');",
        '  const data = await res.json();',
        "  await fetch('https://api.example.com/orders');",
        '  return <div>{data.length}</div>;',
        '}',
        '',
    ].join('\n'),
    'app/layout.tsx': 'export default function Layout({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }\n',
};

const monorepo: Record<string, string> = {
    'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n",
    'package.json': JSON.stringify({ name: 'root', private: true }),
    'pnpm-lock.yaml': 'lockfileVersion: 6.0\n',
    'apps/web/package.json': JSON.stringify({ name: 'web', dependencies: { next: '14', react: '18' } }),
    'apps/web/app/page.tsx': "export default function P() { fetch('/api/users'); return null; }\n",
    'apps/api/package.json': JSON.stringify({ name: 'api', dependencies: { express: '4.19' } }),
    'apps/api/src/index.ts': [
        "import express from 'express';",
        'const app = express();',
        "app.get('/users', (req, res) => res.json([]));",
        "app.post('/orders', (req, res) => res.json({}));",
        '',
    ].join('\n'),
};

// A local-state-only Expo app (pairing C source). Note it has NO fetch calls and
// no ORM — its "database" is a useState array.
const expoLocalStateRepo: Record<string, string> = {
    'package.json': JSON.stringify({
        name: 'notes',
        main: 'expo-router/entry',
        dependencies: {
            expo: '54.0.0',
            react: '19.0.0',
            'react-native': '0.81.0',
            'expo-router': '4.0.0',
            '@react-native-async-storage/async-storage': '2.1.0',
        },
    }),
    'app.json': JSON.stringify({ expo: { name: 'notes', slug: 'notes' } }),
    'package-lock.json': '{"lockfileVersion": 3}',
    'app/_layout.tsx': "export default function Layout() { return null; }\n",
    'features/notes/NoteList.tsx': [
        "import { useState } from 'react';",
        'export function NoteList() {',
        '  const [notes, setNotes] = useState<string[]>([]);',
        '  return null;',
        '}',
        '',
    ].join('\n'),
};

// The same app, but it already talks to a hosted API — so it does NOT need a backend.
const expoWithApiRepo: Record<string, string> = {
    ...expoLocalStateRepo,
    'features/notes/NoteList.tsx': [
        'export async function loadNotes() {',
        "  const res = await fetch('https://api.acme.dev/notes');",
        '  return res.json();',
        '}',
        '',
    ].join('\n'),
};

describe('analyzeRepository', () => {
    it('analyzes a FastAPI backend repo', async () => {
        const r = await analyzeRepository(memFs(fastapiRepo));

        expect(r.stack.languages).toContain('python');
        expect(r.stack.frameworks).toContain('fastapi');
        expect(r.stack.package_manager).toBe('pip');
        expect(r.stack.database).toBe('postgresql');
        expect(r.stack.confidence).toBeGreaterThan(0.5);

        expect(r.project_type).toBe('backend');

        const routePairs = r.present.routes.map((x) => `${x.method} ${x.path}`);
        expect(routePairs).toEqual(
            expect.arrayContaining(['GET /health', 'GET /users', 'POST /auth/login']),
        );

        const tableNames = r.present.db_schema.map((t) => t.table);
        expect(tableNames).toEqual(expect.arrayContaining(['users', 'orders']));
        const users = r.present.db_schema.find((t) => t.table === 'users');
        expect(users?.columns).toEqual(expect.arrayContaining(['id', 'email', 'name']));

        expect(r.present.auth?.scheme).toBe('jwt');
        expect(r.present.modules).toEqual(expect.arrayContaining(['auth', 'users']));

        expect(r.missing[0]?.kind).toBe('web_frontend');
        expect(r.missing[0]?.confidence).toBeGreaterThanOrEqual(0.8);

        expect(r.runtime).toEqual({ ran: false, reason: 'static-only (M1)', services_started: [], health: [] });
    });

    it('analyzes a Next.js frontend repo', async () => {
        const r = await analyzeRepository(memFs(nextjsRepo));

        expect(r.stack.languages).toContain('typescript');
        expect(r.stack.frameworks).toEqual(expect.arrayContaining(['nextjs', 'react']));
        expect(r.stack.package_manager).toBe('pnpm');
        expect(r.stack.styling).toBe('tailwind');

        expect(r.project_type).toBe('frontend');

        const callPaths = r.present.client_calls.map((c) => c.path);
        expect(callPaths).toEqual(
            expect.arrayContaining(['/api/products', 'https://api.example.com/orders']),
        );
        expect(r.present.routes).toHaveLength(0);

        expect(r.missing[0]?.kind).toBe('web_backend');
        expect(r.runtime.ran).toBe(false);
    });

    it('analyzes a pnpm monorepo (web + api)', async () => {
        const r = await analyzeRepository(memFs(monorepo));

        expect(r.project_type).toBe('monorepo');
        expect(r.stack.package_manager).toBe('pnpm');
        expect(r.stack.frameworks).toEqual(expect.arrayContaining(['nextjs', 'express']));

        const wsPaths = r.workspaces.map((w) => w.path).sort();
        expect(wsPaths).toEqual(['apps/api', 'apps/web']);
        const api = r.workspaces.find((w) => w.path === 'apps/api');
        expect(api?.kind).toBe('backend');
        const web = r.workspaces.find((w) => w.path === 'apps/web');
        expect(web?.kind).toBe('frontend');

        const routePairs = r.present.routes.map((x) => `${x.method} ${x.path}`);
        expect(routePairs).toEqual(expect.arrayContaining(['GET /users', 'POST /orders']));
        expect(r.present.client_calls.map((c) => c.path)).toContain('/api/users');
    });

    it('suggests mobile_backend for a local-state-only Expo app, and NEVER web_backend', async () => {
        const r = await analyzeRepository(memFs(expoLocalStateRepo));

        expect(r.project_type).toBe('mobile');
        // detectStack adds `react` for every Expo repo, so hasFrontend is TRUE here —
        // this is exactly the case that used to mis-route to the web (anton) lane.
        expect(r.stack.frameworks).toEqual(expect.arrayContaining(['expo', 'react']));

        expect(r.missing[0]?.kind).toBe('mobile_backend');
        expect(r.missing[0]?.confidence).toBeGreaterThanOrEqual(0.85);
        expect(r.missing.map((m) => m.kind)).not.toContain('web_backend');
        expect(r.missing.map((m) => m.kind)).not.toContain('web_frontend');
    });

    it('does NOT suggest mobile_backend for an Expo app that already calls a hosted API', async () => {
        const r = await analyzeRepository(memFs(expoWithApiRepo));
        expect(r.present.client_calls.map((c) => c.path)).toContain('https://api.acme.dev/notes');
        expect(r.missing.map((m) => m.kind)).not.toContain('mobile_backend');
        expect(r.missing.map((m) => m.kind)).not.toContain('web_backend');
    });

    it('offers mobile_app over a backend-only repo, ranked below web_frontend', async () => {
        const r = await analyzeRepository(memFs(fastapiRepo));
        const kinds = r.missing.map((m) => m.kind);
        expect(kinds).toContain('mobile_app');
        expect(kinds.indexOf('web_frontend')).toBeLessThan(kinds.indexOf('mobile_app'));
    });

    it('never throws and returns a degraded-safe shape on an empty repo', async () => {
        const r = await analyzeRepository(memFs({}));
        expect(r.project_type).toBe('unknown');
        expect(r.stack.frameworks).toEqual([]);
        expect(r.present.routes).toEqual([]);
        expect(r.runtime.ran).toBe(false);
        expect(Array.isArray(r.missing)).toBe(true);
    });
});
