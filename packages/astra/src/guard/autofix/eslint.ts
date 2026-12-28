// `eslint --fix` on the files a lint-class check named, when the project has an eslint config (09 section 6.3).
import { readdirSync } from 'node:fs';
import path from 'node:path';
import type { Fixer } from './index.js';

const hasConfig = (cwd: string): boolean => {
  try {
    return readdirSync(cwd).some((n) => /^(eslint\.config\.[cm]?[jt]s|\.eslintrc(\..+)?)$/.test(n));
  } catch {
    return false;
  }
};

export const eslintFixer: Fixer = {
  name: 'eslint-fix',
  applies: (failure, cwd) => /lint/i.test(failure.check.name) && hasConfig(cwd),
  async run({ cwd, files, runner, signal }) {
    const list = files.map((f) => JSON.stringify(path.relative(cwd, f))).join(' ');
    await runner(`npx --no-install eslint --fix --no-warn-ignored ${list}`, { cwd, timeoutMs: 60_000, signal });
  },
};
