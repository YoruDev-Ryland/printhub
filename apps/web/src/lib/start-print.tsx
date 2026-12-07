import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { StartPrintDialog } from '../components/StartPrintDialog';

export interface StartPrint {
  /** Open the start-print dialog for an uploaded file, with `printerId` preselected when given. */
  openStartPrint: (fileId: string, printerId?: string) => void;
}

const noop: StartPrint = { openStartPrint: () => {} };

export const StartPrintContext = createContext<StartPrint>(noop);

/**
 * Provided once by AppShell, so the Files page, a printer's "Print a file…" and "Upload & print" share one dialog.
 * Each opening is a fresh dialog: nothing carries over from the last file.
 */
export function StartPrintProvider({ children }: { children: ReactNode }) {
  const [request, setRequest] = useState<{ fileId: string; printerId?: string; seq: number } | null>(null);
  const openStartPrint = useCallback(
    (fileId: string, printerId?: string) => setRequest((r) => ({ fileId, printerId, seq: (r?.seq ?? 0) + 1 })),
    [],
  );
  const value = useMemo(() => ({ openStartPrint }), [openStartPrint]);
  return (
    <StartPrintContext.Provider value={value}>
      {children}
      {request && (
        <StartPrintDialog
          key={request.seq}
          fileId={request.fileId}
          printerId={request.printerId}
          open
          onOpenChange={(open) => {
            if (!open) setRequest(null);
          }}
        />
      )}
    </StartPrintContext.Provider>
  );
}

export function useStartPrint(): StartPrint {
  return useContext(StartPrintContext);
}
