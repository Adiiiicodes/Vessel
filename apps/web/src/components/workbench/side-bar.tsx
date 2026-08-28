/**
 * The side bar: whichever view the activity bar has selected, at whatever width
 * you dragged it to, or nothing at all when it is collapsed.
 *
 * COLLAPSING IS NEW, and it is the fix for a defect worth naming. The project
 * page had
 *
 *     const [showFileExplorer] = useState(true);
 *
 * — a piece of state with no setter, read in four `cn(!showFileExplorer &&
 * 'hidden')` expressions that could therefore never be true. The explorer was
 * permanently visible and permanently "toggleable", and the compiler was
 * perfectly happy: an unused destructured setter is not an error, and an
 * always-true condition is not one either.
 *
 * The width is dragged with pointer events rather than a resizable-panel
 * library because it is one edge, it has to survive a collapse (a
 * percentage-based panel group forgets its size when a sibling unmounts), and
 * it is persisted in pixels.
 */

'use client';

import { useCallback, useEffect, useRef } from 'react';

import { GitBranch, Search } from 'lucide-react';

import { cn } from '@/lib/utils';
import { useRenderCount } from '@/hooks/use-render-count';
import {
  SIDE_BAR_MAX_WIDTH,
  SIDE_BAR_MIN_WIDTH,
  useWorkbenchUi,
} from '@/stores/workbench-ui';

import { AgentPanel } from './agent-panel';
import { ExplorerPanel } from './explorer-panel';
import { NotepadPanel } from './notepad-panel';
import { PlaceholderView } from './views/placeholder-view';
import { VoiceView } from './views/voice-view';

function ActiveView({ workspaceId }: { workspaceId: string }) {
  const activeView = useWorkbenchUi((s) => s.activeView);

  switch (activeView) {
    case 'explorer':
      return <ExplorerPanel />;
    case 'agent':
      return <AgentPanel />;
    case 'voice':
      return <VoiceView />;
    case 'notes':
      return <NotepadPanel workspaceId={workspaceId} />;
    case 'search':
      return (
        <PlaceholderView title="Search" Icon={Search}>
          Workspace search needs a server-side grep over the container’s
          filesystem, and the socket contract has no event for one yet. The file
          tree’s own filter is the nearest thing that exists today.
        </PlaceholderView>
      );
    case 'scm':
      return (
        <PlaceholderView title="Source Control" Icon={GitBranch}>
          Git lives inside the workspace container. Until the hub exposes status
          and diff events, <code className="font-mono text-vessel-muted">git</code>{' '}
          in the terminal is the whole of source control here.
        </PlaceholderView>
      );
  }
}

export function SideBar({ workspaceId }: { workspaceId: string }) {
  useRenderCount('side-bar');

  const collapsed = useWorkbenchUi((s) => s.sideBarCollapsed);
  const width = useWorkbenchUi((s) => s.sideBarWidth);
  const setSideBarWidth = useWorkbenchUi((s) => s.setSideBarWidth);

  const dragging = useRef(false);
  const asideRef = useRef<HTMLElement>(null);

  const onPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    dragging.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
  }, []);

  const onPointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!dragging.current) return;
      const left = asideRef.current?.getBoundingClientRect().left ?? 0;
      setSideBarWidth(event.clientX - left);
    },
    [setSideBarWidth],
  );

  const onPointerUp = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    dragging.current = false;
    event.currentTarget.releasePointerCapture(event.pointerId);
  }, []);

  // Keyboard resize, because a drag handle that only responds to a pointer is
  // not a control for everybody.
  const onKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      const step = event.shiftKey ? 40 : 10;
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        setSideBarWidth(width - step);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        setSideBarWidth(width + step);
      }
    },
    [setSideBarWidth, width],
  );

  useEffect(() => {
    if (collapsed) dragging.current = false;
  }, [collapsed]);

  if (collapsed) return null;

  return (
    <aside
      ref={asideRef}
      data-testid="side-bar"
      aria-label="Side bar"
      className="flex h-full shrink-0 border-r border-white/[0.06] bg-vessel-surface"
      style={{ width }}
    >
      <div className="min-w-0 flex-1 overflow-hidden">
        <ActiveView workspaceId={workspaceId} />
      </div>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize side bar"
        aria-valuenow={width}
        aria-valuemin={SIDE_BAR_MIN_WIDTH}
        aria-valuemax={SIDE_BAR_MAX_WIDTH}
        tabIndex={0}
        data-testid="side-bar-resize"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onKeyDown={onKeyDown}
        className={cn(
          'w-1 cursor-col-resize bg-transparent transition-colors',
          'hover:bg-vessel-accent/40 focus-visible:bg-vessel-accent/60 focus-visible:outline-none',
        )}
      />
    </aside>
  );
}
