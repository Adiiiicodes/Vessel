// Shapes later waves read from the resolved config. Normalised: permission string form is expanded to
// `{ "*": action }`, agents always carry `options` and `permission`. Key ORDER of every permission object is
// the evaluation order (last match wins) and must be preserved by consumers.

export type PermissionAction = 'allow' | 'deny' | 'ask';
export type PermissionRuleConfig = PermissionAction | Record<string, PermissionAction>;
export type PermissionConfig = Record<string, PermissionRuleConfig>;

export interface ModelConfig {
  id?: string;
  name?: string;
  reasoning?: boolean;
  temperature?: boolean;
  tool_call?: boolean;
  cost?: { input: number; output: number; cache_read?: number; cache_write?: number };
  limit?: { context: number; input?: number; output: number };
  options?: Record<string, unknown>;
  headers?: Record<string, string>;
  variants?: Record<string, Record<string, unknown>>;
  provider?: { npm?: string; api?: string };
  [key: string]: unknown;
}

export interface ProviderConfig {
  api?: string;
  name?: string;
  env?: string[];
  id?: string;
  npm?: string;
  options?: Record<string, unknown>;
  models?: Record<string, ModelConfig>;
  [key: string]: unknown;
}

export interface AgentConfig {
  model?: string;
  variant?: string;
  temperature?: number;
  top_p?: number;
  prompt?: string;
  disable?: boolean;
  description?: string;
  mode?: 'subagent' | 'primary' | 'all';
  hidden?: boolean;
  steps?: number;
  options: Record<string, unknown>;
  permission: PermissionConfig;
  [key: string]: unknown;
}

export interface CompactionConfig {
  auto?: boolean;
  prune?: boolean;
  tail_turns?: number;
  preserve_recent_tokens?: number;
  reserved?: number;
}

export interface ResolvedConfig {
  $schema?: string;
  model?: string;
  small_model?: string;
  default_agent?: string;
  subagent_depth?: number;
  username: string;
  autoupdate?: boolean | 'notify';
  instructions?: string[];
  skills?: { paths?: string[]; urls?: string[] };
  disabled_providers?: string[];
  enabled_providers?: string[];
  provider?: Record<string, ProviderConfig>;
  agent: Record<string, AgentConfig>;
  permission?: PermissionConfig;
  compaction?: CompactionConfig;
  tool_output?: { max_lines?: number; max_bytes?: number };
  [key: string]: unknown;
}
