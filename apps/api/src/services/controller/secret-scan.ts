// secret-scan.ts (D10) — fail-closed secret scan on the GitHub-push edge.
//
// Run IMMEDIATELY before `git push` (a later heal step can write a secret after an
// earlier scan passed). Block the push on any high/critical finding. Ports the
// UNION of Anton's two regex sets (agents/backend_agent/validators.py +
// shared/security/dangerous_patterns.py) plus its length+char-class entropy
// heuristic, and its placeholder suppression.
//
// FAIL CLOSED: if the scan itself throws, treat the repo as BLOCKED — never let an
// internal error open the push edge.

export type SecretSeverity = 'high' | 'critical';

export interface SecretFinding {
  path: string;
  line: number;
  patternName: string;
  severity: SecretSeverity;
  /** A redacted snippet (never the full secret) for the operator log. */
  snippet: string;
}

export interface SecretScanResult {
  blocked: boolean;
  findings: SecretFinding[];
  /** true when the scan failed and we blocked defensively. */
  failedClosed: boolean;
}

export interface ScanFile {
  path: string;
  content: string;
}

interface SecretPattern {
  name: string;
  severity: SecretSeverity;
  re: RegExp;
  /**
   * The rule is driven by the VALUE'S SHAPE, not by a provider-specific
   * signature. Such rules are gated on {@link looksHighEntropy} and are muted
   * entirely in machine-generated lockfiles, where every long base64 scalar is
   * an integrity digest rather than a credential.
   */
  entropyDriven?: boolean;
}

// Provider-prefixed + structural secrets (union of validators._SECRET_VALUE_PATTERNS
// and dangerous_patterns.SECRET_PATTERNS), unanchored for content scanning.
const CONTENT_PATTERNS: SecretPattern[] = [
  { name: 'private_key', severity: 'critical', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/ },
  { name: 'openai_anthropic_key', severity: 'critical', re: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}\b/ },
  { name: 'aws_access_key', severity: 'critical', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'google_api_key', severity: 'critical', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'slack_token', severity: 'critical', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'github_pat', severity: 'critical', re: /\b(?:ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/ },
  { name: 'database_url_with_credentials', severity: 'critical', re: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/]+:[^@\s]+@/i },
  { name: 'jwt_token', severity: 'high', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9._-]{8,}\.[A-Za-z0-9._-]{8,}\b/ },
  { name: 'bearer_token', severity: 'high', re: /\bbearer\s+[A-Za-z0-9._-]{20,}\b/i },
];

// Secret-looking assignments (validators._SECRET_PATTERNS + dangerous_patterns
// generic_secret_assignment). Captures the RHS value in group 1 for placeholder /
// entropy post-filtering.
const ASSIGNMENT_PATTERNS: SecretPattern[] = [
  {
    name: 'generic_secret_assignment',
    severity: 'high',
    re: /\b(?:api[_-]?key|secret|token|password|passwd|access[_-]?key|access[_-]?token|private[_-]?key|client[_-]?secret)\b\s*[:=]\s*["']([^"'\n]{8,1024})["']/i,
    entropyDriven: true,
  },
  {
    name: 'env_default_secret',
    severity: 'high',
    re: /process\.env\.[A-Za-z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|PRIVATE|AUTH)[A-Za-z0-9_]*\s*(?:\?\?|\|\|)\s*["']([^"'\n]{8,})["']/,
  },
];

// Placeholder markers — if the matched value contains one of these, it's not a
// real secret (from dangerous_patterns.PLACEHOLDER_SECRET_MARKERS + common set).
const PLACEHOLDER_MARKERS = [
  '***', '<secret>', '<token>', '<api_key>', '<your', 'changeme', 'change-me', 'change_me',
  'dummy', 'example', 'fake', 'placeholder', 'replace_me', 'replace-me', 'redacted',
  'xxx', 'todo', 'your_api_key', 'your-key-here', 'your_', 'process.env', 'bearer',
  'jwt', 'none', 'null', 'undefined', 'base64_', '_here',
];

const HIGH_ENTROPY_LEN = 32;

// ── Scan scope ────────────────────────────────────────────────────────────────
//
// A change-set is not all user-authored source, and scanning the rest is not
// free: on 2026-08-03 one /import delivery produced 765 findings — 735 npm
// integrity digests in a lockfile, 27 blobs of Metro's transform cache, 3 in the
// generated sign-in/sign-up screens — and every one was noise. Because ANY high
// finding sets blocked=true, that made delivery deterministically impossible for
// every generated app carrying a lockfile. Two file classes are therefore
// treated differently, and the difference is deliberate:
//
//   FULL SKIP — vendored, VCS, and regenerable build/cache trees. Nothing in
//   them is code anyone wrote; a credential that matters lives in the SOURCE
//   that produced them, and that source IS scanned. The list mirrors the
//   delivery pipeline's own "regenerable" set (workspace-layout.ts
//   EXTRA_ROOT_PRUNE) so the two cannot drift apart on what counts as user code.
//
//   ENTROPY SKIP — dependency lockfiles. Machine-generated, and their only
//   high-entropy content is integrity digests ("sha512-<base64>"). Keyword and
//   provider patterns STILL APPLY, so a real `sk-…`, `ghp_…`, `AKIA…`, private
//   key or credentialed DSN inside a lockfile still blocks the push. Lockfiles
//   are NOT fully skipped, because unlike a build tree they are committed source
//   a human can edit.
//
// > [!note] Known gap, pre-dating this list: a private-registry URL carrying
// > basic-auth (`https://user:token@registry…`) in a lockfile's `resolved` field
// > matches no keyword pattern, so it is not caught in either class.
//
//   `.astra-engine` / `.astra` are the agent's session store and undo snapshots
//   (`.opencode` was the previous harness's and is still on older volumes). They
//   are never delivered, and an undo snapshot of a file holding a placeholder
//   key would otherwise block a push over a path the push does not contain.
const FULL_SKIP_DIR_RE =
  /(^|\/)(node_modules|\.git|\.next|\.next-verify|dist|build|web-build|\.expo|\.metro-cache|\.turbo|\.cache|\.opencode|\.astra-engine|\.astra|\.figma|\.source|__astra_dehydrate_snap__)\//;

const LOCKFILE_RE =
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/;

/** Skipped outright — vendored or regenerable output, never user-authored. */
export function isFullySkippedPath(path: string): boolean {
  return FULL_SKIP_DIR_RE.test(path);
}

/** Committed but machine-generated — only the ENTROPY-driven rules are muted. */
export function isEntropySkippedPath(path: string): boolean {
  return LOCKFILE_RE.test(path);
}

function isPlaceholder(value: string): boolean {
  const v = value.toLowerCase();
  if (PLACEHOLDER_MARKERS.some((m) => v.includes(m))) return true;
  // "your_*" / "*_here" shapes under 40 chars.
  if (v.length < 40 && (v.startsWith('your') || v.endsWith('here'))) return true;
  return false;
}

/** validators._value_looks_like_secret: length + char-class diversity heuristic. */
function looksHighEntropy(value: string): boolean {
  const s = value.trim();
  if (s.length < HIGH_ENTROPY_LEN) return false;
  if (!/^[A-Za-z0-9+/=_-]+$/.test(s)) return false;
  const hasLower = /[a-z]/.test(s);
  const hasUpper = /[A-Z]/.test(s);
  const hasDigit = /[0-9]/.test(s);
  return (hasLower && hasDigit) || (hasUpper && hasDigit);
}

function redact(line: string): string {
  const t = line.trim();
  return t.length > 80 ? t.slice(0, 40) + '…[redacted]' : t;
}

/** Scan one file's content line-by-line. `skipEntropy` mutes the value-shape
 *  rules (see LOCKFILE_RE) while leaving every keyword/provider rule active. */
function scanContent(path: string, content: string, skipEntropy: boolean): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    for (const pat of CONTENT_PATTERNS) {
      if (pat.re.test(line)) {
        findings.push({ path, line: i + 1, patternName: pat.name, severity: pat.severity, snippet: redact(line) });
      }
    }
    for (const pat of ASSIGNMENT_PATTERNS) {
      if (skipEntropy && pat.entropyDriven) continue;
      const m = pat.re.exec(line);
      if (m) {
        const value = m[1] ?? '';
        if (isPlaceholder(value)) continue;
        // A secret-shaped KEY is not evidence on its own — the VALUE has to look
        // like a credential. Without this the rule fires on ordinary UI copy that
        // merely sits next to a `password:` key ("Password must be at least 8
        // characters"), which is how three findings in generated sign-in/sign-up
        // screens joined the 765 that blocked delivery. Provider-prefixed and
        // structural secrets (sk-, AKIA, ghp_, PEM, JWT, credentialed DSN) are
        // caught independently by CONTENT_PATTERNS, so this loses no real
        // detection above ~32 chars. COST ACCEPTED: a hardcoded SHORT, low-entropy
        // password (`password = "hunter2!"`) no longer blocks a push.
        if (pat.entropyDriven && !looksHighEntropy(value)) continue;
        findings.push({ path, line: i + 1, patternName: pat.name, severity: pat.severity, snippet: redact(line) });
        continue;
      }
      // Bare high-entropy scalar (env default value) not caught above.
    }
    // Independent entropy sweep for quoted scalars that dodge the assignment shape.
    if (skipEntropy) continue;
    const quoted = line.match(/["']([A-Za-z0-9+/=_-]{32,})["']/);
    if (quoted && quoted[1] && !isPlaceholder(quoted[1]) && looksHighEntropy(quoted[1])) {
      const already = findings.some((f) => f.line === i + 1);
      if (!already) {
        findings.push({ path, line: i + 1, patternName: 'high_entropy_value', severity: 'high', snippet: redact(line) });
      }
    }
  }
  return findings;
}

/**
 * Scan a set of files (already read into memory) for secrets. Returns blocked=true
 * on ANY high/critical finding. Fails CLOSED on internal error.
 */
export function scanForSecrets(files: ScanFile[]): SecretScanResult {
  try {
    const findings: SecretFinding[] = [];
    for (const f of files) {
      if (isFullySkippedPath(f.path)) continue;
      findings.push(...scanContent(f.path, f.content, isEntropySkippedPath(f.path)));
    }
    const blocked = findings.some((x) => x.severity === 'high' || x.severity === 'critical');
    return { blocked, findings, failedClosed: false };
  } catch {
    // Fail closed: an error must never open the push edge.
    return { blocked: true, findings: [], failedClosed: true };
  }
}

/** True when the repo is safe to push (no blocking findings). */
export function isPushSafe(result: SecretScanResult): boolean {
  return !result.blocked;
}
