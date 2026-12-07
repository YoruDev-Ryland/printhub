import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { TimelapseListEntry, TimelapseStatus } from '@printhub/shared';
import { ApiError, api } from './api';
import { historyKeys } from './history';
import { useLiveSnapshots } from './live';

export const timelapseKeys = { all: ['timelapses'] as const, printer: (printerId: string) => ['timelapses', printerId] as const };

const enc = encodeURIComponent;

const POLL_MS = 5000;

export const timelapseVideoUrl = (jobId: string) => `/api/jobs/${enc(jobId)}/timelapse.mp4`;
export const timelapseDownloadUrl = (jobId: string) => `${timelapseVideoUrl(jobId)}?download=1`;
export const timelapsePosterUrl = (jobId: string) => `/api/jobs/${enc(jobId)}/timelapse/poster.jpg`;

/** What a timelapse that has no video (yet) says in place of a poster. The server never lists the too-short ones. */
export const STATUS_CHIP: Record<Exclude<TimelapseStatus, 'ready' | 'none'>, { label: string; tone: 'hot' | 'fault' }> = {
  capturing: { label: 'Recording', tone: 'hot' },
  rendering: { label: 'Making video', tone: 'hot' },
  failed: { label: 'Couldn’t make the video', tone: 'fault' },
};

/**
 * A printer's timelapses, newest first. A job changing state (a print ending, a render finishing) reloads the list, as
 * does a reconnect that may have missed one.
 */
export function useTimelapses(printerId: string) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: timelapseKeys.printer(printerId),
    queryFn: async () => {
      const before = queryClient.getQueryData<TimelapseListEntry[]>(timelapseKeys.printer(printerId));
      const entries = (await api<{ entries: TimelapseListEntry[] }>(`/api/printers/${enc(printerId)}/timelapses`)).entries;
      // A render finishing publishes no event, so a status that moved since the last read reaches History from here.
      if (before?.some((b) => entries.find((e) => e.jobId === b.jobId)?.timelapse.status !== b.timelapse.status)) {
        void queryClient.invalidateQueries({ queryKey: historyKeys.all });
      }
      return entries;
    },
    // Poll only while a video is still being recorded or made.
    refetchInterval: (q) => (q.state.data?.some((e) => e.timelapse.status === 'capturing' || e.timelapse.status === 'rendering') ? POLL_MS : false),
  });
  const refresh = () => void queryClient.invalidateQueries({ queryKey: timelapseKeys.printer(printerId) });
  useLiveSnapshots({
    onJob: (job) => {
      if (job.printerId === printerId) refresh();
    },
    onReconnect: refresh,
  });
  return query;
}

/** Deletes one job's timelapse; every list that shows it reloads. */
export function useDeleteTimelapse() {
  const queryClient = useQueryClient();
  return useMutation<null, ApiError, string>({
    mutationFn: (jobId) => api<null>(`/api/jobs/${enc(jobId)}/timelapse`, { method: 'DELETE' }),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: timelapseKeys.all }),
        queryClient.invalidateQueries({ queryKey: historyKeys.all }),
      ]);
    },
  });
}
