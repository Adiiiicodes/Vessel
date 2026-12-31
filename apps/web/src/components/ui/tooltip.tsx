'use client';

import * as React from 'react';

import * as TooltipPrimitive from '@radix-ui/react-tooltip';

import { cn } from '@/lib/utils';

const TooltipProvider = TooltipPrimitive.Provider;

const Tooltip = TooltipPrimitive.Root;

const TooltipTrigger = TooltipPrimitive.Trigger;

const TooltipContent = React.forwardRef<
  React.ComponentRef<typeof TooltipPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Content>
>(({ className, sideOffset = 4, ...props }, ref) => (
  <TooltipPrimitive.Portal>
    <TooltipPrimitive.Content
      ref={ref}
      sideOffset={sideOffset}
      // The last class styles the WRAPPER Radix positions and measures:
      // `globals.css` makes every `body > div` full height, which a portalled
      // wrapper is, and a tooltip that opens upward would be placed as though
      // it were as tall as the window.
      className={cn(
        `z-50 origin-[var(--radix-tooltip-content-transform-origin)] animate-pop-in
        overflow-hidden rounded-lg bg-vessel-text px-2.5 py-1 text-xs font-medium
        text-vessel-bg data-[state=closed]:animate-out data-[state=closed]:fade-out-0
        data-[state=closed]:zoom-out-95 data-[state=closed]:ease-out
        [[data-radix-popper-content-wrapper]:has(>&)]:h-auto`,
        className,
      )}
      {...props}
    />
  </TooltipPrimitive.Portal>
));
TooltipContent.displayName = TooltipPrimitive.Content.displayName;

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider };
