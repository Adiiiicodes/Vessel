---
name: forms-and-validation
description: Load before building any form — signup, login, checkout, contact, settings, or a CRUD create/edit screen. Covers field layout and width, label and helper-text rules, matching input type to data, when to validate (blur, not keystroke), where errors go, multi-step flows, and the accessibility wiring (label/for, aria-describedby, error summary) that makes a form usable. Includes which form libraries each template actually ships.
---

# Forms and Validation

> Depth beneath the one-line form rule in `ui-ux-design`. That skill sets the baseline —
> persistent `<label>` above each field, one column, `space-y-4`, required marked beyond colour,
> inline validation, one clear primary submit. **Those rules still win.** This skill is what to do
> underneath them.

Everything here is a **default for what the brief leaves open**, never a required form shape. If the
brief specifies fields, order, or a step count, the brief wins.

## What ships where — check before you import

| Template | Form tooling available |
| --- | --- |
| `web-crud-db` | `react-hook-form`, `@hookform/resolvers`, `zod` — **already installed**, use them |
| `web-blank`, `web-dashboard`, `web-experience` | **No form library.** Controlled React state + a hand-written validate function |
| `mobile-expo` | **No form library.** `TextInput` + `useState`; wrap in `KeyboardAvoidingView` |

Do not reach for Formik, Yup, or a UI kit's form module — they are not installed. The controlled-state
pattern below is correct and sufficient for the large majority of forms.

## Layout

- **Single column, almost always.** Two-column layouts disrupt reading flow and create ambiguity
  about field order. The exception is genuinely paired data (city / postcode, expiry / CVC).
- **Field width should reflect expected input length.** A postcode field is narrow; a bio is wide.
  Width is an affordance for what belongs there. A full-width input for a 2-digit number looks broken.
- **Top-aligned labels** — faster to scan and more resilient to long labels than left-aligned or
  placeholder-only patterns.
- **Group related fields** using proximity and section headings once a form runs past ~6 fields.
  Don't let a long form run as an undifferentiated column.

## Labels and instructions

- Every field has a persistent label. **Never** rely on placeholder text as the only label — it
  disappears on input and fails accessibility.
- Labels concise, sentence case. Avoid ALL CAPS.
- Helper text goes **below the label, above the field**: "Format: DD/MM/YYYY".
- **Mark optional, not required.** If most fields are required, flagging the optional ones reduces
  visual noise. (If only one or two are required, invert this.)
- Character counts: show remaining characters whenever a limit exists — always, not only on approach.

## Match the input type to the data

| Data | Control |
| --- | --- |
| Short text | Text input |
| Long text | Textarea, visible resize |
| One from ≤5 options | Radio group, all options visible |
| One from 6+ options | Select / combobox |
| Multiple from few | Checkboxes |
| Date | Date picker or segmented day/month/year — **never** a freeform text field for structured dates |
| Phone / card number | Text input with masking; accept spaces and normalise silently |
| Password | Password input with a show/hide toggle |
| Number | `inputMode="numeric"` so mobile shows the right keypad |

On mobile set `inputMode` / `keyboardType` and `autoComplete` on every field — it is a two-word change
that measurably reduces typing.

## Validation — timing is the whole game

- **Validate on blur**, when the user leaves the field. Validating on every keystroke is distracting
  and tells users they are wrong before they have finished being right.
- Once a field has errored, *then* re-validate on change so the error clears as they fix it.
- **Never block typing.** Don't reject keystrokes; accept and normalise.
- **Error placement: directly below the field**, not at the top of the form.
- **Error messages explain what went wrong and how to fix it** — "Email address must include @",
  not "Invalid email". Never blame the user.
- **Success indication** only where correctness is non-obvious: password strength, username
  availability. A checkmark on every valid field is noise.
- **Server-side errors** surface inline on the offending field where possible; summarise at the top
  when several fields are affected or the failure is form-wide.
- **Preserve input on failure.** Never clear a form because submission failed. This is the single most
  common and most damaging form bug.

## Submission states

The submit button is a control with states — model all of them (see `ui-states-and-feedback`):

- **idle** → **submitting** (label replaced by a spinner, footprint fixed, re-clicks blocked)
  → **success** or **error**.
- Disable submit *while submitting*, not while the form is invalid — disabled-until-valid hides why
  the user is stuck. Let them submit and show them the errors.
- On error, move focus to the first invalid field (or the error summary) so keyboard and screen-reader
  users are not stranded at the bottom of the form.

## Multi-step forms

- Show progress concretely — a step indicator, not just "Step 2 of 5".
- Each step should feel completable as a unit; keep related questions together.
- Back navigation must not lose data.
- Save progress on long forms (autosave or an explicit "save and continue").
- Confirm before discarding partial input.
- For high-stakes forms (payment, medical, legal) add a review step before final submission.

## Accessibility wiring

This is the part that is usually skipped and is cheap to get right:

- Programmatic label on every field — `<label htmlFor>` or `aria-label`
  (mobile: `accessibilityLabel`).
- Error text associated with its field via `aria-describedby`, and the field marked
  `aria-invalid="true"`.
- Announce errors to screen readers: put the error container in an `aria-live="polite"` region.
- Focus order follows visual order.
- An error summary at the top of a long form should be keyboard-focusable and link to each field.
- Never use colour alone for required or error state — pair with an icon or text.
- Touch targets ≥ 44px on mobile; don't shrink checkboxes and radios below that.

## Reduce the form itself

- **Remove every optional field you can.** Fewer fields = higher completion. This beats every styling
  decision on this page.
- **Default to the most common answer** where one exists. Don't default a binary choice to blank.
- Don't ask for data you can derive (city from postcode, country from locale).
- Don't ask for profile photos, preferences, or billing before the user has experienced any value.

## Checklist before you call a form done

- Every field has a visible persistent label and, where useful, helper text?
- Input types, `inputMode`, and `autoComplete` match the data?
- Validation fires on blur, errors sit below the field, and messages say how to fix?
- Input survives a failed submit, and focus moves to the first error?
- Submit has idle / submitting / success / error states and blocks double-submission?
- Labels, `aria-describedby`, `aria-invalid`, and a live region are wired?
- Works at 320px wide and with the on-screen keyboard open?

## Related

- `ui-ux-design` — the baseline form and state rules; they take precedence.
- `ui-states-and-feedback` — submitting, success, and error states in depth.
- `shadcn-usage` — the installed primitives to compose, and the styled-native-control preference.
- `copywriting` — label, helper, and error message voice.
