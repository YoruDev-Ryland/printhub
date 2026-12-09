import { useQuery } from '@tanstack/react-query';
import { createContext, useContext } from 'react';
import type { Me } from '@printhub/shared';
import { endpoints } from './api';

export const queryKeys = {
  setup: ['setup'] as const,
  me: ['me'] as const,
  printers: ['printers'] as const,
  access: (printerId: string) => ['printers', printerId, 'access'] as const,
  temps: (printerId: string, range = '30m') => ['printers', printerId, 'temps', range] as const,
  hotends: (printerId: string) => ['printers', printerId, 'hotends'] as const,
  printerConfig: (printerId: string) => ['printers', printerId, 'config'] as const,
  adminPrinters: ['admin', 'printers'] as const,
  agents: ['admin', 'agents'] as const,
  users: ['users'] as const,
  directory: ['users', 'directory'] as const,
  files: ['files'] as const,
};

export function useSetupStatus() {
  return useQuery({ queryKey: queryKeys.setup, queryFn: endpoints.setupStatus, staleTime: 60_000 });
}

export function useMeQuery() {
  return useQuery({ queryKey: queryKeys.me, queryFn: endpoints.me, staleTime: 60_000 });
}

const CurrentUser = createContext<Me | null>(null);
export const CurrentUserProvider = CurrentUser.Provider;

/** The signed-in user. Only valid inside the authenticated part of the app. */
export function useCurrentUser(): Me {
  const me = useContext(CurrentUser);
  if (!me) throw new Error('useCurrentUser() used outside the authenticated app');
  return me;
}

/** Only allow same-app relative paths as post-login destinations (no open redirects). */
export function safeNext(next: string | null): string {
  return next && next.startsWith('/') && !next.startsWith('//') && !next.startsWith('/\\') ? next : '/printers';
}
