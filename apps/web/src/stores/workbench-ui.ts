/**
 * What the workbench LOOKS like, kept apart from what the workspace IS.
 *
 * Two stores rather than one because the two have opposite lifetimes: the
 * workspace store is wiped and rebuilt every time a connection is made, and the
 * panel you had open should survive that. Keeping "which view is showing"
 * beside "who is connected" means a reconnect closes your terminal.
 *
 * THE LAYOUT IS PERSISTED, and `skipHydration` is not optional. Next renders
 * this page on the server, where there is no localStorage; if the persist
 * middleware read the stored layout during module initialisation, the client's
 * first render would disagree with the server's HTML and React would throw a
 * hydration error on a page that had been working. So the store starts at its
 * defaults on both sides and `<Workbench/>` calls `rehydrate()` in an effect —
 * one frame of default layout, then the layout you left.
 */

'use client';

import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

/** The five activity-bar destinations, plus the shared notes. */
export type ActivityView = 'explorer' | 'search' | 'scm' | 'agent' | 'voice' | 'notes';

export type PanelTab = 'terminal' | 'problems' | 'output';

export const SIDE_BAR_MIN_WIDTH = 170;
export const SIDE_BAR_MAX_WIDTH = 640;
export const SIDE_BAR_DEFAULT_WIDTH = 260;

export interface WorkbenchUiStore {
  activeView: ActivityView;
  sideBarCollapsed: boolean;
  sideBarWidth: number;
  panelCollapsed: boolean;
  panelTab: PanelTab;
  /** Text the user asked the AI to explain. Cleared when the panel consumes it. */
  aiSelection: string;

  /**
   * Clicking the icon of the view you are already on COLLAPSES the side bar,
   * which is what every editor with an activity bar does — the icon is a toggle
   * for its view, not a radio button.
   */
  selectView(view: ActivityView): void;
  /** Show a view and make sure the side bar is open, whatever it was. */
  revealView(view: ActivityView): void;
  toggleSideBar(): void;
  setSideBarWidth(width: number): void;
  togglePanel(): void;
  setPanelTab(tab: PanelTab): void;
  /** Select a panel tab and make sure the panel is open. */
  revealPanelTab(tab: PanelTab): void;
  setAiSelection(selection: string): void;
  /** Ask the AI about a selection and bring its view into sight. */
  explain(selection: string): void;
}

function clampWidth(width: number): number {
  return Math.min(SIDE_BAR_MAX_WIDTH, Math.max(SIDE_BAR_MIN_WIDTH, Math.round(width)));
}

export const useWorkbenchUi = create<WorkbenchUiStore>()(
  persist(
    (set) => ({
      activeView: 'explorer',
      sideBarCollapsed: false,
      sideBarWidth: SIDE_BAR_DEFAULT_WIDTH,
      panelCollapsed: false,
      panelTab: 'terminal',
      aiSelection: '',

      selectView: (view) =>
        set((s) =>
          s.activeView === view && !s.sideBarCollapsed
            ? { sideBarCollapsed: true }
            : { activeView: view, sideBarCollapsed: false },
        ),

      revealView: (view) => set({ activeView: view, sideBarCollapsed: false }),

      toggleSideBar: () => set((s) => ({ sideBarCollapsed: !s.sideBarCollapsed })),

      setSideBarWidth: (width) => set({ sideBarWidth: clampWidth(width) }),

      togglePanel: () => set((s) => ({ panelCollapsed: !s.panelCollapsed })),

      setPanelTab: (panelTab) => set({ panelTab }),

      revealPanelTab: (panelTab) => set({ panelTab, panelCollapsed: false }),

      setAiSelection: (aiSelection) => set({ aiSelection }),

      explain: (aiSelection) =>
        set({ aiSelection, activeView: 'agent', sideBarCollapsed: false }),
    }),
    {
      name: 'vessel:workbench-ui',
      storage: createJSONStorage(() => localStorage),
      // `aiSelection` is deliberately absent: it is a transient request, and
      // restoring last week's selection into the AI panel on load is noise.
      partialize: (s) => ({
        activeView: s.activeView,
        sideBarCollapsed: s.sideBarCollapsed,
        sideBarWidth: s.sideBarWidth,
        panelCollapsed: s.panelCollapsed,
        panelTab: s.panelTab,
      }),
      skipHydration: true,
    },
  ),
);
