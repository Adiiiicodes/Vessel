// B1-B (compaction fork, flag `compaction.fork`): nothing to register. The fork needs the processor call it wraps, so its
// pieces live next to that call: the request is `context/fork.ts` (built in `session/summary-request.ts` from the stash
// `phase2.stash`), the retry / cold fallback / `astra_fork_skipped` / `astra_fork_fallback` events are in `context/compaction.ts`
// (`process`), and the processor drops tool calls in a fork (`discardToolCalls`). `preCompaction` already sees `plan.fork`.
import type { Installer } from './index.js';

export const install: Installer = () => undefined;
