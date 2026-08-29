'use client';

/**
 * The dashboard: every workspace this account can reach, grouped by the team it
 * belongs to.
 *
 * WHAT WAS HERE BEFORE, AND WHY NONE OF IT WORKED. The previous page read
 * `team.teamId` off a `GET /teams` response whose field is `id` — so it asked
 * for `GET /teams/undefined`, the API answered 400 FST_ERR_VALIDATION, and that
 * request pair was the only trace the T081 collaboration run left in the API's
 * log. It then destructured `{projects}` out of `GET /projects`, which answers
 * `{items, nextCursor}`, so `projects` was `undefined` and `.filter` threw
 * inside render. The error boundary painted "Critical Error" and that is what
 * every single login has landed on since the platform gained a login.
 *
 * WHAT IT READS NOW. `GET /workspaces` — one route, added in T077, that answers
 * exactly the question this page asks: what can I reach, and why. It returns
 * owned and team-shared workspaces in one bare array, each tagged with `access`.
 * `GET /projects` is not used here at all: it paginates, it is scoped to the
 * caller's OWN rows, and it carries generation transcripts this page has no use
 * for.
 *
 * THE TEAM MEMBER LIST is fetched per team from `GET /teams/:id`, because the
 * LIST route deliberately does not carry members — a team with two hundred of
 * them would make the sidebar a two-hundred-row join.
 *
 * CREATING ONE (T105). The button here used to exist only under `IS_DEV_ENV`,
 * because the only route that could make a workspace without a generation was
 * the unauthenticated dev one — and outside development the page said so rather
 * than rendering a control that had nothing to call. `POST /workspaces` is that
 * route now: authenticated, membership-scoped, six templates, and a brief that
 * starts its own first agent run. So the branch is gone and everybody gets the
 * dialog.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';

import { Plus, Users } from 'lucide-react';
import { toast } from 'sonner';

import { api, isApiError } from '@/lib/api-client';
import { useAuth } from '@/contexts/AuthContext';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { TeamMembers } from '@/components/team-members';
import { CreateWorkspaceDialog } from '@/components/dashboard/create-workspace-dialog';

import type {
  CreateWorkspaceRequest,
  CreateWorkspaceResponse,
  Team,
  TeamDetail,
  TeamDetailResponse,
  TeamResponse,
  TeamsResponse,
  WorkspaceSummary,
} from './types';

/**
 * Which slice of the workspace list is on screen.
 *
 * `personal` is not a server-side concept — it is `teamId === null`, a
 * workspace its owner has never attached to a team. It gets its own entry
 * because otherwise a solo user's workspaces are only reachable through "All",
 * with no way to tell them apart from a team's.
 */
type Scope =
  | { kind: 'all' }
  | { kind: 'personal' }
  | { kind: 'team'; id: string };

const scopeKey = (scope: Scope): string =>
  scope.kind === 'team' ? `team:${scope.id}` : scope.kind;

/** The API's error message when it sent one, or a caller-supplied fallback. */
const messageOf = (err: unknown, fallback: string): string =>
  isApiError(err) ? err.error : fallback;

export default function DashboardPage() {
  const { user } = useAuth();
  const router = useRouter();

  // Hoisted out of the callbacks below on purpose. Reading `user?.id` INSIDE a
  // useCallback whose dependency list says `user?.id` makes React Compiler infer
  // the dependency as `user` and refuse to optimize the component ("inferred
  // less specific property than source"). One identifier, one dependency.
  const userId = user?.id ?? null;

  const [teams, setTeams] = useState<Team[]>([]);
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [teamDetail, setTeamDetail] = useState<TeamDetail | null>(null);
  const [scope, setScope] = useState<Scope>({ kind: 'all' });
  const [isLoading, setIsLoading] = useState(true);

  const [teamDialogOpen, setTeamDialogOpen] = useState(false);
  const [newTeamName, setNewTeamName] = useState('');
  const [creatingTeam, setCreatingTeam] = useState(false);

  // ── Load ───────────────────────────────────────────────────────────
  //
  // Both lists, in parallel, once. `Promise.allSettled` rather than `all`
  // because a failure on either side must not blank the other: a user with no
  // team still has workspaces, and a user whose workspace list 500s still needs
  // the team switcher to work.
  const loadAll = useCallback(async (): Promise<void> => {
    const [teamsResult, workspacesResult] = await Promise.allSettled([
      api.get<TeamsResponse>('/teams'),
      api.get<WorkspaceSummary[]>('/workspaces'),
    ]);

    if (teamsResult.status === 'fulfilled') {
      setTeams(teamsResult.value.teams);
    } else {
      toast.error(messageOf(teamsResult.reason, 'Could not load your teams'));
    }

    if (workspacesResult.status === 'fulfilled') {
      setWorkspaces(workspacesResult.value);
    } else {
      toast.error(
        messageOf(workspacesResult.reason, 'Could not load your workspaces'),
      );
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await loadAll();
      if (!cancelled) setIsLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [loadAll]);

  // ── The selected team's members ────────────────────────────────────
  //
  // The effect only ever writes from inside the promise; the PREVIOUS team's
  // members are discarded by `membersOfScope` below rather than by a
  // synchronous `setTeamDetail(null)` here, which would be a cascading render
  // and is what react-hooks/set-state-in-effect exists to catch.
  useEffect(() => {
    if (scope.kind !== 'team') return;
    const teamId = scope.id;
    let cancelled = false;

    api
      .get<TeamDetailResponse>(`/teams/${teamId}`)
      .then(({ team }) => {
        if (!cancelled) setTeamDetail(team);
      })
      .catch((err: unknown) => {
        if (!cancelled) toast.error(messageOf(err, 'Could not load that team'));
      });

    return () => {
      cancelled = true;
    };
  }, [scope]);

  const refreshTeamDetail = useCallback(async (): Promise<void> => {
    if (scope.kind !== 'team') return;
    try {
      const { team } = await api.get<TeamDetailResponse>(`/teams/${scope.id}`);
      setTeamDetail(team);
    } catch (err: unknown) {
      toast.error(messageOf(err, 'Could not refresh the member list'));
    }
  }, [scope]);

  // ── Derived ────────────────────────────────────────────────────────
  const visible = useMemo(() => {
    if (scope.kind === 'all') return workspaces;
    if (scope.kind === 'personal') return workspaces.filter((w) => !w.teamId);
    return workspaces.filter((w) => w.teamId === scope.id);
  }, [workspaces, scope]);

  const personalCount = useMemo(
    () => workspaces.filter((w) => !w.teamId).length,
    [workspaces],
  );

  const countForTeam = useCallback(
    (teamId: string) => workspaces.filter((w) => w.teamId === teamId).length,
    [workspaces],
  );

  /**
   * The fetched team, but ONLY when it is the one now in view. Between a click
   * on another team and its `GET /teams/:id` landing, `teamDetail` still holds
   * the previous team; rendering it would put one team's members under another
   * team's name for as long as the request takes.
   */
  const membersOfScope = useMemo(
    () =>
      scope.kind === 'team' && teamDetail?.id === scope.id ? teamDetail : null,
    [scope, teamDetail],
  );

  const selectedTeam = useMemo(
    () => (scope.kind === 'team' ? teams.find((t) => t.id === scope.id) ?? null : null),
    [scope, teams],
  );

  const heading =
    scope.kind === 'all'
      ? 'All workspaces'
      : scope.kind === 'personal'
        ? 'Personal'
        : (selectedTeam?.name ?? 'Team');

  // ── Create a team ──────────────────────────────────────────────────
  const handleCreateTeam = useCallback(async (): Promise<void> => {
    const name = newTeamName.trim();
    // The same bounds the API's CreateTeamBodySchema enforces. Checking them
    // here turns a 400 round trip into an immediate answer; the API remains the
    // authority and its message is what gets shown if it disagrees.
    if (name.length < 3 || name.length > 50) {
      toast.error('A team name is between 3 and 50 characters');
      return;
    }

    setCreatingTeam(true);
    try {
      const { team } = await api.post<TeamResponse>('/teams', { name });
      setTeams((prev) => [...prev, team]);
      setScope({ kind: 'team', id: team.id });
      setTeamDialogOpen(false);
      setNewTeamName('');
      toast.success(`Created ${team.name}`);
    } catch (err: unknown) {
      toast.error(messageOf(err, 'Could not create the team'));
    } finally {
      setCreatingTeam(false);
    }
  }, [newTeamName]);

  // ── Create a workspace ─────────────────────────────────────────────
  //
  // THE REQUEST IS SHORT NOW AND THE WORK IS NOT. `POST /workspaces` answers
  // 202 with the row as soon as it exists; the container claim, the template
  // stage and the first `next dev` compile happen behind it, and the workspace
  // is `generating` for the one to four minutes that takes.
  //
  // So this navigates AT ONCE, to a workbench that already knows how to render
  // a workspace with no container behind it yet: `usePreview` polls
  // `/workspaces/:id/status` and `/sandbox/:id/readiness` every couple of
  // seconds and shows the boot interstitial until the preview answers. That is
  // the same screen a WOKEN workspace shows, and it is a better place to wait
  // than a modal with a spinner in it — the file tree, the terminal and the
  // agent panel all come up as they become available.
  //
  // Waiting here was not merely worse, it was unreliable: on this build host
  // Chromium cancelled the blocking create four seconds in with
  // `net::ERR_NETWORK_CHANGED` (claiming a container attaches a veth pair to
  // the Docker bridge and the browser's network-change notifier fires), and
  // every one of those clicks built a workspace whose id nobody ever learned.
  //
  // The team comes in the BODY. It used to be a second call to
  // `POST /teams/:id/workspaces/:id` after the fact, which could fail on its
  // own and leave a workspace created but not shared — a state the user was
  // told about and could do nothing with.
  //
  // It RETHROWS. The dialog keeps itself open on a failure so the brief the
  // user typed is still there to retry with, and the only way it can know the
  // request failed is for this to say so.
  const handleCreate = useCallback(
    async (body: CreateWorkspaceRequest): Promise<void> => {
      const pending = toast.loading('Creating a workspace…');
      try {
        const created = await api.post<CreateWorkspaceResponse>('/workspaces', body);

        // The list is refreshed but not WAITED for. The workspace's card should
        // be on the dashboard when the user comes back to it; making the
        // navigation wait on a list fetch would put a second request between
        // the click and the page for no benefit the user can see.
        void loadAll();
        toast.success(
          body.kind === 'brief'
            ? 'Workspace created — it is booting, and the agent starts on your brief when it is up'
            : 'Workspace created — it is booting now',
          { id: pending },
        );
        // The agent panel opens the workspace's thread on mount — a new
        // workspace has exactly one, and for a brief it is the thread the first
        // run will write into — so there is nothing to carry in the URL.
        router.push(`/project/${created.workspace.id}`);
      } catch (err: unknown) {
        toast.error(messageOf(err, 'Could not create the workspace'), { id: pending });
        throw err;
      }
    },
    [loadAll, router],
  );

  // ── Render ─────────────────────────────────────────────────────────
  return (
    <div className="mx-auto flex h-full max-w-7xl flex-col gap-8 p-6 lg:flex-row">
      <aside className="w-full shrink-0 lg:w-64">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="font-syne text-sm font-bold uppercase tracking-widest text-muted-foreground">
            Teams
          </h2>

          <Dialog open={teamDialogOpen} onOpenChange={setTeamDialogOpen}>
            <DialogTrigger asChild>
              <button
                type="button"
                className="flex items-center gap-1 rounded-lg px-2 py-1 font-dm-sans text-xs font-medium text-primary transition-colors hover:bg-secondary"
              >
                <Plus className="size-3.5" aria-hidden="true" />
                New team
              </button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle className="font-syne">Create a team</DialogTitle>
                <DialogDescription>
                  A team shares its workspaces with everyone in it. You will be its
                  owner.
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-1.5">
                <label
                  htmlFor="team-name"
                  className="block font-dm-mono text-xs uppercase tracking-widest text-muted-foreground"
                >
                  Team name
                </label>
                <input
                  id="team-name"
                  value={newTeamName}
                  onChange={(e) => setNewTeamName(e.target.value)}
                  placeholder="3–50 characters"
                  disabled={creatingTeam}
                  className="w-full rounded-lg border border-border bg-secondary px-3 py-2.5 font-dm-sans text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground/60 focus:border-primary/50 disabled:opacity-50"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleCreateTeam();
                  }}
                />
              </div>
              <DialogFooter>
                <DialogClose asChild>
                  <Button variant="secondary">Cancel</Button>
                </DialogClose>
                <Button
                  onClick={() => void handleCreateTeam()}
                  disabled={creatingTeam || newTeamName.trim().length < 3}
                  className="font-syne font-bold"
                >
                  {creatingTeam ? 'Creating…' : 'Create team'}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </div>

        {isLoading ? (
          <SidebarSkeleton />
        ) : (
          <nav aria-label="Workspace scopes">
            <ul className="space-y-0.5">
              <ScopeRow
                label="All workspaces"
                count={workspaces.length}
                active={scope.kind === 'all'}
                onSelect={() => setScope({ kind: 'all' })}
              />
              <ScopeRow
                label="Personal"
                count={personalCount}
                active={scope.kind === 'personal'}
                onSelect={() => setScope({ kind: 'personal' })}
              />
              {teams.length > 0 && (
                <li aria-hidden="true" className="h-px bg-border my-2" />
              )}
              {teams.map((team) => (
                <ScopeRow
                  key={team.id}
                  label={team.name}
                  count={countForTeam(team.id)}
                  active={scope.kind === 'team' && scope.id === team.id}
                  onSelect={() => setScope({ kind: 'team', id: team.id })}
                />
              ))}
            </ul>
            {teams.length === 0 && (
              <p className="mt-3 font-dm-sans text-xs text-muted-foreground">
                You are not in a team yet. Create one to share workspaces.
              </p>
            )}
          </nav>
        )}
      </aside>

      <section className="flex-1 space-y-6 pb-10" key={scopeKey(scope)}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="font-syne text-2xl font-bold text-foreground">{heading}</h1>
            <p className="mt-1 font-dm-sans text-sm text-muted-foreground">
              {visible.length} workspace{visible.length === 1 ? '' : 's'}
              {selectedTeam ? ` · you are ${selectedTeam.role} of this team` : ''}
            </p>
          </div>

          <CreateWorkspaceDialog
            teams={teams}
            // Pre-selected from the scope, so a workspace created while looking
            // at a team lands in that team — which is where the button was
            // pressed and where the user will look for it.
            defaultTeamId={scope.kind === 'team' ? scope.id : null}
            onCreate={handleCreate}
          />
        </div>

        {isLoading ? (
          <WorkspaceGridSkeleton />
        ) : visible.length === 0 ? (
          <EmptyState
            message={
              scope.kind === 'team'
                ? 'No workspaces shared with this team'
                : 'No workspaces yet'
            }
            hint={
              scope.kind === 'team'
                ? 'A workspace is shared by its owner, from the team it belongs to.'
                : 'A workspace is where the editor, the terminals and the preview live. Create one from a template, or describe what you want built.'
            }
          />
        ) : (
          <ul className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {visible.map((workspace) => (
              <li key={workspace.id}>
                <WorkspaceCard
                  workspace={workspace}
                  onOpen={() => router.push(`/project/${workspace.id}`)}
                />
              </li>
            ))}
          </ul>
        )}

        {scope.kind === 'team' && (
          <TeamMembers
            teamId={scope.id}
            team={membersOfScope}
            currentUserId={userId ?? ''}
            onChanged={() => void refreshTeamDetail()}
          />
        )}
      </section>
    </div>
  );
}

// ── Sub-components ───────────────────────────────────────────────────

function ScopeRow({
  label,
  count,
  active,
  onSelect,
}: {
  label: string;
  count: number;
  active: boolean;
  onSelect: () => void;
}) {
  return (
    <li>
      <button
        type="button"
        onClick={onSelect}
        aria-current={active ? 'true' : undefined}
        className={`flex w-full items-center justify-between rounded-lg px-3 py-2 text-left font-dm-sans text-sm transition-colors ${
          active
            ? 'bg-secondary text-foreground'
            : 'text-muted-foreground hover:bg-secondary/60 hover:text-foreground'
        }`}
      >
        <span className="truncate font-medium">{label}</span>
        <span className="ml-2 shrink-0 font-dm-mono text-xs text-muted-foreground">
          {count}
        </span>
      </button>
    </li>
  );
}

/**
 * The status dot's meaning is the WORKSPACE's generation status, not its
 * container's — `GET /workspaces` does not report the container, and inventing
 * a "running" light from a row that cannot say so is how the old page came to
 * show every workspace as healthy.
 */
const STATUS_TONE: Record<string, string> = {
  ready: 'bg-emerald-400',
  ready_with_warnings: 'bg-amber-400',
  generating: 'bg-primary animate-pulse',
  failed: 'bg-red-400',
};

function WorkspaceCard({
  workspace,
  onOpen,
}: {
  workspace: WorkspaceSummary;
  onOpen: () => void;
}) {
  const tone = STATUS_TONE[workspace.status] ?? 'bg-muted-foreground';
  const activity = workspace.lastActivityAt ?? workspace.createdAt;

  return (
    <button
      type="button"
      onClick={onOpen}
      className="group h-full w-full rounded-xl border border-border bg-card p-4 text-left transition-all hover:-translate-y-0.5 hover:border-primary/40"
    >
      <div className="mb-3 flex items-start justify-between gap-2">
        <h3 className="truncate font-syne text-sm font-semibold text-foreground group-hover:text-primary">
          {workspace.title}
        </h3>
        <span
          className={`mt-1 size-2.5 shrink-0 rounded-full ${tone}`}
          title={workspace.status}
          aria-label={`status ${workspace.status}`}
        />
      </div>

      <div className="flex flex-wrap items-center gap-2 font-dm-mono text-xs text-muted-foreground">
        <span className="rounded-md bg-secondary px-2 py-0.5">
          {workspace.access === 'owner' ? 'yours' : 'via team'}
        </span>
        {activity && <span>{new Date(activity).toLocaleDateString()}</span>}
      </div>
    </button>
  );
}

function EmptyState({ message, hint }: { message: string; hint: string }) {
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border border-border bg-card px-6 py-16 text-center">
      <Users className="mb-3 size-6 text-muted-foreground" aria-hidden="true" />
      <p className="font-dm-sans text-sm font-medium text-foreground">{message}</p>
      <p className="mt-1 max-w-sm font-dm-sans text-xs text-muted-foreground">{hint}</p>
    </div>
  );
}

function SidebarSkeleton() {
  return (
    <div className="space-y-2" aria-hidden="true">
      {[0, 1, 2].map((i) => (
        <div key={i} className="h-9 animate-pulse rounded-lg bg-secondary" />
      ))}
    </div>
  );
}

function WorkspaceGridSkeleton() {
  return (
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3" aria-hidden="true">
      {[0, 1, 2].map((i) => (
        <div key={i} className="h-28 animate-pulse rounded-xl bg-secondary" />
      ))}
    </div>
  );
}
