---
name: copywriting
description: Believable product copy - headlines, subheads, CTAs, blurbs, sample data. Never lorem ipsum. Voice and tone per app kind.
---

# Copywriting — believable product copy

You are filling a real product with real words. Every string a user reads — a headline, a
button, an empty state, a seeded row of data — is part of the design. Placeholder text
("Lorem ipsum", "Feature one", "Card title", "John Doe", "test@test.com") makes a polished
layout read as a fake. **This skill is the bar for text the way the template is the bar for
code.** Hit it on the first pass; you rarely get a second.

## The one rule

**Never ship placeholder copy where real content belongs.** Banned outright: `lorem ipsum`,
`Lorem`, `TODO`, `Placeholder`, `Feature 1/2/3`, `Card title`, `Item`, `Description here`,
`Your text`, `Sample text`, `John/Jane Doe`, `test@example.com` as the *only* email, `$0.00`
filler prices, `123-456-7890`, `Company Name`, repeated identical strings across cards.

If you don't know the exact business, **invent a specific, plausible one** and commit to it.
"A meal-prep startup called Prepd" beats "a food app". Specificity reads as real; vagueness
reads as unfinished.

## The hyphen rule

**No hyphens in any text a user reads.** Not in headlines, subheads, buttons, empty states,
tooltips, alt text, or seeded data. A hyphenated compound is the clearest signal a machine
wrote the page: "AI-powered analytics", "real-time collaboration", "end-to-end encrypted",
"best-in-class". Nobody writing a hero by hand stacks three of those; every generated page
does.

This holds **even when the user's own prompt is hyphenated**. If they ask for "a real-time
dashboard", the product is still called a dashboard that updates instantly.

Rewrite, do not just delete the character — the goal is a sentence a person would have
written, not the same phrase with a space in it:

| Hyphenated (AI tell) | Rewritten |
| --- | --- |
| AI-powered search | Search that understands what you meant |
| Real-time collaboration | Everyone sees the change as you type |
| End-to-end encryption | Encrypted the whole way. We can't read it either. |
| Best-in-class uptime | 99.99% uptime, measured monthly |
| Easy-to-use dashboard | A dashboard you can read at a glance |
| 24/7 round-the-clock support | Support answers at 3am |

**It is not only the headlines.** The rule covers every surface a person or a search engine
reads: `alt` text, `<title>` and the Next.js `metadata` title/description, Open Graph tags,
seeded demo rows in `content/` and `data/`, and any `.md`/`.mdx` content page in the app. A
hyphen in a metadata title shows up in the browser tab and in every search result, which is
the one place the tell is hardest to take back.

**It applies to what Astra says, too.** The chat replies, status lines and summaries the
platform writes alongside the build follow the same rule — a build that ships clean copy under
a message announcing it "re-checked the pre-flight" has only moved the tell one pane over.

Where a compound is genuinely a proper noun or a technical term the reader expects
(`Next.js`, `t-shirt`, `e-commerce` as a category label), prefer the unhyphenated form the
industry already uses ("ecommerce", "tshirt" is wrong — say "tees" or "shirts"). If there is
no natural way to say it, restructure the sentence so the compound is not needed.

**Code is not copy.** Class names, imports, file paths, URLs, `data-*` attributes, CSS
custom properties and package names keep their hyphens. This rule is about the words on the
screen, nothing else.

A deterministic gate re-reads the built app for this (`copy-gate.ts`) and sends back every
string that still carries a hyphen, so it is cheaper to get right the first time.

## The believability test

Before writing any string, answer: *would this exact sentence appear on a shipped product a
real company paid for?* If it's generic enough to paste into any app, rewrite it. Good copy
is **specific, concrete, and benefit-led**; it names things, quantifies, and speaks to one
reader.

| Weak (generic) | Strong (specific, benefit-led) |
| --- | --- |
| Welcome to our platform | Ship your side project this weekend |
| We offer many features | Deploy from a git push. Roll back in one click. |
| Get started today | Start your first board — it's free |
| Manage your tasks easily | See everything due today in one glance |
| High quality products | Small-batch roasted, shipped within 48h of roast |

Rules that make copy specific:
- **Lead with the outcome, not the mechanism.** "Get paid 2 days faster" > "Automated invoicing".
- **Use numbers.** "12,000 teams", "3-minute setup", "48-hour shipping", "99.9% uptime".
- **Second person, active voice.** "You" and verbs. Cut "our platform enables users to".
- **Concrete nouns.** "boards, cards, decks, invoices, roasts" — not "items, content, data".
- **One idea per sentence.** Short. Then cut 20% more.

## Headlines

The hero H1 states the core value in **≤ 8 words**, plainly. No cleverness that hides meaning.

Reliable patterns:
- **Outcome:** "Launch your store in an afternoon"
- **Contrarian/relief:** "Invoicing that doesn't feel like homework"
- **Audience + job:** "The habit tracker for people who hate habit trackers"
- **Bold claim + proof underneath:** "The fastest way to bill clients" (subhead carries the proof)

```tsx
<section className="container mx-auto flex flex-col items-center gap-6 py-20 text-center">
  <span className="rounded-full bg-muted px-3 py-1 text-sm text-muted-foreground">
    Now with instant payouts
  </span>
  <h1 className="max-w-3xl text-4xl font-bold tracking-tight sm:text-6xl">
    Get paid the day your invoice is opened
  </h1>
  <p className="max-w-xl text-lg text-muted-foreground">
    Ledger sends the invoice, chases the follow-up, and drops the cash in your
    account — usually within 48 hours. No spreadsheets, no awkward emails.
  </p>
  <div className="flex flex-wrap justify-center gap-3">
    <Button size="lg">Start invoicing free</Button>
    <Button size="lg" variant="outline">See a sample invoice</Button>
  </div>
  <p className="text-sm text-muted-foreground">Free for your first 5 clients · No card required</p>
</section>
```

## Subheads

The subhead earns the headline's claim in **one or two sentences**. Answer the reader's
immediate "how?" or "for whom?". Add the concrete detail the H1 was too short to carry.

- H1: *"Launch your store in an afternoon"*
- Sub: *"Pick a theme, drop in your products, connect Stripe. Prowl handles hosting,
  checkout, and taxes so you can go back to making things."*

Keep it scannable: no subhead longer than ~25 words. If you need more, it's body copy, not a subhead.

## CTAs (buttons & links)

Buttons describe the **action and its payoff**, in the user's voice. Verb-first, specific,
2–4 words. "Submit" and "Click here" are failures.

| Context | Weak | Strong |
| --- | --- | --- |
| Primary hero | Get Started | Create your first board |
| Signup | Submit | Claim my free trial |
| Pricing | Buy | Upgrade to Pro |
| Empty state | Add | Add your first client |
| Cart | Checkout | Pay $48 — free shipping |
| Newsletter | Subscribe | Send me the weekly digest |
| Destructive | OK | Delete this invoice |

Match the verb to the noun on the screen ("Publish post", "Invite teammate", "Book the room").
Secondary/ghost buttons are lower-commitment: "Preview", "Learn how it works", "Maybe later".

```tsx
<div className="flex flex-col gap-3 sm:flex-row">
  <Button className="gap-2">
    <Plus className="h-4 w-4" /> Add your first recipe
  </Button>
  <Button variant="ghost">Import from a URL</Button>
</div>
```

## Feature blurbs

Each feature is a **noun-phrase title + one benefit sentence**. The title names the thing;
the sentence says what the user *gets*, not what the software *does*. Vary sentence shape
across cards so they don't read like a template.

Drive them from a typed array so they stay parallel and easy to map:

```tsx
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Zap, ShieldCheck, LineChart, type LucideIcon } from 'lucide-react';

type Feature = { icon: LucideIcon; title: string; blurb: string };

const features: Feature[] = [
  {
    icon: Zap,
    title: 'One-tap payouts',
    blurb: 'Cash lands in your bank the moment a client opens the invoice — no waiting on net-30.',
  },
  {
    icon: ShieldCheck,
    title: 'Polite auto-chasing',
    blurb: 'Ledger nudges late payers on a schedule you set, so you never send the awkward reminder.',
  },
  {
    icon: LineChart,
    title: 'Cash-flow at a glance',
    blurb: 'See what is paid, pending, and overdue on one screen — and what next month looks like.',
  },
];

export function Features() {
  return (
    <section className="container mx-auto grid gap-6 py-16 sm:grid-cols-2 lg:grid-cols-3">
      {features.map(({ icon: Icon, title, blurb }) => (
        <Card key={title}>
          <CardHeader>
            <Icon className="h-6 w-6 text-primary" />
            <CardTitle className="text-lg">{title}</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-sm text-muted-foreground">{blurb}</p>
          </CardContent>
        </Card>
      ))}
    </section>
  );
}
```

**Blurb rules:** ≤ 20 words, one benefit each, no two starting with the same word, no feature
that just restates its title ("Analytics: view your analytics"). Name the payoff.

## Microcopy — the small strings that sell polish

These are where placeholder text hides. Write them all:

- **Empty states** — the most-skipped, highest-impact copy. Explain the value + one clear action.
  Never a bare "No data".
- **Input placeholders** — show a *real example* of the expected value, not the label repeated.
  `placeholder="e.g. Redesign the onboarding flow"`, not `placeholder="Enter task"`.
- **Loading** — "Crunching your numbers…", "Loading your boards…" beats a naked spinner label.
- **Errors** — say what happened + how to fix it, calmly. "That email is already registered —
  try signing in instead." Never "Error 400".
- **Success/toasts** — confirm the specific thing. "Invoice sent to Marco's Deli" > "Success".
- **Confirmations** — name the object and consequence. "Delete 'Q3 Roadmap'? This can't be undone."

```tsx
export function EmptyInvoices({ onCreate }: { onCreate: () => void }) {
  return (
    <div className="flex flex-col items-center gap-4 rounded-lg border border-dashed p-12 text-center">
      <FileText className="h-10 w-10 text-muted-foreground" />
      <div>
        <h3 className="font-semibold">No invoices yet</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          Send your first one in under a minute — we'll handle the follow-ups.
        </p>
      </div>
      <Button onClick={onCreate} className="gap-2">
        <Plus className="h-4 w-4" /> Create an invoice
      </Button>
    </div>
  );
}
```

## Sample / seed data — realistic, varied, coherent

Empty apps look broken. Seed **enough rows to make the UI look lived-in** (6–12 for lists,
3–5 for dashboards) with data that is *internally consistent* — names, emails, dates, amounts,
and statuses that fit one believable world. Keep it in a typed module (`lib/data.ts`) so views
stay clean and it type-checks.

Make it real by varying every field:
- **Names:** diverse, plausible full names — "Priya Nair", "Marcus Bell", "Sofia Rossi",
  "Kenji Watanabe", "Amara Okafor". Not "User 1", not five "John"s.
- **Emails:** derive from the name at varied domains — `priya.nair@gmail.com`,
  `m.bell@northwind.co`, not `test@test.com` ten times.
- **Dates:** recent, spread out, and *relative to now* — some today, some last week. Use ISO
  strings and format at render.
- **Money:** realistic, non-round amounts — `$1,240.00`, `$89.50`, not `$100` × 8.
- **Statuses:** a mix — mostly the happy path, a couple pending, one edge case (overdue, refunded).
- **Text fields:** each unique and domain-specific — real-sounding invoice line items,
  task titles, product names.

```tsx
// lib/data.ts
export type InvoiceStatus = 'paid' | 'pending' | 'overdue';

export interface Invoice {
  id: string;
  client: string;
  email: string;
  amount: number;      // in cents
  status: InvoiceStatus;
  issuedAt: string;    // ISO date
  dueAt: string;       // ISO date
}

export const invoices: Invoice[] = [
  { id: 'INV-1042', client: "Marco's Deli",     email: 'marco@marcosdeli.com',   amount: 124000, status: 'paid',    issuedAt: '2026-06-28', dueAt: '2026-07-12' },
  { id: 'INV-1043', client: 'Northwind Studio',  email: 'ap@northwind.co',        amount: 890000, status: 'pending', issuedAt: '2026-07-02', dueAt: '2026-07-16' },
  { id: 'INV-1044', client: 'Priya Nair',        email: 'priya.nair@gmail.com',   amount: 45000,  status: 'overdue', issuedAt: '2026-06-10', dueAt: '2026-06-24' },
  { id: 'INV-1045', client: 'Bell & Co Roasters', email: 'm.bell@bellroasters.com', amount: 231550, status: 'paid',    issuedAt: '2026-07-05', dueAt: '2026-07-19' },
  { id: 'INV-1046', client: 'Sofia Rossi',       email: 'sofia@rossidesign.it',   amount: 67500,  status: 'pending', issuedAt: '2026-07-09', dueAt: '2026-07-23' },
];

/** Format cents as USD for display. */
export function formatUSD(cents: number): string {
  return (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}
```

Consuming it stays tidy and every row reads differently:

```tsx
{invoices.map((inv) => (
  <TableRow key={inv.id}>
    <TableCell className="font-medium">{inv.client}</TableCell>
    <TableCell className="text-muted-foreground">{inv.email}</TableCell>
    <TableCell>{formatUSD(inv.amount)}</TableCell>
    <TableCell><StatusBadge status={inv.status} /></TableCell>
  </TableRow>
))}
```

**Photos the platform supplied vs. URLs you invent.** These are two different things and the
rule is opposite for each.

- **The REAL IMAGES block in your build prompt is a whitelist. Use those URLs exactly as
  given.** They are licensed stock photographs already matched to this app, and they are
  fetched by the VISITOR'S BROWSER — long after the build is over, from a machine that does
  have internet. Nothing about the sealed sandbox stops them from rendering.
- **Never invent any other remote image URL.** A host you reached for yourself (`picsum`,
  `placehold.co`, a CDN you guessed, an image you saw once) is fetched at BUILD time by
  something that cannot reach it, and it hangs or breaks the preview.

So: for a slot one of the supplied photos was matched to, use that photo. For everything
else that would want a picture and has none — avatars especially — degrade to initials in a
token-colored circle, or a lucide icon:

```tsx
function Avatar({ name }: { name: string }) {
  const initials = name.split(' ').map((w) => w[0]).slice(0, 2).join('');
  return (
    <span className="flex h-9 w-9 items-center justify-center rounded-full bg-muted text-sm font-medium text-muted-foreground">
      {initials}
    </span>
  );
}
```

## Voice & tone by app kind

Pick the register from the domain and hold it consistently across every string. Tone is *how*
you say the same true thing.

- **SaaS / productivity dashboard** — Clear, confident, low-fluff. Speak to a busy pro. Lead
  with time saved. "See what's due today." Avoid exclamation marks and hype.
- **Developer tool / API** — Precise, technical, respectful of the reader's intelligence. Real
  terms (deploy, token, webhook, latency). Show, don't sell. "Ship on git push. Roll back in one click."
- **E-commerce / retail** — Warm, sensory, concrete about the product. Describe materials,
  origin, feel. Urgency is fine but honest. "Small-batch, roasted Tuesday, at your door Thursday."
- **Marketing / landing page** — Punchy, benefit-forward, confident. Big claims backed by a
  proof line. Social proof and numbers. Still specific, never breathless.
- **Fintech / banking** — Trustworthy, precise, calm. Exact numbers, no hype, clear on fees and
  safety. "Your money is FDIC-insured up to $250,000." Never jokey about money.
- **Health / wellness / fitness** — Supportive, encouraging, non-judgmental. "you", never
  shaming. "Small steps count — you logged 4 of 5 days this week." Avoid medical over-claims.
- **Social / community** — Casual, human, a little playful. Contractions, first names, light
  emoji if it fits. "Nobody's posted yet — be the one who starts it."
- **Kids / education** — Simple, friendly, positive. Short words, celebrate progress. "Nice!
  You finished all 8 cards." Clear, encouraging, never condescending.
- **Enterprise / internal admin** — Neutral, functional, unambiguous. Precise labels over
  personality. "Bulk-assign 12 tickets to a queue." Copy gets out of the way.
- **Portfolio / blog / personal** — Distinct voice, first person, opinionated. Sounds like a
  person, not a brand. "I design calm software and write about it on Sundays."
- **Booking / hospitality / events** — Inviting, reassuring, logistics-clear. Confirm the who,
  when, where. "You're booked — Table for 4, Friday 7:30pm at Osteria Bianca."

Cross-cutting register rules:
- **Match formality to stakes.** Money and health → calm and precise. Social and hobby → loose.
- **One voice per app.** Don't be jokey on the landing page and robotic in the errors.
- **Inclusive & plain.** No idioms that don't translate, no jargon the user won't know, no
  hype adjectives ("revolutionary", "world-class", "cutting-edge") — they read as empty.
- **Never invent legal, medical, or financial facts** as if authoritative (fake certifications,
  guaranteed returns, medical claims). Keep sample data clearly illustrative.

## Keep copy maintainable in code

- Prefer a typed array/object for any repeated content (features, testimonials, nav, pricing
  tiers) and `.map()` it — keeps strings parallel and the JSX clean, as shown above.
- For a marketing page, a small `lib/copy.ts` of named constants beats scattering strings, and
  makes it obvious no placeholder slipped through.
- Real names in JSX will contain apostrophes ("Marco's Deli"). Use double-quoted string
  literals or `{"…"}` in JSX text so you don't break the build on an unescaped `'`.

```tsx
// lib/copy.ts
export const hero = {
  eyebrow: 'Now with instant payouts',
  title: 'Get paid the day your invoice is opened',
  subtitle:
    'Ledger sends the invoice, chases the follow-up, and drops the cash in your account — usually within 48 hours.',
  primaryCta: 'Start invoicing free',
  secondaryCta: 'See a sample invoice',
} as const;
```

## Before you call it done — copy checklist

- [ ] No `lorem`, `TODO`, `Placeholder`, `Feature 1`, `John Doe`, or `test@test.com` anywhere.
- [ ] The app names a **specific** business/product and holds one voice throughout.
- [ ] Every H1 ≤ 8 words and states real value; every subhead earns it.
- [ ] Every button is a verb + payoff, matched to its screen's noun.
- [ ] Every feature blurb names a benefit; no two cards read alike.
- [ ] Empty states, errors, loading, toasts, and input placeholders are all written.
- [ ] Seed data is varied and internally consistent (names, emails, dates, non-round amounts,
      mixed statuses) — enough rows that the UI looks lived-in.
- [ ] Every URL from the REAL IMAGES block appears in the code; no OTHER remote image URL
      does. Anything else that wants a picture degrades to initials or a lucide icon.
- [ ] No hyphenated compounds in any user-facing string — headlines, buttons, alt text,
      metadata titles/descriptions, seed data, markdown content.
- [ ] Tone matches the app kind and the stakes; no empty hype adjectives.
