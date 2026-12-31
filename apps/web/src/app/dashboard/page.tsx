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

import { Plus } from 'lucide-react';
import { toast } from 'sonner';

import { api, isApiError } from '@/lib/api-client';
import { rememberBrief } from '@/stores/agent';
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
import { PillHighlight } from '@/components/ui/pill-tabs';
import { Skeleton } from '@/components/ui/skeleton';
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

/** So the line under a team's name reads as a sentence for every role. */
const ROLE_ARTICLE: Record<Team['role'], string> = { owner: 'the', admin: 'an', member: 'a' };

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
        // The agent panel shows it as pending until the first run starts.
        if (body.brief?.trim()) rememberBrief(created.workspace.id, body.brief.trim());

        // The list is refreshed but not WAITED for. The workspace's row should
        // be on the dashboard when the user comes back to it; making the
        // navigation wait on a list fetch would put a second request between
        // the click and the page for no benefit the user can see.
        void loadAll();
        toast.success(
          body.kind === 'brief'
            ? 'The workspace is created and booting, and the agent starts on your brief when it is up'
            : 'The workspace is created and is booting now',
          { id: pending },
        );
        // The agent panel opens the workspace's thread on mount — a new
        // workspace has exactly one, and for a brief it is the thread the first
        // run will write into. `?new=1` only tells the workbench to open the
        // agent and the preview for a first look; it strips it on mount.
        router.push(`/project/${created.workspace.id}?new=1`);
      } catch (err: unknown) {
        toast.error(messageOf(err, 'Could not create the workspace'), { id: pending });
        throw err;
      }
    },
    [loadAll, router],
  );

  // ── Render ─────────────────────────────────────────────────────────
  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-10 px-6 py-10 lg:flex-row lg:gap-14">
      <aside className="w-full shrink-0 lg:w-56">
        <div className="mb-2 flex items-center justify-between pl-3.5">
          <h2 className="text-xs font-semibold text-vessel-muted">Teams</h2>

          <Dialog open={teamDialogOpen} onOpenChange={setTeamDialogOpen}>
            <DialogTrigger asChild>
              <Button variant="ghost" size="sm">
                <Plus className="size-3.5" aria-hidden="true" />
                New team
              </Button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Create a team</DialogTitle>
                <DialogDescription>
                  A team shares its workspaces with everyone in it. You will be its
                  owner.
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-1.5 py-2">
                <label htmlFor="team-name" className="field-label">
                  Team name
                </label>
                <input
                  id="team-name"
                  value={newTeamName}
                  onChange={(e) => setNewTeamName(e.target.value)}
                  placeholder="3–50 characters"
                  disabled={creatingTeam}
                  className="field"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleCreateTeam();
                  }}
                />
              </div>
              <DialogFooter>
                <DialogClose asChild>
                  <Button variant="ghost">Cancel</Button>
                </DialogClose>
                <Button
                  onClick={() => void handleCreateTeam()}
                  busy={creatingTeam}
                  disabled={newTeamName.trim().length < 3}
                >
                  {creatingTeam ? 'Creating…' : 'Create team'}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </div>

        {isLoading ? (
          <ScopeListSkeleton />
        ) : (
          <nav aria-label="Workspace scopes" className="animate-fade-in">
            <ul className="flex flex-col gap-0.5">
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
                <li aria-hidden="true" className="my-1.5 h-px bg-vessel-line" />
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
              <p className="mt-3 px-3.5 text-xs text-vessel-muted">
                You are not in a team yet. Create one to share workspaces.
              </p>
            )}
          </nav>
        )}
      </aside>

      <section className="min-w-0 flex-1 space-y-8" key={scopeKey(scope)}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <h1 className="display text-5xl">{heading}</h1>
            {isLoading ? (
              <Skeleton className="mt-3 h-5 w-52" />
            ) : (
              <p className="mt-3 animate-fade-in text-sm text-vessel-muted">
                There {visible.length === 1 ? 'is' : 'are'} {visible.length || 'no'} workspace
                {visible.length === 1 ? '' : 's'} here.
                {selectedTeam &&
                  ` You are ${ROLE_ARTICLE[selectedTeam.role]} ${selectedTeam.role} of this team.`}
              </p>
            )}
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
          <WorkspaceListSkeleton />
        ) : visible.length === 0 ? (
          <EmptyState
            message={
              scope.kind === 'team'
                ? 'No workspaces shared with this team'
                : 'No workspaces yet'
            }
            hint={
              scope.kind === 'team'
                ? 'Create a workspace here and everyone in this team can open it.'
                : 'A workspace is where the editor, the terminals and the preview live. Create one from a template, or describe what you want built.'
            }
          />
        ) : (
          <ul className="animate-fade-in divide-y divide-vessel-line border-y border-vessel-line">
            {visible.map((workspace) => (
              <li key={workspace.id}>
                <WorkspaceRow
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
        className={`relative flex h-9 w-full items-center justify-between rounded-full px-3.5 text-left text-sm transition-colors ${
          active ? 'text-vessel-text' : 'text-vessel-muted hover:text-vessel-text'
        }`}
      >
        {/* One highlight for the whole list: it travels to whichever row is
            selected rather than being switched off here and on there. */}
        {active && <PillHighlight group="dashboard-scope" />}
        <span className="relative z-10 truncate font-medium">{label}</span>
        <span className={`relative z-10 ml-2 shrink-0 text-xs tabular-nums ${active ? 'text-vessel-dim' : 'text-vessel-muted'}`}>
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
  ready: 'bg-vessel-ok',
  ready_with_warnings: 'bg-vessel-warn',
  // Not the accent: orange is kept for what you press.
  generating: 'bg-vessel-dim',
  failed: 'bg-vessel-danger',
};

/**
 * One workspace, as a row of the list.
 *
 * THE WORDS ARE LOWERCASE IN THE MARKUP AND CAPITALISED BY THE STYLESHEET
 * (`first-letter:capitalize`). The status is the API's own string with its
 * underscores taken out, so a status this page has never heard of still reads
 * as words; and `e2e/workspace.spec.ts` asserts that the row of a workspace you
 * own contains the text `yours`, spelled exactly so.
 */
function WorkspaceRow({
  workspace,
  onOpen,
}: {
  workspace: WorkspaceSummary;
  onOpen: () => void;
}) {
  const tone = STATUS_TONE[workspace.status] ?? 'bg-vessel-muted';
  const activity = workspace.lastActivityAt ?? workspace.createdAt;

  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={`Open ${workspace.title}`}
      className="group -mx-3 flex w-[calc(100%+1.5rem)] flex-col gap-1 rounded-lg px-3 py-4 text-left transition-colors hover:bg-vessel-text/[0.06] sm:flex-row sm:items-center sm:gap-6"
    >
      <span className="display truncate text-2xl sm:min-w-0 sm:flex-1">
        {workspace.title}
      </span>

      <span className="flex shrink-0 items-center gap-6 text-sm text-vessel-muted">
        <span className="w-16 first-letter:capitalize">
          {workspace.access === 'owner' ? 'yours' : 'via team'}
        </span>
        <span className="w-24 tabular-nums">
          {activity && new Date(activity).toLocaleDateString()}
        </span>
        <span
          className="flex w-40 items-center gap-2"
          title={workspace.status}
          aria-label={`status ${workspace.status}`}
        >
          <span className={`size-2 shrink-0 rounded-full ${tone}`} />
          <span className="first-letter:capitalize">{workspace.status.replace(/_/g, ' ')}</span>
        </span>
      </span>
    </button>
  );
}

function EmptyState({ message, hint }: { message: string; hint: string }) {
  return (
    <div className="animate-fade-in py-14">
      <p className="display text-3xl">{message}</p>
      <p className="mt-3 max-w-md text-vessel-muted">{hint}</p>
    </div>
  );
}

// ── Skeletons ────────────────────────────────────────────────────────
//
// Each is built from the boxes of the thing it stands in for, at the same
// heights, so nothing moves when the lists arrive and fade in over them.

function ScopeListSkeleton() {
  return (
    <div className="flex flex-col gap-0.5" aria-hidden="true">
      {[0, 1, 2].map((i) => (
        <Skeleton key={i} className="h-9 rounded-full" />
      ))}
    </div>
  );
}

function WorkspaceListSkeleton() {
  return (
    <ul className="divide-y divide-vessel-line border-y border-vessel-line" aria-hidden="true">
      {[0, 1, 2].map((i) => (
        <li key={i} className="flex flex-col gap-1 py-4 sm:flex-row sm:items-center sm:gap-6">
          <Skeleton className="h-8 w-56" />
          <Skeleton className="h-5 w-72 max-w-full sm:ml-auto" />
        </li>
      ))}
    </ul>
  );
}
