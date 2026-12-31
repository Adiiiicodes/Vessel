import * as React from 'react';

import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';

import { cn } from '@/lib/utils';

/**
 * The button.
 *
 * A PILL, ALWAYS. In this interface a full radius means "you can press this"
 * and nothing else gets one, so the shape does the work a hover state usually
 * has to. It gives a few percent under the finger (`active:scale`) on the
 * product's one spring, which is what makes it feel like a thing rather than a
 * region.
 */
const buttonVariants = cva(
  `relative inline-flex select-none items-center justify-center gap-2 overflow-hidden whitespace-nowrap rounded-full
   text-sm font-semibold ring-offset-background
   transition-[transform,background-color,color,border-color,filter] duration-200 ease-spring
   focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2
   active:scale-[0.96] disabled:pointer-events-none disabled:opacity-50
   aria-busy:pointer-events-none aria-busy:opacity-100
   [&_svg]:pointer-events-none [&_svg]:shrink-0`,
  {
    variants: {
      variant: {
        default: 'bg-primary text-primary-foreground hover:brightness-110',
        destructive: 'bg-destructive text-destructive-foreground hover:brightness-110',
        outline:
          'border border-input bg-transparent text-foreground hover:border-vessel-text/40 hover:bg-vessel-text/[0.06]',
        secondary: 'bg-vessel-text/[0.09] text-foreground hover:bg-vessel-text/[0.15]',
        ghost: 'text-vessel-dim hover:bg-vessel-text/[0.08] hover:text-foreground',
        link: 'rounded-sm text-primary underline-offset-4 hover:underline active:scale-100',
      },
      size: {
        default: 'h-10 px-5',
        sm: 'h-8 px-3.5 text-[0.8125rem]',
        lg: 'h-12 px-7 text-base',
        icon: 'size-10',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
  /**
   * BUTTON TO PROGRESS. While `busy` the button stops taking presses and a
   * band of light travels through it, so the control that started the work is
   * also the thing reporting on it: no spinner beside it, no layout shift, and
   * the label is free to say what is happening. It is indeterminate on purpose:
   * the requests behind these buttons report no percentage, and a bar that
   * crept toward a number nobody measured would be a made-up one.
   */
  busy?: boolean;
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, busy = false, children, ...props }, ref) => {
    const classes = cn(buttonVariants({ variant, size, className }));

    // A slotted child owns its own content, so there is nowhere to put the
    // band; `busy` is a property of real buttons only.
    if (asChild) {
      return (
        <Slot className={classes} ref={ref} {...props}>
          {children}
        </Slot>
      );
    }

    return (
      <button
        className={classes}
        ref={ref}
        {...props}
        disabled={props.disabled || busy}
        aria-busy={busy || undefined}
      >
        {children}
        {busy && <span aria-hidden="true" className="button-progress" />}
      </button>
    );
  },
);
Button.displayName = 'Button';

export { Button, buttonVariants };
