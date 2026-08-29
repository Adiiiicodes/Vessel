/**
 * The Agent view's slot in the side bar.
 *
 * It used to BE the AI explanation panel; T102 made the Agent view the
 * conversation with the workspace's coding agent and folded the explain flow
 * into it. This file stays as the seam between the workbench shell and the
 * feature — the shell knows which view is showing and hands down the workspace
 * id, and `components/agent/**` knows everything else.
 */

'use client';

import { AgentView } from '@/components/agent/agent-view';

export function AgentPanel({ workspaceId }: { workspaceId: string }) {
  return <AgentView workspaceId={workspaceId} />;
}
