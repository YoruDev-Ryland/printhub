import type { ConsoleLine, JobView, PrinterSnapshot } from '@printhub/shared';

export type BusEvent =
  | { type: 'snapshot'; snapshot: PrinterSnapshot }
  | { type: 'grantsChanged'; printerId: string; userId: string }
  | { type: 'printerRemoved'; printerId: string }
  /** A person confirmed the bed clear; the queue may now be able to start. */
  | { type: 'bedConfirmed'; printerId: string }
  /** Queue entries, approvals or a printer's approval setting changed; clients refetch the queue. */
  | { type: 'queueChanged' }
  /** A person's command on a printer passed the hub's checks. Most are announced as they go out, before the printer answers. */
  | { type: 'commandSent'; printerId: string; userId: string; kind: string }
  /**
   * Snapshots of one printer that its agent saw while it could not reach the hub, oldest first. Not live:
   * `offsetMs` (hub clock minus agent clock) corrects their `updatedAt`.
   */
  | { type: 'snapshotsMissed'; printerId: string; snapshots: PrinterSnapshot[]; offsetMs: number }
  /** New console lines of a printer; with `reset` they are its whole console. */
  | { type: 'console'; printerId: string; lines: ConsoleLine[]; reset: boolean }
  /** A job was created or changed status. */
  | { type: 'job'; printerId: string; job: JobView }
  /** A printer's maintenance tasks were added, changed, done or removed. */
  | { type: 'maintenanceChanged'; printerId: string }
  /** Ends live sockets for a user; `tokenHash` limits it to one session, omitted = all of the user's sessions. */
  | { type: 'sessionEnded'; userId: string; tokenHash?: string };

/** In-process pub/sub. A throwing subscriber never affects the publisher or other subscribers. */
export class EventBus {
  private readonly listeners = new Set<(e: BusEvent) => void>();

  publish(e: BusEvent): void {
    for (const fn of [...this.listeners]) {
      try {
        fn(e);
      } catch {
        // subscriber bugs must not break the driver loop
      }
    }
  }

  subscribe(fn: (e: BusEvent) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }
}
