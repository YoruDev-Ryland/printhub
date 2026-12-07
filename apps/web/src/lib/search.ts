import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { HistoryPage } from '@printhub/shared';
import { api, type ApiError } from './api';
import { NO_FILTERS, historyQuery } from './history';

/** Results shown per group. */
export const SEARCH_GROUP_SIZE = 5;
/** Prints are searched on the server from this many characters on. */
export const MIN_PRINT_SEARCH = 2;
export const PRINT_SEARCH_DEBOUNCE_MS = 200;

/** Macs, iPhones and iPads: ⌘ rather than Ctrl. */
export function isApplePlatform(): boolean {
  return /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);
}

/** How well `text` matches `q` (both lower-case): 0 starts with it, 1 a word starts with it, 2 contains it; null not at all. */
function matchRank(text: string, q: string): number | null {
  const at = text.indexOf(q);
  if (at === -1) return null;
  if (at === 0) return 0;
  for (let i = at; i !== -1; i = text.indexOf(q, i + 1)) {
    if (!/[\p{L}\p{N}]/u.test(text[i - 1]!)) return 1;
  }
  return 2;
}

/**
 * The items whose name contains `query`, any case, or one of whose other words (after the name) starts with it: those
 * starting with it first, then those with a word starting with it, then the rest; ties keep the given order. At most
 * `limit`.
 */
export function rankMatches<T>(items: readonly T[], query: string, words: (item: T) => readonly string[], limit = SEARCH_GROUP_SIZE): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return items.slice(0, limit);
  const ranked: { item: T; rank: number }[] = [];
  for (const item of items) {
    let best: number | null = null;
    for (const [i, w] of words(item).entries()) {
      const r = matchRank(w.toLowerCase(), q);
      // Other words are only hints: "rov" should not find Queue through "approvals".
      if (r !== null && (i === 0 || r < 2) && (best === null || r < best)) best = r;
    }
    if (best !== null) ranked.push({ item, rank: best });
  }
  return ranked
    .sort((a, b) => a.rank - b.rank)
    .slice(0, limit)
    .map((r) => r.item);
}

export interface SearchPage {
  to: string;
  label: string;
  /** Other words people may type for it. */
  aka: readonly string[];
  adminOnly?: boolean;
}

export const SEARCH_PAGES: readonly SearchPage[] = [
  { to: '/printers', label: 'Printers', aka: ['fleet', 'cameras', 'home'] },
  { to: '/queue', label: 'Queue', aka: ['jobs', 'waiting', 'approvals'] },
  { to: '/files', label: 'Files', aka: ['uploads', 'gcode', '3mf'] },
  { to: '/history', label: 'History', aka: ['jobs', 'prints', 'past', 'timelapses'] },
  { to: '/stats', label: 'Stats', aka: ['statistics', 'usage', 'filament', 'costs'] },
  { to: '/maintenance', label: 'Maintenance', aka: ['upkeep', 'service', 'nozzle'] },
  { to: '/notifications', label: 'Notifications', aka: ['account', 'alerts', 'ntfy', 'discord'] },
  { to: '/people', label: 'People & access', aka: ['users', 'invites', 'members'], adminOnly: true },
  { to: '/settings/printers', label: 'Settings', aka: ['admin', 'agents', 'prices'], adminOnly: true },
];

/** `value` once it has stayed the same for `ms`. */
export function useDebouncedValue<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return settled;
}

/**
 * Ended prints whose file name contains `query`, newest first, once the query has stayed put for a moment.
 * `settled` is false while the typed query hasn't been asked for yet.
 */
export function usePrintSearch(query: string) {
  const q = query.trim();
  const debounced = useDebouncedValue(q, PRINT_SEARCH_DEBOUNCE_MS);
  const enabled = debounced.length >= MIN_PRINT_SEARCH;
  const result = useQuery<HistoryPage, ApiError>({
    // Not under historyKeys: those hold paged (infinite) data.
    queryKey: ['search', 'history', debounced],
    queryFn: ({ signal }) => api<HistoryPage>(`/api/history${historyQuery({ ...NO_FILTERS, q: debounced }, undefined, SEARCH_GROUP_SIZE)}`, { signal }),
    enabled,
    staleTime: 30_000,
    // A failure shows at once as one quiet line; typing again asks again.
    retry: false,
  });
  return { active: q.length >= MIN_PRINT_SEARCH, settled: debounced === q, result };
}
