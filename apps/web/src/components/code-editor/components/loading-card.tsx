/**
 * Loading overlay component shown while editor initializes.
 * Features:
 * - Centered alert with spinner
 * - Blurred backdrop
 * - Description message
 *
 * 
 */

import { memo } from 'react';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Spinner } from '@/components/spinner';

export const LoadingCard = memo(() => (
  <div
    className="fixed left-0 top-0 flex size-full items-center justify-center p-2
      bg-[#090c10]/80 backdrop-blur-md"
  >
    <Alert className="flex max-w-md gap-x-3 border border-white/[0.08] bg-[#0d1117]/90 backdrop-blur-xl shadow-[0_0_60px_rgba(0,229,255,0.06)]">
      <Spinner className="size-6 text-[#00e5ff]" />
      <div>
        <AlertTitle className="text-[#e6edf3] font-medium">Setting up editor</AlertTitle>
        <AlertDescription className="text-[#7d8590]">
          Preparing your coding environment...
        </AlertDescription>
      </div>
    </Alert>
  </div>
));

LoadingCard.displayName = 'LoadingCard';
