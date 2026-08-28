/**
 * The shape of a view that is a heading and an honest sentence.
 *
 * Two of the six activity-bar destinations have no implementation yet and one
 * of them cannot have one from the browser alone. A placeholder that says WHICH
 * — and what it is waiting for — is worth more than an empty pane that looks
 * broken, and considerably more than an icon that does nothing when clicked.
 */

import type { LucideIcon } from 'lucide-react';

interface PlaceholderViewProps {
  title: string;
  Icon: LucideIcon;
  /** What is missing, in one sentence, naming the thing it waits on. */
  children: React.ReactNode;
}

export function PlaceholderView({ title, Icon, children }: PlaceholderViewProps) {
  return (
    <div className="flex h-full flex-col">
      <header className="ide-panel-header flex items-center gap-x-1.5 px-3 py-2 text-[11px] font-semibold uppercase tracking-widest text-vessel-muted">
        {title}
      </header>
      <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
        <Icon className="size-7 text-vessel-muted/40" aria-hidden="true" />
        <p className="text-[12px] leading-relaxed text-vessel-muted">{children}</p>
      </div>
    </div>
  );
}
