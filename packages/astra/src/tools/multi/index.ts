// Phase 3 batch A: the multi-op tools (21-phase3-design.md). One provider, installed by phase2/builtin/batching.ts under `tools.multiOp`.
import type { ToolDefinition } from '../types.js';
import { createMultiEditTool } from './multiedit.js';
import { createReadManyTool } from './read-many.js';
import { createWriteFilesTool } from './write-files.js';

/** Fresh instances per registry: `read_many` holds the registry's own read tool. */
export const multiTools = (): ToolDefinition[] => [createMultiEditTool(), createReadManyTool(), createWriteFilesTool()];
