import { useQuery } from '@tanstack/react-query';
import type { StatsView } from '@printhub/shared';
import { ApiError, api } from './api';

export type StatsRange = 'month' | '30d' | 'year' | 'all';

export const RANGES: { id: StatsRange; label: string; words: string }[] = [
  { id: 'month', label: 'This month', words: 'this month' },
  { id: '30d', label: 'Last 30 days', words: 'in the last 30 days' },
  { id: 'year', label: 'This year', words: 'this year' },
  { id: 'all', label: 'All time', words: 'in total' },
];

export const statsKeys = { all: ['stats'] as const };

/** A preset as `[from, to)` epoch ms in the browser's local time. "All time" ends with today. */
export function rangeBounds(range: StatsRange, now = new Date()): { from: number; to: number } {
  const y = now.getFullYear();
  const m = now.getMonth();
  const d = now.getDate();
  const tomorrow = new Date(y, m, d + 1).getTime();
  switch (range) {
    case 'month':
      return { from: new Date(y, m, 1).getTime(), to: new Date(y, m + 1, 1).getTime() };
    case '30d':
      return { from: new Date(y, m, d - 29).getTime(), to: tomorrow };
    case 'year':
      return { from: new Date(y, 0, 1).getTime(), to: new Date(y + 1, 0, 1).getTime() };
    case 'all':
      return { from: 0, to: tomorrow };
  }
}

export function useStats(range: StatsRange, printerId: string) {
  return useQuery<StatsView, ApiError>({
    queryKey: [...statsKeys.all, range, printerId],
    queryFn: () => {
      const p = new URLSearchParams();
      const { from, to } = rangeBounds(range);
      p.set('from', String(from));
      p.set('to', String(to));
      if (printerId) p.set('printerId', printerId);
      return api<StatsView>(`/api/stats?${p}`);
    },
  });
}

/** "820 g", "1.4 kg". */
export function formatFilament(grams: number): string {
  return grams >= 1000 ? `${Number((grams / 1000).toFixed(1))} kg` : `${Math.round(grams)} g`;
}

export const formatPercent = (rate: number | null): string => (rate === null ? '—' : `${Math.round(rate * 100)}%`);

export const formatHours = (seconds: number): string => `${(seconds / 3600).toFixed(1)} h`;

export const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** A bucket key as a label: `YYYY-MM-DD` → "Dec 3", `YYYY-MM` → "Dec 2026". */
export function bucketLabel(key: string): string {
  const [y, m, d] = key.split('-').map(Number);
  if (d === undefined) return new Date(y!, m! - 1, 1).toLocaleDateString(undefined, { month: 'short', year: 'numeric' });
  return new Date(y!, m! - 1, d).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
