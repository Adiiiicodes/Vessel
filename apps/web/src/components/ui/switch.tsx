'use client';

import * as React from 'react';

import * as SwitchPrimitives from '@radix-ui/react-switch';

import { cn } from '@/lib/utils';

/**
 * The switch.
 *
 * TOGGLE SQUASH. The thumb is not a rigid disc: while it is held it flattens
 * toward the side it is about to leave, and when it is let go it travels on the
 * product's spring and overshoots a little before it settles. The width change
 * is anchored to the edge it rests against (`origin-left` / `origin-right`), so
 * the squash reads as pressure rather than as the thumb growing. Pure CSS: the
 * global reduced-motion rule turns the whole thing into an instant swap.
 */
const Switch = React.forwardRef<
  React.ComponentRef<typeof SwitchPrimitives.Root>,
  React.ComponentPropsWithoutRef<typeof SwitchPrimitives.Root>
>(({ className, ...props }, ref) => (
  <SwitchPrimitives.Root
    className={cn(
      `group peer inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full p-0.5
      transition-colors duration-200 ring-offset-background
      focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2
      disabled:cursor-not-allowed disabled:opacity-50
      data-[state=checked]:bg-primary data-[state=unchecked]:bg-vessel-text/20`,
      className,
    )}
    {...props}
    ref={ref}
  >
    <SwitchPrimitives.Thumb
      className={cn(
        `pointer-events-none block h-5 w-5 rounded-full bg-vessel-text shadow-sm
        transition-[transform,width] duration-300 ease-spring
        data-[state=unchecked]:origin-left data-[state=unchecked]:translate-x-0
        data-[state=checked]:origin-right data-[state=checked]:translate-x-5
        data-[state=checked]:bg-vessel-on-accent
        group-active:w-7 group-active:data-[state=checked]:translate-x-3`,
      )}
    />
  </SwitchPrimitives.Root>
));
Switch.displayName = SwitchPrimitives.Root.displayName;

export { Switch };
