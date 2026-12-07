import { AUTH_ERROR_CODE, MISSED_MAX_SNAPSHOTS, type PrinterSnapshot } from '@printhub/shared';

interface PrinterChanges {
  /** The last snapshot the hub got: what the first change after a drop is compared with. */
  delivered: PrinterSnapshot | null;
  /** Changes the hub has not seen, oldest first. */
  changes: PrinterSnapshot[];
}

/**
 * The printer changes the hub missed while the agent could not reach it, per printer. A snapshot is kept when its
 * state or file differs from the previous one (the last kept, else the last delivered); one with the same state and
 * file replaces the last kept entry, so its newest progress and filament figures survive, but keeps that entry's
 * `updatedAt`: the time the change happened. Offline snapshots and sign-in errors say nothing about the print and
 * are not kept. At most `cap` changes are kept per printer; older ones are dropped first.
 */
export class MissedSnapshots {
  private readonly printers = new Map<string, PrinterChanges>();

  constructor(private readonly cap = MISSED_MAX_SNAPSHOTS) {}

  /** The hub got this snapshot. */
  delivered(s: PrinterSnapshot): void {
    this.entry(s.printerId).delivered = s;
  }

  /** The hub could not be told about this snapshot. */
  record(s: PrinterSnapshot): void {
    if (s.state === 'offline' || s.error?.code === AUTH_ERROR_CODE) return;
    const p = this.entry(s.printerId);
    const last = p.changes.at(-1);
    if (last) {
      if (sameStep(last, s)) p.changes[p.changes.length - 1] = { ...s, updatedAt: last.updatedAt };
      else p.changes.push(s);
    } else if (!p.delivered || !sameStep(p.delivered, s)) {
      p.changes.push(s);
    }
    if (p.changes.length > this.cap) p.changes.splice(0, p.changes.length - this.cap);
  }

  /** Whether the printer has changes the hub has not seen. */
  has(printerId: string): boolean {
    return (this.printers.get(printerId)?.changes.length ?? 0) > 0;
  }

  /** Printers with changes the hub has not seen. */
  printerIds(): string[] {
    return [...this.printers].filter(([, p]) => p.changes.length > 0).map(([id]) => id);
  }

  /** Returns the printer's unseen changes, oldest first, and clears them. */
  take(printerId: string): PrinterSnapshot[] {
    const p = this.printers.get(printerId);
    if (!p) return [];
    const changes = p.changes;
    p.changes = [];
    return changes;
  }

  /** Drops everything kept for the printer (it is no longer on this agent). */
  forget(printerId: string): void {
    this.printers.delete(printerId);
  }

  private entry(printerId: string): PrinterChanges {
    let p = this.printers.get(printerId);
    if (!p) this.printers.set(printerId, (p = { delivered: null, changes: [] }));
    return p;
  }
}

function sameStep(a: PrinterSnapshot, b: PrinterSnapshot): boolean {
  return a.state === b.state && (a.job?.fileName ?? null) === (b.job?.fileName ?? null);
}
