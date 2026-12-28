# Controller integration recipe (Phase-4 wiring)

> Superseded 2026-12-28: this is the original recipe for wiring the opencode harness into core-services, kept as a
> record. The agent is now `packages/astra`; its store is `ASTRA_DB=/app/.astra-engine/astra.db`, its env names are
> `ASTRA_*`, and the pipeline it describes was split into `services/run`. See `docs/plans/2026-12-28-harness-swap.md`.

Exact seam edits to make `core-services` drive Astra instead of Anton/Dax. All line
refs are approximate — re-grep. Cross-ref `Astra plan/SEAMS.md`.

## 1. Expose the opencode port on the container
- `engine-http.client.ts` `ENGINE_PORTS` → add the Astra port (config `astra.opencodePort`, default 8000). Astra replaces Anton's :8000 slot.
- `container.service.ts` `getEngineEndpoints()` (~465) — its `ports` shape currently `{anton,dax,ic}`. Add `opencode` (or return `astra: <port>`). LOCAL DEV path returns the docker-published host port; PROD returns the fixed in-container port on the bridge IP.

## 2. Safety gate — PRE-CLAIM, fail-closed (generation.routes.ts)
At the top of `POST /generate/plan/stream` (before `runGenerationInWarmContainer`, before claiming a container), replace/precede the IC classify call:
```ts
import { evaluatePromptSafety } from '../../controller/index.js';
const safety = await evaluatePromptSafety(prompt, {
  // optional: classifier using openrouter.client + config.astra.safetyClassifierModel
});
if (safety.block) {
  return reply.status(403).send({ error: { code: 'BLOCKED_BY_SAFETY', message: 'This prompt was blocked by the safety gate.', details: { reason: safety.reason, categories: safety.categories } } });
}
```
This mirrors the existing `BLOCKED_BY_IC` 403 (generation.routes.ts:1523). It runs before any container is claimed, so a BLOCK never burns a slot.

## 3. Drive Astra (pipeline.service.ts)
- **Collapse routing** (~771-817): drop the IC `spec.classify` branch + `enginesForBuildTarget`. Choose the Astra profile from the explicit platform: `const platform = spec.platform ?? (project.platform) ?? 'web'`.
- **Replace the engine drive** at the `runOneEngineHttp` / `runEngineOverHttp` call site (~955/1592) with:
```ts
import { runAstraOverHttp } from '../controller/index.js';
const endpoints = await this.container.getEngineEndpoints(prep.containerId);
const res = await runAstraOverHttp({
  host: endpoints.host,
  port: endpoints.ports.opencode,        // (added in step 1)
  platform,
  projectId, generationId, userId,
  prompt,
  directory: outputDirFor(platform),     // '/app'
  resumeSessionId: (await this.projects.getAstraSession(projectId))?.astraSessionId ?? undefined,
  onSessionId: (sid) => { void this.projects.setAstraSession(projectId, sid, platform); },
  onChunk: (t) => spec.onChunk?.('astra', t),
  onEvent: (name, data) => spec.onEvent?.('astra', name, data),   // already mapped to browser vocab by event-map
  abortSignal: spec.abortSignal,
  maxSpendUsd: this.config.astra.maxSpendUsd,
  noProgressMs: this.config.astra.noProgressMs,
  maxWallclockMs: this.config.astra.maxWallclockMs,
  log,
});
// map AstraRunResult.outcome → the pipeline's success/failed/cancelled handling.
// On res.connectFailed → same fallback the old code used for connectFailed.
```
- **Spend kill → SIGKILL:** the watchdog aborts the session cooperatively; keep the existing container SIGKILL-on-grace path for a wedged run (res.timedOut/res.spendCapped).

## 4. Persist the session DB in the volume (volume.service.ts)
- The opencode DB is at `OPENCODE_DB=/app/.opencode/opencode.db` (injected). It lives UNDER `/app`, so `dehydrateWorkspace` already captures it — **do NOT add `.opencode` to the exclude list** (~413-419). Hydrate restores it → resume works across container recycle. (`projects.astra_session_id` is the durable pointer.)

## 5. Secret scan — pre-push (github push path)
Immediately before `git push`, read the repo's text files and:
```ts
import { scanForSecrets } from '../controller/index.js';
const result = scanForSecrets(files);            // files: {path, content}[]
if (result.blocked) throw new Error('secret scan blocked push: ' + result.findings.map(f => `${f.path}:${f.line} ${f.patternName}`).join(', '));
```

## 6. Event names
`event-map.ts` already emits the Anton browser vocabulary (`agent_progress`, `tool_call`, `file_write`, `cost_update`, `log`, `agent_error`), so `forwardEngineEvent` forwards them verbatim — **no frontend rewrite** for the core feed. Phase 7 only swaps the `/Wrote \d+ bytes/` code-panel trigger for the structured `file_write` path.
