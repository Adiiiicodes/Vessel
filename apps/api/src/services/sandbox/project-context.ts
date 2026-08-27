// project-context.ts — the workspace PRIMER handed to a refinement turn that
// could not continue the build's opencode session.
//
// WHY. A refinement used to start completely blind: a fresh session, against a
// workspace it had no memory of, with a one-line edit request. The only way for
// the model to find out what it was editing was to go and look — list the tree,
// open a dozen files, often spawn an @explore subagent — before it could change
// a single line. Measured on the equivalent build→audit seam that is ~3.8x the
// uncached input tokens and roughly $0.06 of pure re-discovery, paid again on
// every single refinement of every project.
//
// Session reuse (session-reuse.ts) removes that cost when the session is still
// live. This module covers the case where it is not: a deterministic, host-built
// digest of what is actually in /app, computed with ONE container exec and no
// model call at all. It is not a summary of the code — it is an index: what
// exists, where, and what it is called. That is precisely the knowledge the
// re-discovery pass was buying, and it costs us nothing per token of model time.
//
// Design rules:
//   • DETERMINISTIC. No LLM anywhere in this path. A primer that costs a model
//     call to build has not saved anything.
//   • BOUNDED. Every section is capped and the whole digest is truncated to
//     PRIMER_MAX_CHARS. A 400-file workspace must not blow the context window
//     open — the thing we are protecting.
//   • HONEST. Sections that come back empty are omitted rather than asserted as
//     empty. A primer that claims "no database" on a failed grep would actively
//     mislead the model into rebuilding one.
//   • BEST-EFFORT. Any failure returns null and the caller simply omits the
//     primer, which is the pre-existing behaviour.

import type { FastifyBaseLogger } from 'fastify';

/** Hard ceiling on the rendered primer. ~4k tokens at the repo's chars/4 rule. */
export const PRIMER_MAX_CHARS = 16_000;

/** Per-section caps — a runaway section must not crowd out the others. */
const MAX_ROUTES = 60;
const MAX_COMPONENTS = 80;
const MAX_TABLES = 40;
const MAX_DEPS = 60;

/** Field separator emitted by the digest script. Chosen not to occur in paths. */
const SEP = '@@ASTRA@@';

export interface ProjectContextInput {
  /** Absolute workspace root inside the container (`/app`, or `/app/web`). */
  workDir: string;
  /**
   * Runs a shell command in the container and returns its stdout. The script is
   * built so every stage swallows its own failure, so stdout — not an exit code
   * — is the signal: partial output is still useful output.
   */
  exec: (shellCommand: string) => Promise<string>;
  log?: FastifyBaseLogger | undefined;
}

export interface ProjectContextDigest {
  routes: string[];
  components: string[];
  tables: string[];
  deps: string[];
  motionLevel: string | null;
  brief: string | null;
}

/**
 * ONE shell command that emits every section, each behind a marker line. Run as
 * a single exec because a container round-trip costs far more than the greps do.
 *
 * `2>/dev/null || true` on every stage: a workspace legitimately may have no
 * `app/`, no schema, no brief. A missing section is data, not an error, and one
 * failing stage must never abort the rest.
 */
function digestScript(workDir: string): string {
  const cd = `cd ${JSON.stringify(workDir)} 2>/dev/null || exit 0`;
  return [
    cd,
    // Routes: every App Router page/route file, path-relative.
    `echo "${SEP}routes"`,
    `find app src/app -type f \\( -name 'page.tsx' -o -name 'page.jsx' -o -name 'route.ts' -o -name 'layout.tsx' \\) 2>/dev/null | head -${MAX_ROUTES} || true`,
    // Components: file + the symbols it exports, so the model can reuse rather
    // than re-create. Name only — never file bodies.
    `echo "${SEP}components"`,
    `grep -rEho --include='*.tsx' --include='*.ts' ` +
      `'^export (default )?(async )?function [A-Za-z0-9_]+|^export const [A-Za-z0-9_]+' ` +
      `components src/components app src/app lib src/lib 2>/dev/null | ` +
      `sed -E 's/^export (default )?(async )?function /fn /; s/^export const /const /' | ` +
      `sort -u | head -${MAX_COMPONENTS} || true`,
    // Database tables actually declared (Drizzle). Absence here is the signal
    // that a form has nowhere to persist to.
    `echo "${SEP}tables"`,
    // Matched by "anything that is not a name character" rather than by listing
    // both quote styles: a bracket set containing both `'` and `"` cannot be
    // written in a shell string without escaping that survives neither cleanly.
    // This accepts `pgTable('x'` and `pgTable("x"` alike.
    `grep -rEho --include='*.ts' 'pgTable\\([^A-Za-z0-9_]*[A-Za-z0-9_]+' lib src app 2>/dev/null | ` +
      `sed -E 's/.*pgTable\\([^A-Za-z0-9_]*//' | sort -u | head -${MAX_TABLES} || true`,
    // Installed dependencies — the sandbox is offline, so this is the complete
    // and final set of libraries available. Stops the model reaching for one it
    // cannot install.
    `echo "${SEP}deps"`,
    `node -e "try{const p=require('./package.json');console.log(Object.keys(p.dependencies||{}).join('\\n'))}catch(e){}" 2>/dev/null | head -${MAX_DEPS} || true`,
    // Motion tier marker written at generation time.
    `echo "${SEP}motion"`,
    `cat .vessel-motion 2>/dev/null || true`,
    // The durable brief (brief-expander output), if one was persisted.
    `echo "${SEP}brief"`,
    `head -c 4000 .vessel/brief.md 2>/dev/null || true`,
  ].join('\n');
}

function section(raw: string, name: string): string[] {
  const marker = `${SEP}${name}`;
  const start = raw.indexOf(marker);
  if (start < 0) return [];
  const from = start + marker.length;
  const nextSep = raw.indexOf(SEP, from);
  const body = nextSep < 0 ? raw.slice(from) : raw.slice(from, nextSep);
  return body
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

/** Turn an App Router file path into the URL it serves. */
function routeFromFile(file: string): string | null {
  const m = /^(?:src\/)?app\/(.*)\/?(page|route|layout)\.[jt]sx?$/.exec(file);
  if (!m) return null;
  const kind = m[2];
  if (kind === 'layout') return null;
  const segments = (m[1] ?? '')
    .split('/')
    .filter((s) => s.length > 0 && !(s.startsWith('(') && s.endsWith(')')));
  const path = `/${segments.join('/')}`;
  return kind === 'route' ? `${path} (API)` : path;
}

/** Collect the raw digest from the container. Null on any failure. */
export async function collectProjectContext(
  input: ProjectContextInput,
): Promise<ProjectContextDigest | null> {
  try {
    const raw = await input.exec(digestScript(input.workDir));
    if (!raw || !raw.includes(SEP)) return null;
    const briefLines = section(raw, 'brief');
    const motion = section(raw, 'motion')[0];
    return {
      routes: section(raw, 'routes')
        .map(routeFromFile)
        .filter((r): r is string => r !== null)
        .filter((r, i, a) => a.indexOf(r) === i),
      components: section(raw, 'components'),
      tables: section(raw, 'tables'),
      deps: section(raw, 'deps'),
      motionLevel: motion && motion.length > 0 ? motion : null,
      brief: briefLines.length > 0 ? briefLines.join('\n') : null,
    };
  } catch (err) {
    input.log?.warn?.({ err }, 'project_context_collect_failed');
    return null;
  }
}

/**
 * Render the digest as the prompt block a cold refinement turn receives.
 *
 * Returns '' when there is nothing worth saying — an empty primer is worse than
 * none, because a heading with no content reads to the model as an assertion
 * that the project genuinely has no routes and no components.
 */
export function renderProjectContext(digest: ProjectContextDigest): string {
  const has =
    digest.routes.length > 0 ||
    digest.components.length > 0 ||
    digest.tables.length > 0 ||
    digest.deps.length > 0 ||
    digest.brief !== null;
  if (!has) return '';

  const lines: string[] = [];
  lines.push('\n\n--- THIS WORKSPACE (you built it; this is the index, not a request) ---');
  lines.push(
    'You are editing an app that already exists and already works. The map below is ' +
      'accurate as of right now. Use it instead of exploring: do NOT list the tree, do ' +
      'NOT open files to find out what is here, and do NOT spawn a subagent to survey ' +
      'the project. Open ONLY the specific files your change actually touches.',
  );

  if (digest.brief) {
    lines.push('\n## What this product is');
    lines.push(digest.brief);
  }
  if (digest.routes.length > 0) {
    lines.push('\n## Pages and API routes');
    lines.push(digest.routes.map((r) => `- ${r}`).join('\n'));
  }
  if (digest.components.length > 0) {
    lines.push('\n## Existing exports (reuse these — do not build a second one)');
    lines.push(digest.components.join(', '));
  }
  if (digest.tables.length > 0) {
    lines.push('\n## Database tables');
    lines.push(digest.tables.map((t) => `- ${t}`).join('\n'));
  } else {
    // Stated explicitly ONLY because its absence changes behaviour: a form with
    // no table behind it is the single most common "it looks done but does
    // nothing" defect, and the model needs to know before it writes one.
    lines.push('\n## Database');
    lines.push(
      'No database tables are declared in this workspace. If the change you are about ' +
        'to make needs to STORE data, say so in your reply rather than silently wiring a ' +
        'form to nothing.',
    );
  }
  if (digest.deps.length > 0) {
    lines.push('\n## Installed libraries (the sandbox is offline — this list is final)');
    lines.push(digest.deps.join(', '));
  }
  if (digest.motionLevel) {
    lines.push(`\n## Motion tier: ${digest.motionLevel}`);
  }

  const out = lines.join('\n');
  return out.length > PRIMER_MAX_CHARS ? `${out.slice(0, PRIMER_MAX_CHARS)}\n… (index truncated)` : out;
}

/** Collect + render in one call. Returns '' when unavailable. */
export async function buildProjectContextPrimer(input: ProjectContextInput): Promise<string> {
  const digest = await collectProjectContext(input);
  if (!digest) return '';
  return renderProjectContext(digest);
}
