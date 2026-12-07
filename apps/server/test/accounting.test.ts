import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { PlannedFilament, SlicedPlate } from '@printhub/shared';
import type { PrinterDriver } from '@printhub/drivers';
import { EventBus } from '../src/bus/event-bus.js';
import { openDb, type Db } from '../src/db/client.js';
import { files, jobs, printers, users } from '../src/db/schema.js';
import { PendingStarts } from '../src/jobs/pending-starts.js';
import { JobStarter } from '../src/jobs/starter.js';
import { plannedFilament, settle } from '../src/jobs/accounting.js';
import { getCurrency, getInstallPrices, getPrinterPrices, priceFor, setCostSettings, setPrinterPrices } from '../src/costs/prices.js';

const pla = (grams: number, pricePerKg: number | null): PlannedFilament => ({ material: 'PLA', colorHex: null, grams, pricePerKg });
const petg = (grams: number, pricePerKg: number | null): PlannedFilament => ({ material: 'PETG', colorHex: null, grams, pricePerKg });
const two = [pla(10, 20), petg(30, 25)];

describe('settle', () => {
  it('a finished print uses the planned grams', () => {
    expect(settle({ status: 'finished', plan: two, progressPct: 100, reportedG: null })).toEqual({ usedG: 40, cost: 0.95, costPartial: false });
  });

  it('a failed print uses the planned grams times the progress, rounding the cost half up', () => {
    expect(settle({ status: 'failed', plan: two, progressPct: 50, reportedG: null })).toEqual({ usedG: 20, cost: 0.48, costPartial: false });
    expect(settle({ status: 'cancelled', plan: two, progressPct: 50, reportedG: null }).usedG).toBe(20);
  });

  it("the printer's reported grams are shared by planned weight", () => {
    expect(settle({ status: 'finished', plan: two, progressPct: 100, reportedG: 35 })).toEqual({ usedG: 35, cost: 0.83, costPartial: false });
    expect(settle({ status: 'failed', plan: two, progressPct: 10, reportedG: 35 }).usedG).toBe(35);
  });

  it('a print that never started used nothing', () => {
    expect(settle({ status: 'start_failed', plan: two, progressPct: null, reportedG: null })).toEqual({ usedG: 0, cost: 0, costPartial: false });
  });

  it('no plan means no cost', () => {
    expect(settle({ status: 'finished', plan: null, progressPct: 100, reportedG: 12 })).toEqual({ usedG: 12, cost: null, costPartial: false });
    expect(settle({ status: 'finished', plan: null, progressPct: 100, reportedG: null })).toEqual({ usedG: null, cost: null, costPartial: false });
  });

  it('partial cost is flagged', () => {
    expect(settle({ status: 'finished', plan: [pla(10, 20), petg(30, null)], progressPct: 100, reportedG: null })).toEqual({
      usedG: 40,
      cost: 0.2,
      costPartial: true,
    });
  });

  it('all unpriced means no cost and no partial flag', () => {
    expect(settle({ status: 'finished', plan: [pla(10, null)], progressPct: 100, reportedG: null })).toEqual({ usedG: 10, cost: null, costPartial: false });
  });

  it('a failed print without progress or a reported value has unknown usage', () => {
    expect(settle({ status: 'failed', plan: two, progressPct: null, reportedG: null })).toEqual({ usedG: null, cost: null, costPartial: false });
  });

  it('used grams are rounded to 0.1 g', () => {
    expect(settle({ status: 'finished', plan: null, progressPct: null, reportedG: 12.34 }).usedG).toBe(12.3);
  });
});

describe('plannedFilament', () => {
  const plate = (filaments: { material: string | null; grams: number }[]) =>
    ({ index: 1, filaments: filaments.map((f) => ({ colorHex: '#ff0000', ...f })) }) as unknown as SlicedPlate;

  it('reads the plate and fixes the prices, matching materials case-insensitively', () => {
    const prices: Record<string, number> = { PLA: 20 };
    const lookup = (m: string | null) => (m === null ? null : (prices[m.toUpperCase()] ?? null));
    expect(plannedFilament(plate([{ material: 'pla', grams: 10 }, { material: null, grams: 5 }]), lookup)).toEqual([
      { material: 'pla', colorHex: '#ff0000', grams: 10, pricePerKg: 20 },
      { material: null, colorHex: '#ff0000', grams: 5, pricePerKg: null },
    ]);
  });

  it('is null when no filament has grams', () => {
    expect(plannedFilament(plate([{ material: 'PLA', grams: 0 }]), () => 1)).toBeNull();
    expect(plannedFilament(plate([]), () => 1)).toBeNull();
  });
});

describe('prices', () => {
  let db: Db;
  let dir: string;
  let starter: JobStarter;
  let printerId: string;
  let userId: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'printhub-accounting-'));
    db = openDb(':memory:');
    userId = randomUUID();
    printerId = randomUUID();
    db.insert(users).values({ id: userId, username: 'u', passwordHash: 'x', createdAt: 0 }).run();
    db.insert(printers).values({ id: printerId, name: 'P', driver: 'sim', createdAt: 0 }).run();
    const log = { error() {}, warn() {}, info() {} } as never;
    starter = new JobStarter({ db, bus: new EventBus(), starts: new PendingStarts(), dataDir: dir, log });
  });

  afterEach(() => {
    starter.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('defaults to USD and no prices', () => {
    expect(getCurrency(db)).toBe('USD');
    expect(getInstallPrices(db)).toEqual({});
    expect(getPrinterPrices(db, printerId)).toEqual({});
    expect(priceFor(db, printerId, 'PLA')).toBeNull();
    expect(priceFor(db, printerId, null)).toBeNull();
  });

  it('looks up the printer override, then the install price, then nothing', () => {
    setCostSettings(db, { currency: 'EUR', prices: { PLA: 20, PETG: 25 } });
    setPrinterPrices(db, printerId, { PLA: 30 });
    expect(getCurrency(db)).toBe('EUR');
    expect(getPrinterPrices(db, printerId)).toEqual({ PLA: 30 });
    expect(priceFor(db, printerId, 'pla')).toBe(30);
    expect(priceFor(db, printerId, ' Petg ')).toBe(25);
    expect(priceFor(db, printerId, 'ABS')).toBeNull();
    setPrinterPrices(db, printerId, {});
    expect(priceFor(db, printerId, 'PLA')).toBe(20);
  });

  it('a settings change replaces only what it names', () => {
    setCostSettings(db, { currency: 'EUR', prices: { PLA: 20 } });
    setCostSettings(db, { prices: { PETG: 25 } });
    expect(getCurrency(db)).toBe('EUR');
    expect(getInstallPrices(db)).toEqual({ PETG: 25 });
  });

  it('prices are fixed at start', () => {
    setCostSettings(db, { prices: { PLA: 20 } });
    const file = { id: randomUUID(), userId, name: 'a.gcode', kind: 'gcode' as const, sizeBytes: 1, sha256: 'x', metaJson: '{}', createdAt: 0 };
    db.insert(files).values(file).run();
    const plate = { index: 1, thumbnail: null, filaments: [{ material: 'PLA', colorHex: null, grams: 10 }] } as unknown as SlicedPlate;
    const driver = { startPrint: async () => {}, command: async () => {} } as unknown as PrinterDriver & {
      startPrint: NonNullable<PrinterDriver['startPrint']>;
    };
    const job = starter.start({ printerId, file, plate, mapping: [], bedLeveling: false, userId, source: 'direct' }, driver);
    setCostSettings(db, { prices: { PLA: 99 } });
    const row = db.select().from(jobs).where(eq(jobs.id, job.id)).get()!;
    expect(JSON.parse(row.filamentJson!)).toEqual([{ material: 'PLA', colorHex: null, grams: 10, pricePerKg: 20 }]);
  });
});
