// pre-push-scan.ts (T109) — the secret scan that runs before `git push`.
//
// WHAT IS SCANNED, AND WHY IT IS A DIFF AND NOT A TREE. What a push adds to a
// remote is the commits between the upstream and HEAD; scanning the whole
// working tree would flag a credential that is already on the remote (nothing
// this push can do about it, and the block would be permanent) and would miss
// nothing, because a line this push introduces is by definition an ADDED line in
// that diff. For a FIRST push there is no upstream, so the base is git's empty
// tree and the diff is the whole repository as additions — which is exactly
// right: all of it is about to leave the machine for the first time.
//
// Only `+` lines are read. A `-` line is a secret being REMOVED, and blocking a
// push whose whole purpose is to delete a leaked key is the single most
// frustrating false positive this feature could have.
//
// THE RULES ARE `services/controller/secret-scan.ts`'s, PLUS FOUR. That scanner
// is the one every GitHub push in this platform already passes through (D10);
// re-implementing its patterns here would give the platform two answers to
// "is this a secret" and let them drift. It is called per file, and the four
// additions below are the delta this edge needs — each one documented against
// the rule in `secret-scan.ts` or `services/assist/scrub.ts` it widens.
//
// THE PREVIEW IS SCRUBBED, NOT TRUNCATED. `secret-scan.ts`'s own `redact()` is
// built for an OPERATOR LOG — it returns the whole trimmed line when the line is
// under 80 characters, which for `OPENAI_API_KEY=sk-…` is the key itself. That
// is fine in a log nobody but an operator reads and is NOT fine in a 409 body
// that travels over a WebSocket to every client that asked. The preview here
// goes through T075a's `scrubSecrets`, whose entire job is removing credentials
// from text that leaves the machine, and is then bounded. A scan whose report is
// itself a leak is worse than no scan.

import { scanForSecrets, isFullySkippedPath, type ScanFile } from '../controller/secret-scan.js';
import { scrubSecrets } from '../assist/scrub.js';

/** One thing the scan found. `preview` never carries the matched value. */
export interface PushFinding {
  /** Repository-relative, exactly as git spells it in the diff. */
  path: string;
  /** 1-based, in the file as it will exist AFTER the push. */
  line: number;
  /** The rule that fired — `private_key`, `github_token`, `env_assignment`, … */
  rule: string;
  /** The line, with every recognised credential replaced by `[REDACTED]`. */
  preview: string;
}

export interface PushScanResult {
  blocked: boolean;
  findings: PushFinding[];
  /** How many files the diff touched. `0` with `blocked: false` means the scan
   *  read nothing, which is a different fact from "it read everything and found
   *  nothing" and is reported so it cannot pass for reassurance. */
  files: number;
  /** Added lines read. */
  lines: number;
  /** The scan itself failed and blocked defensively. */
  failedClosed: boolean;
  /** The findings list hit {@link MAX_FINDINGS}. */
  truncated: boolean;
}

/**
 * How many findings are reported.
 *
 * The push is blocked by the FIRST one; the rest are there so somebody can fix
 * them in one pass rather than one push at a time. Two hundred is far more than
 * anybody reads and still bounds the JSON body and the WebSocket frame it
 * travels in.
 */
export const MAX_FINDINGS = 200;

/** How much of a scrubbed line is shown. Long enough to locate the line by eye. */
const PREVIEW_CHARS = 160;

// ── The four rules `secret-scan.ts` does not have ────────────────────────────

interface ExtraRule {
  name: string;
  re: RegExp;
  /** When set, the capture group must look like a credential rather than prose. */
  entropyGroup?: number;
}

const EXTRA_PATTERNS: ExtraRule[] = [
  {
    // `secret-scan.ts` matches `ghp_` and `github_pat_` only. GitHub issues six
    // prefixes and the other four are exactly as sensitive: `gho_` is an OAuth
    // user token, `ghs_` a server-to-server installation token — the shape THIS
    // VERY ENDPOINT mints — `ghu_` a user-to-server token and `ghr_` a refresh
    // token. `services/assist/scrub.ts` already redacts all six; a scanner that
    // blocks fewer than the scrubber hides is the wrong way round.
    name: 'github_token',
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  },
  {
    // `secret-scan.ts` has `AKIA` only. AWS key ids come in seven prefixes and
    // `ASIA` (a temporary STS credential) is the one that most often ends up in
    // a committed file, because it is what an SDK writes into a scratch config.
    // The list is `scrub.ts`'s, verbatim.
    name: 'aws_access_key',
    re: /\b(?:ASIA|AROA|AIPA|AIDA|ABIA|ACCA)[A-Z0-9]{16}\b/,
  },
  {
    // Stripe. In neither scanner's list, and it is underscore-separated so the
    // `sk-` rule does not reach it. A live secret key in a pushed repository is
    // a charge somebody else can make.
    name: 'stripe_key',
    re: /\b(?:sk|rk)_live_[A-Za-z0-9]{10,}\b/,
  },
  {
    // THE ONE THE TASK NAMES, and the real gap. `secret-scan.ts`'s
    // `generic_secret_assignment` requires a QUOTED value
    // (`["']([^"'\n]{8,1024})["']`), which is how a credential appears in
    // JavaScript and is NOT how one appears in a `.env` file — the single most
    // likely file to be accidentally committed. `API_KEY=abc…` has no quotes and
    // matched nothing.
    //
    // The pattern is `scrub.ts`'s `env_assignment`, and its two disciplines come
    // with it. CASE-SENSITIVE: environment variable names are SCREAMING_SNAKE by
    // universal convention, and a case-insensitive version fires on ordinary
    // Python at the top of a line (`token = tokenize(src)`). And the credential
    // word must sit on an `_` boundary, so `AWS_SECRET_ACCESS_KEY` and `API_KEY`
    // match while `MONKEY_COUNT` does not — a substring test on `KEY` flags the
    // wrong lines and teaches people to distrust the scanner.
    //
    // The VALUE still has to look like a credential (see `looksLikeSecretValue`),
    // because `.env.example` files are full of `API_KEY=your-key-here` and
    // blocking on those would block every template this platform ships.
    name: 'env_assignment',
    re: /^[ \t]*(?:export[ \t]+)?(?:[A-Z0-9]+_)*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIALS?|PRIVATE|AUTH|DSN|SALT|SIGNATURE)(?:_[A-Z0-9_]+)?[ \t]*=[ \t]*(\S[^\n\r]*)$/,
    entropyGroup: 1,
  },
];

/** Markers that make a value a placeholder rather than a credential. The list is
 *  `secret-scan.ts`'s `PLACEHOLDER_MARKERS`, which is not exported; it is
 *  repeated rather than widened, and a change there should be mirrored here. */
const PLACEHOLDER_MARKERS = [
  '***', '<secret>', '<token>', '<api_key>', '<your', 'changeme', 'change-me', 'change_me',
  'dummy', 'example', 'fake', 'placeholder', 'replace_me', 'replace-me', 'redacted',
  'xxx', 'todo', 'your_api_key', 'your-key-here', 'your_', 'process.env', 'bearer',
  'jwt', 'none', 'null', 'undefined', 'base64_', '_here',
];

/**
 * Does this value look like a credential rather than like configuration?
 *
 * Sixteen characters and a mixed character class. Lower than
 * `secret-scan.ts`'s thirty-two on purpose: that threshold is tuned for a sweep
 * over EVERY quoted string in a repository, where a long base64 scalar is
 * usually an integrity digest. Here the pattern has already required a
 * credential-shaped NAME on the left of the `=`, so the value only has to be
 * long enough not to be a port number or a boolean.
 */
export function looksLikeSecretValue(value: string): boolean {
  const s = value.trim().replace(/^["']|["']$/g, '');
  if (s.length < 16) return false;
  const lower = s.toLowerCase();
  if (PLACEHOLDER_MARKERS.some((m) => lower.includes(m))) return false;
  if (lower.startsWith('your') || lower.endsWith('here')) return false;
  // A URL with no credentials in it is configuration, not a secret; a
  // credentialed DSN is caught by `secret-scan.ts`'s own rule.
  if (/^https?:\/\//i.test(s) && !/:\/\/[^:/\s]+:[^@\s]+@/.test(s)) return false;
  if (!/^[A-Za-z0-9+/=_.:@~-]+$/.test(s)) return false;
  const classes =
    Number(/[a-z]/.test(s)) + Number(/[A-Z]/.test(s)) + Number(/[0-9]/.test(s)) +
    Number(/[+/=_.:@~-]/.test(s));
  return classes >= 2;
}

// ── The diff reader ──────────────────────────────────────────────────────────

/** One added line, with the number it will have in the pushed file. */
export interface AddedLine {
  path: string;
  line: number;
  text: string;
}

/**
 * Pull the added lines out of a unified diff.
 *
 * THE LINE NUMBER IS THE WHOLE POINT. A finding that says "there is a private
 * key somewhere in src/keys.ts" sends somebody scrolling; one that says
 * `src/keys.ts:12` sends them to the line. The number comes from the hunk
 * header's NEW-side start (`@@ -a,b +c,d @@`), advanced once per `+` or context
 * line and never on a `-` line — which is the entire arithmetic, and getting it
 * wrong by one is a report that points at the wrong line and is worse than none.
 *
 * `+++ b/<path>` names the file. A DELETED file's is `/dev/null` and carries no
 * added lines anyway; a rename's `+++` is the new path, which is where the line
 * will live after the push.
 */
export function addedLinesOf(diff: string): AddedLine[] {
  const out: AddedLine[] = [];
  let path = '';
  let lineNo = 0;
  let inHunk = false;

  for (const raw of diff.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      path = '';
      inHunk = false;
      continue;
    }
    if (raw.startsWith('--- ')) continue;
    if (raw.startsWith('+++ ')) {
      const target = raw.slice(4).trim().split('\t')[0] ?? '';
      path = target === '/dev/null' ? '' : target.replace(/^b\//, '');
      inHunk = false;
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      lineNo = Number(hunk[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk || !path) continue;

    if (raw.startsWith('+')) {
      out.push({ path, line: lineNo, text: raw.slice(1) });
      lineNo += 1;
      continue;
    }
    if (raw.startsWith('-')) continue; // a REMOVED line is not being pushed
    if (raw.startsWith('\\')) continue; // "\ No newline at end of file"
    // A context line, or the blank line git emits for an empty context line.
    lineNo += 1;
  }
  return out;
}

// ── The scan ─────────────────────────────────────────────────────────────────

/**
 * Scan the added lines of a diff.
 *
 * FAILS CLOSED, exactly as `scanForSecrets` does: an internal error blocks the
 * push rather than opening the edge. A scan that can throw and be caught into a
 * `blocked: false` is a scan that stops running the first time somebody's
 * filename contains an emoji.
 */
export function scanPushDiff(diff: string): PushScanResult {
  try {
    const added = addedLinesOf(diff);

    // Grouped, because `scanForSecrets` takes whole files and reports 1-based
    // line numbers WITHIN what it was given. Handing it the added lines of one
    // file joined by newlines lets its own rules run unchanged, and the index of
    // the line it reports maps straight back onto the real number.
    const byPath = new Map<string, AddedLine[]>();
    for (const entry of added) {
      if (isFullySkippedPath(entry.path)) continue;
      const list = byPath.get(entry.path);
      if (list) list.push(entry);
      else byPath.set(entry.path, [entry]);
    }

    const findings: PushFinding[] = [];
    // ONE FINDING PER (path, line). A line with a private key AND a JWT on it is
    // one line to fix, and two rows for it makes the blocking list twice as long
    // without telling anybody anything they can act on.
    const seen = new Set<string>();
    let truncated = false;

    const record = (path: string, line: number, rule: string, text: string): void => {
      const key = `${path}:${line}`;
      if (seen.has(key)) return;
      if (findings.length >= MAX_FINDINGS) {
        truncated = true;
        return;
      }
      seen.add(key);
      findings.push({ path, line, rule, preview: redactPreview(text) });
    };

    let lines = 0;
    for (const [path, entries] of byPath) {
      lines += entries.length;

      // 1. THE PLATFORM'S EXISTING SCANNER, unchanged, over this file's
      //    additions. Its `path` argument keeps the lockfile/vendored-tree rules
      //    working: a `pnpm-lock.yaml` still has its entropy rules muted and its
      //    provider rules live.
      const files: ScanFile[] = [{ path, content: entries.map((e) => e.text).join('\n') }];
      for (const f of scanForSecrets(files).findings) {
        const entry = entries[f.line - 1];
        if (entry) record(path, entry.line, f.patternName, entry.text);
      }

      // 2. THE FOUR RULES IT DOES NOT HAVE.
      for (const entry of entries) {
        for (const rule of EXTRA_PATTERNS) {
          const m = rule.re.exec(entry.text);
          if (!m) continue;
          if (rule.entropyGroup !== undefined) {
            const value = m[rule.entropyGroup] ?? '';
            if (!looksLikeSecretValue(value)) continue;
          }
          record(path, entry.line, rule.name, entry.text);
          break;
        }
      }
    }

    return {
      blocked: findings.length > 0,
      findings,
      files: byPath.size,
      lines,
      failedClosed: false,
      truncated,
    };
  } catch {
    // Fail closed. An error must never open the push edge.
    return { blocked: true, findings: [], files: 0, lines: 0, failedClosed: true, truncated: false };
  }
}

/**
 * A line, safe to put on the wire.
 *
 * `scrubSecrets` is T075a's, and using it here is the point rather than a
 * convenience: it is the module whose one job is removing credentials from text
 * that leaves this machine, its rule list is pinned against `secret-scan.ts`'s
 * by that module's own tests, and it cannot throw by construction. Whatever
 * survives it is not a credential any rule in this platform recognises.
 */
export function redactPreview(text: string): string {
  const scrubbed = scrubSecrets(text.trimEnd()).text.trim();
  if (scrubbed.length <= PREVIEW_CHARS) return scrubbed;
  return `${scrubbed.slice(0, PREVIEW_CHARS)}…`;
}
