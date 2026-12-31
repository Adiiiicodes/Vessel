'use client';

import * as React from 'react';

import * as PopoverPrimitive from '@radix-ui/react-popover';

import { cn } from '@/lib/utils';

const Popover = PopoverPrimitive.Root;

const PopoverTrigger = PopoverPrimitive.Trigger;

const PopoverContent = React.forwardRef<
  React.ComponentRef<typeof PopoverPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Content>
>(({ className, align = 'center', sideOffset = 4, ...props }, ref) => (
  <PopoverPrimitive.Portal>
    <PopoverPrimitive.Content
      ref={ref}
      align={align}
      sideOffset={sideOffset}
      // `fill-mode-backwards`: a popover left holding the pop-in's transform
      // would be the containing block of anything fixed inside it. The last
      // class styles the WRAPPER Radix positions and measures: `globals.css`
      // makes every `body > div` full height, which a portalled wrapper is.
      className={cn(
        `z-50 w-72 origin-[var(--radix-popover-content-transform-origin)]
        animate-pop-in rounded-xl border border-vessel-line-strong bg-popover p-4
        text-popover-foreground shadow-float outline-none fill-mode-backwards
        data-[state=closed]:animate-out data-[state=closed]:fade-out-0
        data-[state=closed]:zoom-out-95 data-[state=closed]:ease-out
        [[data-radix-popper-content-wrapper]:has(>&)]:h-auto`,
        className,
      )}
      {...props}
    />
  </PopoverPrimitive.Portal>
));
PopoverContent.displayName = PopoverPrimitive.Content.displayName;

export { Popover, PopoverTrigger, PopoverContent };
