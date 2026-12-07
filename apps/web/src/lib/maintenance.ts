import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import {
  ENDED_STATUSES,
  type MaintenanceState,
  type MaintenanceTaskBody,
  type MaintenanceTaskView,
  type MaintenanceUnit,
} from '@printhub/shared';
import { ApiError, api } from './api';
import { endedAgo } from './history';
import { useLiveSnapshots } from './live';

export const maintenanceKeys = {
  all: ['maintenance'] as const,
  fleet: ['maintenance', 'all'] as const,
  printer: (printerId: string) => ['maintenance', 'printer', printerId] as const,
};

const enc = encodeURIComponent;

export const STATE_LABEL: Record<MaintenanceState, string> = { ok: 'OK', soon: 'Soon', due: 'Due', overdue: 'Overdue' };

/** How each state looks: OK stays neutral, Soon is the accent, Due and Overdue are faults. */
export const STATE_TONE: Record<MaintenanceState, 'mute' | 'hot' | 'fault'> = { ok: 'mute', soon: 'hot', due: 'fault', overdue: 'fault' };

export const UNIT_LABEL: Record<MaintenanceUnit, string> = { hours: 'print hours', prints: 'prints', days: 'days' };

/** "212 of 200 print hours". */
export const progressLine = (t: Pick<MaintenanceTaskView, 'used' | 'every' | 'unit'>): string => `${t.used} of ${t.every} ${UNIT_LABEL[t.unit]}`;

/** "Done 3 days ago by sam", or "Not done yet" for a task nobody has marked done. */
export function lastDoneLine(t: Pick<MaintenanceTaskView, 'lastDoneAt' | 'lastDoneBy'>, now = Date.now()): string {
  if (!t.lastDoneBy) return 'Not done yet';
  return `Done ${endedAgo(t.lastDoneAt, now)} by ${t.lastDoneBy.username}`;
}

/** Tasks that need the caller: due or overdue on a printer they manage. */
export const maintenanceBadgeCount = (tasks: MaintenanceTaskView[]): number =>
  tasks.filter((t) => t.canManage && (t.state === 'due' || t.state === 'overdue')).length;

const listOf = (path: string) => async () => (await api<{ tasks: MaintenanceTaskView[] }>(path)).tasks;

/** Every task on the printers the caller can see, most urgent first. */
export function useMaintenance(): UseQueryResult<MaintenanceTaskView[], ApiError> {
  return useQuery({ queryKey: maintenanceKeys.fleet, queryFn: listOf('/api/maintenance') });
}

/** One printer's tasks, most urgent first. */
export function usePrinterMaintenance(printerId: string): UseQueryResult<MaintenanceTaskView[], ApiError> {
  return useQuery({ queryKey: maintenanceKeys.printer(printerId), queryFn: listOf(`/api/printers/${enc(printerId)}/maintenance`) });
}

const ENDED: readonly string[] = ENDED_STATUSES;

/**
 * Every task plus the shared live socket: a print ending adds hours and prints, so every maintenance list reloads, as
 * does a reconnect that may have missed one.
 */
export function useMaintenanceLive(): UseQueryResult<MaintenanceTaskView[], ApiError> {
  const queryClient = useQueryClient();
  const tasks = useMaintenance();
  const refresh = () => void queryClient.invalidateQueries({ queryKey: maintenanceKeys.all });
  useLiveSnapshots({
    onJob: (job) => {
      if (ENDED.includes(job.status)) refresh();
    },
    onReconnect: refresh,
  });
  return tasks;
}

export function useMaintenanceActions() {
  const queryClient = useQueryClient();
  const reload = () => queryClient.invalidateQueries({ queryKey: maintenanceKeys.all });
  /** Shows the server's answer for one task right away; the reload then puts it in its new place. */
  const showView = (view: MaintenanceTaskView) => {
    queryClient.setQueriesData<MaintenanceTaskView[]>({ queryKey: maintenanceKeys.all }, (list) =>
      list?.map((t) => (t.id === view.id ? view : t)),
    );
    return reload();
  };
  return {
    add: useMutation<MaintenanceTaskView, ApiError, { printerId: string } & MaintenanceTaskBody>({
      mutationFn: ({ printerId, ...body }) => api(`/api/printers/${enc(printerId)}/maintenance`, { method: 'POST', body }),
      onSuccess: reload,
    }),
    edit: useMutation<MaintenanceTaskView, ApiError, { id: string } & MaintenanceTaskBody>({
      mutationFn: ({ id, ...body }) => api(`/api/maintenance/${enc(id)}`, { method: 'PATCH', body }),
      onSuccess: showView,
    }),
    remove: useMutation<null, ApiError, string>({
      mutationFn: (id) => api(`/api/maintenance/${enc(id)}`, { method: 'DELETE' }),
      onSuccess: reload,
    }),
    markDone: useMutation<MaintenanceTaskView, ApiError, string>({
      mutationFn: (id) => api(`/api/maintenance/${enc(id)}/done`, { method: 'POST' }),
      onSuccess: showView,
    }),
  };
}
