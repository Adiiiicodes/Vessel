---
name: forms-and-validation
description: "Load before any form: field layout, labels, input types, when to validate, error placement, multi-step flows, accessibility wiring."
---

# Forms and Validation

> Depth beneath the states rule in `ui-ux-design`. That skill sets the baseline —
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

## Personal data needs consent (DPDP Act 2023)

Any form that stores personal data (name, email, phone, address, message, upload, signup) gets a required,
unticked consent checkbox that says what is stored and why and links the privacy notice at `/privacy`:
"I agree that <site> stores my name, email and message to reply to me." followed by a link whose visible text is always set ("Read the privacy notice"), never an empty or content-driven link; keep the link beside the label, not an empty trailing "See the ."

- Put `consent: z.literal(true, { errorMap: () => ({ message: '…' }) })` in the SHARED zod schema so the
  server action rejects a request without it. Leave it out of `defaultValues`; never pre-tick it.
- Use a native `<input type="checkbox" {...register('consent')}>` with a `<Label htmlFor>`; a Radix
  checkbox does not work with `register`.
- Do not store consent as a column: a saved row implies it. Insert only the real fields, not `parsed.data`.
- Keep `/privacy` linked from the footer and update it when the form collects a new kind of data.
- Never `console.log` submitted values.

## Checklist before you call a form done

- Every field has a visible persistent label and, where useful, helper text?
- Input types, `inputMode`, and `autoComplete` match the data?
- Validation fires on blur, errors sit below the field, and messages say how to fix?
- Input survives a failed submit, and focus moves to the first error?
- Submit has idle / submitting / success / error states and blocks double-submission?
- Labels, `aria-describedby`, `aria-invalid`, and a live region are wired?
- Works at 320px wide and with the on-screen keyboard open?
- Collects personal data? Required consent checkbox linking `/privacy`, validated server-side?

## Related

- `ui-ux-design` — the baseline form and state rules; they take precedence.
- `ui-states-and-feedback` — submitting, success, and error states in depth.
- `shadcn-usage` — the installed primitives to compose, and the styled-native-control preference.
- `copywriting` — label, helper, and error message voice.

## Typed form submission

For React Native controlled TextInput values, use `numberField` and `dateField` from `@/lib/form-validation` when that shipped helper exists. For older projects without it, implement equivalent field normalization locally before constructing the API payload; never import a missing module. Keep draft inputs as strings; send successful numeric results as numbers. Apply the exact backend integer/range constraints; do not reject zero by truthiness when zero is valid. Blank required values are not zero. Calendar dates stay `YYYY-MM-DD` unless the API explicitly requires timestamps. Show each failed field result next to its field, preserve inputs on server errors, and clear stale errors after a valid retry. Every requested create/edit/delete form needs a reachable button from the authenticated collection and its empty state.

## Consent and personal data (the platform checks these after your build)

When `components/privacy/ConsentField.tsx` exists, use it instead of hand-writing the checkbox:
`<ConsentField purpose="your name, email and message to reply to you" error={errors.consent?.message} {...register('consent')} />`.
When it does not exist, `web-crud-db` ships `components/consent-checkbox.tsx` (`ConsentCheckbox`, same props) and `consentField()` in `@/lib/validations`: use those; never hand-write a consent checkbox or schema.
The server schema requires `consent: z.literal(true)`. Where the data is stored, write the consent record in the same `db.batch([...])` as the data, with `consentRecord(email, 'contact form: name, email and message', 'contact-form')` from `@/lib/consent` and the `consents` table in `@/lib/db/consents`; the shipped `app/actions.ts` is the pattern to copy.
Never invent a contact address, grievance officer or retention period in the privacy notice: `content/privacy-notice.json`, `content/privacy-inventory.json` and the privacy contact fields are filled by the platform or the owner. Do not render a visitor's name, email, phone, address or message on a public page; show counts or ids.
