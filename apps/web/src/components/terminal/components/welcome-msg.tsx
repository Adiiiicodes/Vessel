/**
 * Welcome message component displayed in shared terminal.
 * Features:
 * - Modern branded welcome
 * - Usage instructions
 * - Terminal formatting
 */

import Image from 'next/image';

import { SITE_NAME } from '@/lib/constants';

const WelcomeMsg = () => (
  <div className="mb-2 space-y-2 pb-2">
    <div className="flex items-center gap-2">
      <Image
        src="/images/codex-logo.svg"
        alt="CodeX Logo"
        className="size-4"
        width="16"
        height="16"
        priority
      />
      <span className="font-syne text-sm font-semibold text-[#00e5ff]">
        {SITE_NAME}
      </span>
      <span className="text-[11px] text-[#7d8590]/50">Terminal</span>
    </div>
    <div className="text-[12px] leading-relaxed text-[#7d8590]/70">
      Shared terminal — all participants can view output here.
      {'\n'}
      Type commands below or run code from the editor.
    </div>
  </div>
);

export { WelcomeMsg };
