import { useEffect } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { JobView, PrinterSummary } from '@printhub/shared';
import { endpoints } from './api';
import { useLiveSnapshots } from './live';
import { queryKeys } from './session';

/** Statuses a printer summary keeps as its `activeJob` (the server adds a recent `start_failed` too). */
const SHOWN_JOB = new Set<JobView['status']>(['sending', 'starting', 'printing', 'paused', 'start_failed']);

/**
 * Applies a live job change to the printer summaries: an active (or just failed to start) job becomes the printer's
 * `activeJob`; a job that ended clears it, unless a newer job has already taken its place.
 */
export function applyJob(queryClient: QueryClient, job: JobView): void {
  queryClient.setQueryData<PrinterSummary[]>(queryKeys.printers, (list) =>
    list?.map((p) => {
      if (p.id !== job.printerId) return p;
      if (SHOWN_JOB.has(job.status)) return { ...p, activeJob: job };
      return p.activeJob?.id === job.id ? { ...p, activeJob: null } : p;
    }),
  );
}

/**
 * The printers this user can see (names, grants) plus their live snapshots. Grants may change while the
 * socket was away, a snapshot may arrive for a printer we have no summary for (newly shared), or one may be
 * removed: each refreshes the summaries. The server resends every snapshot on reconnect by itself.
 */
export function usePrintersLive() {
  const queryClient = useQueryClient();
  const summaries = useQuery({ queryKey: queryKeys.printers, queryFn: endpoints.printers });
  const live = useLiveSnapshots({
    onReconnect: () => void queryClient.invalidateQueries({ queryKey: queryKeys.printers }),
    onGrantChanged: () => void queryClient.invalidateQueries({ queryKey: queryKeys.printers }),
    onSessionEnded: () => void queryClient.invalidateQueries({ queryKey: queryKeys.me }),
    onJob: (job) => applyJob(queryClient, job),
  });

  const known = summaries.data ? new Set(summaries.data.map((p) => p.id)) : null;
  const unknownIds = known ? [...live.snapshots.keys()].filter((id) => !known.has(id)).sort().join(',') : '';
  const removedIds = [...live.removed].sort().join(',');
  useEffect(() => {
    if (unknownIds || removedIds) void queryClient.invalidateQueries({ queryKey: queryKeys.printers });
  }, [unknownIds, removedIds, queryClient]);

  return { summaries, live };
}
