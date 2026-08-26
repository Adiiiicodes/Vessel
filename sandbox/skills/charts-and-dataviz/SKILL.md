---
name: charts-and-dataviz
description: Load before building any chart, graph, sparkline, KPI tile, or analytics dashboard. Covers the AreaChart component already in web-dashboard and its frozen prop API, the Server/Client boundary rule that makes Recharts crash, which templates ship Recharts at all, zero-dependency chart patterns for the templates that do not, chart-type selection, theme-token colouring that tracks dark mode, and the dashboard density mistakes that make generated analytics look fake.
---

# Charts and Data Visualisation

Everything here is a **default for what the brief leaves open**. If the brief names a chart type or a
metric set, the brief wins.

## 1. What already exists — do not rebuild it

`web-dashboard` ships **`components/charts/area-chart.tsx`**, a theme-aware Recharts wrapper.
Its exported API is **frozen** — use it as-is:

```tsx
import { AreaChart } from '@/components/charts/area-chart';

<AreaChart
  data={rows}          // Array<Record<string, string | number>>
  xKey="month"         // categorical label key on each row
  yKey="revenue"       // numeric series key on each row
  height={300}         // optional, default 300; width is always responsive
  color="hsl(var(--primary))"   // optional, defaults to the primary token
  valueFormat="currency"        // 'number' | 'currency' | 'compact' | 'percent'
/>
```

> [!warning]
> **`valueFormat` is a STRING, not a function — and this is not a style preference.**
> The chart is a Client Component. A Server Component page **cannot pass a function across that
> boundary** — doing so throws *"Functions cannot be passed directly to Client Components"* and the
> page fails to render. Name the format; the formatter is built inside the client file.
> The same rule applies to every chart you add: **no function props from a Server Component.**

## 2. The boundary rule for any new chart

Recharts touches the DOM, so every chart file starts with `'use client'`. But the **page should stay
a Server Component** (SEO, and it is the default). Therefore:

- Put the chart in its own `'use client'` file under `components/charts/`.
- Compute the data on the server and pass it down as **plain serialisable props** — arrays, objects,
  strings, numbers. No functions, no class instances, no `Date` objects you rely on methods of
  (send ISO strings and format inside the client component).
- Do not add `'use client'` to the page just to make a chart work. That silently opts the whole
  route out of server rendering.

## 3. Which templates can use Recharts

| Template | Charting |
| --- | --- |
| `web-dashboard` | **`recharts` 2.13.3 installed** + the `AreaChart` wrapper above |
| `web-blank`, `web-crud-db`, `web-experience` | **Not installed.** Use the zero-dependency patterns in §4 |
| `mobile-expo` | **Not installed**, and `react-native-svg` is not either. Use `View`-based bars (§4) |

Check `package.json` before importing. If a brief genuinely needs a rich interactive chart in a
template that lacks Recharts, installing it is possible (the npm registry is reachable) — but say so
explicitly, and prefer the zero-dep patterns for anything simple. A bar chart is not worth 400 KB.

## 4. Zero-dependency chart patterns

These look deliberate rather than degraded, and they work in every template.

- **Bar / column chart** — a flex row of `div`s with `height: ${pct}%`. Add
  `role="img"` plus an `aria-label` summarising the series.
- **Progress / meter / KPI gauge** — a track `div` with an inner fill `div` at `width: ${pct}%`.
- **Sparkline** — an inline `<svg>` with a single `<polyline>`; compute the points from the data.
  `viewBox="0 0 100 30"` with `preserveAspectRatio="none"` makes it stretch to any container.
- **Donut** — one `<circle>` with `strokeDasharray` and `strokeDashoffset`; no library needed.
- **Distribution / heat strip** — a grid of cells with opacity mapped to value.
- **Mobile** — `View` with a percentage `width`/`height` and a background colour. Do not try to draw
  SVG paths without `react-native-svg`.

## 5. Choosing the chart

| Question the reader is asking | Chart |
| --- | --- |
| How do these compare? | Bar (categorical), grouped bar (multi-series), bullet (actual vs target) |
| How has this changed over time? | Line (continuous), area (volume/cumulative), sparkline (inline, compact) |
| What are the parts of the whole? | Donut for ≤4 slices, stacked bar for more, treemap for hierarchy |
| How is this distributed? | Histogram, box plot |
| Are these two things related? | Scatter, bubble |
| What is the single current value? | **A big number**, not a chart |

**Choose the simplest form that carries the insight.** A KPI tile with one number and a delta beats a
chart that has to be decoded. A pie chart with nine slices is always the wrong answer.

## 6. Colouring charts so they track the theme

Never hardcode hex values in a chart — the app has a dark mode and hardcoded colours break it. Use the
same semantic tokens the `AreaChart` wrapper uses:

| Element | Token |
| --- | --- |
| Primary series | `hsl(var(--primary))` |
| Grid lines | `hsl(var(--border))` |
| Axis text / ticks | `hsl(var(--muted-foreground))` |
| Tooltip surface | `hsl(var(--card))` on `hsl(var(--card-foreground))` |

For multi-series charts derive additional hues from the brand hue rather than picking arbitrary
colours (see `design-and-style` for the palette rules that own this).

- **Sequential** (ordered magnitude): one hue, light → dark.
- **Diverging** (above/below a midpoint): two hues meeting at a neutral centre.
- **Categorical** (unrelated series): distinct hues, but cap it — beyond ~6 series a chart stops being
  readable; group the tail into "Other".
- **Colourblind-safe**: never rely on red-vs-green alone to carry meaning.

## 7. Making charts readable

- **Maximise data, minimise decoration.** No 3D, no drop shadows on bars, no gradient backgrounds
  behind the plot area, no gridlines in both axes when one will do.
- **Label directly on the chart** where you can; a legend forces a lookup on every glance.
- **Start bar-chart Y axes at zero.** Truncating a bar axis misrepresents the comparison. Line charts
  may be truncated, but say so.
- **Give context** — a benchmark line, a target, a previous-period comparison, a delta with direction.
  A number with no reference point communicates nothing.
- **Format numbers properly** — thousands separators, currency symbols, sensible precision, and
  compact notation (`12.4k`) on cramped axes. `Intl.NumberFormat` does all of this.
- **Handle the edge cases**: zero, one data point, negative values, missing points, and huge values.
  A chart that only looks right with the sample data is not done.

## 8. Accessibility

- **Never colour alone.** Pair with labels, direct annotation, patterns, or shape.
- Give every chart a text alternative — `role="img"` + `aria-label` with the takeaway, or a caption.
- For important data, offer the underlying **table** as well; a table is the most accessible chart.
- Ensure axis text and series colours clear contrast against the surface (≥ 3:1 for graphical
  elements, ≥ 4.5:1 for text).
- Interactive charts must be keyboard-reachable, or provide an equivalent non-hover path to the values
  (tooltips that only appear on hover are invisible to keyboard and touch users).

## 9. Responsive behaviour

- Wrap in a container that owns the height; let width be 100% (`ResponsiveContainer` does this).
- **Simplify at small sizes** — fewer ticks, fewer data points, larger labels, rotate or drop axis
  labels rather than letting them overlap.
- On narrow screens, consider swapping the chart for a compact table or a stacked list of KPI rows.
- Never let a chart cause horizontal page scroll. If it must be wide, put it in its own
  `overflow-x: auto` container.

## 10. Dashboard density — where generated analytics go wrong

These are the specific failure patterns that make a dashboard look machine-made:

- **Every available metric on one screen** instead of the few that are actionable. Pick the 3–5 that
  answer the user's question; push the rest to a detail view.
- **Tables with 10+ columns** where 3 columns do 90% of the work. Show those 3; make the rest
  opt-in.
- **A uniform grid of same-size cards** with no hierarchy — the squint test fails, everything reads as
  equally important. Give the primary metric more space or a different treatment.
- **Detail pages that inline every related object** instead of linking to them.
- **Charts with no interpretation.** A headline that states the insight ("Revenue up 12% on last
  quarter") is worth more than the chart beneath it.
- **Idealised sample data** — smooth ascending curves, round numbers, no gaps. Real data is lumpy.
  Use believable values ($1,299.00, real dates, an off month) per the real-content rule in
  `ui-ux-design`.

## Checklist

- Reused `AreaChart` where it fits, rather than rebuilding a Recharts wrapper?
- Chart file is `'use client'`, page stayed a Server Component, and **no function props** cross it?
- Imported only what the template actually installs?
- Colours are theme tokens, so dark mode works?
- Y axis starts at zero for bars; numbers formatted; context/benchmark present?
- Text alternative, non-colour encoding, and contrast handled?
- Empty, single-point, and huge-value states don't break the layout?
- Sample data is believable, not idealised?

## Related

- `ui-ux-design` — hierarchy, the squint test, real-content rule; takes precedence.
- `design-and-style` — the palette these chart colours must be derived from.
- `ui-states-and-feedback` — loading skeletons and empty states for data panels.
- `shadcn-usage` — `Card` and `Table` primitives that charts sit inside.
