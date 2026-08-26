// The Expo project-local entry heal.
//
// WHY THIS MATTERS: the templates ship `"main": "expo-router/entry"`, so the entry
// module resolves through the node_modules SYMLINK into the baked template —
// outside the project root. Metro then emits a bundle URL that escapes the root
// (`/../opt/resources/.../entry.bundle`); the browser normalises it to `/opt/...`,
// Metro can't resolve that under the project and answers 404. Expo server-renders
// the HTML, so the app still LOOKS right while no JavaScript ever runs: React never
// hydrates and nothing inside the preview can be clicked.
//
// Verified in the sandbox image: before the heal the bundle 404s; after it,
// `/index.bundle` serves 3.7 MB of JS.
//
// These tests execute the SHIPPED script (not a copy) against fixture workspaces,
// because its decision table is the whole risk surface — a wrong "already local"
// verdict silently leaves the preview dead.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EXPO_LOCAL_ENTRY_SCRIPT } from './pipeline.service.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'astra-expo-entry-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Run the real heal against `dir`, exactly as the service does in-container. */
function runHeal(): string {
  const script = EXPO_LOCAL_ENTRY_SCRIPT.replace('__APPDIR__', JSON.stringify(dir));
  const scriptPath = join(dir, '_heal.cjs');
  writeFileSync(scriptPath, script);
  const out = execFileSync(process.execPath, [scriptPath], { encoding: 'utf8' });
  rmSync(scriptPath, { force: true });
  return out.trim();
}

function writePkg(pkg: Record<string, unknown>): void {
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg, null, 2));
}

function readPkg(): { main?: string; dependencies?: Record<string, string> } {
  return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as ReturnType<typeof readPkg>;
}

describe('EXPO_LOCAL_ENTRY_SCRIPT', () => {
  it('redirects a package-specifier main through a project-local index.js', () => {
    writePkg({ main: 'expo-router/entry', dependencies: { expo: '~54.0.0' } });

    expect(runHeal()).toContain('EXPO_ENTRY_HEALED main=expo-router/entry -> index.js');
    expect(readPkg().main).toBe('index.js');
    // The local file re-exports the ORIGINAL specifier, so routing is unchanged —
    // only the path Metro computes the bundle URL from moves inside the project.
    expect(readFileSync(join(dir, 'index.js'), 'utf8')).toBe("import 'expo-router/entry';\n");
  });

  it('is idempotent — a second run leaves the healed workspace alone', () => {
    writePkg({ main: 'expo-router/entry', dependencies: { expo: '~54.0.0' } });
    runHeal();
    const first = readFileSync(join(dir, 'index.js'), 'utf8');

    expect(runHeal()).toContain('EXPO_ENTRY_OK already-local main=index.js');
    expect(readPkg().main).toBe('index.js');
    expect(readFileSync(join(dir, 'index.js'), 'utf8')).toBe(first);
  });

  it('redirects a non-router Expo app through the same mechanism', () => {
    writePkg({ main: 'expo/AppEntry.js', dependencies: { expo: '~54.0.0' } });

    expect(runHeal()).toContain('EXPO_ENTRY_HEALED main=expo/AppEntry.js -> index.js');
    expect(readFileSync(join(dir, 'index.js'), 'utf8')).toBe("import 'expo/AppEntry.js';\n");
  });

  it('leaves a relative main untouched — it already resolves inside the project', () => {
    writePkg({ main: './src/entry.js', dependencies: { expo: '~54.0.0' } });

    expect(runHeal()).toContain('EXPO_ENTRY_OK already-local main=./src/entry.js');
    expect(readPkg().main).toBe('./src/entry.js');
    expect(existsSync(join(dir, 'index.js'))).toBe(false);
  });

  it('leaves a bare filename that exists in the project untouched', () => {
    writePkg({ main: 'entry.js', dependencies: { expo: '~54.0.0' } });
    writeFileSync(join(dir, 'entry.js'), '// app entry\n');

    expect(runHeal()).toContain('EXPO_ENTRY_OK already-local main=entry.js');
    expect(readPkg().main).toBe('entry.js');
    expect(existsSync(join(dir, 'index.js'))).toBe(false);
  });

  it('does not touch a NON-Expo workspace (Next apps must be left alone)', () => {
    writePkg({ main: 'next/dist/bin/next', dependencies: { next: '15.0.0' } });

    expect(runHeal()).toContain('EXPO_ENTRY_SKIP not-expo');
    expect(readPkg().main).toBe('next/dist/bin/next');
    expect(existsSync(join(dir, 'index.js'))).toBe(false);
  });

  it('does nothing when there is no main at all (Expo default resolution applies)', () => {
    writePkg({ dependencies: { expo: '~54.0.0' } });

    expect(runHeal()).toContain('EXPO_ENTRY_SKIP no-main');
    expect(existsSync(join(dir, 'index.js'))).toBe(false);
  });

  it('preserves an EXISTING index.js rather than overwriting the app author\'s file', () => {
    writePkg({ main: 'expo-router/entry', dependencies: { expo: '~54.0.0' } });
    writeFileSync(join(dir, 'index.js'), "import './custom-bootstrap';\n");

    expect(runHeal()).toContain('EXPO_ENTRY_HEALED');
    expect(readPkg().main).toBe('index.js');
    expect(readFileSync(join(dir, 'index.js'), 'utf8')).toBe("import './custom-bootstrap';\n");
  });

  it('reports an error instead of throwing when package.json is unreadable', () => {
    mkdirSync(join(dir, 'sub'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{ not json');

    expect(runHeal()).toContain('EXPO_ENTRY_HEAL_ERROR');
  });
});
