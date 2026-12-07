import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { FileSummary } from '@printhub/shared';
import { ApiError } from './api';
import { uploadFile } from './files';
import { queryKeys } from './session';
import { useStartPrint } from './start-print';

/** One upload in flight, or one that failed and waits to be dismissed. */
export interface Upload {
  key: string;
  name: string;
  pct: number;
  /** The server's message (or the offline copy) once it failed. */
  error: string | null;
}

/** After the upload, open the start-print dialog for the new file, with this printer preselected. */
export interface PrintAfter {
  printerId?: string;
}

interface Uploads {
  uploads: Upload[];
  start: (files: File[], printAfter?: PrintAfter) => void;
  /** Aborts the request and forgets the upload. */
  cancel: (key: string) => void;
  /** Forgets a failed upload. */
  dismiss: (key: string) => void;
}

const UploadsContext = createContext<Uploads | null>(null);

/**
 * Uploads live above the pages (AppShell provides this), so one keeps going when you navigate away
 * and "Upload & print" works from any page. Each file is its own request.
 */
export function UploadsProvider({ children }: { children: ReactNode }) {
  const [uploads, setUploads] = useState<Upload[]>([]);
  const controllers = useRef(new Map<string, AbortController>());
  const seq = useRef(0);
  const queryClient = useQueryClient();
  const { openStartPrint } = useStartPrint();

  // Signing out unmounts the shell: nothing should keep uploading for nobody.
  useEffect(() => {
    const live = controllers.current;
    return () => {
      for (const c of live.values()) c.abort();
      live.clear();
    };
  }, []);

  const forget = useCallback((key: string) => setUploads((list) => list.filter((u) => u.key !== key)), []);

  const start = useCallback(
    (files: File[], printAfter?: PrintAfter) => {
      for (const file of files) {
        const key = `upload-${++seq.current}`;
        const controller = new AbortController();
        controllers.current.set(key, controller);
        setUploads((list) => [...list, { key, name: file.name, pct: 0, error: null }]);
        const patch = (p: Partial<Upload>) => setUploads((list) => list.map((u) => (u.key === key ? { ...u, ...p } : u)));

        uploadFile(file, (pct) => patch({ pct }), controller.signal).then(
          (created) => {
            controllers.current.delete(key);
            queryClient.setQueryData<FileSummary[]>(queryKeys.files, (old) =>
              old ? [created, ...old.filter((f) => f.id !== created.id)] : old,
            );
            void queryClient.invalidateQueries({ queryKey: queryKeys.files });
            forget(key);
            if (printAfter) openStartPrint(created.id, printAfter.printerId);
          },
          (err: unknown) => {
            controllers.current.delete(key);
            if (controller.signal.aborted) return; // cancelled: its card is already gone
            patch({ error: err instanceof ApiError ? err.message : 'The upload failed. Try again' });
          },
        );
      }
    },
    [queryClient, forget, openStartPrint],
  );

  const cancel = useCallback(
    (key: string) => {
      controllers.current.get(key)?.abort();
      controllers.current.delete(key);
      forget(key);
    },
    [forget],
  );

  const value = useMemo(() => ({ uploads, start, cancel, dismiss: forget }), [uploads, start, cancel, forget]);
  return <UploadsContext.Provider value={value}>{children}</UploadsContext.Provider>;
}

export function useUploads(): Uploads {
  const ctx = useContext(UploadsContext);
  if (!ctx) throw new Error('useUploads() used outside UploadsProvider');
  return ctx;
}
