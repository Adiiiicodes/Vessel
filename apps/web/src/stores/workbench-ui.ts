/**
 * What the workbench LOOKS like, kept apart from what the workspace IS.
 *
 * Two stores rather than one because the two have opposite lifetimes: the
 * workspace store is wiped and rebuilt every time a connection is made, and the
 * panel you had open should survive that. Keeping "which panel is visible"
 * beside "who is connected" means a reconnect closes the terminal.
 *
 * These flags were `useState` in the project page and were handed down to the
 * toolbar as three `Dispatch<SetStateAction<boolean>>` props, which is how the
 * toolbar came to re-render whenever anything at all happened on the page.
 */

'use client';

import { create } from 'zustand';

export interface WorkbenchUiStore {
  /** Text the user asked the AI to explain. Cleared when the panel consumes it. */
  aiSelection: string;
  showNotepad: boolean;
  showTerminal: boolean;
  showAIDoc: boolean;

  setAiSelection(selection: string): void;
  toggleNotepad(): void;
  toggleTerminal(): void;
  toggleAIDoc(): void;
  /** Ask the AI panel about a selection and make sure it is on screen. */
  explain(selection: string): void;
}

export const useWorkbenchUi = create<WorkbenchUiStore>()((set) => ({
  aiSelection: '',
  showNotepad: true,
  showTerminal: true,
  showAIDoc: true,

  setAiSelection: (aiSelection) => set({ aiSelection }),
  toggleNotepad: () => set((s) => ({ showNotepad: !s.showNotepad })),
  toggleTerminal: () => set((s) => ({ showTerminal: !s.showTerminal })),
  toggleAIDoc: () => set((s) => ({ showAIDoc: !s.showAIDoc })),
  explain: (aiSelection) => set({ aiSelection, showAIDoc: true }),
}));
