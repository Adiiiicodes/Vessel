/**
 * Ctrl/Cmd+Shift+P, over the command registry.
 *
 * This component is also where the command system is switched on: it registers
 * the default table and installs the single keydown listener, because the
 * palette is the one thing guaranteed to be mounted for exactly as long as the
 * workbench is and exactly once. Putting the registration in the workbench
 * itself would work equally well and would separate the two halves of one
 * feature across two files for no reason.
 *
 * IT IS NOT BUILT ON `ui/command.tsx`. That is cmdk, which owns its own
 * filtering and its own selection state, and the filter here has to be the
 * registry's `filterCommands` — the same function the tests exercise directly —
 * rather than a second ranking that happens to agree with it most of the time.
 * What is left is an input, a list and four keys, which is less code than the
 * adapter would have been.
 */

'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useDefaultCommands } from '@/commands/defaults';
import { useKeybindings } from '@/commands/keybindings';
import {
  filterCommands,
  formatChord,
  getEnabledCommands,
  type Command,
} from '@/commands/registry';

export function CommandPalette() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const [available, setAvailable] = useState<Command[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  // Held in a ref so the identity handed to `useDefaultCommands` is stable and
  // the registry is not rebuilt on every keystroke in the input.
  const openPalette = useCallback(() => {
    setQuery('');
    setIndex(0);
    // Snapshotted HERE rather than in an effect on `open`: what is enabled
    // depends on the store, and a list that reshuffled under the cursor while
    // the user typed would be unusable. Opening is the event that decides it.
    setAvailable(getEnabledCommands());
    setOpen(true);
  }, []);

  useDefaultCommands(openPalette);
  useKeybindings();

  const matches = useMemo(() => filterCommands(query, available), [query, available]);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  // Clamped rather than corrected. `index` can point past the end of a list the
  // query just shortened, and that is a derived value: one line of arithmetic
  // during render, not an effect that sets state and renders again.
  const selected = Math.min(index, Math.max(0, matches.length - 1));

  const run = useCallback(
    (command: Command | undefined) => {
      if (!command) return;
      setOpen(false);
      // After the palette is gone, so a command that moves focus wins the race
      // against the input's own blur.
      queueMicrotask(() => void command.handler());
    },
    [],
  );

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      setOpen(false);
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setIndex((i) => (matches.length === 0 ? 0 : (i + 1) % matches.length));
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setIndex((i) => (matches.length === 0 ? 0 : (i - 1 + matches.length) % matches.length));
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      run(matches[selected]);
    }
  };

  useEffect(() => {
    listRef.current
      ?.querySelector('[data-selected="true"]')
      ?.scrollIntoView({ block: 'nearest' });
  }, [selected, matches]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex justify-center bg-black/40 pt-[10vh]"
      role="presentation"
      onMouseDown={() => setOpen(false)}
    >
      <div
        role="dialog"
        aria-label="Command Palette"
        data-testid="command-palette"
        className="h-fit w-[min(600px,90vw)] overflow-hidden rounded-lg border border-vessel-border bg-vessel-surface shadow-2xl"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <input
          ref={inputRef}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder="Type a command name…"
          aria-label="Command"
          className="w-full border-b border-vessel-border bg-transparent px-4 py-3 text-sm text-vessel-text outline-none placeholder:text-vessel-muted"
        />
        <ul ref={listRef} className="max-h-[50vh] overflow-y-auto py-1" role="listbox">
          {matches.length === 0 && (
            <li className="px-4 py-3 text-sm text-vessel-muted">No matching commands</li>
          )}
          {matches.map((command, i) => (
            <li key={command.id} role="option" aria-selected={i === selected}>
              <button
                type="button"
                data-selected={i === selected}
                data-command-id={command.id}
                onMouseEnter={() => setIndex(i)}
                onClick={() => run(command)}
                className={`flex w-full items-center justify-between gap-4 px-4 py-2 text-left text-sm ${
                  i === selected ? 'bg-vessel-accent/15 text-vessel-text' : 'text-vessel-muted'
                }`}
              >
                <span className="truncate">
                  <span className="text-vessel-muted">{command.category}: </span>
                  <span className="text-vessel-text">{command.title}</span>
                </span>
                {command.keybinding && (
                  <kbd className="shrink-0 rounded border border-vessel-border px-1.5 py-0.5 font-mono text-[11px] text-vessel-muted">
                    {formatChord(command.keybinding)}
                  </kbd>
                )}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
