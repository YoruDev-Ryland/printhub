import { QueueList } from '../Queue';
import { usePrinter } from '../PrinterDetail';

/** This printer's queue: what waits for it, what needs an owner's say, and what got stuck. */
export function QueueTab() {
  const { printer } = usePrinter();
  return <QueueList printerId={printer.id} />;
}
