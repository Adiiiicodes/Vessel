// Join and FULL-CONTEXT MERGE (owner decision, docs/astra-rebuild/24): after the workers finish, one block per worker is appended to the parent's
// history, in plan order: its assignment, the final content of every file it owned, its probe results and a short summary. The parent then sees all
// generated code without re-reading files. Everything here is a pure function of the plan, the worker sessions and the files on disk, so a retried
// join produces identical bytes, and the block is appended (never inserted), so the parent's cached prefix survives.
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { MessageWithParts, SessionInfo, Store } from '../store/index.js';
import { STUB_MARKER } from '../workplan/stubs.js';
import { listFiles, normPath } from '../workplan/files.js';
import type { Probe, Unit, WorkPlan } from '../workplan/schema.js';
import { ownedBy } from '../workplan/validate.js';

export const MAX_FILE_CHARS = 60_000;
export const MAX_SUMMARY_CHARS = 800;

export type Outcome = 'ok' | 'partial' | 'failed';

export interface WorkerState {
  outcome: Outcome;
  reason?: string;
  steps: number;
  costUsd: number;
  outputTokens: number;
  summary: string;
  assignment: string;
}

const textOf = (m: MessageWithParts): string => {
  for (let i = m.parts.length - 1; i >= 0; i--) {
    const p = m.parts[i];
    if (p?.type === 'text' && p.text.trim() !== '' && p.synthetic !== true) return p.text;
  }
  return '';
};

/** A worker's result read only from its stored session (so run and a host-driven join agree). */
export function workerState(store: Pick<Store, 'listMessages'>, child: SessionInfo): WorkerState {
  const assignmentID = String(child.metadata?.['assignmentMessageID'] ?? '');
  const messages = store.listMessages(child.id);
  const assignment = messages.find((m) => m.info.id === assignmentID);
  const mine = messages.filter((m) => m.info.id > assignmentID);
  const assistants = mine.filter((m) => m.info.role === 'assistant');
  let steps = 0;
  let costUsd = 0;
  let outputTokens = 0;
  for (const m of assistants) {
    for (const p of m.parts) {
      if (p.type !== 'step-finish') continue;
      steps++;
      costUsd += p.cost;
      outputTokens += p.tokens.output + p.tokens.reasoning;
    }
  }
  const last = assistants[assistants.length - 1];
  const endReason = typeof child.metadata?.['endReason'] === 'string' ? child.metadata['endReason'] : undefined;
  let outcome: Outcome = 'ok';
  let reason: string | undefined;
  if (endReason) {
    outcome = 'partial';
    reason = endReason;
  } else if (!last) {
    outcome = 'failed';
    reason = 'the worker never ran';
  } else if (last.info.role === 'assistant' && last.info.error) {
    outcome = 'failed';
    reason = `${last.info.error.name}: ${String((last.info.error.data as { message?: string }).message ?? '').slice(0, 200)}`;
  }
  const summary = last ? textOf(last).slice(0, MAX_SUMMARY_CHARS) : '';
  const assignmentText = assignment ? textOf(assignment) : '';
  return { outcome, ...(reason === undefined ? {} : { reason }), steps, costUsd, outputTokens, summary, assignment: assignmentText };
}

/** Concrete files of a worker's units now on disk: owned entries in plan order (globs expanded sorted), then its helper folder. */
export function ownedFiles(units: readonly Unit[], directory: string, all: readonly string[] = listFiles(directory)): string[] {
  const out: string[] = [];
  const add = (f: string): void => {
    if (!out.includes(f) && !f.startsWith('.astra-work/')) out.push(f);
  };
  for (const unit of units) {
    for (const own of unit.owns) {
      if (/[*?]/.test(own)) all.filter((f) => ownedBy(f, [own])).forEach(add);
      else if (all.includes(normPath(own))) add(normPath(own));
    }
    all.filter((f) => ownedBy(f, [`components/units/${unit.id}/**`])).forEach(add);
  }
  return out;
}

export interface ProbeResult {
  ok: boolean;
  deferred?: boolean;
  line: string;
}

const label = (p: Probe): string =>
  p.kind === 'file' ? `file ${p.path}` : p.kind === 'export' ? `export ${p.symbol} in ${p.file}` : p.kind === 'text' ? `text in ${p.file}` : p.kind === 'route' ? `route ${p.path}` : `no-stub ${p.file}`;

export function evalProbe(probe: Probe, directory: string): ProbeResult {
  const name = label(probe);
  if (probe.kind === 'route') return { ok: true, deferred: true, line: `- deferred ${name} (checked by the host's preview gate)` };
  const rel = normPath(probe.kind === 'file' ? probe.path : probe.file);
  const file = path.join(directory, rel);
  const fail = (why: string): ProbeResult => ({ ok: false, line: `- FAILED ${name}: ${why}` });
  if (!existsSync(file)) return fail('the file does not exist');
  if (probe.kind === 'file') {
    const size = statSync(file).size;
    return probe.minBytes !== undefined && size < probe.minBytes ? fail(`${size} bytes, expected at least ${probe.minBytes}`) : { ok: true, line: `- ok ${name}` };
  }
  const source = readFileSync(file, 'utf8');
  if (probe.kind === 'no-stub') return source.includes(STUB_MARKER) ? fail('it is still a stub') : { ok: true, line: `- ok ${name}` };
  if (probe.kind === 'text') return source.includes(probe.includes) ? { ok: true, line: `- ok ${name}` } : fail(`missing ${JSON.stringify(probe.includes)}`);
  const sym = probe.symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const declared = probe.symbol === 'default' ? /\bexport\s+default\b/ : new RegExp(`\\bexport\\s+(?:async\\s+)?(?:function\\*?|const|let|var|class|type|interface|enum)\\s+${sym}\\b|\\bexport\\s*\\{[^}]*\\b${sym}\\b[^}]*\\}`);
  return declared.test(source) ? { ok: true, line: `- ok ${name}` } : fail('not exported');
}

export interface WorkerBlockInput {
  units: readonly Unit[];
  state: WorkerState;
}

const escapeClose = (text: string): string => text.replace(/<\/file>/g, '<\\/file>');

/** One worker's block. No ids, times, costs or step counts: only content, so the bytes are a function of the work itself. */
export function workerBlock(input: WorkerBlockInput, directory: string, all: readonly string[]): string {
  const { units, state } = input;
  const lines: string[] = [`<astra_worker_result unit="${units.map((u) => u.id).join(',')}" outcome="${state.outcome}"${state.reason ? ` reason=${JSON.stringify(state.reason)}` : ''}>`, 'Assignment:', state.assignment, '', 'Files (final content):'];
  for (const rel of ownedFiles(units, directory, all)) {
    const content = readFileSync(path.join(directory, rel), 'utf8');
    const cut = content.length > MAX_FILE_CHARS;
    lines.push(`<file path="${rel}" bytes="${Buffer.byteLength(content)}"${cut ? ' truncated="true"' : ''}>`, escapeClose(cut ? content.slice(0, MAX_FILE_CHARS) : content), '</file>');
  }
  lines.push('', 'Probes:');
  const probes = units.flatMap((u) => u.probes.map((p) => evalProbe(p, directory)));
  lines.push(...(probes.length > 0 ? probes.map((p) => p.line) : ['- none declared']));
  lines.push('', 'Summary:', state.summary || '(the worker wrote no final message)', '</astra_worker_result>');
  return lines.join('\n');
}

export const MERGE_HEADER =
  'The workers have finished. Below, in plan order, is what each wrote: the assignment, the final content of every file it owned, the probe results and its closing summary. You do not need to re-read these files. Now do the integration: check that the parts fit together (imports, navigation links, shared components used consistently), fix what does not, and finish the verification.';

export interface Violation {
  path: string;
  change: string;
  units: string[];
}

export function auditBlock(violations: readonly Violation[]): string | undefined {
  if (violations.length === 0) return undefined;
  return ['<astra_fork_audit>', 'These files were changed outside every worker\'s ownership and have been restored to their state before the workers started:', ...violations.map((v) => `- ${v.path} (${v.change}${v.units.length ? `, touched by ${v.units.join(', ')}` : ''})`), '</astra_fork_audit>'].join('\n');
}

/** All parts of the merge message, in order: header, one block per worker (plan order), the audit note when there is one. */
export function mergeParts(plan: WorkPlan, workers: readonly { unitIds: readonly string[]; state: WorkerState }[], violations: readonly Violation[], directory: string): string[] {
  const all = listFiles(directory);
  const order = new Map(plan.units.map((u, i) => [u.id, i]));
  const byId = new Map(plan.units.map((u) => [u.id, u]));
  const sorted = [...workers].sort((a, b) => (order.get(a.unitIds[0] as string) ?? 0) - (order.get(b.unitIds[0] as string) ?? 0));
  const parts = [MERGE_HEADER];
  for (const w of sorted) parts.push(workerBlock({ units: w.unitIds.map((id) => byId.get(id) as Unit), state: w.state }, directory, all));
  const audit = auditBlock(violations);
  if (audit) parts.push(audit);
  return parts;
}
