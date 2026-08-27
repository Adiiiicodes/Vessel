/**
 * Monaco editor scroll sync service.
 * Features:
 * - Scroll position tracking
 * - Follow mode support
 * - User-specific scroll syncing
 * 
 * TODO: Integrate with new backend WebSocket for scroll sync
 */

import type { RefObject } from 'react';

import type * as monaco from 'monaco-editor';

import type { Scroll } from '@/types/scroll';

/**
 * Update the editor scroll position to follow another user
 * @param editorInstanceRef Editor instance reference
 * @param userID User ID whose scroll position to follow
 * @param scroll Scroll position [scrollLeft, scrollTop]
 * @param followUserId Optional ID of user being followed (only sync if matches userID)
 */
export const updateScroll = (
  editorInstanceRef: RefObject<monaco.editor.IStandaloneCodeEditor | null>,
  userID: string,
  scroll: Scroll,
  followUserId?: string,
): void => {
  const editor = editorInstanceRef.current;
  if (!editor) return;

  // Only sync scroll if following this user
  if (followUserId !== userID) return;

  editor.setScrollPosition({ scrollLeft: scroll[0], scrollTop: scroll[1] });
};
