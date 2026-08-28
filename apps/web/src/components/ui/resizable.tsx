'use client';

import { GripVertical } from 'lucide-react';
import * as ResizablePrimitive from 'react-resizable-panels';

import { cn } from '@/lib/utils';

const ResizablePanelGroup = ({
  className,
  ...props
}: React.ComponentProps<typeof ResizablePrimitive.PanelGroup>) => (
  <ResizablePrimitive.PanelGroup
    className={cn(
      'flex h-full w-full data-[panel-group-direction=vertical]:flex-col',
      className,
    )}
    {...props}
  />
);

const ResizablePanel = ResizablePrimitive.Panel;

const ResizableHandle = ({
  withHandle,
  className,
  ...props
}: React.ComponentProps<typeof ResizablePrimitive.PanelResizeHandle> & {
  withHandle?: boolean;
}) => (
  <ResizablePrimitive.PanelResizeHandle
    className={cn(
      `relative flex w-px items-center justify-center bg-white/[0.06]
      transition-all duration-200 hover:bg-vessel-accent/20
      after:absolute after:inset-y-0 after:left-1/2 after:w-2 after:-translate-x-1/2
      focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-vessel-accent/30
      data-[resize-handle-active]:bg-vessel-accent/40
      data-[panel-group-direction=vertical]:h-px
      data-[panel-group-direction=vertical]:w-full
      data-[panel-group-direction=vertical]:after:left-0
      data-[panel-group-direction=vertical]:after:h-2
      data-[panel-group-direction=vertical]:after:w-full
      data-[panel-group-direction=vertical]:after:-translate-y-1/2
      data-[panel-group-direction=vertical]:after:translate-x-0
      [&[data-panel-group-direction=vertical]>div]:rotate-90`,
      className,
    )}
    {...props}
  >
    {withHandle && (
      <div className="z-10 flex h-4 w-3 items-center justify-center rounded-sm border border-white/[0.08] bg-vessel-elevated">
        <GripVertical className="h-2.5 w-2.5 text-vessel-muted" />
      </div>
    )}
  </ResizablePrimitive.PanelResizeHandle>
);

export { ResizablePanelGroup, ResizablePanel, ResizableHandle };
