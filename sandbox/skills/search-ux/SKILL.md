---
name: search-ux
description: Load when building a search field, filter bar, command palette, or any results list — catalogues, dashboards, docs, admin tables, mobile lists. Covers writing the input and its placeholder, autocomplete and recent-search suggestions, result layout and what each result must show, filtering and refinement, and the zero-results state that generated apps almost always get wrong.
---

# Search UX

> Search is often the primary navigation, especially on mobile. Everything here is a **default for
> what the brief leaves open**; if the brief specifies the search behaviour, the brief wins.

## Implementation reality in these templates

There is no search backend. In practice search means **filtering an array you already have**, or a
query against the app's own database (`web-crud-db`). That is fine — it is what most of these apps
need. Make it good:

- **Debounce input** (~150–250ms) before filtering or querying; don't refilter on every keystroke of a
  large list.
- **Normalise both sides** — lowercase and strip diacritics before comparing, so "Jose" finds "José".
- **Match on substring across the fields that matter**, not just the title. A search that only matches
  the start of the name feels broken.
- Keep the query in state (and in the URL as a `?q=` param on web) so results are shareable and
  survive a refresh.
- For database-backed search, use a `LIKE`/`ILIKE` filter with the query parameterised — never
  interpolate user input into SQL.

## The search input

- **Placeholder describes what can be searched**: "Search products, brands, or categories" — not
  "Search…". This is the cheapest discoverability win available.
- **Width suggests expected query length** — a wider input invites longer queries.
- Auto-focus the input when a dedicated search view opens (not on page load of a general page — it
  hijacks the keyboard and scroll on mobile).
- Submit on Enter; provide a visible search icon or button for touch users.
- Show a **clear/reset button** once a query is entered.
- Give it a real label (visually hidden if the design demands) — a magnifying-glass icon is not a label.
- `type="search"`, `autoComplete="off"`, `enterKeyHint="search"` on mobile.

## Autocomplete and suggestions

- Suggest after **2–3 characters**.
- Order: **recent searches → popular/trending → predicted completions**.
- **Highlight the typed portion** within each suggestion.
- Cap at **5–8 suggestions**; more creates decision overhead.
- Fully keyboard navigable: ↑/↓ to move, Enter to accept, Escape to dismiss.
- Wire it for screen readers — the input gets `role="combobox"` with `aria-expanded` and
  `aria-activedescendant`, and the count of results is announced in a live region.

## Search as navigation

Many users search to *navigate*: "settings", "invoices", "my profile". Design for it:

- Include navigational destinations among suggestions.
- Surface exact-match pages at the very top of results.
- Never return "no results" for a destination that exists.

## Results

**Layout** — list for most content (scanning-friendly); grid when a thumbnail is the primary signal
(products, images); grouped by type when results span different kinds of things.

- Show the **result count**: "142 results for 'onboarding'".
- For heterogeneous content, show **which field matched** (title, body, tag).

**Each result shows** enough to decide whether to click, and no more:

- Title, with the query term highlighted.
- A snippet of the matching context, query term highlighted.
- The metadata that drives the decision — date, author, category, price, status.

**Ranking** — exact title matches, recency, and popularity rank higher. If the order is not obvious,
say so ("Sorted by: most recent") and let the user change it.

## Filtering and refinement

- Show only filters relevant to the **current** result set, not every possible filter.
- Show counts: "Type: Article (24), Video (8)".
- Applied filters must be **visible and individually removable** (chips with an ×).
- Offer "Clear all" once more than one filter is applied.
- Never let a filter combination silently produce zero results with no way back — see below.
- Reflect filters in the URL on web so the view is shareable.

## The zero-results state

The most critical and most neglected state in any search. Treat every zero-result as a **product
failure, not a user error**:

- **Confirm what was searched**: "No results for 'onbording'".
- **Suggest a correction** for likely typos.
- **Suggest broader or related terms.**
- **Offer a way out**: clear the filters, browse categories, see popular items, contact support.
- **Never render a blank area.** This is a retention moment, not an edge case.
- Distinguish "no results for this query" from "nothing exists yet" — they need different copy
  (see `ui-states-and-feedback`).

## Best practices

- **Persist the query in the input** so users can refine without retyping.
- **Don't remove search on mobile to save space** — it is often the primary way in.
- Be **tolerant**: handle typos, plurals, partial matches, and synonyms where you reasonably can.
- Show a loading state for searches that aren't instant, and **keep the previous results visible**
  while the new ones load rather than flashing empty.
- Make the whole result row clickable, not just the title link.
- If you log queries, zero-result queries are the highest-signal list in the product — they name the
  content or navigation that is missing.

## Checklist

- Placeholder says what is searchable; input has a real label and a clear button?
- Input debounced, matching normalised and substring-based across meaningful fields?
- Query (and filters) in state and reflected in the URL where applicable?
- Suggestions capped, ordered, highlighted, keyboard-navigable?
- Results show count, highlighted terms, and decision-relevant metadata?
- Applied filters visible and individually removable?
- Zero-results confirms the query, suggests a fix, and offers a way out?
- Loading state keeps previous results rather than flashing empty?

## Related

- `ui-states-and-feedback` — loading, empty, and no-results states in depth.
- `navigation-patterns` — search's place among global and utility navigation.
- `forms-and-validation` — the input mechanics and accessibility wiring.
- `copywriting` — placeholder, empty-result, and suggestion copy.
