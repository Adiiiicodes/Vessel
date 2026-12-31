import { cn } from '@/lib/utils';

/**
 * A placeholder with the SHAPE of what is coming.
 *
 * SKELETON HANDOFF. The point of a skeleton is that nothing moves when the
 * content arrives, so a caller builds one out of the same boxes, at the same
 * sizes, as the thing it stands in for, and the content fades in over it
 * (`animate-fade-in`) in the same place. The sweep is the `.skeleton` class in
 * `globals.css`; it is a gradient sliding across, not a pulse.
 */
function Skeleton({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return <div aria-hidden="true" className={cn('skeleton', className)} {...props} />;
}

export { Skeleton };
