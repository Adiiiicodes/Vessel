/**
 * The command table, the chord parser and the palette's filter.
 *
 * These are the three pieces that used to be spread across five `keydown`
 * listeners as `if (key === 'b')`, and the reason to pull them out is that a
 * chord table is testable and a listener body is not: the defect T090 is
 * written against — two editor groups both closing a tab for one Mod+W — could
 * not be reproduced in a unit test at all while the dispatch lived inside the
 * component that was mounted twice.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  chordFromEvent,
  chordKey,
  chordTable,
  commandCount,
  executeCommand,
  filterCommands,
  formatChord,
  fuzzyScore,
  getCommands,
  getEnabledCommands,
  parseChord,
  registerCommand,
  registerCommands,
  resetCommands,
  type Command,
} from './registry';

afterEach(resetCommands);

const command = (over: Partial<Command> = {}): Command => ({
  id: 'test.one',
  title: 'Do The Thing',
  category: 'Test',
  handler: vi.fn(),
  ...over,
});

describe('the registry', () => {
  it('registers, reads back and disposes', () => {
    const dispose = registerCommand(command());
    expect(commandCount()).toBe(1);
    dispose();
    expect(commandCount()).toBe(0);
  });

  it('replaces a re-registered id rather than duplicating it', () => {
    // React's development double-mount registers before the first cleanup runs.
    registerCommand(command({ title: 'First' }));
    registerCommand(command({ title: 'Second' }));
    expect(commandCount()).toBe(1);
    expect(getCommands()[0].title).toBe('Second');
  });

  it("a stale disposer does not delete the live command it replaced", () => {
    const first = command({ title: 'First' });
    const disposeFirst = registerCommand(first);
    registerCommand(command({ title: 'Second' }));
    // The remount's cleanup for the OLD registration arrives late.
    disposeFirst();
    expect(commandCount()).toBe(1);
    expect(getCommands()[0].title).toBe('Second');
  });

  it('runs a command and reports that it ran', () => {
    const handler = vi.fn();
    registerCommand(command({ handler }));
    expect(executeCommand('test.one')).toBe(true);
    expect(handler).toHaveBeenCalledOnce();
  });

  it('refuses a disabled command and an unknown one', () => {
    const handler = vi.fn();
    registerCommand(command({ handler, enablement: () => false }));
    expect(executeCommand('test.one')).toBe(false);
    expect(executeCommand('test.nope')).toBe(false);
    expect(handler).not.toHaveBeenCalled();
  });

  it('hides disabled commands from the palette', () => {
    registerCommands([
      command({ id: 'a', title: 'Enabled' }),
      command({ id: 'b', title: 'Disabled', enablement: () => false }),
    ]);
    expect(getEnabledCommands().map((c) => c.id)).toEqual(['a']);
  });
});

describe('chords', () => {
  it('parses order- and case-insensitively', () => {
    expect(parseChord('Mod+Shift+P')).toEqual({ mod: true, shift: true, alt: false, key: 'p' });
    expect(parseChord('shift+MOD+p')).toEqual({ mod: true, shift: true, alt: false, key: 'p' });
  });

  it('treats Ctrl and Meta as the same modifier, so one table serves both platforms', () => {
    const ctrl = chordFromEvent({ ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, key: 'B' });
    const meta = chordFromEvent({ ctrlKey: false, metaKey: true, shiftKey: false, altKey: false, key: 'b' });
    expect(chordKey(ctrl)).toBe(chordKey(meta));
    expect(chordKey(ctrl)).toBe('mod+b');
  });

  it('binds both alternates of a comma-separated binding to one command', () => {
    const close = command({ id: 'editor.close', keybinding: 'Mod+W, Alt+W' });
    const table = chordTable([close]);
    expect(table.get('mod+w')).toBe(close);
    expect(table.get('alt+w')).toBe(close);
  });

  it('leaves an unbound command out of the table', () => {
    expect(chordTable([command()]).size).toBe(0);
  });

  it('prints a chord the way each platform writes it', () => {
    expect(formatChord('Mod+Shift+P', false)).toBe('Ctrl+Shift+P');
    expect(formatChord('Mod+Shift+P', true)).toBe('⌘⇧P');
    expect(formatChord('Mod+\\', false)).toBe('Ctrl+\\');
    expect(formatChord('Mod+W, Alt+W', false)).toBe('Ctrl+W / Alt+W');
  });
});

describe('the palette filter', () => {
  const table = [
    command({ id: 'view.togglePreview', title: 'Toggle Preview', category: 'View' }),
    command({ id: 'view.toggleSideBar', title: 'Toggle Side Bar', category: 'View' }),
    command({ id: 'terminal.new', title: 'Create New Terminal', category: 'Terminal' }),
    command({ id: 'file.saveAll', title: 'Save All', category: 'File' }),
  ];

  it('matches a subsequence, not a substring', () => {
    expect(fuzzyScore('tp', 'Toggle Preview')).toBeGreaterThanOrEqual(0);
    expect(fuzzyScore('zq', 'Toggle Preview')).toBe(-1);
  });

  it('puts the command the initials name first', () => {
    expect(filterCommands('tp', table)[0].id).toBe('view.togglePreview');
    expect(filterCommands('nt', table)[0].id).toBe('terminal.new');
  });

  it('searches the category too, so "view" lists the View commands', () => {
    const ids = filterCommands('view', table).map((c) => c.id);
    expect(ids).toContain('view.togglePreview');
    expect(ids).toContain('view.toggleSideBar');
  });

  it('returns everything for an empty query and nothing for nonsense', () => {
    expect(filterCommands('', table)).toHaveLength(4);
    expect(filterCommands('qqqq', table)).toHaveLength(0);
  });
});
