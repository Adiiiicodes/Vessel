// request-anchor.ts — restate what the user ASKED at the top of every mid-turn
// re-prompt, so a continuation never has to reconstruct it.
//
// THE INCIDENT (generation fc25220c, an earlier version). A build was cut off by the
// output cap inside one large `write`. A truncation is exactly when the harness
// auto-compacts, and the model's own summary described the workspace by what
// was ON DISK — the starter's demo page — rather than by what it had been asked
// for. The continuation prompt said only "carry on", so the model resolved the
// contradiction the one way its context allowed and rebranded the user's app to
// the template's. The run finished clean and billed.
//
// A compaction summary is lossy by design, so the request is not asked of the
// summary: it rides in the prompt of every turn that can still write files.

/** An ANCHOR for a model that has already seen the request, not a second copy of it. */
export const MAX_ANCHOR_REQUEST_CHARS = 1_500;

const OMITTED_MIDDLE = '\n… [middle omitted] …\n';

/**
 * Head AND tail. Late constraints ("…and don't touch the auth flow") arrive at
 * the end of a message, and a thread turn's rendered prompt carries the user's
 * words last, after the context blocks — a prefix-only clip drops both.
 */
function compact(request: string): string {
  if (request.length <= MAX_ANCHOR_REQUEST_CHARS) return request;
  const available = MAX_ANCHOR_REQUEST_CHARS - OMITTED_MIDDLE.length;
  const head = Math.ceil(available / 2);
  return request.slice(0, head) + OMITTED_MIDDLE + request.slice(-(available - head));
}

/**
 * The request block, or '' when there is nothing to anchor to. Ends in a blank
 * line so a call site prepends it with plain concatenation.
 */
export function renderRequestAnchor(request: string | null | undefined): string {
  const trimmed = (request ?? '').trim();
  if (!trimmed) return '';
  return (
    'WHAT YOU WERE ASKED THIS TURN (the source of truth — never re-derive it from ' +
    'files on disk or from a summary of this conversation):\n' +
    `${compact(trimmed)}\n\n`
  );
}
