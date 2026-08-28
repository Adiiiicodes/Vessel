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

import { CaseSensitive, ChevronDown, ChevronRight, Regex, Search as SearchIcon } from 'lucide-react';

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
  Icon: typeof SearchIcon;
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
      className={cn(
        'rounded p-1 text-vessel-muted transition-colors hover:bg-white/[0.06] hover:text-vessel-text',
        pressed && 'bg-vessel-accent/20 text-vessel-text',
      )}
    >
      <Icon className="size-3.5" aria-hidden="true" />
    </button>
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

  return (
    <div className="flex h-full flex-col bg-vessel-surface" data-testid="search-view">
      <header className="ide-panel-header flex items-center gap-x-1.5 px-3 py-2 text-[11px] font-semibold uppercase tracking-widest text-vessel-muted">
        Search
      </header>

      <div className="flex flex-col gap-y-1.5 px-2 pb-2">
        <div className="flex items-center gap-x-1">
          <button
            type="button"
            data-testid="search-options-toggle"
            aria-label="Search options"
            aria-expanded={showOptions}
            onClick={() => setShowOptions((s) => !s)}
            className="rounded p-0.5 text-vessel-muted hover:text-vessel-text"
          >
            {showOptions ? (
              <ChevronDown className="size-3.5" aria-hidden="true" />
            ) : (
              <ChevronRight className="size-3.5" aria-hidden="true" />
            )}
          </button>
          <div className="flex min-w-0 flex-1 items-center gap-x-1 rounded border border-white/[0.08] bg-vessel-bg-deep px-2 py-1 focus-within:border-vessel-accent/50">
            <input
              data-testid="search-input"
              aria-label="Search"
              placeholder="Search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              spellCheck={false}
              autoComplete="off"
              className="min-w-0 flex-1 bg-transparent text-[12px] text-vessel-text outline-none placeholder:text-vessel-muted/50"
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

        {showOptions && (
          <div className="flex flex-col gap-y-1 pl-5" data-testid="search-globs">
            <input
              data-testid="search-include"
              aria-label="Files to include"
              placeholder="files to include, e.g. *.ts"
              value={options.includeGlob}
              onChange={(event) => setOption('includeGlob', event.target.value)}
              spellCheck={false}
              autoComplete="off"
              className="rounded border border-white/[0.08] bg-vessel-bg-deep px-2 py-1 text-[12px] text-vessel-text outline-none placeholder:text-vessel-muted/50 focus:border-vessel-accent/50"
            />
            <input
              data-testid="search-exclude"
              aria-label="Files to exclude"
              placeholder="files to exclude"
              value={options.excludeGlob}
              onChange={(event) => setOption('excludeGlob', event.target.value)}
              spellCheck={false}
              autoComplete="off"
              className="rounded border border-white/[0.08] bg-vessel-bg-deep px-2 py-1 text-[12px] text-vessel-text outline-none placeholder:text-vessel-muted/50 focus:border-vessel-accent/50"
            />
          </div>
        )}

        {/*
          The summary line. It reports the SERVER's duration, not a number
          measured in the browser, because the interesting half of a search's
          cost is ripgrep inside a container and a client-side stopwatch would
          also be timing the debounce.
        */}
        <div className="flex min-h-4 items-center gap-x-2 px-1 text-[11px] text-vessel-muted">
          {error ? (
            <span data-testid="search-error" className="truncate text-red-400/90">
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
              {durationMs !== null && ` · ${durationMs} ms`}
            </span>
          ) : null}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto pb-2" data-testid="search-results">
        {groups.map((group) => (
          <section key={group.path} data-testid={`search-group-${group.path}`}>
            <h3 className="sticky top-0 flex items-baseline gap-x-2 bg-vessel-surface px-3 py-1 text-[12px] text-vessel-text/90">
              <span className="truncate font-medium">
                {group.path.slice(group.path.lastIndexOf('/') + 1)}
              </span>
              <span className="min-w-0 flex-1 truncate text-[11px] text-vessel-muted/70">
                {group.path.slice(0, Math.max(0, group.path.lastIndexOf('/')))}
              </span>
              <span className="shrink-0 rounded bg-white/[0.06] px-1.5 text-[10px] text-vessel-muted">
                {group.matches.length}
              </span>
            </h3>
            <ul>
              {group.matches.map((match) => (
                <li key={`${match.path}:${match.line}:${match.column}`}>
                  <button
                    type="button"
                    data-testid={`search-match-${match.path}:${match.line}:${match.column}`}
                    onClick={() => openMatch(match.path, match.line, match.column)}
                    className="flex w-full items-baseline gap-x-2 px-3 py-0.5 text-left text-[12px] hover:bg-white/[0.04]"
                  >
                    <span className="w-8 shrink-0 text-right tabular-nums text-vessel-muted/50">
                      {match.line}
                    </span>
                    {/*
                      `whitespace-pre` and a horizontal clip rather than a wrap:
                      indentation is what makes a line of code recognisable, and
                      a wrapped 200-column line turns one match into six rows.
                    */}
                    <span className="min-w-0 flex-1 truncate whitespace-pre font-mono text-vessel-dim">
                      {match.preview.trimEnd()}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))}

        {answered && !searching && !error && groups.length === 0 && (
          <div className="flex flex-col items-center justify-center gap-2 px-6 py-10 text-center">
            <SearchIcon className="size-6 text-vessel-muted/40" aria-hidden="true" />
            <p className="text-[12px] text-vessel-muted">
              No results for <span className="text-vessel-text">{query}</span>.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
