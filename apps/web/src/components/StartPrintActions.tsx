import { Dialog } from 'radix-ui';

/** What the dialog offers for the printer and check answer at hand. */
export type PrintMode =
  /** Any compatible printer: only queueing. */
  | 'any'
  /** Nothing to act on yet (no answer) or the file can never go to this printer. */
  | 'unavailable'
  /** The printer can't take it right now; it waits in the queue. */
  | 'queue'
  /** The printer's owner approves first. */
  | 'approval'
  /** Free and allowed: print now, or queue. */
  | 'print';

/** The hint under the choices for a mode, or null. */
export function modeHint(mode: PrintMode, printerName: string | null): string | null {
  switch (mode) {
    case 'any':
      return 'Printhub starts it on the first of your printers that fits this file and is free.';
    case 'queue':
      return `It starts by itself when ${printerName} is free and someone confirms the bed is clear.`;
    case 'approval':
      return `${printerName}’s owner approves prints first. It starts once they approve and the bed is clear.`;
    default:
      return null;
  }
}

/** Cancel plus the mode's buttons: the primary one submits the form, the other is a plain button. */
export function StartPrintActions({
  mode,
  canPrint,
  canQueue,
  printing,
  queueing,
  onQueue,
}: {
  mode: PrintMode;
  canPrint: boolean;
  canQueue: boolean;
  printing: boolean;
  queueing: boolean;
  onQueue: () => void;
}) {
  const queueLabel = mode === 'approval' ? (queueing ? 'Asking…' : 'Ask for approval') : queueing ? 'Adding…' : 'Add to queue';
  const queuePrimary = mode !== 'print';
  const printButton = (
    <button type={queuePrimary ? 'button' : 'submit'} className="btn btn-primary" disabled={!canPrint} aria-busy={printing}>
      {printing ? 'Starting…' : 'Print now'}
    </button>
  );
  const queueButton = queuePrimary ? (
    <button type="submit" className="btn btn-primary" disabled={!canQueue} aria-busy={queueing}>
      {queueLabel}
    </button>
  ) : (
    <button type="button" className="btn" disabled={!canQueue} aria-busy={queueing} onClick={onQueue}>
      {queueLabel}
    </button>
  );
  return (
    <div className="dialog-acts">
      <Dialog.Close className="btn" type="button">
        Cancel
      </Dialog.Close>
      {mode === 'any' || mode === 'approval' ? (
        queueButton
      ) : mode === 'print' ? (
        <>
          {queueButton}
          {printButton}
        </>
      ) : (
        <>
          {printButton}
          {queueButton}
        </>
      )}
    </div>
  );
}
