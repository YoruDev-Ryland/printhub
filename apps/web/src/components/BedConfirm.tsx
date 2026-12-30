import type { PrinterSnapshot } from '@printhub/shared';
import { BUSY_LABEL, usePrinterCommand } from '../lib/commands';
import { FormError } from './Field';

/** "Confirm bed clear" for a printer, busy until the printer's next snapshot, with the server's refusal beside it. */
export function BedConfirm({
  printerId,
  snapshot,
  className = 'btn btn-sm',
}: {
  printerId: string;
  snapshot: PrinterSnapshot | null;
  className?: string;
}) {
  const cmd = usePrinterCommand(printerId, snapshot);
  return (
    <>
      <button
        type="button"
        className={className}
        disabled={cmd.busy !== null}
        aria-busy={cmd.busy !== null}
        onClick={() => cmd.send('confirmBedClear')}
      >
        {cmd.busy === 'confirmBedClear' ? BUSY_LABEL.confirmBedClear : 'Confirm bed clear'}
      </button>
      {cmd.error && <FormError>{cmd.error}</FormError>}
    </>
  );
}
