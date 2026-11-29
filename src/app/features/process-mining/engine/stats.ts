export const HOUR_MS = 3_600_000;
export const DAY_HOURS = 24;

export interface NumericStats {
  median: number;
  mean: number;
  p90: number;
  max: number;
  total: number;
}

export function roundTo(value: number, decimals: number): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  const rounded = Math.round((value + Number.EPSILON) * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function mean(values: readonly number[]): number {
  if (!values.length) return 0;
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) {
    sum += values[i];
  }
  return sum / values.length;
}

/** Exact linear-interpolated percentile matching NumPy's default np.percentile. */
export function percentile(values: readonly number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (idx - lo) * (sorted[hi] - sorted[lo]);
}

export function median(values: readonly number[]): number {
  return percentile(values, 50);
}

export function computeStats(values: readonly number[]): NumericStats {
  if (!values.length) {
    return { median: 0, mean: 0, p90: 0, max: 0, total: 0 };
  }
  let sum = 0;
  let maxVal = values[0];
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    sum += v;
    if (v > maxVal) maxVal = v;
  }
  return {
    median: roundTo(median(values), 2),
    mean: roundTo(sum / values.length, 2),
    p90: roundTo(percentile(values, 90), 2),
    max: roundTo(maxVal, 2),
    total: roundTo(sum, 2),
  };
}

export function hoursBetween(startMs: number | null, endMs: number | null): number | null {
  if (startMs === null || endMs === null) return null;
  if (endMs < startMs) return 0;
  return (endMs - startMs) / HOUR_MS;
}

export function humanHours(hours: number): string {
  if (hours < 1) {
    return `${Math.round(hours * 60)} min`;
  }
  if (hours < 24) {
    return `${roundTo(hours, 1)}h`;
  }
  const days = roundTo(hours / 24, 1);
  const unit = days === 1 ? "day" : "days";
  return `${days} ${unit}`;
}

export function formatPhpAmount(amount: number): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  return `PHP ${safe.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}
