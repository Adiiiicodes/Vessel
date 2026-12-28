// Central redactor for every log line and field (docs/astra-rebuild/13 secret handling: a log must never carry a secret).
// Three layers, all applied to the text/fields BEFORE they reach either sink:
//  1. by value: the values of secret-NAMED environment variables (provider keys, the broker token, DB URLs), whatever their format;
//  2. by pattern: provider/cloud key shapes, bearer/basic tokens, `scheme://user:pass@`, `NAME_KEY=value` assignments, `--token x` flags;
//  3. by field name: a string field called `apiKey`, `authorization`, `*_token`, `password`... is masked outright.
// The patterns never match quotes or backslashes, so a redacted JSON string stays valid JSON.

export const MASK = '[REDACTED]';

const SECRET_ENV_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|AUTHORIZATION|DSN|DATABASE_URL|CONFIG_CONTENT)/i;
const SECRET_FIELD = /(api_?key|access_?key|secret|token|password|passwd|passphrase|authorization|credentials?|cookie)$/i;

const PATTERNS: [RegExp, string][] = [
  [/\b(?:sk|rk|pk)-[A-Za-z0-9][A-Za-z0-9_-]{7,}/g, MASK], // OpenAI, Anthropic (sk-ant-), OpenRouter (sk-or-v1-), DeepSeek, Stripe...
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/g, MASK],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, MASK],
  [/\bAKIA[0-9A-Z]{16}\b/g, MASK],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, MASK],
  [/\bfal-[A-Za-z0-9_-]{16,}/g, MASK],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, MASK], // JWT
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${MASK}`],
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:"'\\]+:[^\s/@"'\\]+@/gi, `$1${MASK}@`], // scheme://user:pass@host
  [/(\s-u\s+)[^\s"'\\:]+:[^\s"'\\]+/g, `$1${MASK}`], // curl -u user:pass
  [/(--?(?:api-?key|token|password|passwd|secret|auth-token)[= ])[^\s"'\\]+/gi, `$1${MASK}`],
  [/\b([A-Za-z0-9_]*(?:API_?KEY|ACCESS_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|AUTHORIZATION)(?![A-Za-z])[A-Za-z0-9_]*)(\s*[=:]\s*)[^\s"'\\&;,]+/gi, `$1$2${MASK}`],
];

export class Redactor {
  /** secret env values, longest first so a value that contains another is masked whole */
  private readonly values: string[];

  constructor(env: NodeJS.ProcessEnv = process.env) {
    const found = new Set<string>();
    for (const [name, value] of Object.entries(env)) if (value && value.length >= 8 && SECRET_ENV_NAME.test(name)) found.add(value);
    this.values = [...found].sort((a, b) => b.length - a.length);
  }

  text(input: string): string {
    let out = input;
    for (const secret of this.values) if (out.includes(secret)) out = out.split(secret).join(MASK);
    for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
    return out;
  }

  /** Deep copy with every string redacted, secret-named string fields masked and long strings cut at `maxChars`. */
  value(input: unknown, maxChars = 2000, depth = 0): unknown {
    if (typeof input === 'string') {
      const cut = input.length > maxChars ? `${input.slice(0, maxChars)}…[+${input.length - maxChars} chars]` : input;
      return this.text(cut);
    }
    if (input === null || typeof input !== 'object') return input;
    if (depth > 6) return '[deep]';
    if (Array.isArray(input)) return input.slice(0, 50).map((item) => this.value(item, maxChars, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(input as Record<string, unknown>)) {
      out[key] = typeof item === 'string' && item !== '' && SECRET_FIELD.test(key) ? MASK : this.value(item, maxChars, depth + 1);
    }
    return out;
  }
}

/** Stateless variant (patterns and field names only), for the CLI and tests that have no environment to learn from. */
export const redactText = (input: string): string => new Redactor({}).text(input);
