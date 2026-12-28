// sealed config loader incl. {env:}/{file:} substitution.
export {
  DEFAULT_DB_PATH,
  ENV_NAMES,
  globalConfigDir,
  readEnv,
  resolveDbPath,
  type AstraEnv,
} from './env.js';
export { ConfigStore, mergeDeep } from './load.js';
export { validateConfig } from './schema.js';
export { ConfigInvalidError, parseJsonc, substitute } from './text.js';
export type * from './types.js';
