---
name: ui-states-and-feedback
description: Load when a view fetches data, submits something, or can be empty — dashboards, lists, feeds, CRUD screens, search results, any async action. Covers modelling a view as a state machine so impossible states cannot render, designing the loading/empty/error/success states properly, first-run empty states and sample data, the perceived-performance ladder, optimistic UI and rollback, and where to put confirmations, toasts, and undo.
---

# UI States and Feedback

> Depth beneath the "nothing is stateless" section of `ui-ux-design`. That skill sets the baseline — design
> every interactive state, and design the empty / loading / error states, not just the happy path.
> **Those rules still win.** This skill is how to actually do it.

Everything here is a **default for what the brief leaves open**, never a required screen shape.

## 1. Model the view as a state machine first

Most broken generated UI comes from booleans that can contradict each other — `isLoading &&
hasError && data.length === 0` renders three things at once. Replace the boolean soup with **one**
state value:

```ts
type ViewState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'empty' }                          // loaded successfully, nothing to show
  | { status: 'ready'; data: Item[] }
  | { status: 'error'; message: string };
```

Then render with a single switch. Impossible states become unrepresentable, and every branch is
obviously accounted for.

Worth modelling explicitly:

| Flow | States |
| --- | --- |
| Data fetch | idle → loading → ready \| empty \| error; error → retrying → … |
| Form submit | editing → validating → submitting → success \| error → editing |
| Auth | logged-out → authenticating → logged-in → logging-out |
| Wizard | step1 → step2 → … → review → submitting → complete |

Rules that pay for themselves:

- **Start with the happy path, then add the error states** — but do add them.
- **Every state needs a way out.** A state with no exit transition is a dead end the user must reload
  to escape.
- **One state machine per concern.** Don't merge a form's state with its page's fetch state.
- Guards (`isValid`, `hasPermission`) belong on transitions, not scattered in render.

## 2. Loading

- **Skeletons that match the final layout** are the default for content areas — same number of rows,
  same rough shapes, same spacing, so nothing jumps when real content lands. A skeleton that doesn't
  match the result is worse than none.
- **A spinner** is for a small, bounded, in-place wait (a button, an inline refresh) — not for a page.
- **Never a blank screen and never a layout shift.** Reserve the space before the data arrives.
- `Skeleton` is **not pre-installed** in the templates — build the one-liner from `shadcn-usage`
  (a `div` with `animate-pulse rounded-md bg-muted`) rather than importing something that isn't there.
- Respect reduced motion: shimmer and pulse must stop under
  `@media (prefers-reduced-motion: reduce)`.

**Perceived-performance ladder** (complements — does not replace — the duration ladder in
the motion section of `ui-ux-design`):

| Wait | Treatment |
| --- | --- |
| < 100ms | Nothing. Adding an indicator makes it feel slower |
| 100ms – 1s | Something subtle — a skeleton, a dimmed state |
| 1s – 10s | A clear loading state; show determinate progress if you can measure it |
| > 10s | Progress with an estimate, and let the user leave it running |

Only show a determinate progress bar when progress is genuinely measurable. A fake one that sits at
90% destroys trust.

## 3. Empty — the state that gets skipped

A new user sees the empty state *before* they see the product working. It is the first impression, not
an edge case.

- **Say why it's empty in plain words** and give **one meaningful action**:
  "No projects yet — create your first" with a primary button.
- **Never an empty table with column headers and nothing under them.** Never a bare box.
- **Show what it looks like populated** — an illustration, a ghosted preview row, or genuinely seeded
  sample content. For dashboards and CRMs an empty state actively defeats comprehension; sample data
  is usually the right call.
- If you seed sample data, **make it obviously sample** and make it easy to clear.
- Distinguish the three empties, because they need different copy:
  - **First run** — nothing exists yet → invite creation.
  - **No results** — filters or a search removed everything → offer to clear the filter (see
    `search-ux`).
  - **Cleared** — the user finished or deleted everything → acknowledge it, don't scold.

## 4. Error

- **Name what happened, why if useful, and what to do next.** Three short parts, in that order.
- **Never blame the user.** If the system failed, the copy owns it.
- No error codes as the primary message, and never "Something went wrong" on its own.
- **Preserve the user's input and context.** Losing a filled form to an error is the most damaging
  failure in this whole skill.
- **Colour plus an icon** — never colour alone.
- Match the surface to the scope:

| Scope | Surface |
| --- | --- |
| One field | Inline, directly below the field |
| Whole form | Summary at top, focusable, linking to each bad field |
| Whole page / route | Full-page state with retry and a way back |
| Transient / network | Banner or toast with a retry action |
| Permission | Explain what access is needed and how to get it |

- Offer **retry** for anything transient, and auto-retry with backoff only where it's safe and silent.
- Give an alternative path when retry won't help — go back, browse, contact support.

## 5. Success and feedback

- **Acknowledge every user action.** A control that does nothing visible feels broken.
- **Match feedback weight to the action.** A toggle needs an instant visual change, not a toast.
  A destructive bulk action needs more.
- **Feedback hierarchy — closest wins:** inline/contextual at the point of action → component-level →
  page-level banner or toast → system-level notification. Reach for the lowest level that works.
- **Toasts**: auto-dismiss in 3–5s, one at a time, never for errors the user must act on, and never as
  the only place critical information appears.
- **Prefer undo over "Are you sure?"**. A confirmation dialog interrupts every user to protect against
  a rare mistake; undo protects the mistake without taxing the rest. Reserve confirmation for the
  genuinely irreversible.
- No toast primitive is installed — compose one from a fixed-position container plus state, following
  the zero-dependency primitive pattern in `shadcn-usage`.
- Haptics are **not available** in `mobile-expo` (`expo-haptics` is not a dependency). Use visual and
  layout feedback; don't import it.
- Feedback must not be colour-only or sound-only — it has to survive a screen reader and a muted phone.

## 6. Optimistic UI

For actions that almost always succeed (toggling a like, checking an item, renaming), render the
result immediately and reconcile with the server after:

1. Apply the change to local state at once.
2. Fire the request.
3. On success, keep it (reconcile with the server's version).
4. **On failure, roll back and say so** — a quiet revert with no message reads as a bug.

Do **not** use optimistic UI for anything with money, permissions, or irreversible consequences.

## 7. Transitions between states

- **Fade content in; don't pop.** Avoid layout shift when the skeleton is replaced.
- Maintain scroll position when content refreshes in place.
- Don't stack competing indicators — a page spinner plus row skeletons plus a button spinner for one
  fetch is noise. One signal per wait.
- Durations, easing, and list stagger are owned by the motion section of `ui-ux-design` and `motion-ui` — follow those,
  don't invent new numbers here.

## Checklist

- The view renders from **one** state value, not several booleans that can contradict?
- Loading, empty, error, and success are all designed — and reachable in the code?
- Skeletons match the real layout, and nothing shifts when data lands?
- Empty states explain why and offer one action; first-run has sample content or a preview?
- Errors say what/why/next, keep the user's input, and offer retry or an alternative?
- Every action gets acknowledged at the closest reasonable level?
- Undo offered instead of a confirm dialog where the action is reversible?
- Optimistic updates roll back visibly on failure?
- Reduced motion respected; no colour-only or sound-only feedback?

## Related

- `ui-ux-design` — the baseline state rules and motion durations; they take precedence.
- `forms-and-validation` — submit states, validation timing, error placement in forms.
- `motion-ui` — transition and stagger vocabulary for moving between these states.
- `copywriting` — the actual words in empty, error, and success states.
- `self-verify-and-repair` — proving each state actually renders.
