# Layout and section archetypes

These are **menus, not templates.** The brief decides what a page contains; this decides how a chosen
section can be shaped. Never ship a fixed section order because it appears here, and never pad a page
to match one.

Two rules cut across everything: **vary the layout family** (max 2 consecutive left/right zigzags; an
8-section page wants ≥4 distinct families) and **pace the scroll** (a dense passage earns a quiet
one; the page ends on a real close, not a fading tail).

---

## Landing / Persuade

Pick the archetype from what the visitor must believe, then cut every section that does not move
them.

| Archetype | Shape | Use when |
|---|---|---|
| **Hero + proof + CTA** | hero → value prop → 3–5 capabilities → proof → CTA → footer | The default. Offer is understandable in a sentence. |
| **Minimal single column** | one big statement → one paragraph → one action | Strong brand, simple offer, or a waitlist. Large type, generous whitespace, no nav clutter. |
| **Demonstration-led** | hero with the product *doing its job* → how it works → proof → CTA | The product is visual or interactive and self-explains. Strongest option when you can show real output. |
| **Bento showcase** | hero → asymmetric grid of differently-sized cells → CTA | Several capabilities of unequal weight. **Exactly as many cells as real content items** — no filler. |
| **Comparison-led** | hero → comparison table → objection handling → CTA | Entering a category with an incumbent. Highlight your row; never misrepresent theirs. |
| **Narrative scroll** | sequential chapters, one idea per viewport | Experience mode, a story or a process worth pacing. Needs a real motion budget — see `motion-ui`. |
| **Directory / index** | filter rail + dense result grid | The content *is* the product (catalog, gallery, docs index). |

**The first viewport is a thesis, not a header.** Demonstrate the mechanism immediately. If someone
left after it, they should be able to describe something concrete an hour later.

**Prove, don't claim.** Sections that restate a claim in different words add length, not substance.
Show the interface working, the output, the specifics a competitor could not copy-paste.

Section-level shapes worth knowing: centered hero · split hero (copy left, artifact right) ·
full-bleed artifact with overlaid copy · alternating feature rows · logo/proof strip · stat row ·
FAQ (`<details>`) · pricing table · final CTA band. Use each **once**.

---

## App shell / Operate

```
┌──────────────────────────────────────────────┐
│ top bar 56–64px: brand · search · account    │
├────────────┬─────────────────────────────────┤
│ side nav   │  page header (title + actions)  │
│ 240–260px  │  ─────────────────────────────  │
│ ≤5 primary │  content, 12-col grid, gap-4    │
│ + grouped  │                                 │
└────────────┴─────────────────────────────────┘
```
- Sidebar collapses to icons at `lg`, to a sheet below `md`. Never leave a desktop sidebar on a phone.
- **Give the sidebar/toolbar a second neutral surface** — slightly cooler or warmer than the content
  ground. This one move is most of what separates a product from a page.
- Current location must always be visible: active nav item, breadcrumbs on deep pages, page title.
- Primary page action goes top-right of the page header; destructive actions never sit next to it.
- ≤5 primary nav items; group the rest under clear headings.

## Dashboard layouts

| Type | Composition | Knobs |
|---|---|---|
| **Executive** | 4–6 KPI cards, then one large trend, then a short table | KPI numeral 40–48px, sparkline subordinate, traffic-light status |
| **Analyst** | filter bar → dense table → detail drawer | 12–14px text, 36–40px rows, sticky header, `tabular-nums` |
| **Monitoring** | status strip → time-series grid → event log | live indicator, explicit "updated Xs ago", critical state must survive greyscale |
| **Financial** | period selector → totals → waterfall/series → transactions | green = profit / red = loss (not success/error), `Intl.NumberFormat` for currency |

KPI card anatomy: label (muted, 12–14px) · value (largest thing in the card, solid color, never
gradient, `tabular-nums`) · delta with arrow **and** sign **and** period ("+12.4% vs last month") ·
optional sparkline at low contrast.

## Forms and wizards

- One column. Multi-column forms increase completion errors for no layout gain.
- Group related fields with a heading and space, not a box.
- A wizard needs: a visible step count, the ability to go back without losing input, and a review
  step before anything irreversible. ≤7 steps; if you need more, the task needs splitting.
- Long form → save a draft. Never let a refresh destroy typed input.

## List / detail

Master list (with search, sort, and a real empty state) → detail. On desktop, side-by-side keeps
context; on mobile, push a full screen and keep the back gesture working. Preserve scroll position in
the list when returning — losing it is the single most-felt defect in this pattern.

---

## Mobile (Expo / React Native)

- **Tab bar:** 3–5 top-level **sections**, never actions. Thumb-reachable. No top hamburger.
- **Stack** for drill-down; a **Modal** for a self-contained sub-task; never mix the two metaphors
  for the same job.
- Screen anatomy: safe-area top → large title → scrollable content → primary action within thumb
  reach. Long content in `ScrollView`; growable lists in `FlatList` with `ListEmptyComponent`.
- **Do not ship a phone-shaped website.** No web nav bars, no hover-dependent affordances, no
  box-in-box-in-box framing, no five levels of nesting.
- Vary composition and density across a flow while keeping one system — but never so much that
  screen 3 reads as a different app.
- If the text feels small, the design is not finished. Reduce content or increase spacing rather than
  shrinking type to fit more UI.

Category biases worth respecting: fintech → calm spacing, clear numerals, restrained accents ·
health/fitness → strong metric hierarchy, motivating not noisy · productivity → list and card
discipline · social → profile/feed rhythm, media moments · commerce → stable product-card
proportions, obvious cart state.
