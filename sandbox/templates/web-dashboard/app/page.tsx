import { addMonths, format } from 'date-fns';
import {
  Activity,
  ArrowDownRight,
  ArrowUpRight,
  CreditCard,
  DollarSign,
  Users,
  type LucideIcon,
} from 'lucide-react';

import { AreaChart } from '@/components/charts/area-chart';
import { AnimatedCounter } from '@/components/motion/AnimatedCounter';
import { Reveal, RevealGroup } from '@/components/motion/Reveal';
import { ScrollProgress } from '@/components/motion/ScrollProgress';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { cn } from '@/lib/utils';

// --- Sample data (replace with real data when wiring a backend) ----------------
// A fixed anchor date keeps server/client render deterministic (no hydration drift).
const CHART_ANCHOR = new Date(2025, 0, 1);

const revenueData = [
  4200, 5100, 4800, 6300, 7200, 8100, 7600, 9200, 10400, 9800, 11200, 12500,
].map((revenue, i) => ({
  month: format(addMonths(CHART_ANCHOR, i), 'MMM'),
  revenue,
}));

const usersData = [
  1850, 2100, 2340, 2520, 2810, 3050, 3220, 3480, 3760, 4090, 4410, 4820,
].map((users, i) => ({
  month: format(addMonths(CHART_ANCHOR, i), 'MMM'),
  users,
}));



interface Stat {
  label: string;
  /** The raw number — `AnimatedCounter` renders it (and counts up to it). */
  value: number;
  /** Rendered before the number, e.g. `$`. */
  prefix?: string;
  /** Rendered after the number, e.g. `%`. */
  suffix?: string;
  /** Decimal places. Omit to infer from `value`. */
  decimals?: number;
  delta: string;
  trend: 'up' | 'down';
  icon: LucideIcon;
}

const stats: Stat[] = [
  { label: 'Total Revenue', value: 96300, prefix: '$', delta: '+12.5%', trend: 'up', icon: DollarSign },
  { label: 'Active Users', value: 4820, delta: '+8.1%', trend: 'up', icon: Users },
  { label: 'Transactions', value: 1340, delta: '+3.2%', trend: 'up', icon: CreditCard },
  { label: 'Churn Rate', value: 2.4, suffix: '%', delta: '-0.6%', trend: 'down', icon: Activity },
];

interface Transaction {
  id: string;
  customer: string;
  email: string;
  status: 'Paid' | 'Pending' | 'Failed';
  date: Date;
  amount: number;
}

const transactions: Transaction[] = [
  { id: 'INV-1042', customer: 'Ava Thompson', email: 'ava@northwind.io', status: 'Paid', date: new Date(2025, 0, 14), amount: 1280 },
  { id: 'INV-1041', customer: 'Marcus Lee', email: 'marcus@brightlab.co', status: 'Pending', date: new Date(2025, 0, 13), amount: 640 },
  { id: 'INV-1040', customer: 'Priya Nair', email: 'priya@meridian.dev', status: 'Paid', date: new Date(2025, 0, 12), amount: 2150 },
  { id: 'INV-1039', customer: 'Diego Alvarez', email: 'diego@atlas.app', status: 'Failed', date: new Date(2025, 0, 11), amount: 320 },
  { id: 'INV-1038', customer: 'Chen Wei', email: 'chen@lumen.studio', status: 'Paid', date: new Date(2025, 0, 10), amount: 980 },
];

// Uses Tailwind's default palette (always available) — the verbatim web-blank
// token set has no `destructive`/`success` colors, so we don't reference them.
const statusStyles: Record<Transaction['status'], string> = {
  Paid: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400',
  Pending: 'bg-muted text-muted-foreground',
  Failed: 'bg-red-500/10 text-red-600 dark:text-red-400',
};

/**
 * Dashboard home — a SERVER component. Data is shaped here; the chart wrapper and
 * every motion component are client components rendered from it.
 *
 * The motion budget for a dashboard is deliberately small: KPIs count up once,
 * tiles arrive on a TIGHT stagger, panels land in sequence, and that's it. Every
 * component below defaults to `once` so nothing re-animates when data refreshes —
 * re-running the entrance on each poll is exhausting in a tool people live in.
 */
/** Local currency helper for server-rendered table cells. (Charts take a `valueFormat`
 *  STRING instead — a Server Component cannot hand a function to a Client Component.) */
const usd = (value: number) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(value);

export default function DashboardPage() {
  return (
    <main className="min-h-screen bg-muted/30">
      {/* Reading-progress bar — one per page, pinned to the top of the viewport. */}
      <ScrollProgress />

      <div className="container mx-auto max-w-6xl space-y-8 py-10">
        <Reveal as="header" className="space-y-1" distance="sm">
          <h1 className="text-3xl font-bold tracking-tight">Overview</h1>
          <p className="text-muted-foreground">
            A snapshot of your key metrics for the last twelve months.
          </p>
        </Reveal>

        {/* Stat cards — RevealGroup choreographs the tiles so they don't all move
            identically. `tight` is the dashboard default: present, never showy. */}
        <section aria-label="Key metrics">
          <RevealGroup
            className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4"
            itemClassName="h-full"
            stagger="tight"
            distance="sm"
          >
            {stats.map((stat) => {
              const Icon = stat.icon;
              const TrendIcon = stat.trend === 'up' ? ArrowUpRight : ArrowDownRight;
              return (
                <Card key={stat.label} className="h-full">
                  <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                    <CardTitle className="text-sm font-medium text-muted-foreground">{stat.label}</CardTitle>
                    <Icon className="h-4 w-4 text-muted-foreground" aria-hidden />
                  </CardHeader>
                  <CardContent>
                    {/* Counts up on first view; SSRs the FINAL value, so it stays crawlable. */}
                    <AnimatedCounter
                      className="block text-2xl font-bold"
                      value={stat.value}
                      prefix={stat.prefix}
                      suffix={stat.suffix}
                      decimals={stat.decimals}
                    />
                    <p
                      className={cn(
                        'mt-1 flex items-center gap-1 text-xs',
                        stat.trend === 'up' ? 'text-emerald-600 dark:text-emerald-400' : 'text-muted-foreground',
                      )}
                    >
                      <TrendIcon className="h-3 w-3" aria-hidden />
                      <span>{stat.delta} vs last month</span>
                    </p>
                  </CardContent>
                </Card>
              );
            })}
          </RevealGroup>
        </section>

        {/* Chart panels — each in its own Reveal with a small extra delay so they
            arrive in reading order instead of all at once. */}
        <section aria-label="Trends" className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          <Reveal className="lg:col-span-2" distance="sm">
            <Card className="h-full">
              <CardHeader>
                <CardTitle>Revenue</CardTitle>
                <CardDescription>Monthly recurring revenue over the trailing year.</CardDescription>
              </CardHeader>
              <CardContent>
                <AreaChart data={revenueData} xKey="month" yKey="revenue" height={320} valueFormat="currency" />
              </CardContent>
            </Card>
          </Reveal>

          <Reveal delay={0.08} distance="sm">
            <Card className="h-full">
              <CardHeader>
                <CardTitle>Active users</CardTitle>
                <CardDescription>Monthly actives, same period.</CardDescription>
              </CardHeader>
              <CardContent>
                <AreaChart data={usersData} xKey="month" yKey="users" height={320} valueFormat="compact" />
              </CardContent>
            </Card>
          </Reveal>
        </section>

        {/* Recent transactions table */}
        <Reveal distance="sm">
          <Card>
            <CardHeader>
              <CardTitle>Recent transactions</CardTitle>
              <CardDescription>The five most recent invoices across your workspace.</CardDescription>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Invoice</TableHead>
                    <TableHead>Customer</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Date</TableHead>
                    <TableHead className="text-right">Amount</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {transactions.map((tx) => (
                    <TableRow key={tx.id}>
                      <TableCell className="font-medium">{tx.id}</TableCell>
                      <TableCell>
                        <div className="font-medium">{tx.customer}</div>
                        <div className="text-xs text-muted-foreground">{tx.email}</div>
                      </TableCell>
                      <TableCell>
                        <span
                          className={cn(
                            'inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium',
                            statusStyles[tx.status],
                          )}
                        >
                          {tx.status}
                        </span>
                      </TableCell>
                      <TableCell className="text-muted-foreground">{format(tx.date, 'MMM d, yyyy')}</TableCell>
                      <TableCell className="text-right font-medium">{usd(tx.amount)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </Reveal>
      </div>
    </main>
  );
}
