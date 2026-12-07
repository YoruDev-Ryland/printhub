import { useQuery, useQueryClient, useMutation, type UseQueryResult } from '@tanstack/react-query';
import { can, type ApproveBody, type EnqueueBody, type PrinterSummary, type QueueEntryView } from '@printhub/shared';
import { ApiError, endpoints } from './api';
import { useLiveSnapshots } from './live';
import { queryKeys } from './session';

export const queueKeys = { all: ['queue'] as const };

export function useQueue(): UseQueryResult<QueueEntryView[], ApiError> {
  return useQuery({ queryKey: queueKeys.all, queryFn: endpoints.queue });
}

/**
 * The queue plus the shared live socket: the server says "the queue changed" without details, and a job
 * changing state can start or release an entry, so both refetch. A reconnect may have missed either.
 */
export function useQueueLive() {
  const queryClient = useQueryClient();
  const queue = useQueue();
  const refresh = () => void queryClient.invalidateQueries({ queryKey: queueKeys.all });
  const live = useLiveSnapshots({
    onQueue: refresh,
    onJob: refresh,
    onReconnect: refresh,
    onSessionEnded: () => void queryClient.invalidateQueries({ queryKey: queryKeys.me }),
  });
  return { queue, live };
}

export function useQueueActions() {
  const queryClient = useQueryClient();
  const onSettled = () => queryClient.invalidateQueries({ queryKey: queueKeys.all });
  return {
    enqueue: useMutation<QueueEntryView, ApiError, EnqueueBody>({ mutationFn: endpoints.enqueue, onSettled }),
    remove: useMutation<null, ApiError, string>({ mutationFn: endpoints.removeQueueEntry, onSettled }),
    approve: useMutation<null, ApiError, { id: string } & ApproveBody>({
      mutationFn: ({ id, ...body }) => endpoints.approveQueueEntry(id, body),
      onSettled,
    }),
    reject: useMutation<null, ApiError, string>({ mutationFn: endpoints.rejectQueueEntry, onSettled }),
    retry: useMutation<null, ApiError, string>({ mutationFn: endpoints.retryQueueEntry, onSettled }),
    moveToFront: useMutation<null, ApiError, string>({ mutationFn: endpoints.moveQueueEntryToFront, onSettled }),
  };
}

/**
 * Waiting on an approval the caller can give. `approveOn` lists only printers that still need it, so it decides on
 * its own: an any-printer entry's summary may name another printer's wait (its bed, say) while one of the caller's
 * printers still waits for their approval.
 */
export const needsMyApproval = (e: QueueEntryView): boolean => e.status === 'queued' && e.can.approveOn.length > 0;

/** Entries that need the caller: ones they can approve, plus their own held or rejected ones. */
export function queueBadgeCount(entries: QueueEntryView[], meId: string): number {
  return entries.filter((e) => needsMyApproval(e) || ((e.status === 'held' || e.status === 'rejected') && e.user?.id === meId)).length;
}

/** The queue is waiting on this printer's bed and the caller may confirm it. */
export function useBedWaiting(printer: PrinterSummary): boolean {
  const queue = useQueue();
  return can(printer.grant, 'confirmBedClear') && (queue.data?.some((e) => e.waiting?.code === 'bed' && e.waiting.printerId === printer.id) ?? false);
}
