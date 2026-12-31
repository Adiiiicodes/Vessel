'use client';

import { useTheme } from 'next-themes';
import { Toaster as Sonner } from 'sonner';

import { cn } from '@/lib/utils';

type ToasterProps = React.ComponentProps<typeof Sonner>;

/**
 * The toaster.
 *
 * THE SURFACE COMES IN THROUGH SONNER'S OWN VARIABLES, not through classes.
 * Sonner paints a toast from `--normal-bg`, `--normal-border` and
 * `--normal-text`, and picks their values from its own `data-theme`, which
 * follows the operating system and not the class the workbench puts on the
 * document. Set here, on the element that owns them, they are the palette's
 * in either theme, and only the toasts sonner styles read them: a
 * `toast.custom()` brings its own surface and is left alone.
 *
 * SUCCESS, ERROR, WARNING AND INFO ARE TOLD APART BY THE ICON'S COLOUR. The
 * toast itself stays one surface, so a stack of them reads as one thing.
 */
const Toaster = ({ className, style, ...props }: ToasterProps) => {
  const { theme = 'system' } = useTheme();

  return (
    <Sonner
      theme={theme as ToasterProps['theme']}
      className={cn('font-sans', className)}
      style={
        {
          '--normal-bg': 'var(--vessel-elevated)',
          '--normal-border': 'var(--vessel-border-strong)',
          '--normal-text': 'var(--vessel-text)',
          '--border-radius': '0.75rem',
          ...style,
        } as React.CSSProperties
      }
      toastOptions={{
        classNames: {
          toast: 'data-[styled=true]:shadow-float',
          description: 'text-vessel-muted',
          success: '[&_[data-icon]]:text-vessel-ok',
          error: '[&_[data-icon]]:text-vessel-danger',
          warning: '[&_[data-icon]]:text-vessel-warn',
          info: '[&_[data-icon]]:text-vessel-accent-2',
          loader: '[&_.sonner-loading-bar]:bg-vessel-muted',
          // Sonner styles its buttons with more specificity than a class has.
          actionButton:
            '!rounded-full !bg-vessel-accent !px-3 !font-semibold !text-vessel-on-accent',
          cancelButton:
            '!rounded-full !bg-vessel-text/[0.09] !px-3 !font-semibold !text-vessel-text',
          closeButton: '!border-vessel-line-strong !bg-vessel-elevated !text-vessel-dim',
        },
      }}
      {...props}
    />
  );
};

export { Toaster };
