import { beforeEach, describe, expect, it } from 'vitest';
import { offlineSnapshot } from '@printhub/drivers';
import type { PrinterSnapshot } from '@printhub/shared';
import { EventBus } from '../src/bus/event-bus.js';
import { openDb, type Db } from '../src/db/client.js';
import { filamentMeters, printers, spools } from '../src/db/schema.js';
import { SpoolBook } from '../src/filament/spools.js';

const P = 'printer-1';
let db: Db;
let bus: EventBus;
let book: SpoolBook;

/** A two-tool printer mid-print: `usedG` so far, tool `active` feeding. */
function snap(usedG: number | null, active = 0, over: Partial<PrinterSnapshot> = {}, fileName = 'a.gcode'): PrinterSnapshot {
  return {
    ...offlineSnapshot(P),
    state: 'printing',
    slots: [0, 1].map((i) => ({
      id: `tool-${i}`,
      source: { kind: 'toolhead' as const, unit: i },
      material: i === 0 ? 'PLA' : null,
      colorHex: null,
      remainingPct: null,
      brand: null,
      feedsTool: i,
      active: i === active,
    })),
    job: { fileName, progressPct: 10, layer: 1, totalLayers: 10, zMm: 1, elapsedS: 60, remainingS: 600, filamentUsedG: usedG },
    ...over,
  };
}
const spool = (over: Partial<Parameters<SpoolBook['set']>[2]> = {}) => ({ material: null, colorHex: null, brand: null, capacityG: 1000, remainingG: 1000, ...over });
const left = (slotId: string) => book.decorate(snap(null)).slots.find((s) => s.id === slotId)!.remainingG;

beforeEach(() => {
  db = openDb(':memory:');
  db.insert(printers).values({ id: P, name: 'C5P', driver: 'moonraker', createdAt: 1 }).run();
  bus = new EventBus();
  book = new SpoolBook(db, bus);
});

describe('SpoolBook', () => {
  it('takes what a print uses off the spool of the tool that is feeding, through tool changes', () => {
    book.set(P, 'tool-0', spool());
    book.set(P, 'tool-1', spool({ capacityG: 500, remainingG: 200 }));
    book.observe(snap(0));
    book.observe(snap(12.5));
    book.observe(snap(20, 1));
    book.observe(snap(20, 1));
    book.observe(snap(31, 0));
    expect(left('tool-0')).toBe(976.5);
    expect(left('tool-1')).toBe(192.5);
  });

  it('writes the spool into its slot: grams, percent, and what the person entered over what the printer says', () => {
    book.set(P, 'tool-0', spool({ material: 'PETG', colorHex: '#112233', brand: 'Polymaker', remainingG: 250 }));
    const s = book.decorate(snap(null));
    expect(s.slots[0]).toMatchObject({ material: 'PETG', colorHex: '#112233', brand: 'Polymaker', remainingG: 250, capacityG: 1000, remainingPct: 25 });
    expect(s.slots[1]).toMatchObject({ material: null, remainingPct: null });
    expect(s.slots[1]!.remainingG).toBeUndefined();
    book.set(P, 'tool-0', spool({ remainingG: 250 }));
    expect(book.decorate(snap(null)).slots[0]!.material).toBe('PLA');
  });

  it('returns the very same snapshot for a printer without spools', () => {
    const s = snap(5);
    expect(book.decorate(s)).toBe(s);
  });

  it('counts a print already under way from where it is first seen', () => {
    book.observe(snap(49));
    book.set(P, 'tool-0', spool({ remainingG: 951 }));
    book.observe(snap(50));
    expect(left('tool-0')).toBe(950);
  });

  it('starts over for a new print, and ignores a small step back in the same one', () => {
    book.set(P, 'tool-0', spool());
    book.observe(snap(0));
    book.observe(snap(40));
    book.observe(snap(39.8));
    book.observe(snap(40.3));
    expect(left('tool-0')).toBe(959.5);
    book.observe(snap(2, 0, {}, 'b.gcode'));
    book.observe(snap(1, 0, {}, 'a.gcode'));
    expect(left('tool-0')).toBe(956.5);
    book.observe(snap(0.4));
    book.observe(snap(3));
    expect(left('tool-0')).toBe(953.5);
  });

  it('never goes below empty, and leaves printers that report no usage alone', () => {
    book.set(P, 'tool-0', spool({ remainingG: 5 }));
    book.observe(snap(0));
    book.observe(snap(30));
    expect(left('tool-0')).toBe(0);
    book.observe(snap(null));
    book.observe(snap(80, 0, { state: 'idle' }));
    expect(left('tool-0')).toBe(0);
  });

  it('keeps its count across a restart', () => {
    book.set(P, 'tool-0', spool());
    book.observe(snap(0));
    book.observe(snap(100));
    book.close();
    book = new SpoolBook(db, bus);
    book.observe(snap(130));
    expect(left('tool-0')).toBe(870);
    expect(db.select().from(filamentMeters).all()).toEqual([{ printerId: P, fileName: 'a.gcode', usedG: 130 }]);
  });

  it('forgets a spool that is removed, and everything of a printer that is', () => {
    book.set(P, 'tool-0', spool());
    book.set(P, 'tool-1', spool());
    book.remove(P, 'tool-0');
    expect(book.has(P, 'tool-0')).toBe(false);
    expect(db.select().from(spools).all().map((r) => r.slotId)).toEqual(['tool-1']);
    bus.publish({ type: 'printerRemoved', printerId: P });
    expect(book.has(P, 'tool-1')).toBe(false);
  });
});
