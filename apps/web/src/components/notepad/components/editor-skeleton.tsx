/**
 * Loading skeleton component for the code editor.
 * Features:
 * - Simulated toolbar interface
 * - Animated content placeholders
 * - Responsive layout matching editor
 *
 * 
 */

import { Skeleton } from '@/components/ui/skeleton';

const EditorSkeleton = () => (
  <div className="flex size-full flex-col bg-vessel-surface">
    {/* Top toolbar skeleton */}
    <div className="ide-panel-header flex items-center justify-between p-2">
      <div className="flex items-center gap-2">
        <Skeleton className="size-7 rounded-md bg-white/[0.04]" />
        <Skeleton className="h-7 w-28 rounded-md bg-white/[0.04]" />
      </div>
      <div className="flex items-center gap-2">
        <Skeleton className="size-7 rounded-md bg-white/[0.04]" />
        <Skeleton className="size-7 rounded-md bg-white/[0.04]" />
      </div>
    </div>

    {/* Editor content skeleton */}
    <div className="flex-1 space-y-3 p-4">
      <Skeleton className="h-3.5 w-3/4 rounded bg-white/[0.03]" />
      <Skeleton className="h-3.5 w-full rounded bg-white/[0.03]" />
      <Skeleton className="h-3.5 w-2/3 rounded bg-white/[0.03]" />
      <Skeleton className="h-3.5 w-5/6 rounded bg-white/[0.03]" />
      <Skeleton className="h-3.5 w-4/5 rounded bg-white/[0.03]" />
    </div>
  </div>
);

export { EditorSkeleton };
