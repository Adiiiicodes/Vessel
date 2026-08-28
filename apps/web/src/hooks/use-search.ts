/**
 * The search view's wire half: one query in, one result set out.
 *
 * IT SUBSCRIBES ITSELF rather than being funnelled through
 * `use-workspace-socket`. Every other server event lands in the store because
 * more than one component needs it — the tree, the editor and the status bar all
 * read `openFiles`. A result set has exactly one reader, unmounts with it, and
 * is worth nothing after the view is closed; putting it in the workspace store
 * would mean last week's search rehydrating into a panel nobody has opened.
 *
 * THE STALE REPLY IS THE BUG THIS FILE EXISTS TO AVOID. There are no ack
 * callbacks on this socket (socket-contract §1 rule 5): a request is one frame
 * and its answer is another, with nothing tying the two together. Type `nex`,
 * then `next`, and two searches are in flight over a container where the shorter
 * one is the slower — its reply lands second and the view shows results for a
 * query the box no longer contains. `file:search:results` echoes `query` for
 * exactly this, so every reply is checked against the query that is current and
 * a superseded one is dropped on the floor.
 */

'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import { ClientEvents, ServerEvents } from '@vessel/contract';
import type { FileErrorPayload, FileSearchResultsPayload } from '@vessel/contract';

import { selectSocket, useWorkspaceStore } from '@/stores/workspace';

/** How the query box's options reach the wire. */
export interface SearchOptions {
  includeGlob: string;
  excludeGlob: string;
  caseSensitive: boolean;
  regex: boolean;
}

/** Matches for one file, in line order — what the view renders as one group. */
export interface SearchGroup {
  path: string;
  matches: FileSearchResultsPayload['results'];
}

export interface SearchState {
  /** Grouped by file, files in first-match order — ripgrep's own file order. */
  groups: SearchGroup[];
  /** Total matches across every group. */
  total: number;
  truncated: boolean;
  durationMs: number | null;
  /** A search is in flight. */
  searching: boolean;
  /** The server refused this query — an unparseable regex, usually. */
  error: string | null;
  /** True once a reply for a non-empty query has arrived. */
  answered: boolean;
}

/**
 * DEBOUNCE. 250 ms, which is the interval at which a fast typist stops between
 * words rather than between characters. Each keystroke would otherwise be a
 * ripgrep process inside somebody's container.
 */
export const SEARCH_DEBOUNCE_MS = 250;

const EMPTY: SearchState = {
  groups: [],
  total: 0,
  truncated: false,
  durationMs: null,
  searching: false,
  error: null,
  answered: false,
};

/** Group in arrival order: ripgrep walks a directory tree, so its file order is
 *  already the order a file tree would show, and re-sorting would scramble it. */
export function groupByFile(results: FileSearchResultsPayload['results']): SearchGroup[] {
  const byPath = new Map<string, SearchGroup>();
  for (const match of results) {
    const existing = byPath.get(match.path);
    if (existing) existing.matches.push(match);
    else byPath.set(match.path, { path: match.path, matches: [match] });
  }
  return [...byPath.values()];
}

export function useSearch() {
  const socket = useWorkspaceStore(selectSocket);
  const [state, setState] = useState<SearchState>(EMPTY);

  /**
   * The query the view is currently waiting on, in a ref rather than in state.
   * The handler is registered once and must see the LATEST value; a closure over
   * a state variable would keep the value from the render that registered it and
   * reject every reply after the first.
   */
  const pending = useRef<string>('');

  useEffect(() => {
    if (!socket) return;

    const onResults = (payload: FileSearchResultsPayload) => {
      if (payload.query !== pending.current) return; // superseded
      const groups = groupByFile(payload.results);
      setState({
        groups,
        total: payload.results.length,
        truncated: payload.truncated,
        durationMs: payload.durationMs,
        searching: false,
        error: null,
        answered: true,
      });
    };

    const onFileError = (payload: FileErrorPayload) => {
      // `file:error` carries every filesystem refusal on this socket. Only the
      // ones stamped with our own operation are ours — a failed read of a file
      // in the editor must not put an error under the search box.
      if (payload.operation !== 'search') return;
      setState((s) => ({ ...s, searching: false, error: payload.message, answered: true }));
    };

    socket.on(ServerEvents.FileSearchResults, onResults);
    socket.on(ServerEvents.FileError, onFileError);
    return () => {
      // WITH the handler: a bare `off(event)` would drop the editor's and the
      // tree's listeners for `file:error` as well as ours.
      socket.off(ServerEvents.FileSearchResults, onResults);
      socket.off(ServerEvents.FileError, onFileError);
    };
  }, [socket]);

  const search = useCallback(
    (query: string, options: SearchOptions) => {
      const trimmed = query.trim();
      pending.current = trimmed;
      if (!trimmed) {
        // Clearing the box clears the results. Sending an empty query would be
        // refused by the server anyway, and an error under an empty search box
        // is noise.
        setState(EMPTY);
        return;
      }
      if (!socket) return;
      setState((s) => ({ ...s, searching: true, error: null }));
      socket.emit(ClientEvents.FileSearch, {
        query: trimmed,
        includeGlob: options.includeGlob.trim() || undefined,
        excludeGlob: options.excludeGlob.trim() || undefined,
        caseSensitive: options.caseSensitive,
        regex: options.regex,
      });
    },
    [socket],
  );

  const clear = useCallback(() => {
    pending.current = '';
    setState(EMPTY);
  }, []);

  return { ...state, search, clear, ready: Boolean(socket) };
}
