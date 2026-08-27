/**
 * The Agent view: the AI explanation panel.
 *
 * The selection it explains arrives through the UI store rather than a prop,
 * because the thing that produces it — Monaco's "Explain Selection" context
 * menu action, three components away — would otherwise have to hand a callback
 * up through the workbench shell and back down.
 */

'use client';

import { AIDocPanel } from '@/components/ai/AIDocPanel';
import { useRenderCount } from '@/hooks/use-render-count';
import {
  selectActiveLanguage,
  selectActivePath,
  selectSocket,
  useWorkspaceStore,
} from '@/stores/workspace';
import { useWorkbenchUi } from '@/stores/workbench-ui';

export function AgentPanel() {
  useRenderCount('agent-panel');

  const socket = useWorkspaceStore(selectSocket);
  const activePath = useWorkspaceStore(selectActivePath);
  const language = useWorkspaceStore(selectActiveLanguage);
  const selection = useWorkbenchUi((s) => s.aiSelection);
  const setAiSelection = useWorkbenchUi((s) => s.setAiSelection);

  if (!socket) return null;

  return (
    <AIDocPanel
      socket={socket}
      selection={selection}
      filename={activePath ?? ''}
      language={language}
      onClear={() => setAiSelection('')}
    />
  );
}
