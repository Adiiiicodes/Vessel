// Percentiles and the two table formats the report is written in.
//
// NEAREST-RANK, not linear interpolation. A p99 over 40 samples interpolated
// between the 39th and 40th is a number no observation produced; nearest-rank
// always names a request that actually happened, which is what a latency claim
// in a log entry has to be able to point at. The cost is that p99 == max for
// any sample under 100, and `n` is printed beside every percentile precisely so
// a reader can see when that is what they are looking at.

/** @param {number[]} samples */
export function summarize(samples) {
  if (!samples || samples.length === 0) {
    return { n: 0, p50: null, p95: null, p99: null, min: null, max: null, mean: null };
  }
  const s = Float64Array.from(samples).sort();
  const at = (p) => s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
  let sum = 0;
  for (const v of s) sum += v;
  return {
    n: s.length,
    p50: at(50),
    p95: at(95),
    p99: at(99),
    min: s[0],
    max: s[s.length - 1],
    mean: sum / s.length,
  };
}

export function fmt(v, digits = 1) {
  if (v === null || v === undefined || Number.isNaN(v)) return '—';
  return v.toFixed(digits);
}

/** A GitHub-flavoured markdown table. `rows` are arrays of already-stringified cells. */
export function mdTable(headers, rows) {
  const out = [`| ${headers.join(' | ')} |`, `|${headers.map(() => '---').join('|')}|`];
  for (const r of rows) out.push(`| ${r.join(' | ')} |`);
  return out.join('\n');
}

/** Merge many workers' raw sample arrays into one per operation name. */
export function mergeSamples(parts) {
  const out = {};
  for (const part of parts) {
    for (const [op, arr] of Object.entries(part ?? {})) {
      (out[op] ??= []).push(...arr);
    }
  }
  return out;
}

/** Merge many workers' counter objects by summing. */
export function mergeCounts(parts) {
  const out = {};
  for (const part of parts) {
    for (const [k, v] of Object.entries(part ?? {})) {
      if (typeof v === 'number') out[k] = (out[k] ?? 0) + v;
      else if (v && typeof v === 'object') {
        out[k] ??= {};
        for (const [k2, v2] of Object.entries(v)) out[k][k2] = (out[k][k2] ?? 0) + v2;
      }
    }
  }
  return out;
}
