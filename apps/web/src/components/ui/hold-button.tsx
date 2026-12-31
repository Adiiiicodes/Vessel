'use client';

/**
 * HOLD TO CONFIRM.
 *
 * A button for the things that cannot be taken back. A press does nothing; the
 * press has to be HELD, and a fill crosses the button for as long as it is, so
 * the time left is something you can see. Let go early and it retracts. It is
 * a confirmation that costs no dialog, no second target to aim at and no
 * "are you sure" to read, and it cannot be satisfied by a stray click.
 *
 * THREE WAYS IN, because a guard that only a mouse can pass is not a guard, it
 * is a wall:
 *
 *   pointer    press and hold.
 *   keyboard   hold Enter or Space. The key's own click is suppressed, so a
 *              tap of Enter cannot bypass the hold.
 *   assistive  a click that no pointer made (`detail === 0`) and that the key
 *   technology handling above did not produce is a screen reader's "activate".
 *              Those users have already made a deliberate gesture to get here,
 *              and a timed hold is not something every one of them can do, so
 *              it confirms at once.
 *
 * Under `prefers-reduced-motion` the fill does not travel (the stylesheet
 * collapses the transition) but the hold still applies: the safety is the
 * time, the motion is only the picture of it.
 */

import * as React from 'react';

import { cn } from '@/lib/utils';

export interface HoldButtonProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'onClick'> {
  /** Runs once the button has been held for `holdMs`. */
  onConfirm: () => void;
  /** Runs when it was let go too early, so the caller can say what to do. */
  onReleaseEarly?: () => void;
  holdMs?: number;
}

const HoldButton = React.forwardRef<HTMLButtonElement, HoldButtonProps>(
  (
    { onConfirm, onReleaseEarly, holdMs = 900, className, children, disabled, style, ...props },
    ref,
  ) => {
    const [holding, setHolding] = React.useState(false);
    const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);

    const stop = React.useCallback(
      (early: boolean) => {
        if (timer.current === null) return;
        clearTimeout(timer.current);
        timer.current = null;
        setHolding(false);
        if (early) onReleaseEarly?.();
      },
      [onReleaseEarly],
    );

    const start = React.useCallback(() => {
      if (disabled || timer.current !== null) return;
      setHolding(true);
      timer.current = setTimeout(() => {
        timer.current = null;
        setHolding(false);
        onConfirm();
      }, holdMs);
    }, [disabled, holdMs, onConfirm]);

    React.useEffect(
      () => () => {
        if (timer.current !== null) clearTimeout(timer.current);
      },
      [],
    );

    const isHoldKey = (key: string): boolean => key === 'Enter' || key === ' ';

    return (
      <button
        type="button"
        {...props}
        ref={ref}
        disabled={disabled}
        data-holding={holding ? 'true' : undefined}
        onPointerDown={(event) => {
          if (event.button === 0) start();
        }}
        onPointerUp={() => stop(true)}
        onPointerLeave={() => stop(false)}
        onPointerCancel={() => stop(false)}
        onKeyDown={(event) => {
          if (!isHoldKey(event.key)) return;
          event.preventDefault();
          if (!event.repeat) start();
        }}
        onKeyUp={(event) => {
          if (!isHoldKey(event.key)) return;
          event.preventDefault();
          stop(true);
        }}
        onBlur={() => stop(false)}
        onClick={(event) => {
          if (event.detail === 0) onConfirm();
        }}
        className={cn('relative overflow-hidden', className)}
        style={{ ...style, '--hold-ms': `${holdMs}ms` } as React.CSSProperties}
      >
        <span aria-hidden="true" className="hold-fill" />
        <span className="relative inline-flex items-center justify-center gap-[inherit]">
          {children}
        </span>
      </button>
    );
  },
);
HoldButton.displayName = 'HoldButton';

export { HoldButton };
