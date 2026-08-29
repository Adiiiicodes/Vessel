/**
 * The workspace page.
 *
 * It was 1,095 lines: twenty-three `useState`s, six refs shadowing them, 200
 * lines of socket handlers and the layout, in one component. T083 moved the
 * state into `stores/workspace` and the handlers into `useWorkspaceSocket`;
 * T084 moved the layout into `<Workbench/>`. What is left is the route: read the
 * id out of the URL, open the connection, render the shell.
 *
 * The workspace id IS the project id. The REST API still calls the unit a
 * project (the page route is still `/project/[projectId]`) and the socket
 * contract calls it a workspace;
 * they name the same row.
 */

'use client';

import { useParams } from 'next/navigation';

import { Workbench } from '@/components/workbench/workbench';
import { useWorkspaceSocket } from '@/hooks/use-workspace-socket';

export default function Project() {
  const params = useParams();
  const projectId = String(params.projectId);

  useWorkspaceSocket(projectId);

  return <Workbench workspaceId={projectId} />;
}
