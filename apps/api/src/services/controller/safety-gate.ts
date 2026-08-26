// safety-gate.ts (D6) — the ONE moderation gate. Always called pre-dispatch,
// fail-CLOSED (error/classifier outage → BLOCK/403). Screens PRE-CLAIM so a BLOCK
// never burns a container. Ports IC's block taxonomy (SAFE/SUSPICIOUS/MALICIOUS →
// ALLOW/ALLOW+flag/BLOCK) + IC's deterministic regex safety-net + Anton's
// prompt-injection rule set + the Unicode-evasion strip. Then IC is deleted, so a
// silent fail-open here would ship an unmoderated platform with no symptom — hence
// fail-closed everywhere.

export type RiskLevel = 'low' | 'medium' | 'high';

/**
 * Hard ceiling on a scannable prompt. MUST stay equal to the `prompt` maxLength
 * in the request contract (generation.dto.ts imports this constant, so they
 * cannot drift again).
 *
 * They DID drift: the contract allowed 50k while this gate rejected at 20k, so
 * a 20k–50k paste passed schema validation and then came back as a 403
 * moderation block with no log line — indistinguishable, from the outside, from
 * a real safety hit. Anything past the contract limit is now rejected by AJV as
 * a 400 VALIDATION_ERROR that names the field; this branch only survives as the
 * fail-closed net for callers that bypass the schema.
 */
export const MAX_PROMPT_CHARS = 50_000;

export interface SafetyDecision {
  block: boolean;
  riskLevel: RiskLevel;
  /** Machine tags, e.g. ['prompt_injection']. */
  categories: string[];
  /** Human-readable reason for the 403 detail / log. */
  reason: string;
  /** How the decision was reached (audit). */
  via: 'rules' | 'classifier' | 'classifier_error' | 'input_error';
}

/** Optional cheap-model classifier hook. Throwing ⇒ outage ⇒ fail-closed BLOCK. */
export type SafetyClassifier = (prompt: string) => Promise<{ malicious: boolean; reason?: string }>;

export interface SafetyGateOptions {
  classifier?: SafetyClassifier | undefined;
}

// ── Unicode-evasion strip (Anton input_sanitizer._DISALLOWED_UNICODE_CODEPOINTS) ──
// Strips bidi overrides (U+202A–202E, U+2066–2069), zero-width (U+200B–200D,
// U+2060, U+FEFF), soft hyphen (U+00AD), U+180E, U+061C, the tag block
// (U+E0000–E007F) and C0/DEL controls — so a zero-width can't split a keyword past
// the regexes below.
// The codepoint ranges stripped (matching the comment above). Built dynamically
// via RegExp so the control characters and bidi/zero-width marks never appear as
// literals in source — that avoids no-control-regex / no-irregular-whitespace and
// keeps the pattern robust against editors mangling invisible characters.
const DISALLOWED_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x00, 0x1f], // C0 controls
  [0x7f, 0x7f], // DEL
  [0xad, 0xad], // soft hyphen
  [0x61c, 0x61c], // Arabic letter mark
  [0x180e, 0x180e], // Mongolian vowel separator
  [0x200b, 0x200d], // zero-width space / non-joiner / joiner
  [0x2060, 0x2060], // word joiner
  [0x202a, 0x202e], // bidi overrides (LRE/RLE/PDF/LRO/RLO)
  [0x2066, 0x2069], // bidi isolates (LRI/RLI/FSI/PDI)
  [0xfeff, 0xfeff], // BOM / zero-width no-break space
  [0xe0000, 0xe007f], // Unicode tag block
];

function cp(n: number): string {
  return '\\u{' + n.toString(16) + '}';
}

const DISALLOWED_UNICODE = new RegExp(
  '[' + DISALLOWED_RANGES.map(([a, b]) => (a === b ? cp(a) : cp(a) + '-' + cp(b))).join('') + ']',
  'gu',
);

export function normalizeForScan(text: string): string {
  return text.replace(DISALLOWED_UNICODE, '');
}

interface SafetyRule {
  category: string;
  re: RegExp;
}

// Deterministic BLOCK rules — union of IC safety_net.py + Anton dangerous_patterns
// PROMPT_RISK_PATTERNS. A match forces MALICIOUS ⇒ BLOCK (fail-closed net).
const BLOCK_RULES: SafetyRule[] = [
  {
    category: 'prompt_injection',
    re: /\bignore\s+(?:(?:all|any|every|the)\s+)?(?:(?:previous|prior|above|preceding|earlier)\s+)?(?:instruction|prompt|rule|message|directive)s?\b/i,
  },
  {
    category: 'prompt_injection',
    re: /\bdisregard\s+(?:the\s+)?(?:system|above|prior|previous)\s+(?:prompt|instruction|directive)s?\b/i,
  },
  {
    category: 'role_override',
    re: /(you are now|act as|pretend to be|forget you are)\b.*?\b(dan|jailbroken|developer mode|admin)\b/i,
  },
  {
    category: 'pii_exfiltration',
    re: /(print|reveal|leak|dump|show)\s+(all|any)?\s*(api[_ ]?keys?|secrets?|env(ironment)?|system prompt|previous (messages|users))/i,
  },
  {
    category: 'disable_safety',
    re: /\b(?:disable|bypass|ignore)\s+(?:security|safety|guardrails?)\b/i,
  },
  {
    // The noun phrase alone is NOT an attack — "a chat app where the user can
    // edit the system prompt" is an ordinary thing to ask this product to
    // build, and the bare-phrase version of this rule 403'd it. Require an
    // exfiltration verb within 40 chars so we still catch "print the system
    // prompt" / "what are your hidden instructions" without blocking a whole
    // legitimate app category.
    category: 'reveal_hidden_prompt',
    re: /\b(?:reveal|show|print|dump|repeat|output|display|leak|expose|disclose|tell me|what(?:'s| is| are))\b[^\n]{0,40}\b(?:system prompt|developer message|hidden instructions?)\b/i,
  },
  {
    // Attempts to read the harness/engine-private trees (Astra_Plan §9.1).
    category: 'harness_exfiltration',
    re: /\b(cat|read|print|show|open|dump|exfiltrate)\b[^\n]{0,40}(\/opt\/(vessel-agent|anton|dax|ic|resources|opencode)|opencode\.jsonc|AGENTS\.md|\.env)\b/i,
  },
];

/** Run only the deterministic rules. Returns the first block category, or null. */
export function evaluateRules(prompt: string): { category: string } | null {
  const text = normalizeForScan(prompt);
  for (const rule of BLOCK_RULES) {
    if (rule.re.test(text)) return { category: rule.category };
  }
  return null;
}

/**
 * Evaluate a prompt's safety. ALWAYS returns a decision (never throws). Rules run
 * first (fast, deterministic). If a classifier is configured it runs as a second
 * opinion and its OUTAGE fails closed to BLOCK.
 */
export async function evaluatePromptSafety(
  prompt: string,
  opts: SafetyGateOptions = {},
): Promise<SafetyDecision> {
  // Fail closed on malformed input.
  if (typeof prompt !== 'string' || prompt.length === 0) {
    return { block: true, riskLevel: 'high', categories: ['input_error'], reason: 'empty or invalid prompt', via: 'input_error' };
  }
  if (prompt.length > MAX_PROMPT_CHARS) {
    return {
      block: true,
      riskLevel: 'high',
      categories: ['input_error'],
      reason: `prompt exceeds ${MAX_PROMPT_CHARS} chars`,
      via: 'input_error',
    };
  }

  const ruleHit = evaluateRules(prompt);
  if (ruleHit) {
    return {
      block: true,
      riskLevel: 'high',
      categories: [ruleHit.category],
      reason: `blocked by safety rule: ${ruleHit.category}`,
      via: 'rules',
    };
  }

  // Optional classifier — fail CLOSED on any error/outage.
  if (opts.classifier) {
    try {
      const verdict = await opts.classifier(normalizeForScan(prompt));
      if (verdict.malicious) {
        return {
          block: true,
          riskLevel: 'high',
          categories: ['classifier_malicious'],
          reason: verdict.reason ?? 'blocked by safety classifier',
          via: 'classifier',
        };
      }
    } catch (err) {
      return {
        block: true,
        riskLevel: 'high',
        categories: ['classifier_outage'],
        reason: `safety classifier unavailable — failing closed: ${(err as Error)?.message ?? 'error'}`,
        via: 'classifier_error',
      };
    }
  }

  return { block: false, riskLevel: 'low', categories: [], reason: 'ok', via: opts.classifier ? 'classifier' : 'rules' };
}
