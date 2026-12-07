import { useEffect, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import type { PrinterSnapshot } from '@printhub/shared';
import { endpoints, type PrinterCommandKind } from './api';

const PENDING_TIMEOUT_MS = 10_000;

export const BUSY_LABEL: Record<PrinterCommandKind, string> = {
  resume: 'Resuming…',
  pause: 'Pausing…',
  cancel: 'Cancelling…',
  estop: 'Stopping…',
  confirmBedClear: 'Confirming…',
};

/**
 * Send a printer command without guessing the outcome: the button stays busy until the next snapshot
 * shows a different state (or a timeout passes). Errors (e.g. 409s) are kept until the state moves on.
 */
export function usePrinterCommand(printerId: string, snapshot: PrinterSnapshot | null) {
  const sig = snapshot ? `${snapshot.state}:${snapshot.bedClear}` : '';
  const [pending, setPending] = useState<{ kind: PrinterCommandKind; sig: string } | null>(null);
  const [error, setError] = useState<{ message: string; sig: string } | null>(null);
  const mutation = useMutation({ mutationFn: (kind: PrinterCommandKind) => endpoints.command(printerId, kind) });

  useEffect(() => {
    if (!pending) return;
    const t = setTimeout(() => setPending(null), PENDING_TIMEOUT_MS);
    return () => clearTimeout(t);
  }, [pending]);

  function send(kind: PrinterCommandKind) {
    setError(null);
    setPending({ kind, sig });
    mutation.mutate(kind, {
      onError: (e) => {
        setPending(null);
        setError({ message: e.message, sig });
      },
    });
  }

  return {
    busy: pending && pending.sig === sig ? pending.kind : null,
    error: error && error.sig === sig ? error.message : null,
    send,
  };
}
