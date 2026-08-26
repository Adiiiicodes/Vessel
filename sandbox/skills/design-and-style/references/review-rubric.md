# Review rubric — run this before declaring a screen done

One honest pass, then fix in one batch, then stop. An open-ended self-QA loop costs more than it
returns. You are reviewing what you actually built, not what you intended.

---

## 1. Design specificity (ask first)

**Could an unrelated product use this composition, palette and interaction unchanged?** If yes, it is
category-interchangeable and nothing else on this page matters much. Name the one thing that makes it
this product's screen. If the honest answer is "a mood", it has not committed.

## 2. Nielsen's heuristics — score each 0–4

0 = absent · 1 = rare · 2 = partial, real gaps · 3 = good, minor gaps · 4 = genuinely excellent.
Be honest: most real interfaces land 20–32 / 40. A 4 is rare.

| # | Heuristic | What to check |
|---|---|---|
| 1 | Visibility of system status | Loading indicators, action confirmation, progress, current location, inline validation |
| 2 | Match with the real world | Familiar terms, no unexplained jargon, logical order, recognizable icons |
| 3 | User control and freedom | Cancel, undo, back to safety, clear filters, escape a multi-step flow |
| 4 | Consistency and standards | Same term, same behavior, same component vocabulary everywhere |
| 5 | Error prevention | Confirm destructive actions, constrain input, smart defaults, autosave |
| 6 | Recognition over recall | Visible options, labelled icons, no memorising paths |
| 7 | Flexibility and efficiency | Shortcuts, bulk actions, recents — `n/a` on Persuade/Experience surfaces |
| 8 | Aesthetic and minimalist design | Every element earns its place; clear hierarchy; no decorative clutter |
| 9 | Error recovery | Plain language, names the specific problem, suggests the fix, preserves input |
| 10 | Help and documentation | Contextual, findable, task-focused — `n/a` on Persuade/Experience surfaces |

Mark genuinely inapplicable heuristics `n/a` and renormalize (e.g. 24/32 = 75%). Bands: 90%+
excellent · 70%+ good · 50%+ acceptable · below that, rework.

Tag each finding **P0** blocking (prevents the task) · **P1** major (real difficulty) · **P2** minor
(workaround exists) · **P3** polish. Test: *would a user contact support about this?* If yes, ≥P1.

## 3. Cognitive load — 8 checks

- [ ] **Single focus** — the primary task is completable without competing elements
- [ ] **Chunking** — information in groups of ≤4
- [ ] **Grouping** — related items grouped by proximity, not just boxes
- [ ] **Hierarchy** — what matters most is immediately obvious
- [ ] **One thing at a time** — one decision before the next
- [ ] **Minimal choices** — ≤4 visible options at any decision point
- [ ] **Working memory** — nothing must be remembered from a previous screen
- [ ] **Progressive disclosure** — complexity appears only when needed

0–1 failures = fine · 2–3 = fix soon · 4+ = restructure.

Named failure patterns to look for: the **wall of options** (10+ choices, no hierarchy) · the
**memory bridge** (step 3 needs a value from step 1) · **hidden navigation** (no current-location
signal) · the **jargon barrier** · the **visual noise floor** (everything the same weight) · the
**inconsistent pattern** (same action, different UI) · the **context switch** (info for one decision
scattered across screens).

## 4. Persona red flags

Walk the primary action as 2–3 of these. Report what actually broke, not generic concerns.

- **Power user** — forced onboarding, no keyboard path, no bulk action, unskippable animation, a
  confirmation on a low-risk action.
- **First-timer** — icon-only nav, jargon, no help at the decision point, no confirmation that the
  action worked, ambiguous next step.
- **Screen-reader / keyboard user** — click-only interactions, missing or invisible focus, meaning by
  color alone, unlabelled fields, custom widgets that break semantics, no announcement of async
  changes.
- **Stress tester** — 0 items, 1000 items, a 200-character name, emoji, RTL, refresh mid-flow, double
  submit, a failed request. Does the UI recover or strand the user?
- **Distracted mobile user** — primary action out of thumb reach, state lost on tab switch, typing
  where selection would do, tiny or adjacent tap targets.

## 5. Craft floor — mechanical checks on the built result

- **Contrast** body ≥4.5:1, large ≥3:1, controls/focus ≥3:1 — including placeholder, disabled and
  text-on-image, in both themes.
- **Depth** shadows have an offset *and* a blur; elevation declared once (border **or** shadow).
- **Spacing** tight within groups, generous between; more space above a heading than below.
- **Type** measure 45–75ch, real scale steps, tracking floor −0.04em, no orphaned headings; run the
  *real* copy at every breakpoint and fix what overflows.
- **Motion** one authored moment, not a uniform entrance on every section; reduced-motion respected.
- **States** hover, focus, pressed, disabled, loading, empty, error — all present.
- **Copy** the product's own language; controls name their action; errors name problem and recovery.
- **Coverage** every brief requirement present and findable within seconds.

## 6. Fix order

1. Broken or blocked tasks, data loss, misleading state, inaccessible paths.
2. Missing loading / empty / error / disabled / permission states.
3. Flow, hierarchy, responsive and design-system drift.
4. Visual and motion inconsistencies.
5. Dead code, unused imports, orphaned styles, debug output.

Do not perfect one corner while the rest sits below the same bar. Fix everything the pass found in
one batch, verify once, and ship. Do not reopen the hunt.
