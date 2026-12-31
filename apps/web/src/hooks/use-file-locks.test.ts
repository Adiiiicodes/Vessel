import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useWorkspaceStore } from '@/stores/workspace';

import { confirmDiscard } from './use-file-locks';

const initial = useWorkspaceStore.getState();

describe('confirmDiscard', () => {
  let ask: ReturnType<typeof vi.fn<[], boolean>>;

  beforeEach(() => {
    useWorkspaceStore.setState(initial, true);
    const store = useWorkspaceStore.getState();
    store.openFile('a.ts', undefined, 'left');
    store.openFile('a.ts', undefined, 'right');
    store.markFileDirty('a.ts', true);
    ask = vi.fn(() => false);
    vi.stubGlobal('confirm', ask);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('closes one group of a split without asking', () => {
    expect(confirmDiscard('a.ts', 'left')).toBe(true);
    expect(ask).not.toHaveBeenCalled();
  });

  it('asks when no group is named, since the store closes it everywhere', () => {
    expect(confirmDiscard('a.ts')).toBe(false);
    expect(ask).toHaveBeenCalledOnce();
  });

  it('asks when the closing group is the only one showing it', () => {
    useWorkspaceStore.getState().closeFile('a.ts', 'right');
    expect(confirmDiscard('a.ts', 'left')).toBe(false);
    expect(ask).toHaveBeenCalledOnce();
  });
});
