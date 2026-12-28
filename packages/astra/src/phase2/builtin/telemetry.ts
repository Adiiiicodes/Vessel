// `astra.step.telemetry` (09 section 3.2): after every finished step (kinds step, summary, child) emit one record and, with
// `telemetry.trace`, append it as a JSONL line (a superset of the eval TraceStep, see phase2/telemetry.ts). Title calls are
// are published by session/loop.ts `ensureTitle` through the same `publishRecord` (kind `title`). Installs nothing unless `telemetry.enabled`.
import { buildRecord, hashJson, nextRecordIndex, PrefixTracker, publishRecord, toolsHash } from '../telemetry.js';
import type { Installer } from './index.js';

export const install: Installer = (registry, features, log, phase2) => {
  if (!features.telemetry.enabled) return;
  const tracker = new PrefixTracker();
  registry.register('telemetry', {
    postStep(ctx, report) {
      const index = nextRecordIndex(phase2.telemetryCounters, ctx.sessionID); // 0-based like the eval fixtures
      const system = hashJson(report.request.system);
      const tools = toolsHash(report.request.tools);
      const seen = tracker.observe(`${ctx.sessionID}:${report.kind}`, system, tools, report.request.messages);
      const meta = report.kind === 'fork-worker' ? ctx.store?.getSession(ctx.sessionID)?.metadata : undefined;
      const record = buildRecord({
        index,
        sessionID: ctx.sessionID,
        agent: ctx.agent,
        model: `${ctx.model.providerID}/${ctx.model.modelID}`,
        report,
        ...(meta ? { worker: { unitIds: (meta['unitIds'] as string[] | undefined) ?? [], forkId: String(meta['forkId'] ?? '') } } : {}),
        prefix: { systemHash: system, toolsHash: tools, historyHash: seen.historyHash, messages: seen.messageHashes.length, firstDivergedSegment: seen.segment },
      });
      publishRecord(ctx, features, log, record);
    },
  });
};
