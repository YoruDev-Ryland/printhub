import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { can, type PrinterSnapshot, type PrinterSummary } from '@printhub/shared';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { usePrinterCommand } from '../../lib/commands';

/**
 * `?confirm-bed=1` (the link in a "bed to clear" notification): once the printer's state is known, asks to confirm the
 * bed when this user may and the printer is idle or finished. The parameter is read once and then removed.
 */
export function BedLink({ printer, snapshot }: { printer: PrinterSummary; snapshot: PrinterSnapshot | null }) {
  const [params, setParams] = useSearchParams();
  const [open, setOpen] = useState(false);
  const handled = useRef(false);
  const cmd = usePrinterCommand(printer.id, snapshot);
  const wanted = params.get('confirm-bed') === '1';

  useEffect(() => {
    if (!wanted || !snapshot || handled.current) return;
    handled.current = true;
    const ready = snapshot.state === 'idle' || snapshot.state === 'finished';
    if (ready && !snapshot.capabilities.readOnlyReason && can(printer.grant, 'confirmBedClear')) setOpen(true);
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        next.delete('confirm-bed');
        return next;
      },
      { replace: true },
    );
  }, [wanted, snapshot, printer.grant, setParams]);

  // The dialog closes when the action is confirmed; a refusal brings it back with the reason.
  useEffect(() => {
    if (cmd.error) setOpen(true);
  }, [cmd.error]);

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={setOpen}
      title="Confirm the bed is clear?"
      description={`Check that ${printer.name}’s plate is empty. Printhub starts the next queued print once you confirm.`}
      confirmLabel="Confirm bed clear"
      tone="primary"
      error={cmd.error}
      onConfirm={() => cmd.send('confirmBedClear')}
    />
  );
}
