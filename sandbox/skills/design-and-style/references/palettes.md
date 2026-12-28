# Semantic palettes by product vertical

Contrast-audited relationship examples, not answers or a palette picker. First follow
`palette-selection.md`: derive at least three candidates from the brief and choose among them. Only
then use a nearby row to sanity-check role and lightness relationships. Do not copy a row because its
vertical label matches. Departing from the row is the point — if someone could guess your palette
from the category alone, change it.

Every row gives hex. To install, convert to the template's **space-separated HSL** form and write it
into `app/globals.css` (`--primary: 217 91% 60%;`), because the unwrapped triplet is what makes
`bg-primary/10` work. A quick conversion sanity rule: the `L%` you write should match how light the
hex looks; if `bg-primary` comes out far darker or lighter than the swatch, the triplet is wrong.

## Light-ground palettes

| Vertical | Primary / on | Accent / on | Background / foreground | Muted / muted-fg | Border | Notes |
|---|---|---|---|---|---|---|
| SaaS, general | `#2563EB` / `#FFF` | `#EA580C` / `#FFF` | `#F8FAFC` / `#1E293B` | `#E9EFF8` / `#64748B` | `#E2E8F0` | Trust blue + warm CTA. Accent darkened from `#F97316` to clear 3:1. |
| Developer tool | `#18181B` / `#FAFAFA` | `#16A34A` / `#FFF` | `#FAFAFA` / `#09090B` | `#F4F4F5` / `#71717A` | `#E4E4E7` | Near-black primary, green for "passing". Mono for data only. |
| Healthcare | `#0891B2` / `#FFF` | `#059669` / `#FFF` | `#ECFEFF` / `#164E63` | `#CFFAFE` / `#0E7490` | `#A5F3FC` | Calm cyan + health green. Avoid red as an accent. |
| Legal / professional | `#1E3A8A` / `#FFF` | `#B45309` / `#FFF` | `#F8FAFC` / `#0F172A` | `#F1F5F9` / `#475569` | `#CBD5E1` | Authority navy + restrained gold. |
| Education | `#4F46E5` / `#FFF` | `#F59E0B` / `#0F172A` | `#FAFAFA` / `#1E1B4B` | `#EEF2FF` / `#6366F1` | `#E0E7FF` | Indigo + optimistic amber. |
| Restaurant / food | `#DC2626` / `#FFF` | `#A16207` / `#FFF` | `#FEF2F2` / `#450A0A` | `#FEE2E2` / `#991B1B` | `#FECACA` | Appetising red + warm gold. Blue suppresses appetite — avoid. |
| Eco / outdoors | `#166534` / `#FFF` | `#CA8A04` / `#0F172A` | `#F7F9F5` / `#14261A` | `#E7EFE4` / `#4B6B52` | `#D3E0CE` | Deep forest + harvest gold; bone rather than white. |
| Real estate | `#0F766E` / `#FFF` | `#B45309` / `#FFF` | `#FAFAF9` / `#1C1917` | `#F5F5F4` / `#57534E` | `#E7E5E4` | Teal + terracotta on warm stone. |
| Luxury commerce | `#1C1917` / `#FFF` | `#A16207` / `#FFF` | `#FAFAF9` / `#0C0A09` | `#F5F5F4` / `#78716C` | `#D6D3D1` | Premium near-black + gold. Accent darkened from `#CA8A04` for 3:1. |
| Beauty | `#9D174D` / `#FFF` | `#DB2777` / `#FFF` | `#FFF1F2` / `#4C0519` | `#FCE7F3` / `#9F1239` | `#FBCFE8` | One hue family, two lightnesses. |
| Fitness | `#EA580C` / `#FFF` | `#0F172A` / `#FFF` | `#FFF7ED` / `#1C1917` | `#FFEDD5` / `#9A3412` | `#FED7AA` | High-energy orange, near-black as the second voice. |
| Nonprofit | `#0369A1` / `#FFF` | `#65A30D` / `#FFF` | `#F8FAFC` / `#0C4A6E` | `#E0F2FE` / `#0369A1` | `#BAE6FD` | Trust blue + growth green. |
| Travel | `#0E7490` / `#FFF` | `#F59E0B` / `#0F172A` | `#F0FDFA` / `#134E4A` | `#CCFBF1` / `#0F766E` | `#99F6E4` | Sea + sun. |
| Logistics | `#1D4ED8` / `#FFF` | `#F97316` / `#0F172A` | `#F8FAFC` / `#0F172A` | `#F1F5F9` / `#475569` | `#E2E8F0` | High-visibility orange for status only. |
| Editorial / publishing | `#111111` / `#FAFAFA` | `#B91C1C` / `#FFF` | `#FFFDF8` / `#111111` | `#F5F1E8` / `#57534E` | `#E7E1D4` | Ink on paper, one signal red. Serif display earns its place here. |

## Dark-ground palettes

| Vertical | Primary / on | Accent / on | Background / foreground | Muted / muted-fg | Border | Notes |
|---|---|---|---|---|---|---|
| Financial dashboard | `#0F172A` / `#FFF` | `#22C55E` / `#0F172A` | `#020617` / `#F8FAFC` | `#1A1E2F` / `#94A3B8` | `#334155` | Green = profit, red `#EF4444` = loss. Not success/error. |
| Fintech / crypto | `#F59E0B` / `#0F172A` | `#8B5CF6` / `#FFF` | `#0F172A` / `#F8FAFC` | `#272F42` / `#94A3B8` | `#334155` | Gold + violet. |
| Cybersecurity | `#22C55E` / `#0A0A0A` | `#EF4444` / `#FFF` | `#0A0A0A` / `#E5E5E5` | `#171717` / `#A3A3A3` | `#262626` | Terminal green for exactly one readout, never body text. |
| Streaming / media | `#E11D48` / `#FFF` | `#6366F1` / `#FFF` | `#0A0A0F` / `#F8FAFC` | `#18181F` / `#A1A1AA` | `#27272E` | Cinema dark; art supplies the color. |
| Music / audio | `#0284C7` / `#FFF` | `#E11D48` / `#FFF` | `#0C0A09` / `#FAFAF9` | `#1C1917` / `#A8A29E` | `#292524` | One possible night-use relationship, deliberately not the familiar lime-on-black reflex. Derive the actual hue from the sound, audience and artwork. |
| Gaming | `#8B5CF6` / `#FFF` | `#22D3EE` / `#0A0A0A` | `#09090B` / `#FAFAFA` | `#18181B` / `#A1A1AA` | `#27272A` | Only where the brief actually wants it — this is cluster (b). |
| Analytics / observability | `#38BDF8` / `#0A0A0A` | `#FBBF24` / `#0A0A0A` | `#0B1120` / `#E2E8F0` | `#151E32` / `#94A3B8` | `#1E293B` | Reserve saturation for series colors; chrome stays neutral. |
| AI / ML product | `#E4E4E7` / `#09090B` | `#F97316` / `#FFF` | `#09090B` / `#FAFAFA` | `#18181B` / `#A1A1AA` | `#27272A` | Deliberately *not* purple-glow — see the banned cluster below. |

## Categorical series colors (charts, ≤6)

Distinguished by lightness as well as hue, so they survive greyscale and the common color-vision
deficiencies:
`#2563EB` · `#F59E0B` · `#059669` · `#DB2777` · `#7C3AED` · `#0891B2`.
For sequential data use one hue at 5 lightness steps. For diverging data use two hues around a true
neutral midpoint — never a rainbow.

## The banned default palette

These exact values are the "premium consumer AI" cluster. Every generator reaches for them, so the
brand becomes invisible. Legitimate only when the brief explicitly asks:

- Grounds `#f5f1ea` `#f7f5f1` `#fbf8f1` `#efeae0` `#ece6db` `#faf7f1` `#e8dfcb`
- Accents `#b08947` `#b6553a` `#9a2436` `#9c6e2a` `#bc7c3a` `#7d5621`
- Text `#1a1714` `#1a1814` `#1b1814`

Also on the by-default list: neon lime on black; AI purple/blue glow (`violet-500` on `slate-900`
with a bloom); and `Inter` + `slate-900` as the reflex pairing. These remain valid when supplied
brand evidence or the brief genuinely calls for them; they are prohibited only as unattended
defaults.

**Rotations that are not the rut:** cold silver / chrome / smoke · forest green + bone + amber ·
black + tan · cobalt + cream · terracotta + slate · olive + brick + paper · pure monochrome with a
single pop.
