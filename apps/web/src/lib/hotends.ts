import { useQuery } from '@tanstack/react-query';
import { hotendTypeLabel, type Hotend, type HotendView, type Tool } from '@printhub/shared';
import { endpoints } from './api';
import { queryKeys } from './session';

/** Recorded hotends, refreshed every minute while the page is open. */
export function useHotends(printerId: string) {
  return useQuery({ queryKey: queryKeys.hotends(printerId), queryFn: () => endpoints.hotends(printerId), refetchInterval: 60_000 });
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

/**
 * Where the hotend is: on a nozzle, in the rack, or not reported right now. The live report wins over the
 * recorded one; `live` is null while the printer is offline.
 */
export function hotendWhere(h: HotendView, live: Hotend[] | null, tools: Tool[]): string {
  if (live === null) return 'Printer offline';
  const now = live.find((x) => x.serial === h.serial);
  if (!now) return 'Not in the printer';
  if (now.mountedOn === null) return 'In the rack';
  const tool = tools.find((t) => t.index === now.mountedOn);
  return tools.length > 1 && tool ? `On the ${tool.label.toLowerCase()} nozzle` : 'On the nozzle';
}

/** The live hotend's figures over the recorded ones, so the runtime ticks along between refreshes. */
export function withLive(h: HotendView, live: Hotend[] | null): HotendView {
  const now = live?.find((x) => x.serial === h.serial);
  if (!now) return h;
  return { ...h, ...now, runtimeS: now.runtimeS ?? h.runtimeS };
}
