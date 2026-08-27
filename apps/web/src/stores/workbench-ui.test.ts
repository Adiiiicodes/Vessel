/**
 * The layout store's two decisions.
 *
 * Everything else in this store is `set({ x })`. What is worth pinning down is
 * that an activity-bar icon TOGGLES its own view rather than selecting it — the
 * behaviour the browser check drives and the reason `selectView` is not a
 * setter — and that a dragged width cannot leave the side bar unusably narrow
 * or wider than the window, since the value is persisted and would come back
 * broken on the next load.
 */

import { beforeEach, describe, expect, it } from 'vitest';

import {
  SIDE_BAR_MAX_WIDTH,
  SIDE_BAR_MIN_WIDTH,
  useWorkbenchUi,
} from './workbench-ui';

beforeEach(() => {
  useWorkbenchUi.setState({
    activeView: 'explorer',
    sideBarCollapsed: false,
    sideBarWidth: 260,
    panelCollapsed: false,
    panelTab: 'terminal',
    aiSelection: '',
  });
});

describe('the activity bar is a set of toggles', () => {
  it('collapses the side bar when the ACTIVE view is selected again', () => {
    useWorkbenchUi.getState().selectView('explorer');
    expect(useWorkbenchUi.getState().sideBarCollapsed).toBe(true);
    expect(useWorkbenchUi.getState().activeView).toBe('explorer');
  });

  it('re-opens on the same view when it is selected once more', () => {
    useWorkbenchUi.getState().selectView('explorer');
    useWorkbenchUi.getState().selectView('explorer');
    expect(useWorkbenchUi.getState().sideBarCollapsed).toBe(false);
  });

  it('switching to a DIFFERENT view opens the side bar rather than toggling it', () => {
    useWorkbenchUi.setState({ sideBarCollapsed: true });
    useWorkbenchUi.getState().selectView('agent');
    expect(useWorkbenchUi.getState()).toMatchObject({
      activeView: 'agent',
      sideBarCollapsed: false,
    });
  });

  it('explain() brings the agent view into sight with the selection', () => {
    useWorkbenchUi.setState({ sideBarCollapsed: true, activeView: 'explorer' });
    useWorkbenchUi.getState().explain('const x = 1');
    expect(useWorkbenchUi.getState()).toMatchObject({
      aiSelection: 'const x = 1',
      activeView: 'agent',
      sideBarCollapsed: false,
    });
  });
});

describe('the side bar width is clamped', () => {
  it('refuses a width narrower than the minimum', () => {
    useWorkbenchUi.getState().setSideBarWidth(4);
    expect(useWorkbenchUi.getState().sideBarWidth).toBe(SIDE_BAR_MIN_WIDTH);
  });

  it('refuses a width wider than the maximum', () => {
    useWorkbenchUi.getState().setSideBarWidth(5000);
    expect(useWorkbenchUi.getState().sideBarWidth).toBe(SIDE_BAR_MAX_WIDTH);
  });

  it('rounds, so the persisted value is a whole pixel', () => {
    useWorkbenchUi.getState().setSideBarWidth(301.6);
    expect(useWorkbenchUi.getState().sideBarWidth).toBe(302);
  });
});

describe('the panel', () => {
  it('revealing a tab opens the panel as well as selecting the tab', () => {
    useWorkbenchUi.setState({ panelCollapsed: true });
    useWorkbenchUi.getState().revealPanelTab('output');
    expect(useWorkbenchUi.getState()).toMatchObject({
      panelTab: 'output',
      panelCollapsed: false,
    });
  });

  it('does not persist the AI selection — it is a request, not a layout', () => {
    // `partialize` is what decides this; asserting on it directly is the only
    // way to notice a field being added to the persisted set by accident.
    const persisted = useWorkbenchUi.persist.getOptions().partialize?.({
      ...useWorkbenchUi.getState(),
      aiSelection: 'secret',
    });
    expect(persisted).not.toHaveProperty('aiSelection');
  });
});
