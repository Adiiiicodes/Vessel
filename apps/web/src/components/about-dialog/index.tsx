/**
 * About dialog component that provides information about the application.
 * Features:
 * - Responsive dialog/drawer based on screen size
 * - Project description
 * - External links
 *
 *
 */

import {
  forwardRef,
  useCallback,
  useImperativeHandle,
  useState,
} from 'react';

import { SITE_DESCRIPTION, SITE_NAME } from '@/lib/constants';
import { useMediaQuery } from '@/hooks/use-media-query';
import { VesselMark } from '@/components/brand/wordmark';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer';
import { Separator } from '@/components/ui/separator';

import { ExternalLink } from './components/external-link';

interface AboutDialogRef {
  openDialog: () => void;
  closeDialog: () => void;
}

/** The title is the product's signature: the mark, then the name. The mark is
 *  the inline one, so it follows the theme and waits on no image request. */
const title = (
  <>
    <VesselMark className="size-8" />
    {SITE_NAME}
  </>
);
const titleClass = 'flex items-center gap-x-2.5 text-4xl leading-none';

const credits = (
  <div className="space-y-2 text-sm">
    <p className="text-vessel-muted">
      Made with 💕 by <span className="font-medium text-vessel-text">Vessel</span>
    </p>
    <nav className="flex flex-wrap gap-x-5 gap-y-1" aria-label="External links">
      <ExternalLink />
    </nav>
  </div>
);

const AboutDialog = forwardRef<AboutDialogRef>((_props, ref) => {
  const [isOpen, setIsOpen] = useState(false);

  const isDesktop = useMediaQuery('(min-width: 768px)');

  const openDialog = useCallback(() => setIsOpen(true), []);
  const closeDialog = useCallback(() => setIsOpen(false), []);

  // Expose openDialog and closeDialog to the parent component
  useImperativeHandle(ref, () => ({
    openDialog,
    closeDialog,
  }));

  if (isDesktop) {
    return (
      <Dialog open={isOpen} onOpenChange={setIsOpen} aria-label={`About ${SITE_NAME}`}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle className={titleClass}>{title}</DialogTitle>
            <DialogDescription className="pt-2 text-base text-vessel-dim">
              {SITE_DESCRIPTION}
            </DialogDescription>
          </DialogHeader>

          <Separator />

          {credits}

          <DialogFooter>
            <DialogClose asChild>
              <Button variant="secondary" aria-label="Close dialog">
                Close
              </Button>
            </DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Drawer open={isOpen} onOpenChange={setIsOpen} aria-label={`About ${SITE_NAME}`}>
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle className={titleClass}>{title}</DrawerTitle>
          <DrawerDescription className="pt-2 text-base text-vessel-dim">
            {SITE_DESCRIPTION}
          </DrawerDescription>
        </DrawerHeader>

        <div className="px-4">
          <Separator className="mb-4" aria-hidden="true" />
          {credits}
        </div>

        <DrawerFooter>
          <DrawerClose asChild>
            <Button variant="secondary" aria-label="Close drawer">
              Close
            </Button>
          </DrawerClose>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  );
});

AboutDialog.displayName = 'OpenPromptDialog';

export { AboutDialog, type AboutDialogRef };
