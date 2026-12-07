import { useMutation, useQuery, useQueryClient, type UseMutationResult, type UseQueryResult } from '@tanstack/react-query';
import type { AdminNotificationsView, MyNotificationsView, NotifyKind, NotifyScope } from '@printhub/shared';
import { api, type ApiError } from './api';

export const notificationKeys = { mine: ['me', 'notifications'] as const };

/** The body of PUT /api/me/notifications/ntfy. `token`: omitted keeps the stored one, `null` clears it. */
export interface NtfyBody {
  server: string;
  topic: string;
  token?: string | null;
  enabled: boolean;
}

const base = '/api/me/notifications';

export const notificationEndpoints = {
  mine: () => api<MyNotificationsView>(base),
  setPrefs: (prefs: Partial<Record<NotifyKind, NotifyScope>>) => api<null>(`${base}/prefs`, { method: 'PUT', body: prefs }),
  setNtfy: (body: NtfyBody) => api<null>(`${base}/ntfy`, { method: 'PUT', body }),
  removeNtfy: () => api<null>(`${base}/ntfy`, { method: 'DELETE' }),
  test: () => api<null>(`${base}/test`, { method: 'POST' }),
};

export function useMyNotifications(): UseQueryResult<MyNotificationsView, ApiError> {
  return useQuery({ queryKey: notificationKeys.mine, queryFn: notificationEndpoints.mine });
}

export function useNotificationActions() {
  const queryClient = useQueryClient();
  const refresh = () => queryClient.invalidateQueries({ queryKey: notificationKeys.mine });
  return {
    /** One preference; the cached view is patched on success so the row never flickers back. */
    setPref: useMutation<null, ApiError, { kind: NotifyKind; scope: NotifyScope }>({
      mutationFn: ({ kind, scope }) => notificationEndpoints.setPrefs({ [kind]: scope }),
      onSuccess: (_r, { kind, scope }) =>
        queryClient.setQueryData<MyNotificationsView>(notificationKeys.mine, (v) => (v ? { ...v, prefs: { ...v.prefs, [kind]: scope } } : v)),
    }),
    saveNtfy: useMutation<null, ApiError, NtfyBody>({ mutationFn: notificationEndpoints.setNtfy, onSuccess: refresh }),
    removeNtfy: useMutation<null, ApiError, void>({ mutationFn: notificationEndpoints.removeNtfy, onSuccess: refresh }),
    test: useMutation<null, ApiError, void>({ mutationFn: notificationEndpoints.test }),
  };
}

export type NotificationActions = ReturnType<typeof useNotificationActions>;
export type PrefMutation = UseMutationResult<null, ApiError, { kind: NotifyKind; scope: NotifyScope }>;

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** A hard-to-guess ntfy topic: `printhub-` and 16 random base32 characters. */
export function randomTopic(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  // 256 is a multiple of 32, so the modulo adds no bias.
  return `printhub-${Array.from(bytes, (b) => BASE32[b % 32]).join('')}`;
}

export const adminNotificationsKey = ['admin', 'notifications'] as const;

/** The body of PUT /api/admin/notifications/discord: `url` omitted keeps the stored webhook, `null` removes it. */
export interface DiscordBody {
  url?: string | null;
  kinds?: NotifyKind[];
}

export const adminNotificationEndpoints = {
  view: () => api<AdminNotificationsView>('/api/admin/notifications'),
  setDiscord: (body: DiscordBody) => api<null>('/api/admin/notifications/discord', { method: 'PUT', body }),
  testDiscord: () => api<null>('/api/admin/notifications/discord/test', { method: 'POST' }),
};

export function useAdminNotifications(): UseQueryResult<AdminNotificationsView, ApiError> {
  return useQuery({ queryKey: adminNotificationsKey, queryFn: adminNotificationEndpoints.view });
}

export function useAdminDiscordActions() {
  const queryClient = useQueryClient();
  return {
    save: useMutation<null, ApiError, DiscordBody>({
      mutationFn: adminNotificationEndpoints.setDiscord,
      onSuccess: () => queryClient.invalidateQueries({ queryKey: adminNotificationsKey }),
    }),
    test: useMutation<null, ApiError, void>({ mutationFn: adminNotificationEndpoints.testDiscord }),
  };
}

export type AdminDiscordActions = ReturnType<typeof useAdminDiscordActions>;

/** Printer-level Discord calls; `url: null` removes the printer's own webhook. */
export const printerDiscordEndpoints = {
  set: (printerId: string, url: string | null) =>
    api<null>(`/api/printers/${encodeURIComponent(printerId)}/discord`, { method: 'PUT', body: { url } }),
  test: (printerId: string) => api<null>(`/api/printers/${encodeURIComponent(printerId)}/discord/test`, { method: 'POST' }),
};
