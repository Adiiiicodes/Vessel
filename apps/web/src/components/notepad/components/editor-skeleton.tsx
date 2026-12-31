/**
 * What the Notes view shows while the Markdown editor's chunk is loading.
 *
 * It is drawn from the editor's own boxes: the toolbar's wrapped rows of 28px
 * controls with a hairline under them, then a heading and a few lines of text
 * at the note's padding. The editor fades in over it in the same place.
 */

import { Skeleton } from '@/components/ui/skeleton';

const EditorSkeleton = () => (
  <div className="flex size-full flex-col bg-vessel-surface">
    <span className="sr-only">Loading notes…</span>

    <div className="flex flex-wrap gap-0.5 border-b border-vessel-line px-2 py-1">
      {Array.from({ length: 22 }, (_, i) => (
        <Skeleton key={i} className="size-7" />
      ))}
    </div>

    <div className="flex-1 space-y-3 p-4">
      <Skeleton className="h-8 w-2/3" />
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-4 w-5/6" />
      <Skeleton className="h-4 w-3/4" />
    </div>
  </div>
);

export { EditorSkeleton };
