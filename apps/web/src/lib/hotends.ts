import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { hotendTypeLabel, type Hotend, type HotendView, type Tool } from '@printhub/shared';
import { endpoints } from './api';
import { queryKeys } from './session';

/**
 * Recorded hotends, refreshed every minute while the page is open, and at once when the printer reports a hotend
 * the list doesn't have yet. Only asked for printers that can report them.
 */
export function useHotends(printerId: string, enabled: boolean, liveSerials: string[]) {
  const query = useQuery({ queryKey: queryKeys.hotends(printerId), queryFn: () => endpoints.hotends(printerId), refetchInterval: 60_000, enabled });
  const missing = query.data ? liveSerials.filter((s) => !query.data.some((h) => h.serial === s)).join() : '';
  const { refetch } = query;
  useEffect(() => {
    if (missing) void refetch();
  }, [missing, refetch]);
  return query;
}

/** "123.4 h", "45 min", or "—" when the printer doesn't report a runtime. */
export function formatRuntime(seconds: number | null): string {
  if (seconds === null) return '—';
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min`;
  return `${(seconds / 3600).toFixed(1)} h`;
}

/** "0.4 mm · High flow, hardened steel"; the raw type code when it isn't one we can read. */
export function hotendTitle(h: Pick<Hotend, 'diameterMm' | 'typeCode'>): string {
  const type = hotendTypeLabel(h.typeCode) ?? h.typeCode;
  return [h.diameterMm !== null ? `${h.diameterMm} mm` : null, type].filter(Boolean).join(' · ') || 'Hotend';
}

export type HotendPlace = { kind: 'offline' | 'gone' | 'rack' } | { kind: 'mounted'; label: string };

/**
 * Where the hotend is: on a nozzle, in the rack, or not reported right now. The live report wins over the
 * recorded one; `live` is null while the printer is offline.
 */
export function hotendPlace(h: HotendView, live: Hotend[] | null, tools: Tool[]): HotendPlace {
  if (live === null) return { kind: 'offline' };
  const now = live.find((x) => x.serial === h.serial);
  if (!now) return { kind: 'gone' };
  if (now.mountedOn === null) return { kind: 'rack' };
  const tool = tools.find((t) => t.index === now.mountedOn);
  return { kind: 'mounted', label: tools.length > 1 && tool ? `On the ${tool.label.toLowerCase()} nozzle` : 'On the nozzle' };
}

export function placeText(p: HotendPlace): string {
  switch (p.kind) {
    case 'offline':
      return 'Printer offline';
    case 'gone':
      return 'Not in the printer';
    case 'rack':
      return 'In the rack';
    case 'mounted':
      return p.label;
  }
}

/** The live hotend's figures over the recorded ones, so the runtime ticks along between refreshes. */
export function withLive(h: HotendView, live: Hotend[] | null): HotendView {
  const now = live?.find((x) => x.serial === h.serial);
  if (!now) return h;
  return { ...h, ...now, runtimeS: now.runtimeS ?? h.runtimeS };
}
