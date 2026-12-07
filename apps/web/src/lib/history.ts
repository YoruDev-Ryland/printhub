import { useInfiniteQuery, useMutation, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import type { EndedStatus, HistoryEntry, HistoryPage } from '@printhub/shared';
import { ApiError, api } from './api';
import { statsKeys } from './stats';

export interface HistoryFilters {
  printerId: string;
  /** '' = everyone, 'none' = not assigned. */
  userId: string;
  outcome: EndedStatus | '';
  /** `YYYY-MM-DD` from a date input, in the browser's local time. */
  from: string;
  to: string;
  /** Part of the file name, any case. */
  q?: string;
}

export const NO_FILTERS: HistoryFilters = { printerId: '', userId: '', outcome: '', from: '', to: '' };

export const hasFilters = (f: HistoryFilters, ignorePrinter = false): boolean =>
  Boolean((!ignorePrinter && f.printerId) || f.userId || f.outcome || f.from || f.to || f.q?.trim());

export const OUTCOME_LABEL: Record<EndedStatus, string> = {
  finished: 'Finished',
  failed: 'Failed',
  cancelled: 'Cancelled',
  start_failed: 'Didn’t start',
};

/** The tone of each outcome's dot, as `.state-*` styles it. */
export const OUTCOME_TONE: Record<EndedStatus, 'ok' | 'fault' | 'mute'> = { finished: 'ok', failed: 'fault', cancelled: 'mute', start_failed: 'mute' };

export const historyKeys = { all: ['history'] as const };

/** Local midnight of a `YYYY-MM-DD` day, as epoch ms. */
const dayStart = (day: string): number => {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y!, m! - 1, d!).getTime();
};

/** The query string for a filter set. The server's `to` is exclusive, so the chosen day counts whole. */
export function historyQuery(f: HistoryFilters, cursor?: string, limit?: number): string {
  const p = new URLSearchParams();
  if (f.q?.trim()) p.set('q', f.q.trim());
  if (f.printerId) p.set('printerId', f.printerId);
  if (f.userId) p.set('userId', f.userId);
  if (f.outcome) p.set('outcome', f.outcome);
  if (f.from) p.set('from', String(dayStart(f.from)));
  if (f.to) {
    const d = new Date(dayStart(f.to));
    d.setDate(d.getDate() + 1);
    p.set('to', String(d.getTime()));
  }
  if (cursor) p.set('cursor', cursor);
  if (limit !== undefined) p.set('limit', String(limit));
  const s = p.toString();
  return s ? `?${s}` : '';
}

export function useHistory(filters: HistoryFilters) {
  return useInfiniteQuery<HistoryPage, ApiError, InfiniteData<HistoryPage, string | undefined>, unknown[], string | undefined>({
    queryKey: [...historyKeys.all, filters],
    initialPageParam: undefined,
    queryFn: ({ pageParam }) => api<HistoryPage>(`/api/history${historyQuery(filters, pageParam)}`),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

/** Give an outside print to someone (or take it back with `null`); every cached page shows the updated row. */
export function useAssign() {
  const queryClient = useQueryClient();
  return useMutation<HistoryEntry, ApiError, { id: string; userId: string | null }>({
    mutationFn: ({ id, userId }) => api<HistoryEntry>(`/api/jobs/${encodeURIComponent(id)}`, { method: 'PATCH', body: { userId } }),
    onSuccess: (entry) => {
      queryClient.setQueriesData<InfiniteData<HistoryPage, string | undefined>>({ queryKey: historyKeys.all }, (data) =>
        data && {
          ...data,
          pages: data.pages.map((pg) => ({ ...pg, entries: pg.entries.map((e) => (e.id === entry.id ? entry : e)) })),
        },
      );
      // A person filter may no longer match the row, and stats count prints by person.
      void queryClient.invalidateQueries({ queryKey: historyKeys.all });
      void queryClient.invalidateQueries({ queryKey: statsKeys.all });
    },
  });
}

const relFmt = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'short' });

/** "just now", "4 min. ago", "yesterday", then a date. */
export function endedAgo(at: number | null, now = Date.now()): string {
  if (at === null) return '—';
  const s = Math.round((at - now) / 1000);
  if (s > -45) return 'just now';
  if (s > -3600) return relFmt.format(Math.round(s / 60), 'minute');
  if (s > -86_400) return relFmt.format(Math.round(s / 3600), 'hour');
  if (s > -7 * 86_400) return relFmt.format(Math.round(s / 86_400), 'day');
  return new Date(at).toLocaleDateString(undefined, { dateStyle: 'medium' });
}

export function formatCost(cost: number | null, currency: string | null): string {
  if (cost === null) return '—';
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency: currency ?? 'USD' }).format(cost);
  } catch {
    return cost.toFixed(2);
  }
}
