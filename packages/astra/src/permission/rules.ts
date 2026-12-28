import os from 'node:os';
import { wildcardMatch } from './wildcard.js';

export type PermissionAction = 'ask' | 'allow' | 'deny';

export interface PermissionRule {
  permission: string;
  pattern: string;
  action: PermissionAction;
}

export type PermissionRuleset = PermissionRule[];

/** The config form: `edit: "allow"` or `edit: { "*.env": "ask", "*": "allow" }`. Key order is significant. */
export type PermissionConfigRule = PermissionAction | Record<string, PermissionAction>;
export type PermissionConfig = Record<string, PermissionConfigRule>;

/**
 * The action of the LAST rule (across all rulesets, in order) whose permission and pattern both match.
 * No match means `ask`.
 */
export function evaluate(permission: string, pattern: string, ...rulesets: PermissionRuleset[]): PermissionRule {
  const flat = rulesets.flat();
  for (let i = flat.length - 1; i >= 0; i--) {
    const rule = flat[i];
    if (rule && wildcardMatch(permission, rule.permission) && wildcardMatch(pattern, rule.pattern)) return rule;
  }
  return { action: 'ask', permission, pattern: '*' };
}

function expandHome(pattern: string): string {
  if (pattern.startsWith('~/')) return os.homedir() + pattern.slice(1);
  if (pattern === '~') return os.homedir();
  if (pattern.startsWith('$HOME/')) return os.homedir() + pattern.slice(5);
  if (pattern.startsWith('$HOME')) return os.homedir() + pattern.slice(5);
  return pattern;
}

/** Config -> flat rules, preserving key order (later keys win). Patterns get `~` / `$HOME` expanded. */
export function fromConfig(permission: PermissionConfig | PermissionAction): PermissionRuleset {
  // `permission: "allow"` is shorthand for `{ "*": "allow" }`.
  const config: PermissionConfig = typeof permission === 'string' ? { '*': permission } : permission;
  const rules: PermissionRuleset = [];
  for (const [key, value] of Object.entries(config)) {
    if (typeof value === 'string') {
      rules.push({ permission: key, action: value, pattern: '*' });
      continue;
    }
    for (const [pattern, action] of Object.entries(value)) {
      rules.push({ permission: key, pattern: expandHome(pattern), action });
    }
  }
  return rules;
}

export function merge(...rulesets: PermissionRuleset[]): PermissionRuleset {
  return rulesets.flat();
}

const EDIT_TOOLS = ['edit', 'write', 'apply_patch', 'multiedit', 'write_files'];
const READ_TOOLS = ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource', 'read_many'];

/**
 * Tools the model must not see. A tool is hidden only when the LAST rule matching its permission key has pattern
 * `*` and action `deny` (edit/write/apply_patch share the `edit` key). A deny with a narrower pattern never hides it.
 */
export function disabledTools(tools: string[], ruleset: PermissionRuleset): Set<string> {
  return new Set(
    tools.filter((tool) => {
      const permission = EDIT_TOOLS.includes(tool) ? 'edit' : READ_TOOLS.includes(tool) ? 'read' : tool;
      let last: PermissionRule | undefined;
      for (let i = ruleset.length - 1; i >= 0; i--) {
        const rule = ruleset[i];
        if (rule && wildcardMatch(permission, rule.permission)) {
          last = rule;
          break;
        }
      }
      return last?.pattern === '*' && last.action === 'deny';
    }),
  );
}

export function visibleTools<T>(tools: Record<string, T>, ruleset: PermissionRuleset): Record<string, T> {
  const hidden = disabledTools(Object.keys(tools), ruleset);
  return Object.fromEntries(Object.entries(tools).filter(([name]) => !hidden.has(name)));
}
