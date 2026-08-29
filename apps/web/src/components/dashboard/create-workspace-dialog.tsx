'use client';

/**
 * Create a workspace — from a template, or from a brief. (T105.)
 *
 * WHAT THIS REPLACES. The dashboard's "New workspace" button was rendered only
 * under `IS_DEV_ENV` and posted to `POST /dev/workspaces`: an unauthenticated
 * route that hard-codes `web-blank`, is registered only outside production, and
 * takes an `ownerUserId` in the body because it has no session to read one
 * from. Everywhere else the page said, honestly, that creating a workspace from
 * a template "arrives in M5". This is M5. `POST /workspaces` is authenticated,
 * membership-scoped, and knows all six templates, so the branch is gone and
 * both audiences get the same control.
 *
 * THE SHAPE OF THE FORM follows the shape of the request, which has exactly two
 * modes. A TEMPLATE workspace is "give me this stack, I will take it from
 * here": it boots and stops. A BRIEF workspace is "build me this": it boots and
 * then its first agent turn starts on the brief, so the thing the user typed is
 * the first message in the thread they land in. They are not two settings of
 * one form — the second one spends money — so they are two tabs.
 *
 * WHY IT BLOCKS FOR MINUTES. `POST /workspaces` claims a container, stages the
 * template and waits for the dev server to answer before it replies; the
 * measured cost is one to four minutes, almost all of it `next dev`'s first
 * compile (`.agent/memory.md`). There is no progress stream to subscribe to, so
 * the dialog stays open and busy and says what it is doing. Closing it does not
 * cancel anything — the request is already in flight — which is why the close
 * affordances are disabled while it runs rather than left to look like a cancel
 * button that is not one.
 */

import { useCallback, useMemo, useState } from 'react';

import { Loader2, Plus } from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Textarea } from '@/components/ui/textarea';
import type { CreateWorkspaceRequest, Team } from '@/app/dashboard/types';

import {
  BOTH_DISABLED_REASON,
  TARGETS,
  TARGET_LABELS,
  TEMPLATE_CARDS,
  cardFor,
  type TemplateId,
  type WorkspaceTarget,
} from './templates';

export type CreateMode = 'template' | 'brief';

/** Everything the form holds. Lifted out so `buildCreateRequest` can be pure. */
export interface CreateWorkspaceFormState {
  mode: CreateMode;
  name: string;
  template: TemplateId;
  brief: string;
  target: WorkspaceTarget;
  /** `null` = personal. A team the caller is in, otherwise the API answers 404. */
  teamId: string | null;
}

export const emptyForm = (teamId: string | null = null): CreateWorkspaceFormState => ({
  mode: 'template',
  name: '',
  template: 'web-blank',
  brief: '',
  target: 'web',
  teamId,
});

/**
 * The form state, as the request body.
 *
 * A PURE FUNCTION, because this is the part that can be wrong in a way no
 * amount of clicking reveals: the API's body schema is
 * `additionalProperties: false`, so a stray `brief: ''` on a template request
 * is a 400 the user reads as "creating workspaces is broken", and a `name: ''`
 * is a workspace called nothing rather than one named after its template.
 * Every optional field is therefore OMITTED rather than sent empty.
 */
export function buildCreateRequest(form: CreateWorkspaceFormState): CreateWorkspaceRequest {
  const name = form.name.trim();
  const base = {
    ...(name ? { name } : {}),
    ...(form.teamId ? { teamId: form.teamId } : {}),
  };

  if (form.mode === 'brief') {
    return {
      ...base,
      kind: 'brief',
      brief: form.brief.trim(),
      // The one question the server's keyword heuristic is guessing at, so it
      // is always sent for a brief: an explicit answer overrules the words.
      target: form.target,
    };
  }

  const card = cardFor(form.template);
  return {
    ...base,
    kind: 'template',
    template: form.template,
    // Sent only when the template can actually serve it. The API refuses a
    // target outside the template's own list with `unsupported_target`, and a
    // dialog that can produce that request has a bug the API is catching.
    ...(card.targets.includes(form.target) ? { target: form.target } : {}),
  };
}

/** Is this form ready to submit? Mirrors the API's own minimums. */
export const canSubmit = (form: CreateWorkspaceFormState): boolean =>
  form.mode === 'brief' ? form.brief.trim().length > 0 : true;

export interface CreateWorkspaceFormProps {
  teams: readonly Team[];
  form: CreateWorkspaceFormState;
  onChange: (next: CreateWorkspaceFormState) => void;
  busy: boolean;
}

/**
 * The form itself, mountable without the dialog around it — which is how it is
 * tested, and why the Radix portal is not in the way of that.
 */
export function CreateWorkspaceForm({
  teams,
  form,
  onChange,
  busy,
}: CreateWorkspaceFormProps) {
  const set = useCallback(
    (patch: Partial<CreateWorkspaceFormState>) => onChange({ ...form, ...patch }),
    [form, onChange],
  );

  const selected = useMemo(() => cardFor(form.template), [form.template]);

  // In template mode the template decides which platforms are real. In brief
  // mode nothing has been chosen yet, so web and mobile are both live and the
  // answer is what steers the server's routing.
  const targetEnabled = useCallback(
    (target: WorkspaceTarget): boolean => {
      if (target === 'both') return false;
      return form.mode === 'brief' ? true : selected.targets.includes(target);
    },
    [form.mode, selected],
  );

  return (
    <div className="space-y-5">
      {/* ── mode ───────────────────────────────────────────────────────── */}
      <div
        role="tablist"
        aria-label="How to start"
        className="flex gap-1 rounded-lg bg-secondary p-1"
      >
        {(['template', 'brief'] as const).map((mode) => (
          <button
            key={mode}
            type="button"
            role="tab"
            aria-selected={form.mode === mode}
            data-testid={`create-mode-${mode}`}
            disabled={busy}
            onClick={() =>
              set({
                mode,
                // Moving to a brief drops the template so the server routes it;
                // moving back restores a real default rather than leaving the
                // picker with nothing selected.
                ...(mode === 'brief'
                  ? { target: form.target }
                  : { target: cardFor(form.template).targets[0] ?? 'web' }),
              })
            }
            className={`flex-1 rounded-md px-3 py-1.5 font-dm-sans text-sm font-medium transition-colors disabled:opacity-50 ${
              form.mode === mode
                ? 'bg-card text-foreground shadow-sm'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            {mode === 'template' ? 'From a template' : 'From a brief'}
          </button>
        ))}
      </div>

      {/* ── name ───────────────────────────────────────────────────────── */}
      <div className="space-y-1.5">
        <label
          htmlFor="workspace-name"
          className="block font-dm-mono text-xs uppercase tracking-widest text-muted-foreground"
        >
          Name <span className="normal-case tracking-normal">(optional)</span>
        </label>
        <input
          id="workspace-name"
          data-testid="create-name"
          value={form.name}
          disabled={busy}
          onChange={(e) => set({ name: e.target.value })}
          placeholder={
            form.mode === 'template' ? selected.label : 'Taken from the brief'
          }
          className="w-full rounded-lg border border-border bg-secondary px-3 py-2.5 font-dm-sans text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground/60 focus:border-primary/50 disabled:opacity-50"
        />
      </div>

      {/* ── template picker OR brief ───────────────────────────────────── */}
      {form.mode === 'template' ? (
        <fieldset className="space-y-2" disabled={busy}>
          <legend className="mb-2 font-dm-mono text-xs uppercase tracking-widest text-muted-foreground">
            Template
          </legend>
          <ul className="grid gap-2 sm:grid-cols-2">
            {TEMPLATE_CARDS.map((card) => {
              const active = form.template === card.id;
              return (
                <li key={card.id}>
                  <button
                    type="button"
                    data-testid={`create-template-${card.id}`}
                    aria-pressed={active}
                    onClick={() =>
                      set({ template: card.id, target: card.targets[0] ?? 'web' })
                    }
                    className={`h-full w-full rounded-xl border p-3 text-left transition-colors disabled:opacity-50 ${
                      active
                        ? 'border-primary/60 bg-secondary'
                        : 'border-border bg-card hover:border-primary/30'
                    }`}
                  >
                    <span className="block font-syne text-sm font-semibold text-foreground">
                      {card.label}
                    </span>
                    <span className="mt-1 block font-dm-sans text-xs leading-snug text-muted-foreground">
                      {card.description}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </fieldset>
      ) : (
        <div className="space-y-1.5">
          <label
            htmlFor="workspace-brief"
            className="block font-dm-mono text-xs uppercase tracking-widest text-muted-foreground"
          >
            Brief
          </label>
          <Textarea
            id="workspace-brief"
            data-testid="create-brief"
            value={form.brief}
            disabled={busy}
            rows={5}
            onChange={(e) => set({ brief: e.target.value })}
            placeholder="A recipe box where I can save recipes, tag them, and search by ingredient."
          />
          <p className="font-dm-sans text-xs text-muted-foreground">
            The workspace starts from whichever template fits, and this becomes the
            first message to the agent — it starts building as soon as the
            workspace is up.
          </p>
        </div>
      )}

      {/* ── target ─────────────────────────────────────────────────────── */}
      <div className="space-y-1.5">
        <span className="block font-dm-mono text-xs uppercase tracking-widest text-muted-foreground">
          Target
        </span>
        <div role="group" aria-label="Target platform" className="flex gap-1">
          {TARGETS.map((target) => {
            const enabled = targetEnabled(target);
            return (
              <button
                key={target}
                type="button"
                data-testid={`create-target-${target}`}
                aria-pressed={form.target === target}
                disabled={busy || !enabled}
                title={target === 'both' ? BOTH_DISABLED_REASON : undefined}
                onClick={() => set({ target })}
                className={`rounded-lg border px-3 py-1.5 font-dm-sans text-sm transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                  form.target === target
                    ? 'border-primary/60 bg-secondary text-foreground'
                    : 'border-border bg-card text-muted-foreground hover:text-foreground'
                }`}
              >
                {TARGET_LABELS[target]}
              </button>
            );
          })}
        </div>
      </div>

      {/* ── team ───────────────────────────────────────────────────────── */}
      <div className="space-y-1.5">
        <label
          htmlFor="workspace-team"
          className="block font-dm-mono text-xs uppercase tracking-widest text-muted-foreground"
        >
          Team
        </label>
        <select
          id="workspace-team"
          data-testid="create-team"
          value={form.teamId ?? ''}
          disabled={busy}
          onChange={(e) => set({ teamId: e.target.value || null })}
          className="w-full rounded-lg border border-border bg-secondary px-3 py-2.5 font-dm-sans text-sm text-foreground outline-none transition-colors focus:border-primary/50 disabled:opacity-50"
        >
          {/* Personal is first, and it is where a workspace lands unless the
              dashboard was scoped to a team when the button was pressed —
              which is the same rule the old dev-only button followed when it
              attached its new workspace to the team in view. */}
          <option value="">Personal</option>
          {teams.map((team) => (
            <option key={team.id} value={team.id}>
              {team.name}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}

export interface CreateWorkspaceDialogProps {
  teams: readonly Team[];
  /** Pre-selects the team the dashboard is currently scoped to. */
  defaultTeamId?: string | null;
  /** Runs the request. Resolves when the workspace is up, or throws. */
  onCreate: (body: CreateWorkspaceRequest) => Promise<void>;
}

export function CreateWorkspaceDialog({
  teams,
  defaultTeamId = null,
  onCreate,
}: CreateWorkspaceDialogProps) {
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<CreateWorkspaceFormState>(() => emptyForm(defaultTeamId));
  const [busy, setBusy] = useState(false);

  const submit = useCallback(async (): Promise<void> => {
    if (busy || !canSubmit(form)) return;
    setBusy(true);
    try {
      await onCreate(buildCreateRequest(form));
      // Only on success. A failed create leaves the dialog open with what the
      // user typed still in it, because the most likely next act is to try
      // again — and re-typing a paragraph of brief is not a reasonable thing to
      // ask of somebody whose request 500'd.
      setOpen(false);
      setForm(emptyForm(defaultTeamId));
    } catch {
      // SWALLOWED, and only here. `onCreate` has already told the user what
      // went wrong — it is the caller that knows how to render an API error —
      // and rethrowing out of a click handler is an unhandled rejection, not a
      // second error message.
    } finally {
      setBusy(false);
    }
  }, [busy, form, onCreate, defaultTeamId]);

  return (
    <Dialog
      open={open}
      // The request cannot be cancelled once it is in flight — there is nothing
      // to cancel it with — so the dialog refuses to close rather than
      // pretending an Escape key stopped a container from being claimed.
      onOpenChange={(next) => {
        if (busy) return;
        setOpen(next);
        if (next) setForm(emptyForm(defaultTeamId));
      }}
    >
      <DialogTrigger asChild>
        <Button className="font-syne font-bold" data-testid="new-workspace">
          <Plus className="mr-1.5 size-4" aria-hidden="true" />
          New workspace
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="font-syne">Create a workspace</DialogTitle>
          <DialogDescription>
            A workspace is a container with your code in it, an editor, a terminal
            and a live preview. Creating one boots that container, which takes a
            couple of minutes.
          </DialogDescription>
        </DialogHeader>

        <CreateWorkspaceForm teams={teams} form={form} onChange={setForm} busy={busy} />

        <DialogFooter>
          <Button variant="secondary" disabled={busy} onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button
            data-testid="create-submit"
            className="font-syne font-bold"
            disabled={busy || !canSubmit(form)}
            onClick={() => void submit()}
          >
            {busy ? (
              <>
                <Loader2 className="mr-1.5 size-4 animate-spin" aria-hidden="true" />
                Provisioning…
              </>
            ) : (
              'Create workspace'
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
