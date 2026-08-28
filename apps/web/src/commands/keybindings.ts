/**
 * ONE window keydown listener for the whole application.
 *
 * There were five. The workbench owned Mod+B and Mod+J, the tab strip owned
 * Mod+W and Mod+\ — twice, once per editor group — and the toolbar owned Mod+Q
 * and Mod+,. Each was correct alone and the set was not: two tab strips both
 * listening on `window` meant one Mod+W closed two tabs, and the fix in the
 * source was `stopImmediatePropagation`, which is a component defending itself
 * against a copy of itself. That is the shape of a missing dispatcher.
 *
 * MONACO KEEPS ITS OWN CHORDS. The editor is a text editor with a keymap of its
 * own — Mod+D, Mod+/, Mod+F, every cursor motion — and a global listener that
 * swallowed those would be a regression dressed as a feature. So the rule here
 * is narrow and mechanical: while focus is inside a Monaco editor, this
 * listener handles ONLY commands marked `scope: 'global'`. Commands marked
 * `scope: 'editor'` are registered on the editor instance itself (see
 * `useEditorCommands`) and fire through Monaco's own dispatcher.
 *
 * That is what makes Ctrl+S send exactly one `file:write`. With focus in the
 * editor, Monaco's action runs and this listener stands down; with focus in the
 * explorer or the terminal, Monaco never sees the key and this listener runs
 * it. Exactly one of the two, never both, and never neither.
 */

'use client';

import { useEffect } from 'react';

import { chordFromEvent, chordKey, chordTable } from './registry';

/** Keys that are text input, not commands, whatever modifiers are held. */
function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

/**
 * Is focus inside a Monaco editor?
 *
 * By DOM ancestry rather than by asking the editor, because this listener does
 * not hold an editor reference and there can be two of them. `.monaco-editor`
 * is the class the library puts on its root and has been stable across the
 * versions this project has used.
 */
export function isInMonaco(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && target.closest('.monaco-editor') !== null;
}

/**
 * Install the one listener.
 *
 * Capture phase, matching what the workbench and the tab strip already did, so
 * a chord is decided before a focused widget can act on it. Registered once for
 * the life of the workbench: the chord table is rebuilt per keystroke from the
 * registry, so a command registered later needs no re-subscription.
 */
export function useKeybindings(): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // A bare key is never a command here. Every binding in the table carries
      // Mod or Alt, and F-keys are the exception that has to be spelled out.
      const functionKey = /^f\d{1,2}$/i.test(event.key);
      if (!event.ctrlKey && !event.metaKey && !event.altKey && !functionKey) return;

      const chord = chordFromEvent(event);
      const command = chordTable().get(chordKey(chord));
      if (!command) return;

      // Monaco owns its own editing chords; `editor` commands are registered on
      // the instance and would otherwise fire twice.
      if (command.scope === 'editor' && isInMonaco(event.target)) return;

      // A text field keeps its own Alt/F2 behaviour, but Mod chords are still
      // commands — Ctrl+S in the rename box should save, not insert an S.
      if (isTypingTarget(event.target) && !(event.ctrlKey || event.metaKey)) return;

      if (command.enablement?.() === false) return;

      event.preventDefault();
      event.stopPropagation();
      void command.handler();
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);
}

/**
 * A NOTE ON THE EDITOR SIDE OF `scope: 'editor'`, WHICH IS NOT SYMMETRIC.
 *
 * The plan for T090 was for editor-scoped commands to be registered onto the
 * Monaco instance from this same table via `editor.addCommand`, so that one
 * definition fed two dispatchers. It is not wired, and the honest reason is
 * that the only editor-scoped command today — `file.save` — is ALREADY
 * registered on the editor, by `editor-service.handleOnMount`, as a Monaco
 * action with `CtrlCmd | KeyS` on it (T085). Adding a second registration for
 * the same chord would save the file twice, which is the exact defect
 * `scope` exists to prevent.
 *
 * So `scope: 'editor'` currently means one thing and means it precisely: MONACO
 * ALREADY OWNS THIS CHORD, so the window listener above must stand down while
 * the editor has focus. That is what makes Ctrl+S emit one `file:write` and not
 * two, and it is checked in the browser rather than assumed.
 *
 * What is genuinely left undone is that there are still two implementations of
 * saving — `commands/defaults.ts`'s `saveFile` for the out-of-editor path and
 * the code editor's own `handleSave` for the in-editor one. They agree today.
 * Making Monaco's action dispatch `executeCommand('file.save')` would collapse
 * them, and the reason it is not done here is that `models.test.tsx` drives
 * that action against a standalone `<EditorPanel/>` that has no registry
 * mounted, so the change is a test-harness change as much as a source one and
 * belongs in its own commit rather than tacked onto this one.
 */
