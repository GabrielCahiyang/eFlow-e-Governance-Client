import { getPhilippineCalendarDate, isCalendarDate } from '../../../shared/calendarDates';
import { formatManilaDate } from '../../../shared/calendarDisplay';
import type { DateRangePreset } from './types';

/** Adds (or subtracts) whole calendar days to a YYYY-MM-DD date cleanly in UTC. */
export function addCalendarDays(ymd: string, deltaDays: number): string {
  if (!isCalendarDate(ymd)) return '';
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const year = dt.getUTCFullYear();
  const month = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const day = String(dt.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** Returns YYYY-MM-DD bounds for the current Asia/Manila month. */
export function getManilaMonthBounds(now = new Date()): { from: string; to: string } {
  const today = getPhilippineCalendarDate(now);
  const [y, m] = today.split('-').map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const monthStr = String(m).padStart(2, '0');
  return {
    from: `${y}-${monthStr}-01`,
    to: `${y}-${monthStr}-${String(lastDay).padStart(2, '0')}`,
  };
}

/** Generates PH (Asia/Manila) date-range presets for upcoming deadlines or historical logs. */
export function getManilaDatePresets(
  mode: 'upcoming' | 'past' = 'upcoming',
  maxDate?: string,
  now = new Date(),
): DateRangePreset[] {
  const today = getPhilippineCalendarDate(now);
  const month = getManilaMonthBounds(now);
  const cap = (d: string) => (maxDate && isCalendarDate(maxDate) && d > maxDate ? maxDate : d);

  if (mode === 'past') {
    return [
      { id: 'today', label: 'Today', from: today, to: cap(today) },
      { id: 'last7', label: 'Last 7 days', from: addCalendarDays(today, -6), to: cap(today) },
      { id: 'last30', label: 'Last 30 days', from: addCalendarDays(today, -29), to: cap(today) },
      { id: 'thisMonth', label: 'This month', from: month.from, to: cap(today) },
    ];
  }

  return [
    { id: 'today', label: 'Today', from: today, to: cap(today) },
    { id: 'next7', label: 'Next 7 days', from: today, to: cap(addCalendarDays(today, 6)) },
    { id: 'thisMonth', label: 'This month', from: month.from, to: cap(month.to) },
  ];
}

/** Start of a YYYY-MM-DD calendar day in Asia/Manila (+08:00) as epoch ms. */
export function parseManilaDayStartMs(ymd?: string | null): number | null {
  if (!ymd || !isCalendarDate(ymd.trim())) return null;
  const ms = Date.parse(`${ymd.trim()}T00:00:00+08:00`);
  return Number.isFinite(ms) ? ms : null;
}

/** End of a YYYY-MM-DD calendar day (23:59:59.999) in Asia/Manila (+08:00) as epoch ms. */
export function parseManilaDayEndMs(ymd?: string | null): number | null {
  if (!ymd || !isCalendarDate(ymd.trim())) return null;
  const ms = Date.parse(`${ymd.trim()}T23:59:59.999+08:00`);
  return Number.isFinite(ms) ? ms : null;
}

/** Converts an ISO timestamp / epoch / Date into a YYYY-MM-DD date in Asia/Manila. */
export function toManilaCalendarDate(value?: string | number | Date | null): string {
  if (value == null || value === '') return '';
  if (typeof value === 'string' && isCalendarDate(value.trim())) return value.trim();
  const dt = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(dt.valueOf())) return '';
  return getPhilippineCalendarDate(dt);
}

/** Clamps a date range so `from <= to` and respects optional min/max ISO bounds. */
export function clampDateRange(
  from: string,
  to: string,
  changed: 'from' | 'to',
  bounds?: { minDate?: string; maxDate?: string },
): { from: string; to: string } {
  let nextFrom = from.trim();
  let nextTo = to.trim();
  const min = bounds?.minDate && isCalendarDate(bounds.minDate) ? bounds.minDate : '';
  const max = bounds?.maxDate && isCalendarDate(bounds.maxDate) ? bounds.maxDate : '';

  if (nextFrom && isCalendarDate(nextFrom)) {
    if (min && nextFrom < min) nextFrom = min;
    if (max && nextFrom > max) nextFrom = max;
  }
  if (nextTo && isCalendarDate(nextTo)) {
    if (min && nextTo < min) nextTo = min;
    if (max && nextTo > max) nextTo = max;
  }

  if (nextFrom && nextTo && isCalendarDate(nextFrom) && isCalendarDate(nextTo) && nextFrom > nextTo) {
    if (changed === 'from') {
      nextTo = nextFrom;
    } else {
      nextFrom = nextTo;
    }
  }
  return { from: nextFrom, to: nextTo };
}

/** Formats a PH date range concisely for active facet chips. */
export function formatDateRangeLabel(from: string, to: string, presets?: DateRangePreset[]): string {
  if (!from && !to) return '';
  if (presets) {
    const match = presets.find((p) => p.from === from && p.to === to);
    if (match) return match.label;
  }
  if (from && to) {
    if (from === to) return formatManilaDate(from, from);
    return `${formatManilaDate(from, from)} – ${formatManilaDate(to, to)}`;
  }
  if (from) return `From ${formatManilaDate(from, from)}`;
  return `Through ${formatManilaDate(to, to)}`;
}
