/**
 * The Search view: project-wide text search, grouped by file.
 *
 * WHAT REPLACED THE PLACEHOLDER. The `case 'search'` branch of the side bar
 * said, truthfully, that "workspace search needs a server-side grep over the
 * container's filesystem, and the socket contract has no event for one yet".
 * T091 added the event; this is what asks for it.
 *
 * GROUPED BY FILE, NOT A FLAT LIST. Three matches in one file is one heading
 * and three lines, because the question a search answers is usually "which
 * files" before it is "which lines" — a flat list makes the reader do the
 * grouping in their head, and repeats a 60-character path three times to do it.
 *
 * THE OPTIONS ARE COLLAPSED BY DEFAULT. Case and regex are two small toggles on
 * the query row, because they are what a user reaches for mid-search; the two
 * glob fields are behind a disclosure, because they are what a user sets once
 * and then forgets is set. A permanently visible glob field that quietly filters
 * every subsequent search is how a search box starts lying.
 */

'use client';

import { useCallback, useEffect, useState } from 'react';

import { CaseSensitive, ChevronRight, Regex, type LucideIcon } from 'lucide-react';

import { useFileLocks } from '@/hooks/use-file-locks';
import { useRenderCount } from '@/hooks/use-render-count';
import { cn } from '@/lib/utils';
import { useWorkspaceStore } from '@/stores/workspace';

import { SEARCH_DEBOUNCE_MS, useSearch, type SearchOptions } from '@/hooks/use-search';

/**
 * Put the caret on a match after opening its file.
 *
 * WHY THIS POLLS. Opening a file is asynchronous in a way this component cannot
 * observe: `openFile` emits `file:open` and `file:read`, and the bytes arrive on
 * `file:content` some round trip later, at which point the editor mounts a model
 * and the line the user clicked finally exists. Revealing immediately scrolls an
 * empty buffer to line 1.
 *
 * The alternative was a `revealPosition` in the workspace store that the editor
 * component honours — which is the right shape and needs an edit to
 * `code-editor/index.tsx`, a file another agent is in as this is written.
 * Rather than take that edit, this reads the editor instance the store already
 * exposes and waits for the model to be long enough to hold the line. It gives
 * up after a second, and giving up means the file is open at the top, which is
 * the same place the explorer would have left it.
 */
function revealMatch(path: string, line: number, column: number) {
  const deadline = Date.now() + 1000;

  const attempt = () => {
    const state = useWorkspaceStore.getState();
    const editor = state.editor;
    const model = editor?.getModel();
    if (editor && model && state.activePath === path && model.getLineCount() >= line) {
      editor.setPosition({ lineNumber: line, column });
      editor.revealLineInCenter(line);
      editor.focus();
      return;
    }
    if (Date.now() < deadline) window.setTimeout(attempt, 50);
  };

  attempt();
}

function Toggle({
  label,
  pressed,
  onToggle,
  Icon,
  testid,
}: {
  label: string;
  pressed: boolean;
  onToggle(): void;
  Icon: LucideIcon;
  testid: string;
}) {
  return (
    <button
      type="button"
      data-testid={testid}
      aria-label={label}
      aria-pressed={pressed}
      title={label}
      onClick={onToggle}
      // `.icon-btn` reads `aria-pressed`, so the pressed look needs no class.
      className="icon-btn size-6"
    >
      <Icon className="size-3.5" aria-hidden="true" />
    </button>
  );
}

/**
 * A line of a result with the matched stretch marked.
 *
 * The wire carries where a match STARTS (`column`) and not how long it is, so
 * the only stretch that can be marked honestly is one that reads as the query
 * itself, which is every match of a literal search. A regular expression's
 * match can be any length, so those lines are shown unmarked rather than
 * guessed at, and so is any line that does not hold the query where the column
 * says (the box has moved on and these are the previous answer's rows).
 */
function Preview({
  text,
  column,
  query,
  caseSensitive,
}: {
  text: string;
  column: number;
  /** The literal searched for, or `''` when there is nothing safe to mark. */
  query: string;
  caseSensitive: boolean;
}) {
  const start = column - 1;
  const hit = text.slice(start, start + query.length);
  const same = caseSensitive ? hit === query : hit.toLowerCase() === query.toLowerCase();
  if (!query || !same) return text;

  return (
    <>
      {text.slice(0, start)}
      <mark className="rounded-sm bg-vessel-accent/25 text-vessel-text">{hit}</mark>
      {text.slice(start + query.length)}
    </>
  );
}

export function SearchView() {
  useRenderCount('search-view');

  const [query, setQuery] = useState('');
  const [showOptions, setShowOptions] = useState(false);
  const [options, setOptions] = useState<SearchOptions>({
    includeGlob: '',
    excludeGlob: '',
    caseSensitive: false,
    regex: false,
  });

  const { groups, total, truncated, durationMs, searching, error, answered, search, ready } =
    useSearch();

  // DEBOUNCED, AND RE-RUN WHEN AN OPTION CHANGES. Flipping the case toggle with
  // a query already typed is a new search — a toggle that only takes effect on
  // the next keystroke is a toggle whose state the results contradict.
  useEffect(() => {
    if (!ready) return;
    const id = window.setTimeout(() => search(query, options), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(id);
  }, [query, options, search, ready]);

  const { openFile } = useFileLocks();

  const openMatch = useCallback(
    (path: string, line: number, column: number) => {
      openFile(path);
      revealMatch(path, line, column);
    },
    [openFile],
  );

  const setOption = useCallback(
    <K extends keyof SearchOptions>(key: K, value: SearchOptions[K]) =>
      setOptions((o) => ({ ...o, [key]: value })),
    [],
  );

  // What a row may mark: the literal that was sent, and nothing for a regex.
  const literal = options.regex ? '' : query.trim();

  return (
    <div className="flex h-full flex-col bg-vessel-surface" data-testid="search-view">
      <header className="view-header">Search</header>

      <div className="flex flex-col gap-y-1.5 px-2 py-2">
        <div className="flex items-center gap-x-1">
          <button
            type="button"
            data-testid="search-options-toggle"
            aria-label="Search options"
            aria-expanded={showOptions}
            onClick={() => setShowOptions((s) => !s)}
            className="icon-btn size-6"
          >
            <ChevronRight
              className={cn(
                'size-3.5 transition-transform duration-200 ease-spring',
                showOptions && 'rotate-90',
              )}
              aria-hidden="true"
            />
          </button>
          {/*
            ONE FIELD, three controls. The box is the `.chrome-input`; the text
            input inside it is bare, so the ring is drawn on the box when the
            input (and only the input) has the focus. The toggles keep the
            ordinary focus outline of a button.
          */}
          <div className="chrome-input flex min-w-0 flex-1 items-center gap-x-0.5 pl-2.5 pr-1 has-[input:focus-visible]:border-vessel-accent has-[input:focus-visible]:ring-2 has-[input:focus-visible]:ring-vessel-accent/30">
            <input
              data-testid="search-input"
              aria-label="Search"
              placeholder="Search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              spellCheck={false}
              autoComplete="off"
              className="min-w-0 flex-1 bg-transparent text-[0.8125rem] text-vessel-text outline-none placeholder:text-vessel-muted"
            />
            <Toggle
              testid="search-case"
              label="Match case"
              Icon={CaseSensitive}
              pressed={options.caseSensitive}
              onToggle={() => setOption('caseSensitive', !options.caseSensitive)}
            />
            <Toggle
              testid="search-regex"
              label="Use regular expression"
              Icon={Regex}
              pressed={options.regex}
              onToggle={() => setOption('regex', !options.regex)}
            />
          </div>
        </div>

        {/*
          SEARCH EXPAND. The block opens by growing downward (`expand-in` runs
          the grid row from 0fr to 1fr) rather than appearing. It is mount-only:
          closing still removes it from the DOM at once, so `search-globs`
          exists exactly when the options are open.
        */}
        {showOptions && (
          <div className="grid animate-expand-in" data-testid="search-globs">
            <div className="min-h-0 overflow-hidden">
              {/* The padding is room for the fields' focus rings, which the
                  clip above would otherwise cut off. */}
              <div className="flex flex-col gap-y-1.5 py-0.5 pl-7 pr-0.5">
                <input
                  data-testid="search-include"
                  aria-label="Files to include"
                  placeholder="Files to include, e.g. *.ts"
                  value={options.includeGlob}
                  onChange={(event) => setOption('includeGlob', event.target.value)}
                  spellCheck={false}
                  autoComplete="off"
                  className="chrome-input"
                />
                <input
                  data-testid="search-exclude"
                  aria-label="Files to exclude"
                  placeholder="Files to exclude"
                  value={options.excludeGlob}
                  onChange={(event) => setOption('excludeGlob', event.target.value)}
                  spellCheck={false}
                  autoComplete="off"
                  className="chrome-input"
                />
              </div>
            </div>
          </div>
        )}

        {/*
          The summary line. It reports the SERVER's duration, not a number
          measured in the browser, because the interesting half of a search's
          cost is ripgrep inside a container and a client-side stopwatch would
          also be timing the debounce.
        */}
        <div className="flex min-h-4 items-center gap-x-2 px-1 text-[0.6875rem] tabular-nums text-vessel-muted">
          {error ? (
            <span data-testid="search-error" className="truncate text-vessel-danger">
              {error}
            </span>
          ) : searching ? (
            <span data-testid="search-status">Searching…</span>
          ) : answered ? (
            <span data-testid="search-status">
              {total === 0
                ? 'No results'
                : `${total} result${total === 1 ? '' : 's'} in ${groups.length} file${
                    groups.length === 1 ? '' : 's'
                  }`}
              {truncated && ' (truncated)'}
              {durationMs !== null && ` in ${durationMs} ms`}
            </span>
          ) : null}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto pb-2" data-testid="search-results">
        {groups.map((group) => (
          <section key={group.path} data-testid={`search-group-${group.path}`}>
            <h3 className="sticky top-0 z-10 flex items-center gap-x-2 bg-vessel-surface px-3 py-1.5">
              <span className="truncate text-xs font-medium text-vessel-text">
                {group.path.slice(group.path.lastIndexOf('/') + 1)}
              </span>
              <span className="min-w-0 flex-1 truncate text-[0.6875rem] text-vessel-muted">
                {group.path.slice(0, Math.max(0, group.path.lastIndexOf('/')))}
              </span>
              <span className="chip shrink-0 tabular-nums">{group.matches.length}</span>
            </h3>
            <ul className="px-1.5">
              {group.matches.map((match) => (
                <li key={`${match.path}:${match.line}:${match.column}`}>
                  <button
                    type="button"
                    data-testid={`search-match-${match.path}:${match.line}:${match.column}`}
                    onClick={() => openMatch(match.path, match.line, match.column)}
                    className="list-row items-baseline px-1.5 font-mono text-xs"
                  >
                    <span className="w-8 shrink-0 text-right tabular-nums text-vessel-muted">
                      {match.line}
                    </span>
                    {/*
                      `whitespace-pre` and a horizontal clip rather than a wrap:
                      indentation is what makes a line of code recognisable, and
                      a wrapped 200-column line turns one match into six rows.
                    */}
                    <span className="min-w-0 flex-1 truncate whitespace-pre">
                      <Preview
                        text={match.preview.trimEnd()}
                        column={match.column}
                        query={literal}
                        caseSensitive={options.caseSensitive}
                      />
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))}

        {answered && !searching && !error && groups.length === 0 && (
          <p className="px-3 py-6 text-xs leading-relaxed text-vessel-muted">
            Nothing matches <span className="break-all text-vessel-text">{query}</span>. Try a
            shorter query, or check the case, regular expression and file filters.
          </p>
        )}
      </div>
    </div>
  );
}
