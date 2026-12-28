// The ONE user message appended to a worker's copy of the parent history (docs/astra-rebuild/24 5.3). Deterministic text: same plan and
// units give the same bytes, and the merge block quotes it back verbatim.
import type { Unit, WorkPlan } from '../workplan/schema.js';

export function assignmentText(plan: WorkPlan, units: readonly Unit[]): string {
  const ids = units.map((u) => u.id);
  const lines: string[] = [
    `UNIT ${ids.join(', ')}`,
    'You are now a worker forked from the build session. The plan, the foundation and every decision so far are in the conversation above. Write ONLY the units below; other workers write the other units at the same time.',
    '',
  ];
  units.forEach((u, i) => {
    lines.push(`${i + 1}. ${u.id}: ${u.title} (${u.kind}${u.route ? `, route ${u.route}` : ''})`);
    lines.push(`   Brief: ${u.brief}`);
    lines.push(`   You own: ${u.owns.join(', ')}`);
    for (const p of u.probes) lines.push(`   Must hold: ${p.kind} ${'path' in p ? p.path : 'file' in p ? p.file : ''}${'symbol' in p ? ` ${p.symbol}` : ''}${'includes' in p ? ` contains ${JSON.stringify(p.includes)}` : ''}`.trimEnd());
  });
  lines.push(
    '',
    'Rules:',
    `- Your files already exist as stubs (first line "// astra:stub unit=<id>"). Replace each stub completely; a file that still has the marker counts as not done.`,
    '- Write only the files you own, plus helpers under components/units/<unit-id>/. Writes anywhere else are refused or reverted.',
    '- Do not change foundation files and do not create shared components or design tokens. Use only what the foundation exports; if you need a foundation change, do not make it, record it under FOUNDATION REQUESTS in your report.',
    '- Do not install packages, build, or start a dev server. You may run `tsc --noEmit` and fix errors in your own files.',
    `- Plan lane: ${plan.lane}. Design direction: ${plan.design.direction}.`,
    '- Finish with a block that starts with "WORKER REPORT:" listing, per file, one line on what it does, then FOUNDATION REQUESTS and KNOWN GAPS (write "none" when empty).',
  );
  return lines.join('\n');
}
