import { and, eq } from 'drizzle-orm';
import type { PrinterSnapshot, SpoolInput } from '@printhub/shared';
import type { EventBus } from '../bus/event-bus.js';
import type { Db } from '../db/client.js';
import { filamentMeters, spools } from '../db/schema.js';

type Spool = typeof spools.$inferSelect;
interface Meter {
  fileName: string;
  usedG: number;
}

const round1 = (n: number): number => Math.round(n * 10) / 10;

/**
 * Keeps count of spools for printers that report how much filament a print has used but not how much is left
 * (Klipper). Every snapshot passes through twice: `observe` takes what the print used since the last one off the
 * spool of the slot that is feeding, and `decorate` writes each spool's material, colour and remaining weight into
 * its slot. Spools and meters are held in memory and written through, so a snapshot costs no query.
 */
export class SpoolBook {
  private readonly spools = new Map<string, Map<string, Spool>>();
  private readonly meters = new Map<string, Meter>();
  private readonly unsubscribe: () => void;

  constructor(
    private readonly db: Db,
    bus: EventBus,
    private readonly now: () => number = Date.now,
  ) {
    for (const row of db.select().from(spools).all()) this.forPrinter(row.printerId).set(row.slotId, row);
    for (const row of db.select().from(filamentMeters).all()) this.meters.set(row.printerId, { fileName: row.fileName, usedG: row.usedG });
    this.unsubscribe = bus.subscribe((e) => {
      if (e.type !== 'printerRemoved') return;
      this.spools.delete(e.printerId);
      this.meters.delete(e.printerId);
    });
  }

  close(): void {
    this.unsubscribe();
  }

  has(printerId: string, slotId: string): boolean {
    return this.spools.get(printerId)?.has(slotId) ?? false;
  }

  /** Takes the filament used since the last snapshot off the spool of the slot that is feeding. */
  observe(s: PrinterSnapshot): void {
    const used = s.job?.filamentUsedG;
    if (!s.job || used === null || used === undefined) return;
    if (s.state !== 'printing' && s.state !== 'paused' && s.state !== 'finished') return;
    const last = this.meters.get(s.printerId);
    if (last && last.fileName === s.job.fileName && last.usedG === used) return;
    let delta = 0;
    if (last) {
      // A count that starts over is a new print. A small step back is not: the weight per millimetre is refined
      // once the file's details are read.
      const restarted = last.fileName !== s.job.fileName || used < last.usedG * 0.5;
      delta = restarted ? used : Math.max(0, used - last.usedG);
    } // The first print ever seen on this printer may be half done: count from here.
    const meter = { fileName: s.job.fileName, usedG: used };
    this.meters.set(s.printerId, meter);
    const slot = s.slots.find((x) => x.active);
    const spool = slot ? this.spools.get(s.printerId)?.get(slot.id) : undefined;
    this.db.transaction((tx) => {
      tx.insert(filamentMeters)
        .values({ printerId: s.printerId, ...meter })
        .onConflictDoUpdate({ target: filamentMeters.printerId, set: meter })
        .run();
      if (!spool || delta <= 0) return;
      spool.remainingG = Math.max(0, spool.remainingG - delta);
      tx.update(spools)
        .set({ remainingG: spool.remainingG })
        .where(and(eq(spools.printerId, s.printerId), eq(spools.slotId, spool.slotId)))
        .run();
    });
  }

  /** The snapshot with each counted spool written into its slot; the same object when the printer has none. */
  decorate(s: PrinterSnapshot): PrinterSnapshot {
    const mine = this.spools.get(s.printerId);
    if (!mine || mine.size === 0 || !s.slots.some((slot) => mine.has(slot.id))) return s;
    return {
      ...s,
      slots: s.slots.map((slot) => {
        const spool = mine.get(slot.id);
        if (!spool) return slot;
        return {
          ...slot,
          material: spool.material ?? slot.material,
          colorHex: spool.colorHex ?? slot.colorHex,
          brand: spool.brand ?? slot.brand,
          remainingG: round1(spool.remainingG),
          capacityG: spool.capacityG,
          remainingPct: Math.min(100, Math.max(0, round1((spool.remainingG / spool.capacityG) * 100))),
        };
      }),
    };
  }

  set(printerId: string, slotId: string, input: SpoolInput): void {
    const row: Spool = {
      printerId,
      slotId,
      material: input.material,
      colorHex: input.colorHex,
      brand: input.brand,
      capacityG: input.capacityG,
      remainingG: Math.min(input.remainingG, input.capacityG),
      updatedAt: this.now(),
    };
    const { printerId: _p, slotId: _s, ...set } = row;
    this.db
      .insert(spools)
      .values(row)
      .onConflictDoUpdate({ target: [spools.printerId, spools.slotId], set })
      .run();
    this.forPrinter(printerId).set(slotId, row);
  }

  remove(printerId: string, slotId: string): void {
    this.db
      .delete(spools)
      .where(and(eq(spools.printerId, printerId), eq(spools.slotId, slotId)))
      .run();
    this.spools.get(printerId)?.delete(slotId);
  }

  private forPrinter(printerId: string): Map<string, Spool> {
    let m = this.spools.get(printerId);
    if (!m) this.spools.set(printerId, (m = new Map()));
    return m;
  }
}
