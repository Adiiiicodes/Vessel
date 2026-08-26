/**
 * Repository-relative paths for tests that assert against the sandbox assets.
 *
 * The sandbox image, its templates and its skills live at the REPOSITORY root
 * (`sandbox/`), not inside this package, because they are built into a container
 * image rather than compiled with the API. Tests that read them must therefore
 * resolve upwards out of `apps/api`, and must not depend on `process.cwd()` —
 * that is the package directory under vitest but not under every other runner.
 */
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** `<repo>/` — four levels above `apps/api/src/test-helpers`. */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

/** `<repo>/apps/api/` — this package's root. */
export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const SANDBOX_ROOT = join(REPO_ROOT, 'sandbox');
export const TEMPLATES_ROOT = join(SANDBOX_ROOT, 'templates');
export const SKILLS_ROOT = join(SANDBOX_ROOT, 'skills');
export const SANDBOX_BASE_ROOT = join(SANDBOX_ROOT, 'base');

/** Absolute path to one template, e.g. `templateDir('web-experience')`. */
export function templateDir(name: string): string {
    return join(TEMPLATES_ROOT, name);
}
