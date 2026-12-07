import { eq } from 'drizzle-orm';
import type { PrinterSnapshot } from '@printhub/shared';
import type { Db } from '../db/client.js';
import { printers } from '../db/schema.js';

/** Anything that can run an update: the database or a transaction handle. */
type Updater = Pick<Db, 'update'>;

/** A person confirmed the bed is clear. Drivers assume it is on connect, so the hub keeps its own record. */
export function markBedConfirmed(db: Updater, printerId: string, at: number = Date.now()): void {
  db.update(printers).set({ bedConfirmedAt: at }).where(eq(printers.id, printerId)).run();
}

/** The printer was used (a job was created, or it was seen printing): the bed may hold a part again. */
export function markBedUsed(db: Updater, printerId: string, at: number = Date.now()): void {
  db.update(printers).set({ bedUsedAt: at }).where(eq(printers.id, printerId)).run();
}

/** The queue may start a print: the printer agrees the bed is clear, and a person confirmed it since it last printed. */
export function bedReady(rec: { bedConfirmedAt: number | null; bedUsedAt: number | null }, snapshot: PrinterSnapshot): boolean {
  if (snapshot.state !== 'idle' && snapshot.state !== 'finished') return false;
  if (!snapshot.bedClear) return false;
  if (rec.bedConfirmedAt === null) return false;
  return rec.bedUsedAt === null || rec.bedConfirmedAt > rec.bedUsedAt;
}
