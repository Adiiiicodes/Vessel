// dead-form-audit.ts — did this build ship a form with nowhere for the data to go?
//
// The up-front data-intent question (questions/data-intent.ts) catches the case
// where the brief implies a capture surface. This catches the rest: the model
// decided, mid-build, that the page needed a "request a callback" block that
// nobody asked for and nothing anticipated. That decision is usually RIGHT — it
// is what a real site of that kind has — but the workspace it landed in has no
// persistence, so the form gets wired to a `console.log`, a `setTimeout`, or a
// success state that fires unconditionally. It looks finished and silently
// discards every enquiry.
//
// This runs host-side, after the build turn, against the code that actually
// exists. It is a static scan, so it is free and deterministic — no model call
// to find out whether a model made a mistake.
//
// DELIBERATELY CONSERVATIVE. A false positive spends an audit turn re-examining
// a form that is fine, so the scan only fires when BOTH halves are true: there
// IS a form, and there is NO persistence anywhere in the workspace. A project
// with a single declared table is left alone, even if one particular form is
// unwired — judging that correctly needs to follow the submit handler, and
// guessing wrong is worse than the audit prompt's own generic instruction.

/** What the scan found, in the shape the audit prompt needs. */
export interface DeadFormFinding {
  /** True when a form exists and the workspace has nowhere to persist to. */
  found: boolean;
  /** Files containing a form element, capped. Empty when `found` is false. */
  files: string[];
}

/** Cap: naming three files is enough to point the model at the problem. */
const MAX_FILES = 3;

const SEP = '@@FORM@@';

/**
 * One exec: the files containing a `<form`, and whether any Drizzle table is
 * declared anywhere. Both halves are needed — either alone means nothing.
 */
export function deadFormScanScript(workDir: string): string {
  const dir = JSON.stringify(workDir);
  return [
    `cd ${dir} 2>/dev/null || exit 0`,
    `echo "${SEP}forms"`,
    // `<form` and not `useForm`, so a react-hook-form import alone is not a hit.
    `grep -rl --include='*.tsx' --include='*.jsx' '<form' app src/app components src/components 2>/dev/null | head -20 || true`,
    `echo "${SEP}tables"`,
    `grep -rl --include='*.ts' 'pgTable(' lib src app 2>/dev/null | head -5 || true`,
    `echo "${SEP}actions"`,
    // A server action or route handler that writes is the other legitimate way
    // a form can be real, even before a table is visible to the grep above.
    `grep -rlE --include='*.ts' --include='*.tsx' "('use server'|\\"use server\\")" app src/app lib src/lib 2>/dev/null | head -5 || true`,
  ].join('\n');
}

function section(raw: string, name: string): string[] {
  const marker = `${SEP}${name}`;
  const start = raw.indexOf(marker);
  if (start < 0) return [];
  const from = start + marker.length;
  const next = raw.indexOf(SEP, from);
  return (next < 0 ? raw.slice(from) : raw.slice(from, next))
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

/** Interpret the scan output. Anything unreadable ⇒ no finding. */
export function parseDeadFormScan(raw: string): DeadFormFinding {
  if (!raw || !raw.includes(SEP)) return { found: false, files: [] };
  const forms = section(raw, 'forms');
  if (forms.length === 0) return { found: false, files: [] };
  // Either a declared table or a server action counts as "there is somewhere for
  // this to go" — the point is to catch a workspace with NEITHER.
  const hasPersistence = section(raw, 'tables').length > 0 || section(raw, 'actions').length > 0;
  if (hasPersistence) return { found: false, files: [] };
  return { found: true, files: forms.slice(0, MAX_FILES) };
}

/**
 * The block appended to the audit turn's prompt.
 *
 * It does NOT order a database to be built on the model's own initiative —
 * adding one unasked changes the shape of the project on a guess. The user has
 * already been asked directly (the host detects this, so it does not depend on
 * the model choosing to raise it), and their answer arrives in the same prompt
 * as a USER PREFERENCES line. This block's job is to make sure the model acts on
 * that answer, and above all that it stops pretending.
 */
export function renderDeadFormAudit(finding: DeadFormFinding): string {
  if (!finding.found) return '';
  return (
    '\n\n--- A form with nowhere to send anything ---\n' +
    `You built a form (${finding.files.join(', ')}) and this workspace has no database ` +
    'table and no server action — so whatever a visitor types is discarded the moment ' +
    'they press submit.\n' +
    'The user has been asked what should happen to submissions. Look for their answer in ' +
    'the USER PREFERENCES block above and follow it:\n' +
    '- If they chose to STORE submissions: add the table to the Drizzle schema and write ' +
    'through a server action, validated server-side, and only report success once the ' +
    'insert has actually committed.\n' +
    '- If they chose NOT to store them: leave the form working visually, and make the ' +
    'submit path honest — no fake `fetch`, no `setTimeout` standing in for a save, no ' +
    'success message for something that was never stored. Put the real contact details ' +
    '(email, phone) beside the form so a visitor still has a way through.\n' +
    '- If no answer is present, treat it as the second case. Never invent a backend to ' +
    'look finished: a form that silently discards enquiries is the worst outcome here, ' +
    'because nobody finds out until a real customer is lost.\n'
  );
}

/** Scan + render in one call. Returns '' when there is nothing to say. */
export async function collectDeadFormAudit(
  exec: (cmd: string) => Promise<string>,
  workDir: string,
): Promise<string> {
  try {
    return renderDeadFormAudit(parseDeadFormScan(await exec(deadFormScanScript(workDir))));
  } catch {
    return '';
  }
}
