import type { PrinterSnapshot } from '@printhub/shared';
import { stateOf } from '../lib/fleet';

/** A status dot plus label ("Printing", "Paused" …), coloured by what it means. */
export function StateBadge({ snapshot, dotOnly = false }: { snapshot: PrinterSnapshot | null; dotOnly?: boolean }) {
  const { label, tone } = stateOf(snapshot);
  return (
    <span className={`state state-${tone}`}>
      <span className="dot" aria-hidden="true" />
      {dotOnly ? <span className="sr-only">{label}</span> : label}
    </span>
  );
}

