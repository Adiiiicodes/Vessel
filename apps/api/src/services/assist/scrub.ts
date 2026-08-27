// scrub.ts — strip credentials out of code before it leaves the machine (T075).
//
// WHAT THIS IS FOR. The assist endpoints ship the user's OWN source to a third
// party (OpenRouter, and whichever upstream it routes to). Everything the editor
// has open is fair game for that request: a `.env` the user opened to read a
// port number, a config file with a live DSN, a test fixture with a real token.
// Every one of those would otherwise be transmitted verbatim, logged by the
// gateway, and quite possibly trained on. This module is the last thing that
// touches the payload before it does.
//
// BASED ON, AND DELIBERATELY DIVERGENT FROM, v1. v1's
// `src/ai-modules/core/sanitizer.js` had four patterns — a labelled quoted
// assignment, a Bearer header, a PEM block, and the AWS key-id prefixes — and
// its own replacement callback was ARITY-BROKEN for three of the four. Only the
// first pattern has capture groups, so for the other three V8 called the
// callback as `(match, offset, string)`; the `if (prefix)` branch then read a
// truthy offset and returned `offset + wholeInput + '[REDACTED]' + wholeInput`.
// Verified by running the original on this machine:
//
//   AKIA…, match at offset 6  →  "key = 6key = AKIAIOSFODNN7EXAMPLEkey = AKIA…"
//   AKIA…, match at offset 0  →  "[REDACTED]"
//
// So in the source, a Bearer token, a PEM private key or an AWS key id was
// redacted ONLY when it began at byte 0 of the input — i.e. essentially never —
// and the whole file got spliced in twice around it. That is not a port
// candidate; it is the bug this module exists to not have. Every rule here uses
// a STRING replacement with explicit `$n` references, which has no arity to get
// wrong.
//
// The rule set is the union of the source's four shapes and the provider list
// already used by `controller/secret-scan.ts` (the pre-push scanner), extended
// with the two the brief names that neither had: bare `sk-…`/`ghp_…` literals
// and unquoted `KEY=value` lines in .env-ish text.
//
// WHY NOT SHARE `secret-scan.ts`'s TABLE. It answers a different question. That
// scanner DETECTS ("does this line contain a secret, block the push"), so its
// private-key and DSN rules match a PREFIX — `-----BEGIN … PRIVATE KEY-----`,
// `postgres://user:pass@` — which is exactly right for a yes/no and exactly
// wrong for a replacement: substituting the match would leave the key body and
// delete the hostname. The shapes are shared, the replacements cannot be. What
// pins the two together instead is a test: scrub.test.ts asserts that every
// provider literal secret-scan blocks is also redacted here, so the two lists
// cannot silently drift apart on what counts as a credential.
//
// OVER-REDACTION IS THE CHEAP FAILURE. A false positive costs the model a few
// characters of context and the user a slightly worse completion. A false
// negative puts a live credential in someone else's logs. Where a rule's bounds
// were a judgement call, they were set on that asymmetry.
//
// KNOWN GAP, STATED RATHER THAN HIDDEN. There is no generic entropy sweep here,
// unlike secret-scan.ts. A bare unlabelled high-entropy literal — `const k =
// "9f3a…"` with no key-ish name near it and no provider prefix — is NOT
// redacted. The scanner can afford that rule because its false positives cost a
// blocked push; here they would silently mangle base64 fixtures, sprite data and
// hashes in the very code the user is asking about, which is the one thing an
// explanation feature must not do. If this proves wrong, the rule to add is
// secret-scan's `high_entropy_value`, and its `isPlaceholder`/`looksHighEntropy`
// heuristics are already written there.

/** What every rule substitutes. Deliberately unmistakable in a prompt. */
export const REDACTED = '[REDACTED]';

/** One scrub rule: a global pattern and the string that replaces its match. */
interface ScrubRule {
  /** Stable name — logged (never the value) so an operator can see WHAT fired. */
  name: string;
  /** MUST carry the `g` flag; `replace` and the match count both depend on it. */
  re: RegExp;
  /**
   * A STRING replacement, never a function. See the header: the source's
   * callback was arity-broken and leaked. `$1`/`$2` keep the label or the
   * scheme+host so the model still sees the shape of what it is looking at.
   */
  replacement: string;
}

/**
 * Ordered, and the order is load-bearing in two places:
 *
 *   * `private_key_block` runs FIRST so the body of a PEM is gone before any
 *     later rule can match a fragment inside it and re-quote half of it.
 *   * `bearer_token` runs BEFORE `jwt`, so `Authorization: Bearer eyJ…` keeps
 *     the word `Bearer` (the model needs to know it is looking at an auth
 *     header) rather than being eaten as an anonymous JWT.
 */
const RULES: readonly ScrubRule[] = [
  {
    // Source pattern 3, kept broad on purpose: this also catches CERTIFICATE and
    // OPENSSH blocks. A certificate is public and redacting it loses nothing a
    // completion needs, and the alternative — enumerating which BEGIN labels are
    // secret — fails open on the next label OpenSSL invents.
    name: 'private_key_block',
    re: /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g,
    replacement: REDACTED,
  },
  {
    // Source pattern 2. The label survives; the value does not.
    name: 'bearer_token',
    re: /\b(Bearer)\s+[A-Za-z0-9\-._~+/]{16,}={0,2}/gi,
    replacement: `$1 ${REDACTED}`,
  },
  {
    // Not in the source at all. Three dot-separated base64url segments starting
    // `eyJ` is a JWT and nothing else; session tokens land in fixtures constantly.
    name: 'jwt',
    re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9._-]{8,}\.[A-Za-z0-9._-]{8,}/g,
    replacement: REDACTED,
  },
  {
    // OpenAI / Anthropic / OpenRouter. The `sk-` prefix subsumes `sk-proj-`,
    // `sk-ant-` and `sk-or-v1-` because `-` is in the body class.
    //
    // SIX characters, not the scanner's sixteen. The scanner is looking at a
    // whole repository where a short match is probably an identifier; here the
    // input is a cursor window someone is actively editing, and the canonical
    // leaked-key shape in a scratch file is a SHORT one (`sk-abc123`). The cost
    // of the looser bound is redacting an identifier that starts `sk-` and runs
    // six or more characters, which is not a shape that occurs in practice
    // (`scikit-learn` does not match: the boundary lands before `sc`, not `sk`).
    name: 'openai_anthropic_key',
    re: /\bsk-[A-Za-z0-9_-]{6,}/g,
    replacement: REDACTED,
  },
  {
    // Stripe. Underscore-separated, so it is NOT caught by the `sk-` rule above.
    name: 'stripe_key',
    re: /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}/g,
    replacement: REDACTED,
  },
  {
    // Source pattern 4 — the full AWS key-id prefix family, not just AKIA.
    name: 'aws_access_key',
    re: /\b(?:AKIA|ASIA|AROA|AIPA|AIDA|ABIA|ACCA)[A-Z0-9]{16}/g,
    replacement: REDACTED,
  },
  {
    name: 'google_api_key',
    re: /\bAIza[0-9A-Za-z_-]{35}/g,
    replacement: REDACTED,
  },
  {
    // Every current GitHub token prefix plus the fine-grained PAT form.
    name: 'github_token',
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
    replacement: REDACTED,
  },
  {
    name: 'slack_token',
    re: /\bxox[baprse]-[A-Za-z0-9-]{10,}/g,
    replacement: REDACTED,
  },
  {
    // Credentialed connection strings. `$1` keeps `scheme://user:` and the `@`
    // and everything after it is untouched, so `postgres://app:hunter2@db:5432/x`
    // becomes `postgres://app:[REDACTED]@db:5432/x` — the model can still see
    // it is a Postgres DSN pointing at `db`, which is usually the whole reason
    // the line is on screen.
    name: 'dsn_credentials',
    re: /\b((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?|ftp|https?):\/\/[^\s:/@]+:)[^\s@/]+@/gi,
    replacement: `$1${REDACTED}@`,
  },
  {
    // Source pattern 1, verbatim in shape: a key-ish LABEL, then `:` or `=`,
    // then a QUOTED value of >=16 chars from a credential-ish character class.
    // The 16-char floor and the restricted class are what keep this off ordinary
    // UI copy sitting next to a `password:` key ("Password must be 8 characters"
    // has spaces, so it cannot match). `password`/`passwd` added to the source's
    // label list; the rest is the source's.
    name: 'labelled_assignment',
    re: /(['"`]?(?:api[_-]?key|api[_-]?secret|access[_-]?token|auth[_-]?token|secret[_-]?key|private[_-]?key|client[_-]?secret|password|passwd)['"`]?\s*[:=]\s*)(['"`])[A-Za-z0-9\-._~+/]{16,}={0,2}\2/gi,
    replacement: `$1$2${REDACTED}$2`,
  },
  {
    // .env-ish text, which the source did not handle at all and which is the
    // single most likely file to be open when someone asks "what does this do".
    // Unquoted, whole-line, keyword-in-the-NAME driven.
    //
    // The name pattern requires the credential word to sit on an `_` boundary
    // (or at the start/end of the name), so `AWS_SECRET_ACCESS_KEY` and `API_KEY`
    // match while `MONKEY_COUNT` does not — a substring test on `KEY` alone
    // redacts the wrong lines and teaches people to distrust the scrubber.
    //
    // `$3` is required to start with a non-space, so a genuinely empty
    // `FOO_KEY=` is left alone: there is nothing to hide and the emptiness is
    // often the bug being asked about.
    //
    // CASE-SENSITIVE, unlike every other rule here. Environment variable names
    // are SCREAMING_SNAKE by universal convention, and a case-insensitive
    // version fires on ordinary Python/Ruby at the top of a line — `token =
    // tokenize(src)` becomes `token=[REDACTED]` and takes the answer with it.
    // Requiring uppercase costs the odd `Api_Key=` in a config file and buys
    // back every lowercase assignment in every script in the workspace.
    name: 'env_assignment',
    re: /^([ \t]*(?:export[ \t]+)?)((?:[A-Z0-9_]*_)?(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIALS?|PRIVATE|AUTH|DSN|SALT|SIGNATURE)(?:_[A-Z0-9_]*)?)[ \t]*=[ \t]*(\S[^\n\r]*)/gm,
    replacement: `$1$2=${REDACTED}`,
  },
];

export interface ScrubResult {
  /** The text with every match replaced. */
  text: string;
  /** How many substitutions were made across all rules. */
  redactions: number;
  /**
   * Names of the rules that fired, in rule order. Safe to log — a rule NAME
   * says a credential shape was present, never what it was.
   */
  rules: string[];
}

/**
 * Redact credentials in `text`.
 *
 * Pure, total, and never throws: it is called on the hot path of a user-visible
 * stream, and a scrubber that can throw is a scrubber that gets wrapped in a
 * try/catch which then quietly ships the unscrubbed original. If a rule cannot
 * be applied the text is returned as far as it got, which still has every
 * earlier rule applied.
 */
export function scrubSecrets(text: string): ScrubResult {
  if (!text) return { text: text ?? '', redactions: 0, rules: [] };

  let out = text;
  let redactions = 0;
  const rules: string[] = [];

  for (const rule of RULES) {
    // Count before replacing. `String.match` with a `g` regex returns every
    // match and resets lastIndex, so neither call can be affected by the other's
    // cursor — the classic stateful-regex bug this ordering avoids.
    const hits = out.match(rule.re);
    if (!hits || hits.length === 0) continue;
    out = out.replace(rule.re, rule.replacement);
    redactions += hits.length;
    rules.push(rule.name);
  }

  return { text: out, redactions, rules };
}

/** True when `text` contains at least one credential shape. Convenience for
 *  callers that only need the yes/no (logging, tests) and not the rewrite. */
export function containsSecret(text: string): boolean {
  return scrubSecrets(text).redactions > 0;
}
