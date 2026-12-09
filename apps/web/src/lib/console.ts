import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ConsoleView } from '@printhub/shared';
import { endpoints } from './api';
import { useLiveSnapshots } from './live';

/** As many lines as the server keeps per printer. */
const MAX_LINES = 300;

const consoleKey = (printerId: string) => ['console', printerId] as const;

/** A printer's console: what the server holds, then every new line as it arrives. */
export function useConsole(printerId: string, enabled: boolean) {
  const queryClient = useQueryClient();
  const key = consoleKey(printerId);
  useLiveSnapshots({
    onConsole: (id, lines, reset) => {
      if (id !== printerId) return;
      queryClient.setQueryData<ConsoleView>(key, (old) => ({ lines: reset ? lines : [...(old?.lines ?? []), ...lines].slice(-MAX_LINES) }));
    },
    // Lines sent while the socket was away are only on the server.
    onReconnect: () => void queryClient.invalidateQueries({ queryKey: key }),
  });
  return useQuery({ queryKey: key, queryFn: () => endpoints.console(printerId), enabled, staleTime: Infinity });
}

/** "14:03:27" in the reader's own time zone. */
export function consoleTime(t: number): string {
  return new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

/** Klipper marks errors with "!!" and notes with "//". */
export function consoleTone(kind: 'command' | 'response', text: string): 'command' | 'error' | 'note' | 'plain' {
  if (kind === 'command') return 'command';
  if (text.startsWith('!!')) return 'error';
  if (text.startsWith('//')) return 'note';
  return 'plain';
}
