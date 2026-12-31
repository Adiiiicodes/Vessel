/**
 * The shape of a view that is a heading and an honest sentence.
 *
 * Two of the six activity-bar destinations have no implementation yet and one
 * of them cannot have one from the browser alone. A placeholder that says WHICH
 * — and what it is waiting for — is worth more than an empty pane that looks
 * broken, and considerably more than an icon that does nothing when clicked.
 */

interface PlaceholderViewProps {
  title: string;
  /** What is missing, in one sentence, naming the thing it waits on. */
  children: React.ReactNode;
}

export function PlaceholderView({ title, children }: PlaceholderViewProps) {
  return (
    <div className="flex h-full flex-col">
      <header className="view-header">{title}</header>
      <p className="max-w-prose p-3 text-[0.8125rem] leading-relaxed text-vessel-muted">
        {children}
      </p>
    </div>
  );
}
