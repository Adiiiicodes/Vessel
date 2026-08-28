/**
 * One place that knows what this application can do.
 *
 * WHY A REGISTRY AND NOT MORE LISTENERS. Every feature built since T085 grew
 * its own `window.addEventListener('keydown', …)`: the workbench for Mod+B and
 * Mod+J, the tab strip for Mod+W and Mod+\, the toolbar for Mod+Q and Mod+,.
 * Five listeners, no shared table, and the consequences were already visible in
 * the code — `editor-tabs` had to call `stopImmediatePropagation` because BOTH
 * editor groups' listeners sat on `window` and the second would see the first
 * one's effect and close a second tab. That is not a bug in the tab strip; it
 * is what happens when the dispatch table is spread across the components that
 * happen to own the actions.
 *
 * A command is a triple — an id, something to run, and (optionally) a chord —
 * and separating those three from the component that renders the button is what
 * lets the same action be reachable from a menu, a keystroke and a palette
 * without being written three times.
 *
 * THE REGISTRY IS MODULE STATE, NOT A STORE. Commands are registered by
 * components as they mount and are read by exactly two consumers: the palette
 * (on open) and the keybinding listener (on keydown). Neither wants a
 * re-render when the table changes, and a zustand store here would give every
 * palette a subscription to every mount in the application.
 */

/** What a command's handler may return. Async handlers are fired and forgotten. */
export type CommandResult = void | Promise<void>;

export interface Command {
  /** Stable, dotted, and the thing the palette and the tests name. */
  id: string;
  /** Sentence case, as it appears in the palette. */
  title: string;
  /** The palette groups by this, and shows it before the title. */
  category: string;
  /**
   * A chord in the portable notation: `Mod` is Ctrl on Windows and Linux and
   * Cmd on a Mac, so one table serves both. Undefined means the command is
   * reachable from the palette and nowhere else, which is the right answer for
   * most of them.
   */
  keybinding?: string;
  /**
   * `editor` commands are ALSO registered on the Monaco instance and are
   * skipped by the window listener while Monaco has focus, so that Ctrl+S
   * inside the editor fires once rather than twice. See `keybindings.ts`.
   */
  scope?: 'global' | 'editor';
  handler: () => CommandResult;
  /** False hides the command from the palette and makes its chord a no-op. */
  enablement?: () => boolean;
}

const commands = new Map<string, Command>();

/**
 * Add a command. Returns its disposer, so a component that registers on mount
 * can unregister on unmount with the effect's own cleanup.
 *
 * Re-registering an id REPLACES it rather than throwing: React's development
 * double-mount would otherwise make every registration a crash, and a command
 * whose handler closes over fresher props is the desirable outcome anyway.
 */
export function registerCommand(command: Command): () => void {
  commands.set(command.id, command);
  return () => {
    // Only if it is still ours. A remount registers the new one before the old
    // one's cleanup runs, and deleting unconditionally would drop the live
    // command and leave the palette one entry short.
    if (commands.get(command.id) === command) commands.delete(command.id);
  };
}

/** Register many, disposed together. */
export function registerCommands(list: Command[]): () => void {
  const disposers = list.map(registerCommand);
  return () => disposers.forEach((dispose) => dispose());
}

export function getCommand(id: string): Command | undefined {
  return commands.get(id);
}

/** Every registered command, in registration order. */
export function getCommands(): Command[] {
  return [...commands.values()];
}

/** Only those whose `enablement` passes — what the palette should offer. */
export function getEnabledCommands(): Command[] {
  return getCommands().filter((command) => command.enablement?.() !== false);
}

export function commandCount(): number {
  return commands.size;
}

/**
 * Run a command by id. Returns whether it ran, which is what lets the keydown
 * listener decide about `preventDefault` — a chord bound to a disabled command
 * must reach the browser rather than being silently eaten, which is exactly the
 * "TODO with a preventDefault in front of it" the toolbar was carrying.
 */
export function executeCommand(id: string): boolean {
  const command = commands.get(id);
  if (!command) return false;
  if (command.enablement?.() === false) return false;
  void command.handler();
  return true;
}

/** Tests only. */
export function resetCommands(): void {
  commands.clear();
}

// ─────────────────────────────────────────────────────────────────────────────
// Chords
// ─────────────────────────────────────────────────────────────────────────────

export interface Chord {
  mod: boolean;
  shift: boolean;
  alt: boolean;
  /** Lower-cased `KeyboardEvent.key`. */
  key: string;
}

/**
 * `'Mod+Shift+P'` to a Chord.
 *
 * The notation is order-insensitive and case-insensitive in the modifiers so
 * that a command definition can read the way the docs write it.
 */
export function parseChord(binding: string): Chord {
  const parts = binding.split('+').map((part) => part.trim()).filter(Boolean);
  const chord: Chord = { mod: false, shift: false, alt: false, key: '' };
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === 'mod' || lower === 'cmd' || lower === 'ctrl') chord.mod = true;
    else if (lower === 'shift') chord.shift = true;
    else if (lower === 'alt' || lower === 'option') chord.alt = true;
    else chord.key = lower;
  }
  return chord;
}

/**
 * The chord a keydown represents.
 *
 * Ctrl and Meta both mean `Mod`, which is the whole reason one table works on
 * both platforms — and it is also why a Mac user's Ctrl+B reaches the side bar.
 * That is a deliberate looseness; distinguishing them would need two tables and
 * buy nothing this application uses.
 */
export function chordFromEvent(event: {
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  key: string;
}): Chord {
  return {
    mod: event.ctrlKey || event.metaKey,
    shift: event.shiftKey,
    alt: event.altKey,
    key: event.key.toLowerCase(),
  };
}

/** A canonical string, so a chord can be a Map key. */
export function chordKey(chord: Chord): string {
  return [
    chord.mod ? 'mod' : '',
    chord.shift ? 'shift' : '',
    chord.alt ? 'alt' : '',
    chord.key,
  ]
    .filter(Boolean)
    .join('+');
}

/**
 * The chord table the keydown listener dispatches from: canonical chord to
 * command id, built fresh per keystroke from the registry.
 *
 * Built per keystroke ON PURPOSE. It is a Map over a dozen entries and a
 * keydown is a human-speed event, whereas a cached table is a cache that has to
 * be invalidated on every mount and unmount in the application.
 */
export function chordTable(list: Command[] = getCommands()): Map<string, Command> {
  const table = new Map<string, Command>();
  for (const command of list) {
    if (!command.keybinding) continue;
    // Alternates: `Mod+W, Alt+W` binds both to the same command.
    for (const binding of command.keybinding.split(',')) {
      const trimmed = binding.trim();
      if (trimmed) table.set(chordKey(parseChord(trimmed)), command);
    }
  }
  return table;
}

const KEY_LABELS: Record<string, string> = {
  arrowleft: '←',
  arrowright: '→',
  arrowup: '↑',
  arrowdown: '↓',
  '\\': '\\',
  ',': ',',
  '`': '`',
  escape: 'Esc',
  enter: '⏎',
};

/** One binding, as the palette prints it. */
function formatOne(binding: string, mac: boolean): string {
  const chord = parseChord(binding);
  const parts: string[] = [];
  if (chord.mod) parts.push(mac ? '⌘' : 'Ctrl');
  if (chord.shift) parts.push(mac ? '⇧' : 'Shift');
  if (chord.alt) parts.push(mac ? '⌥' : 'Alt');
  const label = KEY_LABELS[chord.key] ?? (chord.key.length === 1 ? chord.key.toUpperCase() : chord.key.replace(/^./, (c) => c.toUpperCase()));
  parts.push(label);
  return mac ? parts.join('') : parts.join('+');
}

/** `'Mod+Shift+P'` to `'Ctrl+Shift+P'`, or `'⌘⇧P'` on a Mac. */
export function formatChord(binding: string, mac = isMac()): string {
  return binding
    .split(',')
    .map((one) => formatOne(one.trim(), mac))
    .filter(Boolean)
    .join(' / ');
}

export function isMac(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);
}

// ─────────────────────────────────────────────────────────────────────────────
// The palette's filter
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A subsequence match with a score, which is what "fuzzy" means in a palette:
 * `tp` should find "Toggle Preview" and `tgp` should not find it any better
 * than `tp` does.
 *
 * The score rewards two things — matching at a word boundary, and matching
 * consecutively — because those are the two properties that make the command a
 * human was thinking of come first. Returns -1 for no match, so 0 (a match with
 * no bonuses) stays truthy-safe behind an explicit comparison.
 */
export function fuzzyScore(query: string, text: string): number {
  if (!query) return 0;
  const q = query.toLowerCase();
  const t = text.toLowerCase();

  let score = 0;
  let ti = 0;
  let previousMatch = -2;

  for (const char of q) {
    if (char === ' ') continue;
    const found = t.indexOf(char, ti);
    if (found === -1) return -1;
    if (found === previousMatch + 1) score += 8;
    if (found === 0 || t[found - 1] === ' ' || t[found - 1] === ':') score += 10;
    // Later matches are worth slightly less, so a hit in the category loses to
    // the same hit in the title.
    score += Math.max(0, 6 - found / 4);
    previousMatch = found;
    ti = found + 1;
  }
  return score;
}

/** Enabled commands matching `query`, best first. */
export function filterCommands(query: string, list: Command[] = getEnabledCommands()): Command[] {
  if (!query.trim()) return list;
  return list
    .map((command) => ({
      command,
      // The category is searchable too: "view" should list the whole View menu.
      score: Math.max(
        fuzzyScore(query, command.title),
        fuzzyScore(query, `${command.category} ${command.title}`) - 4,
      ),
    }))
    .filter((entry) => entry.score >= 0)
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.command);
}
