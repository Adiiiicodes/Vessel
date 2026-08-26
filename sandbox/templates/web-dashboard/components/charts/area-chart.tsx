'use client';

import * as React from 'react';

/** Built INSIDE the client component so no function ever crosses the server boundary. */
const FORMATTERS: Record<'number' | 'currency' | 'compact' | 'percent', (value: number) => string> = {
  number: (value) => new Intl.NumberFormat('en-US').format(value),
  currency: (value) =>
    new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD',
      maximumFractionDigits: 0,
    }).format(value),
  compact: (value) =>
    new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(value),
  percent: (value) => `${value}%`,
};

import {
  Area,
  AreaChart as RechartsAreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

export interface AreaChartProps {
  /** Row data. Each row needs the `xKey` label and the `yKey` numeric value. */
  data: Array<Record<string, string | number>>;
  /** Key on each row used for the X axis (categorical label). */
  xKey: string;
  /** Key on each row used for the Y axis (numeric series). */
  yKey: string;
  /** Chart height in px. Width is always responsive to the parent. */
  height?: number;
  /** Stroke/fill color. Defaults to the theme's primary token so it tracks light/dark. */
  color?: string;
  /** Optional formatter for tooltip + Y-axis values (e.g. currency). */
  /**
   * How to format axis ticks and tooltip values. A STRING, not a function: this chart is a
   * Client Component, and a Server Component page cannot pass a function across that
   * boundary ("Functions cannot be passed directly to Client Components"). Naming the
   * format keeps the page a Server Component, which is what you want for SEO.
   */
  valueFormat?: 'number' | 'currency' | 'compact' | 'percent';
}

/**
 * Thin, theme-aware wrapper around Recharts' AreaChart. Client-only (Recharts
 * touches the DOM), so this file is `'use client'`. Pass server-computed sample
 * or real data down as props from a Server Component.
 */
export function AreaChart({
  data,
  xKey,
  yKey,
  height = 300,
  color = 'hsl(var(--primary))',
  valueFormat = 'number',
}: AreaChartProps) {
  const gradientId = React.useId();

  return (
    <div style={{ width: '100%', height }}>
      <ResponsiveContainer width="100%" height="100%">
        <RechartsAreaChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
          <defs>
            <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="5%" stopColor={color} stopOpacity={0.3} />
              <stop offset="95%" stopColor={color} stopOpacity={0} />
            </linearGradient>
          </defs>
          <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" vertical={false} />
          <XAxis
            dataKey={xKey}
            tickLine={false}
            axisLine={false}
            tickMargin={8}
            stroke="hsl(var(--muted-foreground))"
            fontSize={12}
          />
          <YAxis
            tickLine={false}
            axisLine={false}
            tickMargin={8}
            width={48}
            stroke="hsl(var(--muted-foreground))"
            fontSize={12}
            tickFormatter={(value: number) => FORMATTERS[valueFormat](Number(value))}
          />
          <Tooltip
            cursor={{ stroke: 'hsl(var(--border))' }}
            contentStyle={{
              background: 'hsl(var(--card))',
              border: '1px solid hsl(var(--border))',
              borderRadius: 'var(--radius)',
              color: 'hsl(var(--card-foreground))',
              fontSize: 12,
            }}
            labelStyle={{ color: 'hsl(var(--muted-foreground))' }}
            formatter={(value: number) => FORMATTERS[valueFormat](Number(value))}
          />
          <Area
            type="monotone"
            dataKey={yKey}
            stroke={color}
            strokeWidth={2}
            fill={`url(#${gradientId})`}
          />
        </RechartsAreaChart>
      </ResponsiveContainer>
    </div>
  );
}
