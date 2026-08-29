/**
 * The create dialog — what it sends. (T105.)
 *
 * THE REQUEST BODY IS THE THING UNDER TEST, and it is worth its own file
 * because it is the half of this feature that cannot be caught by looking at
 * the screen. `POST /workspaces` declares its body with
 * `additionalProperties: false`, so a field this form leaves in as an empty
 * string is a 400 that reads, to whoever hit the button, as "creating a
 * workspace is broken" — and a `target` the chosen template cannot serve is
 * `unsupported_target`, which is the API catching a bug in this component.
 *
 * The rest is the two things a person can get wrong by clicking: choosing a
 * template and having the platform toggles follow it, and typing a brief.
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';

import type { Team } from '@/app/dashboard/types';

import {
  CreateWorkspaceDialog,
  CreateWorkspaceForm,
  buildCreateRequest,
  canSubmit,
  emptyForm,
  type CreateWorkspaceFormState,
} from './create-workspace-dialog';

const TEAMS: Team[] = [
  {
    id: 'team-1',
    name: 'Studio',
    ownerId: 'u1',
    role: 'owner',
    createdAt: null,
    updatedAt: null,
  },
];

const form = (over: Partial<CreateWorkspaceFormState> = {}): CreateWorkspaceFormState => ({
  ...emptyForm(),
  ...over,
});

afterEach(cleanup);

// ─── the body ────────────────────────────────────────────────────────────────

describe('buildCreateRequest', () => {
  it('sends a template request with only the fields that have values', () => {
    expect(buildCreateRequest(form())).toEqual({
      kind: 'template',
      template: 'web-blank',
      target: 'web',
    });
  });

  // The failure this prevents: `additionalProperties: false` plus a `name: ''`
  // is a workspace titled nothing; the API's fallback (the template's label)
  // only fires when the key is ABSENT.
  it('omits an empty name rather than sending one', () => {
    expect(buildCreateRequest(form({ name: '   ' }))).not.toHaveProperty('name');
    expect(buildCreateRequest(form({ name: '  Shop  ' })).name).toBe('Shop');
  });

  it('omits the team for a personal workspace and sends it otherwise', () => {
    expect(buildCreateRequest(form())).not.toHaveProperty('teamId');
    expect(buildCreateRequest(form({ teamId: 'team-1' })).teamId).toBe('team-1');
  });

  it('sends a brief request with no template, so the server routes it', () => {
    const body = buildCreateRequest(
      form({ mode: 'brief', brief: '  an iOS habit tracker  ', target: 'mobile' }),
    );
    expect(body).toEqual({
      kind: 'brief',
      brief: 'an iOS habit tracker',
      target: 'mobile',
    });
    expect(body).not.toHaveProperty('template');
  });

  // A `mobile` target on `web-blank` is `unsupported_target` from the API. The
  // form should never be able to produce it, and if some future edit lets the
  // two drift, dropping the field is a workspace on the template's own default
  // rather than a refused request.
  it('never sends a target the chosen template cannot serve', () => {
    const body = buildCreateRequest(form({ template: 'web-blank', target: 'mobile' }));
    expect(body).not.toHaveProperty('target');
  });

  it('sends an import as a source object, with no template and no target', () => {
    expect(
      buildCreateRequest(form({ mode: 'import', repoUrl: 'https://github.com/owner/repo' })),
    ).toEqual({
      kind: 'import',
      source: { url: 'https://github.com/owner/repo' },
    });
  });

  // The repository decides what it is — the server reads that off the clone —
  // so a platform toggle on this tab would be a control whose answer is ignored.
  it('never sends a target for an import, whatever the toggle last held', () => {
    const body = buildCreateRequest(
      form({ mode: 'import', repoUrl: 'https://github.com/owner/repo', target: 'mobile' }),
    );
    expect(body).not.toHaveProperty('target');
  });

  it('omits an empty branch rather than sending one', () => {
    // `additionalProperties: false` on `source` too: a `branch: ''` is a 400,
    // and what the user meant was "the default branch".
    expect(
      buildCreateRequest(
        form({ mode: 'import', repoUrl: 'https://github.com/o/r', branch: '  ' }),
      ),
    ).toEqual({ kind: 'import', source: { url: 'https://github.com/o/r' } });
    expect(
      buildCreateRequest(form({ mode: 'import', repoUrl: 'https://github.com/o/r', branch: 'dev' })),
    ).toEqual({ kind: 'import', source: { url: 'https://github.com/o/r', branch: 'dev' } });
  });

  // An import with no instruction clones, analyses and boots, and spends
  // nothing on a model. That is a real mode, not an incomplete form.
  it('makes the first instruction optional for an import, unlike a brief', () => {
    expect(
      buildCreateRequest(form({ mode: 'import', repoUrl: 'https://github.com/o/r' })),
    ).not.toHaveProperty('brief');
    expect(
      buildCreateRequest(
        form({ mode: 'import', repoUrl: 'https://github.com/o/r', brief: '  add a footer  ' }),
      ),
    ).toMatchObject({ brief: 'add a footer' });
    expect(canSubmit(form({ mode: 'import', repoUrl: '' }))).toBe(false);
    expect(canSubmit(form({ mode: 'import', repoUrl: 'https://github.com/o/r' }))).toBe(true);
  });

  it('refuses to submit an empty brief, and never blocks a template', () => {
    expect(canSubmit(form({ mode: 'brief', brief: '' }))).toBe(false);
    expect(canSubmit(form({ mode: 'brief', brief: '  ' }))).toBe(false);
    expect(canSubmit(form({ mode: 'brief', brief: 'x' }))).toBe(true);
    expect(canSubmit(form())).toBe(true);
  });
});

// ─── the form ────────────────────────────────────────────────────────────────

/** The form, driven by its own state, with the latest state readable. */
function mountForm(initial = emptyForm()) {
  const seen = { state: initial };
  function Harness() {
    const [state, setState] = useState(initial);
    seen.state = state;
    return (
      <CreateWorkspaceForm
        teams={TEAMS}
        form={state}
        onChange={setState}
        busy={false}
      />
    );
  }
  render(<Harness />);
  return seen;
}

describe('the create form', () => {
  it('offers all six templates, each with its own description', () => {
    mountForm();
    for (const id of [
      'web-blank',
      'web-dashboard',
      'web-crud-db',
      'web-experience',
      'mobile-expo',
      'mobile-backend',
    ]) {
      expect(screen.getByTestId(`create-template-${id}`)).toBeTruthy();
    }
    expect(screen.getByTestId('create-template-web-crud-db').textContent).toMatch(
      /Drizzle ORM \+ Neon/,
    );
    expect(screen.getByTestId('create-template-mobile-expo').textContent).toMatch(/Expo/);
  });

  // The target follows the template rather than being a second thing to get
  // right: choosing the mobile app and leaving `target: 'web'` behind would
  // produce exactly the request the API refuses.
  it('moves the target to the template that was chosen', () => {
    const seen = mountForm();
    fireEvent.click(screen.getByTestId('create-template-mobile-expo'));
    expect(seen.state.template).toBe('mobile-expo');
    expect(seen.state.target).toBe('mobile');
    expect(buildCreateRequest(seen.state)).toEqual({
      kind: 'template',
      template: 'mobile-expo',
      target: 'mobile',
    });
  });

  it('disables the platform the template cannot serve', () => {
    mountForm();
    expect(
      (screen.getByTestId('create-target-mobile') as HTMLButtonElement).disabled,
    ).toBe(true);
    expect((screen.getByTestId('create-target-web') as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  // No template stages two trees, so this toggle is honest about being off and
  // carries the reason rather than looking like a bug in the page.
  it('always disables "both", and says why', () => {
    mountForm();
    const both = screen.getByTestId('create-target-both') as HTMLButtonElement;
    expect(both.disabled).toBe(true);
    expect(both.title).toMatch(/two staged trees/);
  });

  it('swaps the picker for a repository URL, and hides the platform toggle', () => {
    const seen = mountForm();
    fireEvent.click(screen.getByTestId('create-mode-import'));

    expect(screen.getByTestId('create-repo-url')).toBeTruthy();
    expect(screen.getByTestId('create-branch')).toBeTruthy();
    // Optional, and labelled so — an import with no instruction clones,
    // analyses and boots without spending anything on a model.
    expect(screen.getByTestId('create-import-brief')).toBeTruthy();
    expect(screen.queryByTestId('create-template-web-blank')).toBeNull();
    // HIDDEN, not disabled. A disabled control says "not right now"; here there
    // is no choice to make at all, because the repository already is what it is.
    const targets = screen.getByTestId('create-target-web').closest('[hidden]');
    expect(targets).not.toBeNull();
    expect(seen.state.mode).toBe('import');
  });

  it('swaps the picker for a brief, and leaves both platforms live', () => {
    const seen = mountForm();
    fireEvent.click(screen.getByTestId('create-mode-brief'));
    expect(screen.queryByTestId('create-template-web-blank')).toBeNull();
    expect(
      (screen.getByTestId('create-target-mobile') as HTMLButtonElement).disabled,
    ).toBe(false);

    fireEvent.change(screen.getByTestId('create-brief'), {
      target: { value: 'a recipe box with tags' },
    });
    fireEvent.click(screen.getByTestId('create-target-mobile'));
    expect(buildCreateRequest(seen.state)).toEqual({
      kind: 'brief',
      brief: 'a recipe box with tags',
      target: 'mobile',
    });
  });

  it('offers personal first and every team the caller is in', () => {
    const seen = mountForm();
    const select = screen.getByTestId('create-team') as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(['Personal', 'Studio']);
    fireEvent.change(select, { target: { value: 'team-1' } });
    expect(seen.state.teamId).toBe('team-1');
  });
});

// ─── the dialog around it ────────────────────────────────────────────────────

describe('the create dialog', () => {
  it('posts the body it built, and closes', async () => {
    const onCreate = vi.fn().mockResolvedValue(undefined);
    render(<CreateWorkspaceDialog teams={TEAMS} onCreate={onCreate} />);

    fireEvent.click(screen.getByTestId('new-workspace'));
    fireEvent.click(screen.getByTestId('create-template-web-experience'));
    fireEvent.change(screen.getByTestId('create-name'), {
      target: { value: 'Roastery' },
    });
    fireEvent.click(screen.getByTestId('create-submit'));

    await vi.waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith({
        name: 'Roastery',
        kind: 'template',
        template: 'web-experience',
        target: 'web',
      }),
    );
    await vi.waitFor(() => expect(screen.queryByTestId('create-submit')).toBeNull());
  });

  // The most likely next act after a failed create is another create, and the
  // brief is a paragraph. Losing it would be the worst part of the failure.
  it('stays open with the brief intact when the request fails', async () => {
    const onCreate = vi.fn().mockRejectedValue(new Error('warm pool exhausted'));
    render(<CreateWorkspaceDialog teams={TEAMS} onCreate={onCreate} />);

    fireEvent.click(screen.getByTestId('new-workspace'));
    fireEvent.click(screen.getByTestId('create-mode-brief'));
    fireEvent.change(screen.getByTestId('create-brief'), {
      target: { value: 'a recipe box' },
    });
    fireEvent.click(screen.getByTestId('create-submit'));

    await vi.waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    await vi.waitFor(() =>
      expect(
        (screen.getByTestId('create-submit') as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    expect((screen.getByTestId('create-brief') as HTMLTextAreaElement).value).toBe(
      'a recipe box',
    );
  });

  it('pre-selects the team the dashboard is scoped to', () => {
    render(
      <CreateWorkspaceDialog teams={TEAMS} defaultTeamId="team-1" onCreate={vi.fn()} />,
    );
    fireEvent.click(screen.getByTestId('new-workspace'));
    expect((screen.getByTestId('create-team') as HTMLSelectElement).value).toBe('team-1');
  });
});
