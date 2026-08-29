/**
 * Confirmation dialog component for leaving project.
 * Features:
 * - Responsive dialog/drawer based on screen size
 * - Project leaving confirmation
 * - Leave action handling
 */

import { forwardRef, useCallback, useImperativeHandle, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { toast } from 'sonner';

import { api, isApiError } from '@/lib/api-client';
import { disconnectSocket } from '@/lib/socket';
import { useMediaQuery } from '@/hooks/use-media-query';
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

const DEFAULT_TITLE = 'Are you sure you want to leave this project?';
const DEFAULT_DESCRIPTION =
  'You can always rejoin this project from your team dashboard.';

interface LeaveDialogRef {
  openDialog: () => void;
  closeDialog: () => void;
}

const LeaveDialog = forwardRef<LeaveDialogRef>((props, ref) => {
  const [isOpen, setIsOpen] = useState(false);
  const [isLeaving, setIsLeaving] = useState(false);
  const params = useParams();
  const router = useRouter();
  const projectId = String(params.projectId || '');

  const isDesktop = useMediaQuery('(min-width: 768px)');

  const handleLeaveProject = useCallback(async () => {
    if (!projectId || isLeaving) return;

    setIsLeaving(true);

    try {
      await api.post(`/workspaces/${projectId}/container/stop`, { pause: false });
    } catch (error) {
      setIsLeaving(false);
      toast.error(
        isApiError(error)
          ? error.error
          : 'Failed to stop the project container',
      );
      return;
    }

    disconnectSocket();
    router.push('/dashboard');
    router.refresh();
  }, [isLeaving, projectId, router]);

  const openDialog = useCallback(() => setIsOpen(true), []);
  const closeDialog = useCallback(() => setIsOpen(false), []);

  // Expose openDialog and closeDialog to the parent component
  useImperativeHandle(ref, () => ({
    openDialog,
    closeDialog,
  }));

  if (isDesktop) {
    return (
      <Dialog
        open={isOpen}
        onOpenChange={setIsOpen}
        aria-label="Leave project dialog"
      >
        <DialogContent
          className="w-[92vw] max-w-[420px] !h-auto !min-h-0 !max-h-[260px] gap-3 overflow-hidden rounded-xl p-5"
          style={{ background: 'var(--vessel-raised)', borderColor: 'rgba(255,255,255,0.07)' }}
        >
          <DialogHeader className="space-y-2">
            <DialogTitle className="text-base leading-6">{DEFAULT_TITLE}</DialogTitle>
            <DialogDescription className="text-sm leading-5">{DEFAULT_DESCRIPTION}</DialogDescription>
          </DialogHeader>
          <DialogFooter className="mt-3 flex-row justify-end gap-2 space-x-0">
            <DialogClose asChild>
              <Button variant="secondary" aria-label="Cancel leaving project">
                Close
              </Button>
            </DialogClose>
            <Button
              variant="destructive"
              onClick={handleLeaveProject}
              aria-label="Confirm leaving project"
              disabled={isLeaving}
            >
              {isLeaving ? 'Leaving...' : 'Leave'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Drawer open={isOpen} onOpenChange={setIsOpen}>
      <DrawerContent
        role="alertdialog"
        aria-label="Leave project drawer"
        className="max-h-[55vh]"
      >
        <DrawerHeader>
          <DrawerTitle>{DEFAULT_TITLE}</DrawerTitle>
          <DrawerDescription>{DEFAULT_DESCRIPTION}</DrawerDescription>
        </DrawerHeader>
        <DrawerFooter>
          <Button
            variant="destructive"
            onClick={handleLeaveProject}
            aria-label="Confirm leaving project"
            disabled={isLeaving}
          >
            {isLeaving ? 'Leaving...' : 'Leave'}
          </Button>
          <DrawerClose asChild>
            <Button
              variant="secondary"
              onClick={closeDialog}
              aria-label="Cancel leaving project"
              disabled={isLeaving}
            >
              Cancel
            </Button>
          </DrawerClose>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  );
});

LeaveDialog.displayName = 'LeaveDialog';

export { LeaveDialog, type LeaveDialogRef };
