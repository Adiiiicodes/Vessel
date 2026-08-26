// The source-scan half of the pre-submission audit, as a self-contained ES module
// that runs INSIDE a throwaway container with the project volume mounted at /src.
//
// It is shipped as a base64 string in the container's Cmd rather than baked into
// the builder image, so changing an audit rule needs no image rebuild and no
// redeploy of apk-build-worker — the scanner always matches the running backend.
//
// Contract: write JSON to /out/audit.json and exit 0. A scanner crash must not
// fail a release on its own, so the caller treats a missing/unparseable report as
// "scan unavailable" (a warning), not as a blocking finding.

/**
 * The scanner source. Kept as a template string (not a real module) because it
 * executes in the container's Node, not ours — it must not import anything from
 * this codebase and must not be transpiled with our tsconfig.
 */
export const SOURCE_SCANNER_SCRIPT = String.raw`
import { readdirSync, readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { join, extname, relative } from 'node:path';

const ROOT = '/src';
const OUT = '/out/audit.json';

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.expo', 'android', 'ios', 'dist', 'build',
  '.next', 'coverage', '.opencode', '.astra', 'assets',
]);
const CODE_EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.json', '.md']);
const MAX_FILE_BYTES = 512 * 1024;
const MAX_FILES = 4000;

/** Placeholder content — Apple 2.1 and Play's Broken Functionality both reject it. */
const PLACEHOLDER_PATTERNS = [
  { re: /lorem\s+ipsum/i,                       label: 'Lorem ipsum text' },
  { re: /\bTODO\b\s*:?\s*(?:implement|add|fix)/i, label: 'Unimplemented TODO' },
  { re: /\bFIXME\b/,                            label: 'FIXME marker' },
  { re: /coming\s+soon/i,                       label: '"Coming soon" placeholder' },
  { re: /placeholder\s+(?:text|content|screen)/i, label: 'Explicit placeholder' },
  { re: /your\s+app\s+name/i,                   label: 'Unreplaced app-name placeholder' },
  { re: /\bAstra\s+App\b/,                      label: 'Default template app name' },
  { re: /replace\s+(?:this|me)\b/i,             label: '"Replace this" marker' },
];

/** A handler that demonstrably does nothing — Apple 2.1 "dead buttons". */
const DEAD_HANDLER_PATTERNS = [
  { re: /on(?:Press|Click)\s*=\s*\{\s*\(\s*\)\s*=>\s*\{\s*\}\s*\}/, label: 'Empty onPress handler' },
  { re: /on(?:Press|Click)\s*=\s*\{\s*\(\s*\)\s*=>\s*null\s*\}/,    label: 'No-op onPress handler' },
  { re: /on(?:Press|Click)\s*=\s*\{\s*undefined\s*\}/,              label: 'Undefined onPress handler' },
];

const URL_RE = /https?:\/\/[^\s'"\`<>)\]}]+/g;

/** Hosts that are never reachable from a user's phone. */
const LOCAL_HOST_RE = /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|10\.|192\.168\.|\[::1\])/i;

function walk(dir, files, depth) {
  if (files.length >= MAX_FILES || depth > 12) return;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (files.length >= MAX_FILES) return;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      walk(full, files, depth + 1);
    } else if (entry.isFile() && CODE_EXT.has(extname(entry.name))) {
      try { if (statSync(full).size <= MAX_FILE_BYTES) files.push(full); } catch { /* unreadable */ }
    }
  }
}

/** Locate the Expo root: a dual web+mobile layout puts it in mobile-app/. */
function findExpoRoot() {
  for (const candidate of [join(ROOT, 'mobile-app'), ROOT]) {
    try {
      const pkg = JSON.parse(readFileSync(join(candidate, 'package.json'), 'utf8'));
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      if (deps.expo || deps['react-native']) return candidate;
    } catch { /* not here */ }
  }
  return ROOT;
}

const result = {
  scannedFiles: 0,
  placeholders: [],
  deadHandlers: [],
  externalUrls: [],
  localUrls: [],
  appJson: null,
  hasAuth: false,
  hasAccountDeletion: false,
  sensitivePermissions: [],
  error: null,
};

try {
  const expoRoot = findExpoRoot();
  const files = [];
  walk(expoRoot, files, 0);
  result.scannedFiles = files.length;

  const urls = new Set();
  const localUrls = new Set();

  for (const file of files) {
    let text;
    try { text = readFileSync(file, 'utf8'); } catch { continue; }
    const rel = relative(expoRoot, file);

    // Skip our own config/lock noise for prose-style rules.
    const isCode = /\.(ts|tsx|js|jsx)$/.test(file);

    if (isCode || file.endsWith('.json')) {
      for (const { re, label } of PLACEHOLDER_PATTERNS) {
        const m = text.match(re);
        if (m) result.placeholders.push({ file: rel, label, sample: m[0].slice(0, 80) });
      }
    }
    if (isCode) {
      for (const { re, label } of DEAD_HANDLER_PATTERNS) {
        if (re.test(text)) result.deadHandlers.push({ file: rel, label });
      }
      if (/\b(signIn|signUp|login|register|useAuth|AuthProvider|authToken)\b/i.test(text)) {
        result.hasAuth = true;
      }
      if (/delete\s*(?:my)?\s*account|deleteAccount|account[_-]?deletion/i.test(text)) {
        result.hasAccountDeletion = true;
      }
    }

    for (const raw of text.match(URL_RE) || []) {
      const url = raw.replace(/[.,;:]+$/, '');
      if (LOCAL_HOST_RE.test(url)) localUrls.add(url); else urls.add(url);
    }
  }

  result.externalUrls = [...urls].slice(0, 200);
  result.localUrls = [...localUrls].slice(0, 50);

  try {
    const appJsonRaw = readFileSync(join(expoRoot, 'app.json'), 'utf8');
    const appJson = JSON.parse(appJsonRaw);
    const expo = appJson.expo || {};
    result.appJson = {
      name: expo.name || null,
      slug: expo.slug || null,
      version: expo.version || null,
      icon: expo.icon || null,
      androidPackage: (expo.android && expo.android.package) || null,
      versionCode: (expo.android && expo.android.versionCode) || null,
      adaptiveIcon: !!(expo.android && expo.android.adaptiveIcon),
      permissions: (expo.android && expo.android.permissions) || null,
    };
    const perms = result.appJson.permissions || [];
    const SENSITIVE = [
      'ACCESS_BACKGROUND_LOCATION', 'MANAGE_EXTERNAL_STORAGE', 'READ_SMS',
      'RECEIVE_SMS', 'READ_CALL_LOG', 'WRITE_CALL_LOG', 'QUERY_ALL_PACKAGES',
    ];
    result.sensitivePermissions = perms.filter((p) =>
      SENSITIVE.some((s) => String(p).includes(s)));
  } catch { /* dynamic app.config.* — appJson stays null, caller warns */ }
} catch (err) {
  result.error = String((err && err.message) || err);
}

try { mkdirSync('/out', { recursive: true }); } catch { /* exists */ }
writeFileSync(OUT, JSON.stringify(result));
`;

/** The shape `SOURCE_SCANNER_SCRIPT` writes to /out/audit.json. */
export interface SourceScanResult {
  scannedFiles: number;
  placeholders: { file: string; label: string; sample: string }[];
  deadHandlers: { file: string; label: string }[];
  externalUrls: string[];
  localUrls: string[];
  appJson: {
    name: string | null;
    slug: string | null;
    version: string | null;
    icon: string | null;
    androidPackage: string | null;
    versionCode: number | null;
    adaptiveIcon: boolean;
    permissions: string[] | null;
  } | null;
  hasAuth: boolean;
  hasAccountDeletion: boolean;
  sensitivePermissions: string[];
  error: string | null;
}
