/**
 * What the editor area shows while Monaco is loading: a spinner and one line,
 * centred on the editor's own canvas.
 *
 * It fills the editor and nothing else. `@monaco-editor/react` renders this
 * inside the container the editor is about to occupy, so there is nothing for
 * it to cover and no reason for it to float.
 */

import { memo } from 'react';

import { Spinner } from '@/components/spinner';

export const LoadingCard = memo(() => (
  <div className="flex size-full items-center justify-center gap-x-2.5 bg-vessel-bg text-[0.8125rem] text-vessel-muted">
    <Spinner size="sm" variant="muted" />
    Setting up the editor…
  </div>
));

LoadingCard.displayName = 'LoadingCard';
